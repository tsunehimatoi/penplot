# -*- coding: utf-8 -*-
"""SVG -> polylines in mm (y down) via svgelements (optional dep `vector`).

XML entity expansion is rejected before parsing (billion laughs).
<text> is handled by svg_text (svgelements keeps no usable text geometry).
"""
import math
import re
from bisect import bisect_left, bisect_right
from itertools import accumulate, pairwise

from ..geometry import Path, bbox_of

PX_MM = 25.4 / 96.0
SVG_LAYOUT_VERSION = 3
MAX_DASH_INTERVALS = 100_000
_HAS_TEXT = re.compile(rb'<(?:[\w-]+:)?(?:text|flowRoot)[\s>/]')


class SvgError(ValueError):
    pass


def _check_safe(path):
    with open(path, 'rb') as f:
        data = f.read().lower()
    if b'<!entity' in data or b'<!doctype' in data:
        raise SvgError('SVG 含有 DOCTYPE/XML 实体定义，已拒绝')


UNIT_MM = {'px': PX_MM, 'auto': PX_MM, 'mm': 1.0, 'cm': 10.0, 'in': 25.4, 'pt': 25.4 / 72.0, 'm': 1000.0}


TEXT_WARN = {'textpath': 'SVG 文字路径（textPath）不支持，已按普通文字排布',
             'vertical': 'SVG 竖排文字按近似方式排布（字头朝上、自上而下）',
             'flowroot': 'SVG 含 Inkscape 流动文字（flowRoot），不支持，已忽略；请在 Inkscape 中转换为普通文字',
             'too_many': 'SVG 文字过多，只绘制了前 20000 个字符',
             'outline': 'SVG 中的文字没有可用的轮廓（需在设计软件中“转为路径/创建轮廓”），%d 段文字未绘制'}


