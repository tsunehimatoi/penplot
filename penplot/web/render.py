"""RenderService: builds task args (papers, fonts, files resolved in the
parent), stores results in the tmpfs render cache, previews, exports, batch."""
import asyncio
import collections
import copy
import hashlib
import io
import json
import logging
import math
import os
import secrets
import shutil
import struct
import threading
import zipfile

from ..font_resolver import fallback_list, role_font_ids
from ..compose import SVG_DEFAULT_FONT, decode_paths, preview_svg
from .config import _bundled
from .db import jdump
from .errors import ApiError, not_found

log = logging.getLogger('penplot.web.render')
GCODE_KEYS = ('feed_rate', 'jog_speed', 'pen_down_z', 'pen_up_z', 'z_speed', 'tool_on_delay',
              'tool_off_delay', 'optimize', 'near_dst', 'simplify', 'copy_gap_mm', 'start_gcode',
              'end_gcode', 'origin', 'placement')


class RenderService:
    def __init__(self, ctx):
        self.ctx = ctx
        self.cfg = ctx.cfg
        self.root = ctx.cfg.render_dir
        os.makedirs(self.root, exist_ok=True)
        self._frag_cache: collections.OrderedDict = collections.OrderedDict()
        self._frag_lock = threading.Lock()
        self._frag_max = 512

    # ------------------------------------------------------------ args
    def _doc_refs(self, doc):
        fonts, files = set(), set()
        for pg in doc.get('pages') or []:
            for el in pg.get('elements') or []:
                pr = el.get('props') or {}
                if pr.get('font_id'):
                    fonts.add(pr['font_id'])
                for m in pr.get('font_mix') or []:
                    if m.get('font_id'):
                        fonts.add(m['font_id'])
                fonts.update(v for v in role_font_ids(pr.get('font_roles')) if v)
                doc_v2 = pr.get('document')
                if isinstance(doc_v2, dict):
                    from ..layout_cache import _document_run_font_ids
                    fonts.update(_document_run_font_ids(doc_v2))
                if pr.get('text_font_id'):              # svg <text>
                    fonts.add(pr['text_font_id'])
                fonts.update(v for v in (pr.get('text_font_map') or {}).values() if v)
                if pr.get('file_id'):
                    files.add(pr['file_id'])
        return fonts, files

    def _args(self, doc, project_id=None, project_rev=None, variables=None, overrides=None, profile_id=None,
              page_filter=None, name=None):
        c = self.ctx
        prof = c.profiles.get(profile_id) if profile_id else c.profiles.active()
        papers = []
        for pg in doc.get('pages') or []:
            ref = pg.get('paper') or doc.get('paper') or {'paper_id': 'a4-normal'}
            try:
                papers.append(c.papers.resolve(ref))
            except ApiError:
                raise ApiError(404, 'paper_not_found', '纸张不存在：%s' % (ref.get('paper_id'),))
        fonts, files = self._doc_refs(doc)
        default_font = c.fonts.default_font(c.settings.value('default_font'))
        missing_fonts = sorted(f for f in fonts if not c.fonts.exists(f))
        if missing_fonts:
            # seed templates may name fonts this device lacks: fall back to the default font
            doc = copy.deepcopy(doc)
            for pg in doc.get('pages') or []:
                for el in pg.get('elements') or []:
                    pr = el.get('props') or {}
                    if pr.get('font_id') in missing_fonts:
                        pr['font_id'] = default_font
                    if pr.get('font_mix'):
                        pr['font_mix'] = [m for m in pr['font_mix'] if m.get('font_id') not in missing_fonts] or None
                    if pr.get('font_roles'):
                        pr['font_roles'] = {
                            k: ([fid for fid in fallback_list(v) if fid not in missing_fonts] if k == 'fallback'
                                else None if v in missing_fonts else v)
                            for k, v in pr['font_roles'].items()
                        }
                    if pr.get('text_font_id') in missing_fonts:
                        pr['text_font_id'] = None
                    if pr.get('text_font_map'):
                        pr['text_font_map'] = {k: v for k, v in pr['text_font_map'].items() if v not in missing_fonts}
            fonts = {f for f in fonts if f not in missing_fonts} | {default_font}
        file_paths = {}
        for fid in files:
            info = c.files.get(fid)
            file_paths[fid] = c.files.blob_path(info)
        ov = overrides.model_dump(exclude_none=True) if hasattr(overrides, 'model_dump') else (overrides or {})
        if ov.get('origin'):
            doc = copy.deepcopy(doc)
            for pg in doc.get('pages') or []:
                pg['origin'] = None
        rid = 'r' + secrets.token_hex(5)
        font_paths = c.fonts.paths()
        fmap = {k: v for k, v in font_paths.items() if k in fonts or k == default_font}
        if any(el.get('type') == 'svg' and ((el.get('props') or {}).get('text_mode') or 'font') == 'font'
               for pg in doc.get('pages') or [] for el in pg.get('elements') or []):
            fallback = font_paths.get(SVG_DEFAULT_FONT) or _bundled(os.path.join('fonts', SVG_DEFAULT_FONT + '.psf'))
            if os.path.isfile(fallback):
                fmap[SVG_DEFAULT_FONT] = fallback
        return rid, {
            'rid': rid, 'out_dir': os.path.join(self.root, rid), 'doc': doc, 'papers': papers,
            'fonts': fmap, 'files': file_paths, 'default_font': default_font,
            'profile_doc': prof['doc'], 'profile_id': prof['id'], 'project_print': doc.get('print') or {},
            'overrides': ov, 'work_area': prof['doc'].get('work_area'), 'variables': variables or {},
            'page_filter': page_filter, 'project_id': project_id, 'project_rev': project_rev, 'name': name,
            'font_fallbacks': missing_fonts, 'el_cache': self.cfg.el_cache_dir,
        }

    def _on_done(self, res):
        self.prune()
        return res

    def submit_project(self, project_id, body, slot=None, preview_only=False):
        if body.doc is not None:
            doc = body.doc.model_dump(by_alias=True)
            rev = None
            name = doc.get('name')
            if project_id:
                p = self.ctx.projects.get(project_id)
                name = p['name']
        else:
            p = self.ctx.projects.get(project_id)
            doc, rev, name = p['doc'], p['rev'], p['name']
        variables = dict(body.variables or {})
        pf = None if body.pages == 'all' else list(body.pages)
        rid, args = self._args(doc, project_id, rev, variables, body.overrides, body.profile_id, pf, name)
        if preview_only:
            args['preview_only'] = True
        return self.ctx.tasks.submit('render_project', args, slot=slot, on_done=self._on_done)

    def submit_text(self, body, slot=None):
        # The standalone text API shares the CLI's layout and stroke order.
        el = {'id': 'text', 'type': 'flow_text', 'transform': {}, 'z': 0, 'hidden': False,
              'props': {'text': body.text, 'format': 'legacy', 'font_id': body.font_id,
                        'font_mix': [m.model_dump() for m in body.font_mix] if body.font_mix else None,
                        'text_size': body.text_size, 'char_space': body.char_space, 'align': body.align,
                        'paragraph': body.paragraph.model_dump(), 'jitter': body.jitter.model_dump(),
                        'seed': body.seed if body.seed is not None else 0}}
        doc = {'version': 1, 'name': '文本', 'variables': [], 'paper': body.paper.model_dump(),
               'print': {'optimize': body.optimize},
               'pages': [{'id': 'p1', 'paper': None, 'origin': None, 'elements': [el]}]}
        rid, args = self._args(doc, None, None, {}, body.overrides, body.profile_id, None, '文本')
        return self.ctx.tasks.submit('render_text', args, slot=slot, on_done=self._on_done)

    # ------------------------------------------------------------ fragment render (math/chart/svg)
    @staticmethod
    def _paths_to_polylines(paths) -> list[list[list[float]]]:
        polylines: list[list[list[float]]] = []
        for p in paths:
            c = p.coords
            ops = p.ops
            if not ops:
                continue
            cur: list[list[float]] = []
            for i, op in enumerate(ops):
                pt = [round(float(c[2 * i]), 4), round(float(c[2 * i + 1]), 4)]
                if op == 0:
                    if len(cur) >= 2:
                        polylines.append(cur)
                    cur = [pt]
                else:
                    cur.append(pt)
            if len(cur) >= 2:
                polylines.append(cur)
        return polylines

    def render_fragment(self, body) -> dict:
        """Render a single math/chart/svg fragment to mm polylines with LRU caching."""
        from ..geometry import Affine2D, Path
        from ..layout import FontsSet, PageInfo
        from ..math_layout import render_handwritten_math
        from ..rich_layout import RichTextDocument
        from ..rich_renderers import render_chart_paths, render_svg_paths

        c = self.ctx
        default_font = c.fonts.default_font(c.settings.value('default_font'))
        fid = body.font_id if (body.font_id and c.fonts.exists(body.font_id)) else default_font

        raw_roles = body.font_roles.model_dump(exclude_none=True) if body.font_roles else {}
        resolved_roles = {}
        role_ids_for_key: dict = {}
        for rk in ('en', 'zh', 'symbol', 'fallback'):
            val = raw_roles.get(rk)
            if not val:
                continue
            if rk == 'fallback':
                fids = [f for f in fallback_list(val) if c.fonts.exists(f)]
                if fids:
                    resolved_roles[rk] = [c.fonts.font(f) for f in fids]
                    role_ids_for_key[rk] = fids
            elif c.fonts.exists(val):
                resolved_roles[rk] = c.fonts.font(val)
                role_ids_for_key[rk] = val

        rs = body.rich_style.model_dump(exclude_none=True) if body.rich_style else {}
        em_mm = float(body.em_mm)
        line_h = float(body.line_h_mm or max(1.0, em_mm / 0.9))
        width_mm = float(body.width_mm or 150.0)
        height_mm = float(body.height_mm) if body.height_mm else None

        font_sig = []
        for check_fid in [fid] + list(role_font_ids(role_ids_for_key)):
            if check_fid and c.fonts.exists(check_fid):
                row = c.fonts._rows.get(check_fid)
                font_sig.append((check_fid, row['mtime'] if row else 0, row['size_bytes'] if row else 0))

        key_obj = {
            'v': 1,
            'kind': body.kind,
            'payload': body.payload,
            'em_mm': round(em_mm, 4),
            'width_mm': round(width_mm, 4),
            'height_mm': round(height_mm, 4) if height_mm is not None else None,
            'line_h_mm': round(line_h, 4),
            'display': bool(body.display),
            'border': bool(body.border),
            'fonts': font_sig,
            'roles': role_ids_for_key,
            'rich_style': rs,
        }
        key = hashlib.sha256(json.dumps(key_obj, sort_keys=True, ensure_ascii=False, default=str).encode('utf-8')).hexdigest()[:32]
        with self._frag_lock:
            cached = self._frag_cache.get(key)
            if cached is not None:
                self._frag_cache.move_to_end(key)
                return cached

        font = c.fonts.font(fid) if (fid and c.fonts.exists(fid)) else c.fonts.font('penplot-sans')
        page = PageInfo(pageWidth=width_mm, pageHeight=max(line_h * 20, height_mm or line_h * 20),
                        leftGap=0.0, rightGap=0.0, topGap=0.0, bottomGap=0.0, lineNum=20)
        rdoc = RichTextDocument(page, font, FontsSet(), text_size=1.0, font_roles=resolved_roles or None, rich_style=rs)
        rdoc._reset_pages()

        paths: list[Path] = []
        out_w = 0.0
        out_h = line_h
        baseline = line_h * 0.75
        lines_used = 1

        if body.kind == 'math':
            payload = body.payload
            if isinstance(payload, dict):
                latex = str(payload.get('latex') or '')
                display = bool(payload.get('display', body.display))
                border = bool(payload.get('border', body.border))
            else:
                latex = str(payload or '')
                display = bool(body.display)
                border = bool(body.border)
            math_scale = float(rs.get('math_scale', 1.0) or 1.0)
            eff_em = em_mm * math_scale
            mpaths, mw, mh, mb = render_handwritten_math(latex, eff_em, rdoc._math_glyph, display=display)
            pad = min(0.7, 0.12 * line_h, 0.12 * width_mm) if border and mpaths else 0.0
            if not display:
                clearance = line_h * 0.04 + pad
                avail_h = max(0.5, line_h - 2 * clearance)
                s = min(1.0, avail_h / mh if mh > 0 else 1.0,
                        (width_mm - 2 * pad) / mw if (mw > 0 and width_mm > 2 * pad) else 1.0)
                if s < 1.0:
                    for mp in mpaths:
                        mp.transform(Affine2D().scale(s, s))
                    mw *= s
                    mh *= s
                    mb *= s
                if pad:
                    for mp in mpaths:
                        mp.transform(Affine2D().translate(pad, pad))
                    rect = Path()
                    rect.rect(0.0, 0.0, mw + 2 * pad, mh + 2 * pad)
                    mpaths.append(rect)
                    mw += 2 * pad
                    mh += 2 * pad
                    mb += pad
                paths, out_w, out_h, baseline, lines_used = mpaths, mw, mh, mb, 1
            else:
                clearance = line_h * 0.04 + pad
                inner_w = max(1.0, width_mm - 2 * pad)
                inner_h = max(line_h, (height_mm or line_h * 20) - 2 * clearance)
                s = min(1.0, inner_w / mw if mw > 0 else 1.0, inner_h / mh if mh > 0 else 1.0)
                if s < 1.0:
                    for mp in mpaths:
                        mp.transform(Affine2D().scale(s, s))
                    mw *= s
                    mh *= s
                    mb *= s
                if pad and mpaths:
                    for mp in mpaths:
                        mp.transform(Affine2D().translate(pad, pad))
                    rect = Path()
                    rect.rect(0.0, 0.0, mw + 2 * pad, mh + 2 * pad)
                    mpaths.append(rect)
                    mw += 2 * pad
                    mh += 2 * pad
                    mb += pad
                lines_used = max(1, int(math.ceil((mh + 2 * line_h * 0.04) / line_h)))
                paths, out_w, out_h, baseline = mpaths, mw, mh, mb

        elif body.kind == 'chart':
            payload = body.payload if isinstance(body.payload, dict) else {}
            spec = payload.get('spec') if isinstance(payload.get('spec'), dict) else payload
            chart_lines = max(3, min(30, int(payload.get('lines') or spec.get('lines') or rs.get('chart_lines', 8) or 8)))
            ch_h = (height_mm if height_mm is not None else (chart_lines * line_h - 1.5))
            ch_h = max(6.0, ch_h)
            rdoc._cur_page = []
            cpaths = render_chart_paths(spec, width_mm, ch_h, em_mm, rdoc.draw_text_string)
            paths = list(cpaths) + list(rdoc._cur_page)
            out_w = width_mm
            out_h = ch_h
            baseline = ch_h
            lines_used = chart_lines

        elif body.kind == 'svg':
            payload = body.payload
            if isinstance(payload, dict):
                svg_str = str(payload.get('svg') or '')
                h_lines = payload.get('heightLines') or payload.get('height_lines')
            else:
                svg_str = str(payload or '')
                h_lines = None
            max_lines = float(h_lines) if h_lines else float(rs.get('chart_lines', 8) or 8)
            max_h = height_mm if height_mm is not None else max_lines * line_h
            spaths, sw, sh = render_svg_paths(
                svg_str, width_mm, max_h,
                font_for=lambda _fams: font,
                fonts_set=FontsSet(), rng=rdoc.rng, missing=rdoc.missing,
                missing_glyph='box',
            )
            lines_used = max(1, int(math.ceil(sh / line_h))) if sh > 0 else 1
            paths, out_w, out_h, baseline = spaths, sw, sh, sh

        res = {
            'key': key,
            'width_mm': round(float(out_w), 4),
            'height_mm': round(float(out_h), 4),
            'baseline_mm': round(float(baseline), 4),
            'lines_used': int(lines_used),
            'paths': self._paths_to_polylines(paths),
        }
        with self._frag_lock:
            self._frag_cache[key] = res
            while len(self._frag_cache) > self._frag_max:
                self._frag_cache.popitem(last=False)
        return res

    def overrides_affect_gcode(self, ov, rid=None):
        """True if applying `ov` to render `rid` would change its G-code.

        The print sheet sends every print field it shows (feed, pen Z, origin,
        ...), usually with the values the preview already used. Re-rendering a
        big project just because a key is *present* made 「开始打印」 wait for a
        full render. Compare the effective configuration instead."""
        keys = [k for k in GCODE_KEYS if k in ov]
        if not keys:
            return False
        if rid is None:
            return True
        try:
            req = self._request(rid)
        except Exception:
            return True
        import json
        from ..settings import machine_config_to_dict
        from .printcfg import effective
        base = dict(req.get('overrides') or {})
        merged = dict(base)
        merged.update({k: ov[k] for k in keys})

        def sig(o):
            mc, opts, origin = effective(req.get('profile_doc') or {}, req.get('project_print'), o)
            opts = {k: v for k, v in (opts or {}).items() if k not in ('copies', 'copy_mode', 'multi_page')}
            d = machine_config_to_dict(mc)
            # only the firmware section that generates this machine's G-code counts
            # (pen_down_z also writes marlin.penDownMM on a GRBL profile, etc.)
            own = {'Grbl': ('grbl',), 'Marlin': ('marlin',), 'K_AT': ('marlin', 'kat'), 'Ebb': ('ebb',)}
            keep = ('type', 'settings', 'axes', 'advanced') + own.get(d.get('type'), ('grbl', 'marlin', 'ebb', 'kat'))
            d = {k: v for k, v in d.items() if k in keep}

            def num(v):            # 1500 == 1500.0 (API floats vs profile ints)
                if isinstance(v, bool) or v is None:
                    return v
                if isinstance(v, (int, float)):
                    return float(v)
                if isinstance(v, dict):
                    return {k: num(x) for k, x in v.items()}
                if isinstance(v, (list, tuple)):
                    return [num(x) for x in v]
                return v
            return json.dumps(num([d, opts, origin]), sort_keys=True, default=str)
        try:
            return sig(base) != sig(merged)
        except Exception:
            return True

    async def rerender(self, rid, overrides):
        self.get(rid)  # Reject canvas-only IDs before reading a printable request.
        req = self._request(rid)
        merged = dict(req.get('overrides') or {})
        merged.update(overrides or {})
        req['overrides'] = merged
        nrid = 'r' + secrets.token_hex(5)
        req['rid'] = nrid
        req['out_dir'] = os.path.join(self.root, nrid)
        task = self.ctx.tasks.submit('render_project', req, on_done=self._on_done)
        res = await self.ctx.tasks.wait(task, 130)
        if res is None:
            self.ctx.tasks.cancel(task.id)
            raise ApiError(503, 'render_timeout', '渲染超时')
        return nrid

    # ------------------------------------------------------------ results
    def _dir(self, rid):
        if not rid or '/' in rid or '..' in rid:
            raise not_found('渲染结果')
        d = os.path.join(self.root, rid)
        if not os.path.isfile(os.path.join(d, 'result.json')):
            raise ApiError(404, 'render_expired', '渲染结果不存在或已过期，请重新渲染', {'rid': rid})
        return d

    def _request(self, rid):
        with open(os.path.join(self._dir(rid), 'request.json'), encoding='utf-8') as f:
            return json.load(f)

    def get(self, rid, allow_preview=False):
        with open(os.path.join(self._dir(rid), 'result.json'), encoding='utf-8') as f:
            r = json.load(f)
        if r.get('preview_only') and not allow_preview:
            raise ApiError(409, 'preview_only', '画布预览不能用于打印或导出，请生成完整渲染')
        try:
            with open(os.path.join(self._dir(rid), 'meta.json'), encoding='utf-8') as f:
                r['name'] = json.load(f).get('name')
        except (OSError, ValueError):
            pass
        return r

    def _page(self, rid, index, allow_preview=False):
        r = self.get(rid, allow_preview=allow_preview)
        for p in r['pages']:
            if p['index'] == index:
                return r, p
        raise not_found('页面', {'index': index})

    def gcode_path(self, rid, index):
        self._page(rid, index)
        return os.path.join(self._dir(rid), 'page-%d.gcode' % index)

    def paths_bin(self, rid, index, space='page'):
        self._page(rid, index, allow_preview=space == 'page')
        with open(os.path.join(self._dir(rid), 'page-%d.%s.bin' % (index, space)), 'rb') as f:
            return f.read()

    def paths_stream(self, rid, space='page'):
        """One validated request, bounded page-at-a-time reads; old page API stays intact.

        Frames: little-endian u32 output index, u32 byte length, then PPL1 bytes.
        Only completed renders are exposed (never printable partial results).
        """
        result = self.get(rid, allow_preview=space == 'page')
        directory = self._dir(rid)

        def frames():
            for page in result['pages']:
                index = page['index']
                with open(os.path.join(directory, 'page-%d.%s.bin' % (index, space)), 'rb') as f:
                    data = f.read()
                yield struct.pack('<II', index, len(data)) + data
        return frames()

    def _meta(self, rid, index):
        try:
            with open(os.path.join(self._dir(rid), 'meta.json'), encoding='utf-8') as f:
                pages = json.load(f).get('pages') or []
            return pages[index] if index < len(pages) else {}
        except (OSError, ValueError):
            return {}

    def preview_svg(self, rid, index, space='page', travel=False):
        r, p = self._page(rid, index)
        paths = decode_paths(self.paths_bin(rid, index, space))
        if space == 'machine':
            return preview_svg(paths, p['width_mm'], p['height_mm'], travel=travel, y_up=True)
        return preview_svg(paths, p['width_mm'], p['height_mm'], travel=travel,
                           margins=self._meta(rid, index).get('margins'))

    def placement(self, rid, index, dx_mm=0.0, dy_mm=0.0):
        """The page as placed on the machine bed (machine coords, y up): work area,
        paper outline, drawing bbox, origin, frame path. dx/dy preview a placement
        shift (page mm, right/down) without re-rendering."""
        from ..geometry import Path
        from ..layout import OriginSpec, check_bounds, export_transform_mm, work_area_rect
        r, p = self._page(rid, index)
        req = self._request(rid)
        meta = self._meta(rid, index)
        origin = OriginSpec.coerce(meta.get('origin') or {})
        mtype = (req.get('profile_doc') or {}).get('type')
        wa = req.get('work_area') or {'w_mm': 0, 'h_mm': 0}
        w, h = p['width_mm'], p['height_mm']
        rect = Path()
        rect.rect(0.0, 0.0, w, h)
        shift = Path()
        shift.move_to(0.0, 0.0)
        shift.line_to(float(dx_mm), float(dy_mm))
        export_transform_mm([rect, shift], w, h, origin, machine_type=mtype,
                            anchor_bbox=p.get('bbox'))
        sx = shift.coords[2] - shift.coords[0]
        sy = shift.coords[3] - shift.coords[1]
        paper = [[round(rect.coords[i], 3), round(rect.coords[i + 1], 3)] for i in range(0, len(rect.coords), 2)]
        bb = p.get('machine_bbox')
        if bb:
            bb = [bb[0] + sx, bb[1] + sy, bb[2] + sx, bb[3] + sy]
        wr = work_area_rect(float(wa.get('w_mm', 0)), float(wa.get('h_mm', 0)), origin)
        travel = [min(0.0, bb[0]), min(0.0, bb[1]), max(0.0, bb[2]), max(0.0, bb[3])] if bb else None
        bad = check_bounds(travel, float(wa.get('w_mm', 0)), float(wa.get('h_mm', 0)), origin) if travel else []
        px = [v[0] for v in paper]
        py = [v[1] for v in paper]
        fits = bool(bb) and bb[0] >= min(px) - 0.5 and bb[2] <= max(px) + 0.5 and bb[1] >= min(py) - 0.5 \
            and bb[3] <= max(py) + 0.5
        frame = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[2], bb[3]], [bb[0], bb[3]], [bb[0], bb[1]]] if bb else []
        return {'space': 'machine', 'origin': [0.0, 0.0], 'origin_spec': origin.__dict__,
                'work_area': [round(v, 3) for v in wr], 'paper': paper,
                'bbox': [round(v, 3) for v in bb] if bb else None,
                'frame': [[round(x, 3), round(y, 3)] for x, y in frame], 'offset_mm': [float(dx_mm), float(dy_mm)],
                'machine_offset_mm': [round(sx, 3), round(sy, 3)], 'out_of_work_area': bool(bad),
                'violations': bad, 'fits_paper': fits, 'est_s': p['est_s'],
                'apply_hint': {'overrides': {'placement': {'dx_mm': float(dx_mm), 'dy_mm': float(dy_mm)}}}}

    def placement_svg(self, rid, index, dx_mm=0.0, dy_mm=0.0):
        info = self.placement(rid, index, dx_mm, dy_mm)
        paths = decode_paths(self.paths_bin(rid, index, 'machine'))
        sx, sy = info['machine_offset_mm']
        xs = [info['work_area'][0], info['work_area'][2]] + [v[0] for v in info['paper']]
        ys = [info['work_area'][1], info['work_area'][3]] + [v[1] for v in info['paper']]
        x0, x1, y0, y1 = min(xs) - 5, max(xs) + 5, min(ys) - 5, max(ys) + 5
        W, Hh = x1 - x0, y1 - y0
        fy = lambda y: -y  # noqa
        o = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="%.2f %.2f %.2f %.2f">' % (x0, -y1, W, Hh)]
        wa = info['work_area']
        o.append('<rect x="%.2f" y="%.2f" width="%.2f" height="%.2f" fill="#f2f2f2" stroke="#999" stroke-width="0.5"/>'
                 % (wa[0], fy(wa[3]), wa[2] - wa[0], wa[3] - wa[1]))
        o.append('<path d="M%s" fill="#fff" stroke="#bbb" stroke-width="0.4"/>'
                 % 'L'.join('%.2f %.2f' % (x, fy(y)) for x, y in info['paper']))
        d = []
        for pth in paths:
            c = pth.coords
            for i, op in enumerate(pth.ops):
                d.append('%s%.2f %.2f' % ('M' if op == 0 else 'L', c[2 * i] + sx, fy(c[2 * i + 1] + sy)))
        o.append('<path d="%s" fill="none" stroke="#111" stroke-width="0.35"/>' % ''.join(d))
        if info['frame']:
            col = '#d33' if info['out_of_work_area'] else '#07f'
            o.append('<path d="M%s" fill="none" stroke="%s" stroke-width="0.4" stroke-dasharray="2 1"/>'
                     % ('L'.join('%.2f %.2f' % (x, fy(y)) for x, y in info['frame']), col))
        o.append('<g stroke="#07f" stroke-width="0.6"><path d="M0 0h8M0 0v-8"/><circle cx="0" cy="0" r="1.5" '
                 'fill="none"/></g></svg>')
        return ''.join(o)

    def save(self, rid, page, name):
        r = self.get(rid)
        idx = [page] if page is not None else [p['index'] for p in r['pages']]
        out = []
        for i in idx:
            r2, p = self._page(rid, i)
            with open(self.gcode_path(rid, i), 'rb') as f:
                data = f.read()
            nm = name if len(idx) == 1 else '%s-p%d' % (name, i + 1)
            if not nm.lower().endswith('.gcode'):
                nm += '.gcode'
            out.append(self.ctx.files.add_bytes(data, nm, 'gcode', meta={
                'lines': p['gcode_lines'], 'bbox': p['machine_bbox'], 'est_s': p['est_s'],
                'draw_mm': p['stats']['draw_mm'], 'render_id': rid, 'page': i}))
        return out

    def export(self, rid, body):
        r = self.get(rid)
        idx = [p['index'] for p in r['pages']] if body.pages == 'all' else list(body.pages)
        if not idx:
            raise ApiError(400, 'bad_pages', '请选择要导出的页面')
        for i in idx:
            self._page(rid, i)
        base = (r.get('name') or rid).replace('/', '_')
        if body.format == 'gcode':
            if len(idx) == 1:
                with open(self.gcode_path(rid, idx[0]), 'rb') as f:
                    return f.read(), '%s-p%d.gcode' % (base, idx[0] + 1), 'text/plain; charset=utf-8'
            body = body.model_copy(update={'format': 'zip'})
        if body.format == 'svg':
            if len(idx) == 1:
                return (self.preview_svg(rid, idx[0], body.space).encode('utf-8'),
                        '%s-p%d.svg' % (base, idx[0] + 1), 'image/svg+xml')
            body = body.model_copy(update={'format': 'zip'})
        if body.format == 'zip':
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
                for i in idx:
                    z.write(self.gcode_path(rid, i), 'page-%d.gcode' % (i + 1))
                    z.writestr('page-%d.svg' % (i + 1), self.preview_svg(rid, i, body.space))
                z.writestr('render.json', json.dumps(r, ensure_ascii=False, indent=1))
            return buf.getvalue(), '%s.zip' % base, 'application/zip'
        if body.format == 'pdf':
            from ..export.pdf import pdf_bytes
            pages = []
            for i in idx:
                _r, p = self._page(rid, i)
                paths = decode_paths(self.paths_bin(rid, i, 'page'))
                pages.append((paths, p['width_mm'], p['height_mm']))
            return pdf_bytes(pages, base), '%s.pdf' % base, 'application/pdf'
        if body.format == 'png':
            if not self.ctx.features.get('png'):
                raise ApiError(501, 'feature_unavailable', 'PNG 导出需要 pillow', {'feature': 'png'})
            pages = []
            for i in idx:
                _r, p = self._page(rid, i)
                w, h = p['width_mm'], p['height_mm']
                px = w * h * (body.dpi / 25.4) ** 2
                if px > 40e6:
                    raise ApiError(400, 'too_large', 'PNG 太大（%.0f 万像素）：降低 dpi' % (px / 1e4))
                pages.append({'bin': os.path.join(self._dir(rid), 'page-%d.page.bin' % i),
                              'w': w, 'h': h, 'index': i,
                              'background': self._png_background(rid, i) if body.background else None})
            multi = len(pages) > 1
            dst = os.path.join(self.cfg.upload_dir, 'exp-%s.%s' % (secrets.token_hex(6), 'zip' if multi else 'png'))
            t = self.ctx.tasks.submit('export_render', {'format': 'png', 'dst': dst, 'dpi': body.dpi, 'pages': pages})
            if not t.done_ev.wait(120) or t.state != 'done':
                raise ApiError(500, 'export_failed', 'PNG 导出失败：%s' % ((t.error or {}).get('message') or '超时'))
            with open(dst, 'rb') as f:
                data = f.read()
            os.unlink(dst)
            return (data, '%s.zip' % base, 'application/zip') if multi else (data, '%s-p%d.png' % (base, idx[0] + 1), 'image/png')
        raise ApiError(400, 'bad_format', '不支持的格式')

    def _png_background(self, rid, index):
        """The source page's reference background (visible ones only) for the faint PNG layer.
        Backgrounds never reach the render child: paths / G-code / SVG / PDF cannot contain them."""
        from .backgrounds import page_background
        _r, p = self._page(rid, index)
        bg = page_background(self._request(rid).get('doc'), p.get('source_page', index))
        if not bg or not bg.get('visible', True) or not bg.get('file_id'):
            return None
        try:
            info = self.ctx.files.get(bg['file_id'])
        except ApiError:
            return None
        return {'path': self.ctx.files.blob_path(info), 'px_w': bg.get('px_w'), 'px_h': bg.get('px_h'),
                'transform': bg.get('transform') or {}, 'opacity': bg.get('opacity', 0.5)}

    # ------------------------------------------------------------ batch
    def submit_batch(self, project_id, body):
        """Table parsing and row selection happen in the batch child (P10)."""
        p = self.ctx.projects.get(project_id)
        info = self.ctx.files.get(body.data_file_id)
        if info['kind'] != 'table':
            raise ApiError(400, 'bad_table', '数据文件不是表格')
        rid, base = self._args(p['doc'], project_id, p['rev'], {}, body.overrides, None, None, p['name'])
        args = {'rid': rid, 'base': {k: v for k, v in base.items() if k not in ('rid', 'out_dir')},
                'table': {'path': self.ctx.files.blob_path(info), 'name': info['name'], 'sheet': body.sheet,
                          'mapping': body.mapping,
                          'rows': [body.preview_row] if body.preview_row is not None else body.rows},
                'out_root': self.root}
        ov = body.overrides
        preview = body.preview_row is not None
        loop = self.ctx.loop

        def on_done(res):
            if preview:
                r0 = res['rows'][0]
                return {'batch_id': None, 'jobs': [], 'rows': 1, 'render': self.get(r0['rid']),
                        'missing_glyphs': res.get('missing_glyphs')}
            row_vars = [(r['row'], r['variables']) for r in res['rows']]
            fut = asyncio.run_coroutine_threadsafe(self._batch_jobs(p, res, row_vars, body, ov), loop)
            out = fut.result(300)
            out['missing_glyphs'] = res.get('missing_glyphs')
            return out
        return self.ctx.tasks.submit('batch_render', args, on_done=on_done)

    async def _batch_jobs(self, p, res, row_vars, body, ov):
        from ..compose import substitute
        jobs = self.ctx.jobs
        prof = self.ctx.profiles.active()
        bid = 'b' + secrets.token_hex(4)
        overrides = ov.model_dump(exclude_none=True) if ov else {}
        ids = []
        seq = 1
        vars_by_row = dict(row_vars)
        for r in res['rows']:
            rr = self.get(r['rid'])
            name = substitute(body.name_pattern or '{{_row}}', vars_by_row.get(r['row'], {}))
            for pg in rr['pages']:
                gp = self.gcode_path(r['rid'], pg['index'])
                src = {'render_id': r['rid'], 'page': pg['index'], 'project_id': p['id'], 'rev': p['rev'],
                       'batch_row': r['row'], 'variables': vars_by_row.get(r['row'])}
                nm = '%s %s' % (p['name'], name) + (' 第%d页' % (pg['index'] + 1) if len(rr['pages']) > 1 else '')
                ids.append(await jobs._insert(None, src, nm, prof, overrides, bid, seq, src_path=gp))
                seq += 1
        return {'batch_id': bid, 'jobs': ids, 'rows': len(res['rows']), 'render': None}

    # ------------------------------------------------------------ cache
    def prune(self):
        """LRU prune of the render cache to PENPLOT_CACHE_MB (the element
        path cache gets a third of it on top)."""
        from ..compose import prune_cache_dir
        prune_cache_dir(self.cfg.el_cache_dir, self.cfg.cache_mb * 1024 * 1024 // 3)
        limit = self.cfg.cache_mb * 1024 * 1024
        entries = []
        total = 0
        try:
            for d in os.listdir(self.root):
                p = os.path.join(self.root, d)
                if not os.path.isdir(p):
                    continue
                size = sum(os.path.getsize(os.path.join(p, f)) for f in os.listdir(p))
                entries.append((os.path.getmtime(p), size, p))
                total += size
        except OSError:
            return
        entries.sort()
        active_rids = set()
        for r in self.ctx.db.all("SELECT source FROM jobs WHERE status='queued'"):
            try:
                active_rids.add(json.loads(r['source']).get('render_id'))
            except ValueError:
                pass
        for mt, size, p in entries:
            if total <= limit:
                break
            if os.path.basename(p) in active_rids:
                continue
            shutil.rmtree(p, ignore_errors=True)
            total -= size


__all__ = ['RenderService', 'jdump']
