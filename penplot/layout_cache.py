"""Bounded, lossless paper-space cache shared by preview/print worker processes.

Only composition is cached. Placement, ordering, machine origins and G-code
must run after loading; no mutable Path is retained between calls.
"""
from array import array
from collections import OrderedDict
import hashlib
import io
import json
import os
import struct
import sys
import tempfile

from .font_resolver import role_font_ids
from .geometry import Path

VERSION = 12
MAX_BYTES = 256 * 1024 * 1024
MAX_ENTRIES = 16
_MAGIC = b'PPLC\x01'


class BlockLayoutCache:
    """Bounded in-memory LRU cache for laid-out DocumentV2 paragraph blocks.

    Stores immutable snapshots of per-line item geometries (paths as raw float64
    coord/op bytes + advance/step/flags/source) in block-local coordinates
    (x relative to line start, y relative to line top). Because DocumentV2 uses
    per-block deterministic PRNG seeds (`hash_block_seed(doc_seed, block.id)`),
    editing one paragraph never invalidates cached layout for any other block.
    """

    def __init__(self, max_entries=2048, max_bytes=32 * 1024 * 1024):
        self.entries = OrderedDict()
        self.max_entries = max_entries
        self.max_bytes = max_bytes
        self.size = 0

    def get(self, key):
        entry = self.entries.get(key)
        if entry is None:
            return None
        self.entries.move_to_end(key)
        encoded_lines, line_starts, missing, _nbytes = entry
        lines = []
        for enc_line in encoded_lines:
            items = []
            for raw_paths, adv, step, is_space, underline, strike, source, atomic in enc_line:
                paths = []
                for coords_b, ops_b in raw_paths:
                    vals = array('d')
                    vals.frombytes(coords_b)
                    paths.append(Path(vals, ops_b))
                items.append((paths, adv, step, is_space, underline, strike, source, atomic))
            lines.append(items)
        return lines, list(line_starts), set(missing)

    def put(self, key, lines, missing, line_starts=None):
        if self.max_entries <= 0:
            return
        encoded_lines = []
        nbytes = 0
        for line in lines:
            enc_line = []
            for item in line:
                raw_paths = []
                for p in item.paths:
                    cb = array('d', p.coords).tobytes()
                    ob = bytes(p.ops)
                    nbytes += len(cb) + len(ob)
                    raw_paths.append((cb, ob))
                enc_line.append((
                    raw_paths, item.adv, item.step, item.is_space,
                    item.underline, item.strike, item.source, item.atomic,
                ))
                nbytes += 64
            encoded_lines.append(enc_line)
        if nbytes > self.max_bytes:
            return
        starts = tuple(line_starts) if line_starts is not None else tuple(0 for _ in lines)
        old = self.entries.pop(key, None)
        if old is not None:
            self.size -= old[3]
        self.entries[key] = (encoded_lines, starts, frozenset(missing), nbytes)
        self.size += nbytes
        while len(self.entries) > self.max_entries or self.size > self.max_bytes:
            _, evicted = self.entries.popitem(last=False)
            self.size -= evicted[3]

    def clear(self):
        self.entries.clear()
        self.size = 0


BLOCK_LAYOUT_CACHE = BlockLayoutCache()


def _document_run_font_ids(document):
    """Collect any per-run `style.fontId` overrides in a FlowDocumentV2 dict."""
    if not isinstance(document, dict):
        return []
    found = []
    for blk in document.get('blocks') or []:
        if not isinstance(blk, dict):
            continue
        btype = blk.get('type')
        if btype == 'paragraph':
            for run in blk.get('runs') or []:
                fid = ((run.get('style') or {}).get('fontId')) if isinstance(run, dict) else None
                if fid:
                    found.append(fid)
        elif btype == 'table':
            for row in blk.get('rows') or []:
                for cell in (row.get('cells') or []) if isinstance(row, dict) else []:
                    for run in (cell.get('runs') or []) if isinstance(cell, dict) else []:
                        fid = ((run.get('style') or {}).get('fontId')) if isinstance(run, dict) else None
                        if fid:
                            found.append(fid)
    return found


class GlyphPathCache:
    """Small document-local cache of immutable glyph snapshots, never RNG state."""

    def __init__(self, max_entries=512, max_bytes=2 * 1024 * 1024):
        self.entries = OrderedDict()
        self.max_entries = max_entries
        self.max_bytes = max_bytes
        self.size = 0

    def get(self, key):
        value = self.entries.get(key)
        if value is None:
            return None
        self.entries.move_to_end(key)
        coords, ops, advance = value
        values = array('d')
        values.frombytes(coords)
        return Path(values, ops), advance

    def put(self, key, path, advance):
        coords, ops = array('d', path.coords).tobytes(), bytes(path.ops)
        size = len(coords) + len(ops)
        if size > self.max_bytes or self.max_entries <= 0:
            return
        old = self.entries.pop(key, None)
        if old:
            self.size -= len(old[0]) + len(old[1])
        self.entries[key] = (coords, ops, advance)
        self.size += size
        while len(self.entries) > self.max_entries or self.size > self.max_bytes:
            _, old = self.entries.popitem(last=False)
            self.size -= len(old[0]) + len(old[1])