def load_svg(path, tol_mm=0.1, layers=None, stroke_filter=None, units='auto', text=None):
    """Returns (paths mm y-down, info{bbox_mm, width_mm, height_mm, paths, layers, units,
    text_runs, text_families}).

    units: 'auto' honours width/height + viewBox (CSS units; unit-less = px at 96 dpi).
    'mm'/'cm'/'in'/'pt'/'px' force the size of ONE user unit when the file has no
    physical size (common with CAD exports that mean millimetres).

    text: None = do not draw <text> (metadata only; bbox_mm then includes a
    font-independent estimate of the text). Otherwise a dict: mode
    'font'|'outline'|'skip', font_for(families)->stroke font or
    font_resolver_for(families)->FontResolver, size_scale,
    fonts_set (layout.FontsSet|None), rng, missing (set, filled), messages
    (list, filled), missing_glyph 'box'|'skip'."""
    try:
        import svgelements as se
    except ImportError:
        raise ImportError('svgelements not installed')
    _check_safe(path)
    svg = se.SVG.parse(path, reify=False, ppi=96.0)
    k = UNIT_MM.get(units or 'auto', PX_MM)
    tol_px = max(0.01, tol_mm / k)
    has_size = bool(svg.values.get('width')) and any(u in str(svg.values.get('width')) for u in
                                                     ('mm', 'cm', 'in', 'pt', 'pc'))
    if units not in (None, 'auto', 'px') and has_size:
        k = PX_MM          # the file states its physical size: that wins
    out = []
    layer_names = []
    viewport = _viewport_size(svg)
    diagonal = math.hypot(*viewport) / math.sqrt(2.0)
    dash_budget = MAX_DASH_INTERVALS
    for el in svg.elements():
        if isinstance(el, se.Group):
            gid = el.values.get('inkscape:label') or el.values.get('id')
            if gid and el.values.get('inkscape:groupmode') == 'layer' and gid not in layer_names:
                layer_names.append(gid)
            continue
        if not isinstance(el, se.Shape):
            continue
        if layers:
            lab = _layer_of(el)
            if lab not in layers:
                continue
        if stroke_filter:
            st = el.values.get('stroke') or ''
            if str(st).lower() != str(stroke_filter).lower():
                continue
        if el.values.get('visibility') == 'hidden' or el.values.get('display') == 'none':
            continue
        try:
            sp = se.Path(el)
        except Exception:
            continue
        pattern, offset = _dash_style(el.values, diagonal)
        if pattern:
            m = sp.transform
            scale = max(math.hypot(m.a, m.b, m.c, m.d), 1e-9)
            subpaths = [_flatten(sub, tol_px / scale) for sub in sp.as_subpaths()]
            lengths = [list(accumulate((math.dist(a, b) for a, b in pairwise(pts)), initial=0.0))
                       for pts in subpaths]
            from .svg_text import parse_length
            declared = parse_length(el.values.get('attributes', {}).get('pathLength'))
            if declared and declared > 0:
                ratio = sum(ds[-1] for ds in lengths) / declared
                if ratio > 0 and math.isfinite(ratio):
                    offset = (offset % sum(pattern)) * ratio
                    pattern = [d * ratio for d in pattern]
            period = sum(pattern)
            for pts, ds in zip(subpaths, lengths):
                if len(pts) < 2 or ds[-1] == 0:
                    continue
                periods = ds[-1] / period if period > 0 and math.isfinite(period) else math.inf
                if not math.isfinite(periods) or math.ceil(periods + 2) * len(pattern) > dash_budget:
                    raise SvgError('SVG 虚线过密，超出可绘制的路径数量')
                dash_budget -= math.ceil(periods + 2) * len(pattern)
                for dash in _dash_polylines(pts, ds, pattern, period, offset):
                    out.append(_polyline(((m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f)
                                          for x, y in dash), k))
        else:
            sp.reify()
            for sub in sp.as_subpaths():
                pts = _flatten(sub, tol_px)
                if len(pts) >= 2:
                    out.append(_polyline(pts, k))
    n_shapes = len(out)
    blocks, twarn = _text_blocks(path, svg, viewport, layers, stroke_filter)
    from . import svg_text as st
    mode = (text or {}).get('mode') or 'font'
    est = None
    if blocks and text is None:
        eb = st.estimate_bbox(blocks)
        if eb:
            est = [eb[0] * k, eb[1] * k, eb[2] * k, eb[3] * k]
    elif blocks and mode == 'font':
        msgs = text.get('messages')
        for b in blocks:
            for p in st.layout_block(b, text.get('font_for'), size_scale=float(text.get('size_scale') or 1.0),
                                     fonts_set=text.get('fonts_set'), rng=text.get('rng'),
                                     missing=text.get('missing'),
                                     missing_glyph=text.get('missing_glyph') or 'box',
                                     font_resolver_for=text.get('font_resolver_for')):
                c = p.coords
                for i in range(len(c)):
                    c[i] *= k
                out.append(p)
        if msgs is not None:
            flags = set(twarn) | set().union(*[b.flags for b in blocks])
            msgs.extend(TEXT_WARN[f] for f in ('textpath', 'vertical', 'flowroot', 'too_many') if f in flags)
    elif blocks and mode == 'outline' and text.get('messages') is not None:
        text['messages'].append(TEXT_WARN['outline'] % len(blocks))
    if text is not None and text.get('messages') is not None and 'flowroot' in twarn and mode != 'font':
        text['messages'].append(TEXT_WARN['flowroot'])
    bb = bbox_of(out)
    if est is not None:
        bb = (min(bb[0], est[0]), min(bb[1], est[1]), max(bb[2], est[2]), max(bb[3], est[3])) if bb else est
    info = {'bbox_mm': [round(v, 3) for v in bb] if bb else None,
            'width_mm': round(bb[2] - bb[0], 3) if bb else 0.0,
            'height_mm': round(bb[3] - bb[1], 3) if bb else 0.0,
            'paths': len(out), 'shape_paths': n_shapes, 'layers': layer_names, 'physical_size': has_size,
            'text_runs': st.text_runs(blocks, k), 'text_families': st.text_families(blocks)}
    return out, info


def _viewport_size(svg):
    vb = getattr(svg, 'viewbox', None)
    return tuple(float(getattr(vb, dim, None) or getattr(svg, dim, None) or 100.0) for dim in ('width', 'height'))


def _text_blocks(path, svg, viewport, layers, stroke_filter):
    """<text> elements -> svg_text.TextBlock list (svgelements px coordinates)."""
    from . import svg_text as st
    with open(path, 'rb') as f:
        if not _HAS_TEXT.search(f.read()):
            return [], []
    root = st.parse_transform(getattr(svg, 'viewbox_transform', None))
    try:
        return st.extract_text(path, root, viewport, layers=layers, stroke_filter=stroke_filter)
    except Exception:      # malformed XML svgelements tolerated: no text rather than no drawing
        return [], []


def _layer_of(el):
    # svgelements keeps no parent pointer; inkscape layer id is copied to values
    return el.values.get('inkscape:label') or el.values.get('id')


def _polyline(pts, k):
    points = iter(pts)
    x, y = next(points)
    p = Path()
    p.move_to(x * k, y * k)
    for x, y in points:
        p.line_to(x * k, y * k)
    return p


def _dash_style(values, diagonal):
    raw = str(values.get('stroke-dasharray') or '').strip()
    if raw in ('', 'none') or values.get('stroke') in (None, 'none'):
        return (), 0.0
    from .svg_text import parse_length
    font_size = parse_length(values.get('font-size')) or 16.0
    pattern = [parse_length(v, font_size, diagonal) for v in re.split(r'[\s,]+', raw)]
    if any(d is None or d < 0 or not math.isfinite(d) for d in pattern):
        return (), 0.0
    if len(pattern) % 2:
        pattern *= 2
    total = sum(pattern)
    if not total or not math.isfinite(total):
        return (), 0.0
    offset = parse_length(values.get('stroke-dashoffset'), font_size, diagonal) or 0.0
    return pattern, offset if math.isfinite(offset) else 0.0


def _dash_polylines(pts, distances, pattern, period, offset):
    """Cut a flattened subpath by distance in its own SVG user units."""
    end = distances[-1]
    origin = -(offset % period)
    boundaries = list(accumulate(pattern, initial=0.0))
    pending = None
    for cycle in range(math.ceil((end - origin) / period)):
        start = origin + cycle * period
        for a, b in zip(boundaries[::2], boundaries[1::2]):
            lo, hi = max(0.0, start + a), min(end, start + b)
            if hi <= lo:
                continue
            if pending is not None and lo <= pending[1]:
                pending = (pending[0], hi)
                continue
            if pending is not None:
                yield _dash_slice(pts, distances, *pending)
            pending = (lo, hi)
    if pending is not None:
        yield _dash_slice(pts, distances, *pending)


def _dash_slice(pts, distances, lo, hi):
    start = bisect_right(distances, lo) - 1
    end = bisect_right(distances, hi) - 1

    def at(i, d):
        x, y = pts[i]
        if d == distances[i]:
            return (x, y)
        nx, ny = pts[i + 1]
        t = (d - distances[i]) / (distances[i + 1] - distances[i])
        return (x + (nx - x) * t, y + (ny - y) * t)

    return [at(start, lo), *pts[start + 1:bisect_left(distances, hi)], at(end, hi)]


def _flatten(path, tol):
    import svgelements as se
    pts = []
    for seg in path:
        if isinstance(seg, se.Move):
            pts.append((seg.end.x, seg.end.y))
            continue
        if isinstance(seg, (se.Line, se.Close)):
            if seg.end is not None:
                pts.append((seg.end.x, seg.end.y))
            continue
        try:
            L = seg.length(error=1e-3)
        except Exception:
            L = 10.0
        n = max(2, min(2000, int(math.ceil(math.sqrt(max(L, 1e-9) / max(tol, 1e-6)) * 2))))
        for i in range(1, n + 1):
            q = seg.point(i / n)
            pts.append((q.x, q.y))
    return pts