def _json_default(value):
    if isinstance(value, (set, frozenset)):
        return sorted(value)
    return vars(value)


def _ident(path):
    path = os.path.realpath(path)
    st = os.stat(path)
    return [path, st.st_size, st.st_mtime_ns, st.st_ctime_ns]


def composition_key(doc, papers, res, mc, variables=None, page_filter=None):
    """Conservative key: includes all resolver assets (including role fonts).

    The machine configuration is included because imported G-code depends on
    it. External origin/placement arguments are deliberately not inputs here.
    """
    from . import builtin_font
    from .importers.svg import SVG_LAYOUT_VERSION
    data = {'version': VERSION, 'doc': doc, 'papers': papers, 'mc': mc,
            'variables': variables or {}, 'filter': sorted(page_filter) if page_filter is not None else None,
            'default_font': res.default_font,
            'fonts': {k: _ident(v) for k, v in res.fonts.items()},
            'files': {k: _ident(v) for k, v in res.files.items()},
            'builtin': _ident(builtin_font.__file__)}
    if any(el.get('type') == 'svg' for pg in doc.get('pages') or [] for el in pg.get('elements') or []):
        data['svg_layout'] = SVG_LAYOUT_VERSION
    raw = json.dumps(data, sort_keys=True, default=_json_default, allow_nan=False).encode('utf-8')
    return hashlib.sha256(raw).hexdigest()


def encode_composition(pages):
    """Keep path boundaries, ops and IEEE float64 values exactly as composed."""
    meta = [[src, paper, warn, len(paths)] for src, paper, paths, warn in pages]
    raw = json.dumps(meta, default=_json_default).encode('utf-8')
    out = io.BytesIO()
    out.write(_MAGIC + struct.pack('<I', len(raw)) + raw)
    for _src, _paper, paths, _warn in pages:
        for path in paths:
            if len(path.coords) != 2 * len(path.ops) or any(op not in (0, 1) for op in path.ops):
                raise ValueError('unsupported layout path')
            coords = array('d', path.coords)
            if sys.byteorder != 'little':
                coords.byteswap()
            out.write(struct.pack('<I', len(path.ops)))
            out.write(bytes(path.ops))
            out.write(coords.tobytes())
    return out.getvalue()


def decode_composition(data):
    if not data.startswith(_MAGIC):
        raise ValueError('invalid layout cache')
    size, = struct.unpack_from('<I', data, len(_MAGIC))
    offset = len(_MAGIC) + 4
    meta = json.loads(data[offset:offset + size])
    offset += size
    out = []
    for src, paper, warn, count in meta:
        paths = []
        for _ in range(count):
            n, = struct.unpack_from('<I', data, offset)
            offset += 4
            end = offset + n * 17
            if end > len(data):
                raise ValueError('truncated layout cache')
            ops = data[offset:offset + n]
            coords = array('d')
            coords.frombytes(data[offset + n:end])
            if sys.byteorder != 'little':
                coords.byteswap()
            paths.append(Path(coords, ops))
            offset = end
        warn['missing'] = set(warn['missing'])
        out.append((src, paper, paths, warn))
    if offset != len(data):
        raise ValueError('trailing layout cache data')
    return out


def _prune(directory):
    entries = []
    for entry in os.scandir(directory):
        if entry.name.endswith('.layout'):
            try:
                st = entry.stat()
                entries.append((st.st_mtime_ns, st.st_size, entry.path))
            except OSError:
                pass
    total = sum(size for _, size, _ in entries)
    remaining = len(entries)
    for _, size, path in sorted(entries):
        if total <= MAX_BYTES and remaining <= MAX_ENTRIES:
            break
        try:
            os.unlink(path)
            total -= size
            remaining -= 1
        except OSError:
            pass


def cached_compose(build, doc, papers, res, mc, variables=None, page_filter=None, progress=None):
    """Drop-in compose wrapper; build has compose_pages' unchanged signature.

    Integrate by wrapping compose_pages' uncached implementation. Resolver's
    existing cache_dir is shared by all task workers; None disables reuse.
    """
    args = (doc, papers, res, mc, variables, page_filter, progress)
    directory = getattr(res, 'cache_dir', None)
    if not directory:
        return build(*args)
    # Pure letters already persist their expensive local layout. Writing the
    # same large arrays again at document level doubles cold-preview IO and
    # provides no reuse across the canvas scratch and real print documents.
    visible = (el for page in doc.get('pages') or [] for el in page.get('elements') or []
               if not el.get('hidden'))
    if all(el.get('type') == 'flow_text' for el in visible):
        return build(*args)
    try:
        key = composition_key(doc, papers, res, mc, variables, page_filter)
    except (OSError, TypeError, ValueError, AttributeError):
        return build(*args)
    return _cached_pages(directory, key, lambda: build(*args), progress)


def flow_key(el, paper, res, variables, settings):
    """Element-local layout identity, independent of scratch document framing."""
    from . import builtin_font
    props = el.get('props') or {}
    ids = [props.get('font_id')] + [m.get('font_id') for m in props.get('font_mix') or []]
    ids += list(role_font_ids(props.get('font_roles')))
    ids += _document_run_font_ids(props.get('document'))
    fonts = {}
    for fid in ids:
        fid = fid or res.default_font
        path = res.fonts.get(fid) if fid else None
        fonts[str(fid)] = _ident(path) if path else ['builtin', _ident(builtin_font.__file__)]
    data = {'version': VERSION, 'id': el.get('id'), 'props': props, 'paper': paper,
            'variables': variables or {}, 'settings': settings, 'fonts': fonts,
            'default_font': res.default_font}
    raw = json.dumps(data, sort_keys=True, default=_json_default, allow_nan=False).encode('utf-8')
    return 'flow-' + hashlib.sha256(raw).hexdigest()


def cached_flow(build, el, paper, res, variables, settings, warn, editor_layout=None):
    """Reuse flow_text_pages before element transform, across scratch/real docs.

    Warnings are recorded independently of the caller's accumulated warnings,
    then merged on both miss and hit. Each load owns its paths and metadata.
    """
    def render(target_warn, geometry):
        if geometry is None:
            return build(el, paper, res, variables, settings, target_warn)
        return build(el, paper, res, variables, settings, target_warn, geometry)

    directory = getattr(res, 'cache_dir', None)
    if not directory:
        return render(warn, editor_layout)
    try:
        key = flow_key(el, paper, res, variables, settings)
    except (OSError, TypeError, ValueError, AttributeError):
        return render(warn, editor_layout)

    def build_pages():
        local = {'missing': set(), 'overflow': False, 'messages': []}
        geometry = {'charBoxes': [], 'lineAnchors': []} if editor_layout is not None else None
        pages = render(local, geometry)
        if geometry is not None:
            local['editor_layout'] = geometry
        # A metadata record also preserves warnings for an empty page list.
        return [(0, {}, [], local)] + [(i, {}, paths, {'missing': set()})
                                       for i, paths in enumerate(pages)]

    records = _cached_pages(directory, key, build_pages, validate=lambda rows:
        bool(rows) and not rows[0][2] and (editor_layout is None or 'editor_layout' in rows[0][3]))
    local = records[0][3]
    if editor_layout is not None:
        editor_layout.update(local['editor_layout'])
    warn['missing'] |= local['missing']
    if local.get('overflow'):
        warn['overflow'] = True
    for message in local.get('messages') or []:
        if message not in warn.setdefault('messages', []):
            warn['messages'].append(message)
    return [paths for _, _, paths, _ in records[1:]]


def _cached_pages(directory, key, build, progress=None, validate=None):
    """Shared bounded disk store for composition and element-local flow records."""
    directory = os.path.join(directory, 'layout-v%d' % VERSION)
    filename = os.path.join(directory, key + '.layout')
    try:
        with open(filename, 'rb') as f:
            if os.fstat(f.fileno()).st_size > MAX_BYTES:
                raise ValueError('oversized layout cache')
            pages = decode_composition(f.read())
            if validate is not None and not validate(pages):
                raise ValueError('invalid layout cache records')
        os.utime(filename, None)
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, struct.error):
        pages = None
    if pages is not None:
        if progress:
            progress(0.6, '已复用排版路径')
        return pages
    pages = build()
    try:
        if sum(len(path.ops) * 17 + 4 for _, _, paths, _ in pages for path in paths) > MAX_BYTES:
            return pages
        data = encode_composition(pages)
    except (TypeError, ValueError, OverflowError, AttributeError, struct.error):
        return pages
    if len(data) > MAX_BYTES:
        return pages
    tmp = None
    try:
        os.makedirs(directory, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=directory, prefix='.', suffix='.tmp', delete=False) as f:
            tmp = f.name
            f.write(data)
        os.replace(tmp, filename)
        _prune(directory)
    except OSError:
        pass
    finally:
        if tmp and os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
    return pages
