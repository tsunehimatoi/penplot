# -*- coding: utf-8 -*-
"""Rich text line-based layout engine for stationery (flow_text).

Lays out Rich Text IR blocks (Markdown / HTML / Word / LaTeX / Charts / Tables)
onto ruled pages (line_num lines per page) using the selected stroke font(s)
and handwriting jitter, returning per-page penplot Paths in mm (y-down).
"""
from __future__ import annotations

import hashlib
import json
import math
import random
import re
from dataclasses import dataclass
from typing import Any, Callable, Optional

from .doc_metrics import (
    Mulberry32Rng,
    compute_glyph_advance,
    hash_block_seed,
    heading_level_factor,
)
from .doc_schema import FlowDocumentV2, compute_list_counters, math_has_border
from .font_resolver import FontResolver, SCRIPT_SCALE, SUBSCRIPT_OFFSET
from .geometry import Affine2D, Path
from .layout import FontsSet, PageInfo, ParagraphFormat, _NO_LINE_START
from .layout_cache import BLOCK_LAYOUT_CACHE, BlockLayoutCache, GlyphPathCache
from .math_layout import render_handwritten_math
from .rich_renderers import render_chart_paths, render_svg_paths
from .text_spacing import SPACE_WIDTH_EM
from .rich_text import (
    Block, ChartBlock, CodeBlock, HeadingBlock, HrBlock, Inline, InlineMath,
    ListBlock, MathBlock, PageBreakBlock, ParagraphBlock, QuoteBlock, SvgBlock,
    TableBlock, TextRun, parse_rich, utf16_length,
)

_VAR_RE = re.compile(r'\{\{\s*([^{}\s]+)\s*\}\}')


@dataclass
class _V2TextRun(TextRun):
    scale: float = 1.0
    char_space_delta: float = 0.0
    font_id: Optional[str] = None


@dataclass
class _RichItem:
    """Single inline atom (a glyph or an inline math formula) on a line."""
    paths: list[Path]
    adv: float
    step: float
    is_space: bool = False
    underline: bool = False
    strike: bool = False
    source: Optional[tuple[int, int]] = None
    atomic: bool = False


def _source_length(run: Inline) -> int:
    if run.source_length is not None:
        return run.source_length
    return utf16_length(run.latex if isinstance(run, InlineMath) else run.text)


def _ends_with_break(runs: list[Inline]) -> bool:
    last = next((run for run in reversed(runs) if isinstance(run, InlineMath) or run.text), None)
    return isinstance(last, TextRun) and last.text.endswith('\n')


class RichTextDocument:
    def __init__(self, page: PageInfo, font, fonts_set: Optional[FontsSet] = None,
                 settings=None, rng: Optional[random.Random] = None,
                 text_size: float = 1.0, char_space: float = 0.0,
                 font_mix=None, font_roles=None, missing_glyph: str = 'box',
                 rich_style: Optional[dict[str, Any]] = None,
                 layout_boxes: Optional[list[dict[str, Any]]] = None,
                 editor_layout: Optional[dict] = None,
                 doc_seed: int = 0,
                 font_loader: Optional[Callable[[str], Any]] = None,
                 block_cache: Optional[BlockLayoutCache] = BLOCK_LAYOUT_CACHE):
        self.page = page
        self._editor_layout = editor_layout
        self._editor_block = 0
        self._editor_block_id: Optional[str] = None
        self._editor_line_index = 0
        self._editor_cursor = 0
        self._editor_line_start = None
        self.font = font
        self.fs = fonts_set or FontsSet()
        self.settings = settings
        self.rng = rng or random.Random()
        self._line_rng = random.Random(0)
        self._line_rng_state = self.rng.getstate()
        self._doc_seed = int(doc_seed or 0)
        self._font_loader = font_loader
        self._font_override_resolvers: dict[str, FontResolver] = {}
        self._block_cache = block_cache
        self.text_size = float(text_size or 1.0)
        self.char_space = float(char_space or 0.0)
        self.font_mix = font_mix
        self.font_roles = font_roles
        self._font_resolver = FontResolver(font, font_mix, font_roles)
        self.missing_glyph = missing_glyph or 'box'
        self.missing: set[str] = set()
        self._glyph_cache = GlyphPathCache()

        rs = rich_style or {}
        self.heading_scale = float(rs.get('heading_scale', 1.35) or 1.35)
        self.chart_lines = max(3, min(30, int(rs.get('chart_lines', 8) or 8)))
        self.math_scale = float(rs.get('math_scale', 1.0) or 1.0)
        self.table_header_repeat = bool(rs.get('table_header_repeat', True))
        self.table_hlines = bool(rs.get('table_hlines', False))
        self.code_box = bool(rs.get('code_box', True))

        # Page geometry in mm
        base_line_num = max(1, int(page.lineNum or 20))
        base_top = float(page.topGap)
        base_left = float(page.leftGap)
        base_body_w = max(1.0, float(page.pageWidth - page.leftGap - page.rightGap))
        base_body_h = max(1.0, float(page.pageHeight - page.topGap - page.bottomGap))
        base_line_h = base_body_h / base_line_num

        if layout_boxes:
            self._boxes: list[dict[str, Any]] = []
            for box in layout_boxes:
                if isinstance(box, dict):
                    gx, gy = box['x_mm'], box['y_mm']
                    gw, gh = box['w_mm'], box['h_mm']
                    gln = box.get('line_num')
                else:
                    gx, gy = box.x_mm, box.y_mm
                    gw, gh = box.w_mm, box.h_mm
                    gln = getattr(box, 'line_num', None)
                bw = max(1.0, float(gw))
                bh = max(1.0, float(gh))
                bln = max(1, int(gln)) if gln is not None else max(1, math.floor(base_line_num * bh / max(10, base_body_h) + 0.5))
                self._boxes.append({
                    'left_mm': float(gx),
                    'top_mm': float(gy),
                    'body_w': bw,
                    'body_h': bh,
                    'line_num': bln,
                    'line_h': bh / bln,
                })
        else:
            self._boxes = [{
                'left_mm': base_left,
                'top_mm': base_top,
                'body_w': base_body_w,
                'body_h': base_body_h,
                'line_num': base_line_num,
                'line_h': base_line_h,
            }]

        self._box_idx = 0
        self._line_idx = 0
        self._sync_box_attrs()

    # ------------------------------------------------------------------ font & glyph helpers

    def _rand(self, pair):
        lo, hi = pair[0], pair[1]
        return lo if lo == hi else lo + self.rng.random() * (hi - lo)

    def _resolver_for(self, font_override_id: Optional[str]) -> FontResolver:
        if not font_override_id or self._font_loader is None:
            return self._font_resolver
        cached = self._font_override_resolvers.get(font_override_id)
        if cached is not None:
            return cached
        try:
            ov_font = self._font_loader(font_override_id)
        except Exception:
            return self._font_resolver
        resolver = FontResolver(ov_font, None, self.font_roles)
        self._font_override_resolvers[font_override_id] = resolver
        return resolver

    def _glyph_paths(self, ch: str, line_h_mm: float, scale_mult: float = 1.0,
                     italic: bool = False,
                     apply_jitter: bool = True,
                     font_override_id: Optional[str] = None) -> tuple[list[Path], float]:
        """Build glyph Path(s) in local coords (y=0 at top of line_h_mm, baseline at 0.75*line_h_mm)."""
        fs = self.fs
        baseline = line_h_mm * 0.75 * fs.baseLine
        eff_size = self.text_size * scale_mult
        space_width = SPACE_WIDTH_EM.get(ch)
        if space_width is not None:
            return [], line_h_mm * eff_size * space_width
        resolver = self._resolver_for(font_override_id)
        font, g, synthetic_subscript = resolver.pick_glyph(ch, self.rng)
        if g is not None and g.ops:
            if synthetic_subscript:
                eff_size *= SCRIPT_SCALE
                baseline += line_h_mm * SUBSCRIPT_OFFSET
            j_size = self._rand(fs.randomFontSize) if apply_jitter else 1.0
            j_xs = self._rand(fs.randomXScale) if apply_jitter else 1.0
            j_ys = self._rand(fs.randomYScale) if apply_jitter else 1.0
            j_rot = self._rand(fs.randomRotate) if apply_jitter else 0.0
            j_y = (self.rng.uniform(-fs.randomY, fs.randomY) * line_h_mm) if (apply_jitter and fs.randomY) else 0.0

            # Sampling and font selection always happen before lookup, so cache
            # hits cannot change handwriting randomness or subsequent wrapping.
            # Skip random variants: their near-unique keys only churn the cache.
            cache_key = None
            if not apply_jitter or (not fs.randomY and all(pair[0] == pair[1] for pair in
                    (fs.randomFontSize, fs.randomXScale, fs.randomYScale, fs.randomRotate))):
                cache_key = (id(font), ch, font.size, line_h_mm, eff_size, baseline,
                             j_size, j_xs, j_ys, j_rot, italic, apply_jitter,
                             fs.is_special_char(ch), fs.widthAdd, fs.simple)
                cached = self._glyph_cache.get(cache_key)
                if cached is not None:
                    path, advance = cached
                    return [path], advance

            sc = (line_h_mm / font.size) * j_size * eff_size
            p = Path(g.coords, g.ops)
            aff = Affine2D()
            aff.pre_scale(sc * j_xs, sc * j_ys)
            p.transform(aff)
            if j_rot:
                p.transform(Affine2D().rotate_deg_around(j_rot, 0.0, 0.0))
            bb = p.bbox()
            if bb is None:
                return [], 0.0
            raw_adv = getattr(g, 'advance', None)
            is_spec = fs.is_special_char(ch)
            shift, _ = compute_glyph_advance(
                ch, bb[0], bb[2], raw_adv, font.size, line_h_mm, eff_size,
                is_special=is_spec, width_add=fs.widthAdd, apply_jitter=apply_jitter,
                synthetic_subscript=synthetic_subscript,
            )
            p.transform(Affine2D().translate(shift, baseline + j_y))
            italic_max_x = None
            if italic:
                # Shear around baseline: x' = x - 0.22 * (y - baseline)
                c = p.coords
                for idx in range(0, len(c), 2):
                    c[idx] = c[idx] - 0.22 * (c[idx + 1] - baseline)
                pbb = p.bbox()
                italic_max_x = pbb[2] if pbb is not None else None
            if fs.simple > 0 and apply_jitter:
                p.rdp_simplify(fs.simple * 25.4 / 96.0)
                if italic:
                    pbb = p.bbox()
                    italic_max_x = pbb[2] if pbb is not None else italic_max_x
            _, adv = compute_glyph_advance(
                ch, bb[0], bb[2], raw_adv, font.size, line_h_mm, eff_size,
                is_special=is_spec, width_add=fs.widthAdd, apply_jitter=apply_jitter,
                synthetic_subscript=synthetic_subscript, italic_max_x=italic_max_x,
            )
            if cache_key is not None:
                self._glyph_cache.put(cache_key, p, adv)
            return [p], adv

        if g is not None and getattr(g, 'advance', None):
            return [], g.advance * (line_h_mm / font.size) * eff_size
        adv = line_h_mm * eff_size * 0.3
        self.missing.add(ch)
        if self.missing_glyph == 'skip':
            return [], adv
        box = Path()
        box.rect(0.0, baseline - line_h_mm * eff_size * 0.7, adv, line_h_mm * eff_size * 0.75)
        return [box], adv

    def draw_text_string(self, text: str, x_mm: float, baseline_y_mm: float,
                         font_h_mm: float, align: str = 'L') -> float:
        """Draw a plain string at (x_mm, baseline_y_mm) using the selected font. Returns width_mm."""
        # Used by charts! Note: _glyph_paths places baseline at 0.75 * line_h_mm
        virt_lh = font_h_mm / max(0.2, self.text_size)
        items: list[tuple[list[Path], float]] = []
        total_w = 0.0
        for ch in text:
            ps, adv = self._glyph_paths(ch, virt_lh, scale_mult=1.0, apply_jitter=False)
            items.append((ps, adv))
            total_w += adv + self.char_space
        if items:
            total_w -= self.char_space
        if align == 'C':
            cur_x = x_mm - total_w * 0.5
        elif align == 'R':
            cur_x = x_mm - total_w
        else:
            cur_x = x_mm
        dy = baseline_y_mm - virt_lh * 0.75 * self.fs.baseLine
        for ps, adv in items:
            for p in ps:
                p.transform(Affine2D().translate(cur_x, dy))
                self._cur_page.append(p)
            cur_x += adv + self.char_space
        return total_w

    def _math_glyph(self, ch: str, em_mm: float) -> tuple[list[Path], float]:
        """Glyph callback for math_layout: returns (paths with baseline y=0, advance_mm)."""
        virt_lh = em_mm / max(0.2, self.text_size)
        ps, adv = self._glyph_paths(ch, virt_lh, scale_mult=1.0, apply_jitter=True)
        base_y = virt_lh * 0.75 * self.fs.baseLine
        for p in ps:
            p.transform(Affine2D().translate(0.0, -base_y))
        return ps, adv

    # ------------------------------------------------------------------ pagination state

    def _sync_box_attrs(self):
        box = self._boxes[self._box_idx]
        self.left_mm = box['left_mm']
        self.top_mm = box['top_mm']
        self.body_w = box['body_w']
        self.body_h = box['body_h']
        self.line_num = box['line_num']
        self.line_h = box['line_h']

    def _reset_pages(self):
        self._pages: list[list[Path]] = [[]]
        self._cur_page = self._pages[0]
        self._box_idx = 0
        self._line_idx = 0
        self._used_pages = 1
        self._line_rng.setstate(self._line_rng_state)
        self._sync_box_attrs()

    def _new_page(self):
        self._pages.append([])
        self._cur_page = self._pages[-1]
        self._box_idx = 0
        self._line_idx = 0
        self._sync_box_attrs()

    def _next_box(self):
        if self._box_idx + 1 < len(self._boxes):
            self._box_idx += 1
            self._line_idx = 0
            self._sync_box_attrs()
        else:
            self._new_page()

    def _ensure_lines(self, needed: int):
        if self._line_idx > 0 and self._line_idx + needed > self.line_num:
            self._next_box()

    def _advance_lines(self, count: int = 1):
        self._used_pages = len(self._pages)
        self._line_idx += count
        if self._line_idx >= self.line_num:
            self._next_box()

    def _line_y(self, line_idx: Optional[int] = None) -> float:
        idx = self._line_idx if line_idx is None else line_idx
        return self.top_mm + idx * self.line_h

    def _box_frame(self, fmt: ParagraphFormat, indent_left: float = 0.0) -> tuple[float, float]:
        base_left = self.left_mm + fmt.left + indent_left
        avail = max(min(10.0, self.body_w), self.body_w - fmt.left - indent_left - fmt.right)
        return base_left, avail

    # ------------------------------------------------------------------ inline layout & wrapping

    def _build_math_item(self, formula: InlineMath, line_h: float, scale_mult: float) -> _RichItem:
        em = line_h * self.text_size * scale_mult * self.math_scale * 0.9
        mpaths, mw, mh, mb = render_handwritten_math(formula.latex, em, self._math_glyph, display=False)
        # Keep tall inline fractions inside their ruled row. Prefer the
        # surrounding baseline when both the numerator and denominator fit.
        text_base = line_h * 0.75 * self.fs.baseLine
        pad = min(0.7, 0.12 * line_h) if formula.border and mpaths else 0.0
        clearance = line_h * 0.04 + pad
        available_height = line_h - 2 * clearance
        scale = min(1.0, available_height / mh) if mh > 0 else 1.0
        mw *= scale
        mh *= scale
        y_off = max(clearance, min(text_base - mb * scale, line_h - clearance - mh))
        transform = Affine2D().translate(pad, y_off).scale(scale, scale)
        for mp in mpaths:
            mp.transform(transform)
        if pad:
            border = Path()
            border.rect(0.0, y_off - pad, mw + 2 * pad, mh + 2 * pad)
            mpaths.append(border)
            mw += 2 * pad
        gap_mm = self.char_space + self.page.space
        return _RichItem(mpaths, mw, mw + gap_mm)

    def _fit_inline_math(self, item: _RichItem, width: float) -> _RichItem:
        if item.adv > width:
            scale = width / item.adv
            baseline = self.line_h * 0.75 * self.fs.baseLine
            transform = Affine2D().translate(0.0, baseline * (1 - scale)).scale(scale, scale)
            for path in item.paths:
                path.transform(transform)
            item.step += width - item.adv
            item.adv = width
        return item

    def _build_char_item(self, ch: str, run: TextRun, line_h: float, scale_mult: float) -> _RichItem:
        if SPACE_WIDTH_EM.get(ch) == 0:
            return _RichItem([], 0.0, 0.0, is_space=True)
        # Bold remains an editor/IR style; a pen writes each glyph only once.
        run_scale = float(getattr(run, 'scale', 1.0) or 1.0)
        run_char_space = float(getattr(run, 'char_space_delta', 0.0) or 0.0)
        run_font_id = getattr(run, 'font_id', None)
        sc = scale_mult * run_scale * (SCRIPT_SCALE if (run.sup or run.sub) else 1.0)
        y_shift = (-line_h * 0.22) if run.sup else ((line_h * SUBSCRIPT_OFFSET) if run.sub else 0.0)
        ps, adv = self._glyph_paths(ch, line_h, scale_mult=sc, italic=run.italic, font_override_id=run_font_id)
        if y_shift:
            for p in ps:
                p.transform(Affine2D().translate(0.0, y_shift))
        p_gap = self.page.space * self._rand(self.fs.randomSpace)
        step = adv + self.char_space + run_char_space + p_gap
        return _RichItem(
            ps, adv, step, is_space=ch in SPACE_WIDTH_EM,
            underline=run.underline, strike=run.strike,
        )

    def _runs_to_wrapped_lines(self, runs: list[Inline], first_w: float, rest_w: float,
                               scale_mult: float = 1.0, source_start: Optional[int] = None) -> list[list[_RichItem]]:
        """Wrap inline runs (TextRun + InlineMath) into lines of _RichItem."""
        lines: list[list[_RichItem]] = []
        cur: list[_RichItem] = []
        cur_w = 0.0
        avail = first_w
        cursor = source_start

        def position(item, length, atomic=False):
            nonlocal cursor
            if cursor is not None:
                item.source = (cursor, cursor + length)
                item.atomic = atomic
                cursor += length

        def push_line():
            nonlocal cur, cur_w, avail
            if not cur and cursor is not None:
                cur.append(_RichItem([], 0, 0, source=(cursor, cursor)))
            lines.append(cur)
            cur = []
            cur_w = 0.0
            avail = rest_w

        for run in runs:
            if isinstance(run, InlineMath):
                item = self._build_math_item(run, self.line_h, scale_mult)
                if cur and cur_w + item.adv > avail:
                    push_line()
                self._fit_inline_math(item, avail)
                position(item, _source_length(run), True)
                cur.append(item)
                cur_w += item.step
                continue

            for index, ch in enumerate(run.text):
                if ch == '\r':
                    continue
                if ch == '\n':
                    push_line()
                    if cursor is not None:
                        cursor += 1
                    continue
                item = self._build_char_item(ch, run, self.line_h, scale_mult)
                if cur and cur_w + item.adv > avail and ch not in _NO_LINE_START:
                    push_line()
                if cursor is not None:
                    length = 2 if ord(ch) > 0xffff else 1
                    if index == 0 and run.source_length is not None:
                        length += run.source_length - utf16_length(run.text)
                    position(item, length)
                cur.append(item)
                cur_w += item.step

        if cur or not lines or _ends_with_break(runs):
            if not cur and cursor is not None:
                cur.append(_RichItem([], 0, 0, source=(cursor, cursor)))
            lines.append(cur)
        return lines

    def _layout_runs(self, runs: list[Inline], scale_mult: float,
                     prepare_line, emit_line):
        """Stream inline runs line-by-line so each line wraps to the current box width and line_h."""
        run_idx = 0
        char_idx = 0
        line_idx = 0
        emitted_any = False
        pending: Optional[tuple[Any, _RichItem, float]] = None
        line_start = self._editor_cursor

        def emit(items):
            self._editor_line_start = line_start
            try:
                emit_line(line_idx, items)
            finally:
                self._editor_line_start = None

        def position(item, length, atomic=False):
            if self._editor_layout is not None:
                start = self._editor_cursor
                self._editor_cursor += length
                item.source = (start, self._editor_cursor)
                item.atomic = atomic

        def advance_cursor():
            nonlocal run_idx, char_idx
            while run_idx < len(runs):
                r = runs[run_idx]
                if isinstance(r, InlineMath):
                    return
                if char_idx < len(r.text):
                    if r.text[char_idx] == '\r':
                        char_idx += 1
                        continue
                    return
                run_idx += 1
                char_idx = 0

        advance_cursor()
        while run_idx < len(runs) or pending is not None:
            avail, cur_lh = prepare_line(line_idx)
            cur: list[_RichItem] = []
            cur_w = 0.0

            if pending is not None:
                spec, item, built_lh = pending
                pending = None
                source, atomic = item.source, item.atomic
                if built_lh != cur_lh:
                    if spec[0] == 'math':
                        item = self._build_math_item(spec[1], cur_lh, scale_mult)
                    else:
                        item = self._build_char_item(spec[1], spec[2], cur_lh, scale_mult)
                    item.source, item.atomic = source, atomic
                if spec[0] == 'math':
                    self._fit_inline_math(item, avail)
                if item.source is not None:
                    line_start = item.source[0]
                cur.append(item)
                cur_w += item.step

            line_closed = False
            while run_idx < len(runs) and not line_closed:
                run = runs[run_idx]
                if isinstance(run, InlineMath):
                    item = self._build_math_item(run, cur_lh, scale_mult)
                    if self._editor_layout is not None:
                        position(item, _source_length(run), True)
                    run_idx += 1
                    char_idx = 0
                    advance_cursor()
                    if cur and cur_w + item.adv > avail:
                        emit(cur)
                        line_idx += 1
                        emitted_any = True
                        pending = (('math', run), item, cur_lh)
                        line_closed = True
                        break
                    self._fit_inline_math(item, avail)
                    cur.append(item)
                    cur_w += item.step
                    continue

                text = run.text
                while char_idx < len(text):
                    ch = text[char_idx]
                    char_idx += 1
                    if ch == '\r':
                        continue
                    if ch == '\n':
                        advance_cursor()
                        emit(cur)
                        if self._editor_layout is not None:
                            self._editor_cursor += 1
                            line_start = self._editor_cursor
                        line_idx += 1
                        emitted_any = True
                        line_closed = True
                        break
                    item = self._build_char_item(ch, run, cur_lh, scale_mult)
                    if self._editor_layout is not None:
                        length = 2 if ord(ch) > 0xffff else 1
                        if run.source_length is not None and char_idx == 1:
                            length += run.source_length - utf16_length(run.text)
                        position(item, length)
                    if cur and cur_w + item.adv > avail and ch not in _NO_LINE_START:
                        advance_cursor()
                        emit(cur)
                        line_idx += 1
                        emitted_any = True
                        pending = (('char', ch, run), item, cur_lh)
                        line_closed = True
                        break
                    cur.append(item)
                    cur_w += item.step
                if not line_closed:
                    advance_cursor()

            if not line_closed:
                if cur or not emitted_any:
                    emit(cur)
                    line_idx += 1
                    emitted_any = True

        if not emitted_any or _ends_with_break(runs):
            prepare_line(line_idx)
            emit([])

    def _emit_line(self, items: list[_RichItem], x_start: float, avail_w: float,
                   y_top: float, align: str, scale_mult: float = 1.0,
                   slot_h: Optional[float] = None):
        content_w = sum(it.step for it in items)
        if align == 'R':
            off = max(0.0, avail_w - content_w)
        elif align == 'C':
            off = max(0.0, (avail_w - content_w) * 0.5)
        else:
            off = 0.0
        if self.fs.randomFirstPos:
            off += self._line_rng.random() * self.fs.randomFirstPos

        extra = 0.0
        if align == 'D' and len(items) > 1:
            non_zero = sum(1 for it in items if not it.is_space and it.adv > 0)
            if non_zero > 1:
                extra = max(0.0, (avail_w - content_w) / (non_zero - 1))

        eff_slot_h = self.line_h if slot_h is None else float(slot_h)
        baseline_y = y_top + self.line_h * 0.75 * self.fs.baseLine
        rel = 0.0
        geometry = self._editor_layout is not None and self._editor_line_start is not None
        page = len(self._pages) - 1
        end = self._editor_line_start
        for it in items:
            x = x_start + off + rel
            for p in it.paths:
                e = p.clone()
                e.transform(Affine2D().translate(x, y_top))
                self._cur_page.append(e)
            if it.underline and it.adv > 0:
                u = Path()
                uy = baseline_y + self.line_h * self.text_size * scale_mult * 0.14
                u.move_to(x, uy)
                u.line_to(x + it.step, uy)
                self._cur_page.append(u)
            if it.strike and it.adv > 0:
                s = Path()
                sy = baseline_y - self.line_h * self.text_size * scale_mult * 0.28
                s.move_to(x, sy)
                s.line_to(x + it.step, sy)
                self._cur_page.append(s)
            step = it.step + extra
            if geometry and it.source is not None:
                start, end = it.source
                box_entry = dict(blockIdx=self._editor_block, charIdx=start,
                    endCharIdx=end, atomic=it.atomic, page=page, boxIdx=self._box_idx,
                    x=x, y=y_top, w=step, h=eff_slot_h)
                if self._editor_block_id is not None:
                    box_entry['blockId'] = self._editor_block_id
                self._editor_layout['charBoxes'].append(box_entry)
            rel += step
        if geometry:
            line_entry = dict(blockIdx=self._editor_block, page=page,
                boxIdx=self._box_idx, x=x_start + off, y=y_top, h=eff_slot_h, endX=x_start + off + rel,
                startCharIdx=self._editor_line_start, endCharIdx=end,
                lineIndex=self._editor_line_index, baselineY=baseline_y)
            if self._editor_block_id is not None:
                line_entry['blockId'] = self._editor_block_id
            self._editor_layout['lineAnchors'].append(line_entry)
            self._editor_line_index += 1

    # ------------------------------------------------------------------ block layout

    def _layout_blocks(self, blocks: list[Block], fmt: ParagraphFormat,
                       default_align: str, indent_left: float = 0.0,
                       quote_depth: int = 0):
        for block_index, blk in enumerate(blocks):
            if quote_depth == 0 and indent_left == 0:
                self._editor_block = block_index
                self._editor_cursor = 0
            if isinstance(blk, PageBreakBlock):
                if self._line_idx > 0 or self._box_idx > 0 or len(self._cur_page) > 0:
                    self._new_page()
                continue

            if isinstance(blk, HrBlock):
                self._ensure_lines(1)
                self._advance_lines(1)
                continue

            if isinstance(blk, HeadingBlock):
                # H1..H6 scale relative to heading_scale
                lvl_factor = max(1.0, self.heading_scale - (blk.level - 1) * 0.12)
                align = blk.align or default_align

                def _prepare_heading(_li, _lf=lvl_factor):
                    lines_per_row = 2 if (_lf >= 1.3 and self.line_num >= 2) else 1
                    self._ensure_lines(lines_per_row)
                    _, avail_base = self._box_frame(fmt, indent_left)
                    return avail_base, self.line_h

                def _emit_heading(_li, wl, _lf=lvl_factor, _al=align):
                    lines_per_row = 2 if (_lf >= 1.3 and self.line_num >= 2) else 1
                    base_left, avail_base = self._box_frame(fmt, indent_left)
                    y_top = self._line_y()
                    # Vertically center inside the allocated lines
                    y_draw = y_top + (lines_per_row - 1) * self.line_h * 0.5
                    self._emit_line(wl, base_left, avail_base, y_draw, _al, scale_mult=_lf)
                    if quote_depth:
                        self._draw_quote_bars(quote_depth, y_top, lines_per_row)
                    self._advance_lines(lines_per_row)

                self._layout_runs(blk.runs, lvl_factor, _prepare_heading, _emit_heading)
                continue

            if isinstance(blk, ParagraphBlock):
                align = blk.align or default_align
                if align in ('C', 'R'):
                    spe1 = 0.0
                    spe2 = 0.0
                else:
                    spe1 = fmt.spe_value if fmt.spe_type == 1 else 0.0
                    spe2 = fmt.spe_value if fmt.spe_type == 2 else 0.0

                def _para_geom(li, _s1=spe1, _s2=spe2):
                    base_left, avail_base = self._box_frame(fmt, indent_left)
                    ind = _s1 if li == 0 else _s2
                    w_line = max(min(8.0, avail_base), avail_base - ind)
                    return base_left, ind, w_line

                def _prepare_para(li):
                    self._ensure_lines(1)
                    _, _, w_line = _para_geom(li)
                    return w_line, self.line_h

                def _emit_para(li, wl, _al=align):
                    base_left, ind, w_line = _para_geom(li)
                    y_top = self._line_y()
                    self._emit_line(wl, base_left + ind, w_line, y_top, _al)
                    if quote_depth:
                        self._draw_quote_bars(quote_depth, y_top, 1)
                    self._advance_lines(1)

                self._layout_runs(blk.runs, 1.0, _prepare_para, _emit_para)
                continue

            if isinstance(blk, QuoteBlock):
                q_indent = 5.0
                self._layout_blocks(blk.blocks, fmt, default_align,
                                    indent_left=indent_left + q_indent,
                                    quote_depth=quote_depth + 1)
                continue

            if isinstance(blk, ListBlock):
                marker_w = 5.5
                for idx, item in enumerate(blk.items):
                    num = blk.start + idx
                    prefix = f'{num}.' if blk.ordered else '•'

                    def _prepare_li(_li):
                        self._ensure_lines(1)
                        _, avail_base = self._box_frame(fmt, indent_left)
                        w_line = max(min(8.0, avail_base), avail_base - marker_w)
                        return w_line, self.line_h

                    def _emit_li(li, wl, _prefix=prefix, _ordered=blk.ordered):
                        base_left, avail_base = self._box_frame(fmt, indent_left)
                        w_line = max(min(8.0, avail_base), avail_base - marker_w)
                        y_top = self._line_y()
                        if li == 0:
                            if _ordered:
                                self.draw_text_string(_prefix, base_left + 0.5,
                                                      y_top + self.line_h * 0.75 * self.fs.baseLine,
                                                      self.line_h * self.text_size * 0.9, 'L')
                            else:
                                # Draw small crisp bullet circle
                                bx = base_left + 2.2
                                by = y_top + self.line_h * 0.52
                                br = max(0.5, min(1.0, self.line_h * 0.11))
                                bp = Path()
                                for k in range(9):
                                    a = k * math.tau / 8
                                    px, py = bx + br * math.cos(a), by + br * math.sin(a)
                                    bp.move_to(px, py) if k == 0 else bp.line_to(px, py)
                                self._cur_page.append(bp)
                        self._emit_line(wl, base_left + marker_w, w_line, y_top, 'L')
                        if quote_depth:
                            self._draw_quote_bars(quote_depth, y_top, 1)
                        self._advance_lines(1)

                    self._layout_runs(item.runs, 1.0, _prepare_li, _emit_li)
                    if item.children:
                        self._layout_blocks(item.children, fmt, default_align,
                                            indent_left=indent_left + marker_w,
                                            quote_depth=quote_depth)
                continue

            if isinstance(blk, CodeBlock):
                pad = 2.0
                code_lines = blk.code.split('\n')
                box_start_line: Optional[int] = None
                box_left = 0.0
                box_w = 0.0

                def _flush_code_box():
                    nonlocal box_start_line
                    if self.code_box and box_start_line is not None and self._line_idx > box_start_line:
                        self._draw_box(box_left, self._line_y(box_start_line), box_w,
                                       (self._line_idx - box_start_line) * self.line_h)
                    box_start_line = None

                for cl in code_lines:
                    def _prepare_code(_li):
                        nonlocal box_start_line, box_left, box_w
                        if self._line_idx >= self.line_num:
                            _flush_code_box()
                            self._next_box()
                        base_left, avail_base = self._box_frame(fmt, indent_left)
                        if box_start_line is None:
                            box_start_line = self._line_idx
                            box_left = base_left
                            box_w = avail_base
                        cw = max(min(8.0, avail_base), avail_base - pad * 2)
                        return cw, self.line_h

                    def _emit_code(_li, wl):
                        base_left, avail_base = self._box_frame(fmt, indent_left)
                        cw = max(min(8.0, avail_base), avail_base - pad * 2)
                        y_top = self._line_y()
                        self._emit_line(wl, base_left + pad, cw, y_top, 'L', scale_mult=0.88)
                        self._line_idx += 1
                        if self._line_idx >= self.line_num:
                            _flush_code_box()
                            self._next_box()

                    self._layout_runs([TextRun(cl or ' ', code=True)], 0.88, _prepare_code, _emit_code)

                _flush_code_box()
                if self._line_idx >= self.line_num:
                    self._next_box()
                continue

            if isinstance(blk, MathBlock):
                def _measure_math():
                    base_left, avail_base = self._box_frame(fmt, indent_left)
                    em = self.line_h * self.text_size * 0.98 * self.math_scale
                    mpaths, mw, mh, _mb = render_handwritten_math(blk.latex, em, self._math_glyph, display=True)
                    pad = min(0.7, 0.12 * self.line_h, 0.12 * avail_base) if blk.border else 0.0
                    clearance = self.line_h * 0.04 + pad
                    inner_width = avail_base - 2 * pad
                    inner_height = self.line_num * self.line_h - 2 * clearance
                    s = min(1.0, inner_width / mw if mw > 0 else 1.0,
                            inner_height / mh if mh > 0 else 1.0)
                    if s < 1.0:
                        for mp in mpaths:
                            mp.transform(Affine2D().scale(s, s))
                        mw *= s
                        mh *= s
                    needed = max(1, int(math.ceil((mh + 2 * clearance) / self.line_h)))
                    needed = min(needed, self.line_num)
                    return base_left, avail_base, mpaths, mw, mh, needed, pad

                base_left, avail_base, mpaths, mw, mh, needed, pad = _measure_math()
                if self._line_idx > 0 and self._line_idx + needed > self.line_num:
                    self._next_box()
                    base_left, avail_base, mpaths, mw, mh, needed, pad = _measure_math()
                y_top = self._line_y()
                x_off = base_left + (pad if indent_left else max(0.0, (avail_base - mw) * 0.5))
                y_off = y_top + max(0.0, (needed * self.line_h - mh) * 0.5)
                for mp in mpaths:
                    mp.transform(Affine2D().translate(x_off, y_off))
                    self._cur_page.append(mp)
                if pad and mpaths:
                    frame = Path()
                    frame.rect(x_off - pad, y_off - pad, mw + 2 * pad, mh + 2 * pad)
                    self._cur_page.append(frame)
                if self._editor_layout is not None:
                    page = len(self._pages) - 1
                    h = needed * self.line_h
                    x = x_off - pad
                    w = mw + 2 * pad
                    start = self._editor_cursor
                    self._editor_cursor += 1
                    self._editor_layout['charBoxes'].append(dict(blockIdx=self._editor_block, charIdx=start,
                        endCharIdx=start + 1, atomic=True, page=page, boxIdx=self._box_idx, x=x, y=y_top, w=w, h=h))
                    self._editor_layout['lineAnchors'].append(dict(blockIdx=self._editor_block, page=page,
                        boxIdx=self._box_idx, x=x, y=y_top, h=h, endX=x+w, startCharIdx=start, endCharIdx=start + 1))
                self._advance_lines(needed)
                continue

            if isinstance(blk, ChartBlock):
                needed = min(self.line_num, max(3, int(blk.spec.get('lines') or self.chart_lines)))
                self._ensure_lines(needed)
                needed = min(self.line_num, max(3, int(blk.spec.get('lines') or self.chart_lines)))
                base_left, avail_base = self._box_frame(fmt, indent_left)
                y_top = self._line_y()
                ch_h = needed * self.line_h - 1.5
                def _chart_text(t: str, tx: float, ty: float, th: float, al: str,
                                _bl=base_left, _yt=y_top) -> float:
                    return self.draw_text_string(t, _bl + tx, _yt + ty, th, al)
                cpaths = render_chart_paths(blk.spec, avail_base, ch_h,
                                            self.line_h * self.text_size, _chart_text)
                for cp in cpaths:
                    cp.transform(Affine2D().translate(base_left, y_top))
                    self._cur_page.append(cp)
                self._advance_lines(needed)
                continue

            if isinstance(blk, SvgBlock):
                def _measure_svg():
                    base_left, avail_base = self._box_frame(fmt, indent_left)
                    max_lines = min(self.line_num, self.chart_lines)
                    spaths, sw, sh = render_svg_paths(
                        blk.svg, avail_base, max_lines * self.line_h,
                        font_for=lambda _fams: self.font,
                        fonts_set=self.fs, rng=self.rng, missing=self.missing,
                        missing_glyph=self.missing_glyph,
                    )
                    needed = max(1, min(self.line_num, int(math.ceil(sh / self.line_h))))
                    return base_left, avail_base, spaths, sw, sh, needed

                base_left, avail_base, spaths, sw, sh, needed = _measure_svg()
                if self._line_idx > 0 and self._line_idx + needed > self.line_num:
                    self._next_box()
                    base_left, avail_base, spaths, sw, sh, needed = _measure_svg()
                y_top = self._line_y()
                x_off = base_left + max(0.0, (avail_base - sw) * 0.5)
                y_off = y_top + max(0.0, (needed * self.line_h - sh) * 0.5)
                for sp in spaths:
                    sp.transform(Affine2D().translate(x_off, y_off))
                    self._cur_page.append(sp)
                self._advance_lines(needed)
                continue

            if isinstance(blk, TableBlock):
                self._layout_table(blk, fmt, indent_left)
                continue

    def _draw_quote_bars(self, depth: int, y_top: float, lines: int):
        for d in range(depth):
            bx = self.left_mm + d * 5.0 + 1.5
            p = Path()
            p.move_to(bx, y_top + 0.4)
            p.line_to(bx, y_top + lines * self.line_h - 0.4)
            self._cur_page.append(p)

    def _draw_box(self, x: float, y: float, w: float, h: float):
        p = Path()
        p.rect(x, y + 0.3, w, max(0.5, h - 0.6))
        self._cur_page.append(p)

    def _layout_table(self, tbl: TableBlock, fmt: ParagraphFormat, indent_left: float = 0.0):
        ncols = max(len(tbl.headers), max((len(r) for r in tbl.rows), default=0))
        if ncols <= 0:
            return
        pad_x = 1.5
        grid = tbl.border == 'grid' or (tbl.border not in ('none', 'vertical') and self.table_hlines)
        edges = tbl.border_edges
        if edges is None:
            edges = set() if tbl.border == 'none' else (
                {'top', 'right', 'bottom', 'left', 'horizontal', 'vertical'} if grid
                else {'left', 'right', 'vertical'})
        fragment_has_rows = False
        bottom_edge = None

        def border_line(x1, y1, x2, y2):
            path = Path()
            path.move_to(x1, y1)
            path.line_to(x2, y2)
            self._cur_page.append(path)

        def finish_fragment():
            nonlocal fragment_has_rows, bottom_edge
            if bottom_edge is not None:
                border_line(*bottom_edge)
            bottom_edge = None
            fragment_has_rows = False

        def box_table_geom():
            x0, avail_w = self._box_frame(fmt, indent_left)
            col_w = avail_w / ncols
            inner_w = max(4.0, col_w - pad_x * 2)
            return x0, avail_w, col_w, inner_w

        def prepare_row(cells: list[list[Inline]], inner_w: float, source_start: int) -> list[list[list[_RichItem]]]:
            wrapped_cols = []
            for ci in range(ncols):
                runs = cells[ci] if ci < len(cells) else []
                wrapped_cols.append(self._runs_to_wrapped_lines(runs, inner_w, inner_w,
                    scale_mult=0.92, source_start=source_start if self._editor_layout is not None else None))
                if self._editor_layout is not None:
                    source_start += sum(map(_source_length, runs)) + 1
            return wrapped_cols

        def draw_row(wrapped_cols: list[list[list[_RichItem]]],
                     x0: float, avail_w: float, col_w: float, inner_w: float):
            nonlocal fragment_has_rows, bottom_edge
            row_lines = max(1, max(len(wc) for wc in wrapped_cols))
            y_row_top = self._line_y()
            for li in range(row_lines):
                y_line = self._line_y()
                for ci, wc in enumerate(wrapped_cols):
                    if li < len(wc):
                        al = tbl.aligns[ci] if ci < len(tbl.aligns) else 'L'
                        if wc[li] and wc[li][0].source is not None:
                            self._editor_line_start = wc[li][0].source[0]
                        self._emit_line(wc[li], x0 + ci * col_w + pad_x, inner_w, y_line, al, scale_mult=0.92)
                        self._editor_line_start = None
                self._line_idx += 1
            self._used_pages = len(self._pages)
            x1 = x0 + avail_w
            y_bottom = y_row_top + row_lines * self.line_h
            if ('horizontal' if fragment_has_rows else 'top') in edges:
                border_line(x0, y_row_top, x1, y_row_top)
            if 'left' in edges:
                border_line(x0, y_row_top, x0, y_bottom)
            if 'right' in edges:
                border_line(x1, y_row_top, x1, y_bottom)
            if 'vertical' in edges:
                for ci in range(1, ncols):
                    vx = x0 + ci * col_w
                    border_line(vx, y_row_top, vx, y_bottom)
            if 'bottom' in edges:
                bottom_edge = (x0, y_bottom, x1, y_bottom)
            fragment_has_rows = True

        x0, avail_w, col_w, inner_w = box_table_geom()
        header_source = self._editor_cursor
        row_source = header_source
        hdr_wrapped = prepare_row(tbl.headers, inner_w, header_source) if tbl.headers else None
        raw_rows = ([('hdr', tbl.headers)] if tbl.headers else []) + [('row', r) for r in tbl.rows]

        for kind, cells in raw_rows:
            wcols = hdr_wrapped if (kind == 'hdr' and hdr_wrapped is not None) else prepare_row(cells, inner_w, row_source)
            needed = max(1, max(len(wc) for wc in wcols))
            if self._line_idx > 0 and self._line_idx + needed > self.line_num:
                prev_box = (self.body_w, self.line_h)
                finish_fragment()
                self._next_box()
                x0, avail_w, col_w, inner_w = box_table_geom()
                if (self.body_w, self.line_h) != prev_box:
                    hdr_wrapped = prepare_row(tbl.headers, inner_w, header_source) if tbl.headers else None
                    wcols = hdr_wrapped if (kind == 'hdr' and hdr_wrapped is not None) else prepare_row(cells, inner_w, row_source)
                    needed = max(1, max(len(wc) for wc in wcols))
                if kind == 'row' and hdr_wrapped and self.table_header_repeat:
                    h_need = max(1, max(len(wc) for wc in hdr_wrapped))
                    if self._line_idx + h_need + needed <= self.line_num:
                        draw_row(hdr_wrapped, x0, avail_w, col_w, inner_w)
            draw_row(wcols, x0, avail_w, col_w, inner_w)
            if self._editor_layout is not None:
                row_source += sum(_source_length(run) for cell in cells for run in cell) + max(ncols, len(cells))
                self._editor_cursor = row_source
            if self._line_idx >= self.line_num:
                prev_box = (self.body_w, self.line_h)
                finish_fragment()
                self._next_box()
                x0, avail_w, col_w, inner_w = box_table_geom()
                if (self.body_w, self.line_h) != prev_box:
                    hdr_wrapped = prepare_row(tbl.headers, inner_w, header_source) if tbl.headers else None
        finish_fragment()

    # ------------------------------------------------------------------ DocumentV2 layout

    def _font_sig_one(self, f) -> tuple:
        if f is None:
            return (0,)
        return (
            id(f),
            getattr(f, 'filename', ''),
            getattr(f, 'name', ''),
            float(getattr(f, 'size', 0.0) or 0.0),
            len(getattr(f, 'inline', ()) or ()),
            len(getattr(f, 'glyphs', ()) or ()),
        )

    def _fonts_cache_sig(self) -> tuple:
        mix_sig = tuple((self._font_sig_one(f), float(w)) for f, w in (self.font_mix or ()))
        roles_sig = []
        for k in sorted((self.font_roles or {}).keys()):
            v = self.font_roles[k]
            if isinstance(v, list):
                roles_sig.append((k, tuple(self._font_sig_one(x) for x in v)))
            else:
                roles_sig.append((k, self._font_sig_one(v)))
        return (self._font_sig_one(self.font), mix_sig, tuple(roles_sig))

    def _fs_cache_sig(self) -> tuple:
        fs = self.fs
        return (
            fs.chars, fs.widthAdd, fs.simple, fs.tabWidthAdd, fs.baseLine,
            fs.spaceWidthAdd, fs.randomY, fs.randomFirstPos,
            tuple(fs.randomFontSize), tuple(fs.randomSpace),
            tuple(fs.randomRotate), tuple(fs.randomXScale), tuple(fs.randomYScale),
        )

    def _sub_vars(self, text: str, variables: Optional[dict[str, Any]]) -> str:
        if not variables or not text or '{{' not in text:
            return text
        return _VAR_RE.sub(lambda m: str(variables.get(m.group(1), m.group(0))), text)

    def _v2_runs_to_inlines(self, runs_v2: list[dict[str, Any]],
                            variables: Optional[dict[str, Any]] = None) -> list[Inline]:
        """Convert DocumentV2 inline nodes to internal inline atoms WITHOUT any regex/MD parsing."""
        out: list[Inline] = []
        for node in runs_v2 or []:
            if not isinstance(node, dict):
                continue
            ntype = node.get('type')
            if ntype == 'text':
                raw = str(node.get('text') or '')
                text = self._sub_vars(raw, variables)
                if not text:
                    continue
                marks = node.get('marks') or {}
                style = node.get('style') or {}
                has_link = bool(marks.get('link'))
                out.append(_V2TextRun(
                    text=text,
                    bold=bool(marks.get('bold')),
                    italic=bool(marks.get('italic')),
                    underline=bool(marks.get('underline') or has_link),
                    strike=bool(marks.get('strike')),
                    code=bool(marks.get('code')),
                    sup=bool(marks.get('sup')),
                    sub=bool(marks.get('sub')) and not bool(marks.get('sup')),
                    scale=float(style.get('scale') or 1.0),
                    char_space_delta=float(style.get('charSpace') or 0.0),
                    font_id=style.get('fontId') or None,
                ))
            elif ntype == 'math':
                out.append(InlineMath(
                    latex=str(node.get('latex') or ''),
                    border=math_has_border(node.get('border')),
                    source_length=1,
                ))
            elif ntype == 'variable':
                name = str(node.get('name') or '')
                fb = node.get('fallback')
                if variables and name in variables:
                    resolved = str(variables[name])
                elif fb is not None:
                    resolved = str(fb)
                else:
                    resolved = '{{%s}}' % name
                if resolved:
                    out.append(_V2TextRun(text=resolved, source_length=1))
            elif ntype == 'lineBreak':
                out.append(_V2TextRun(text='\n', source_length=1))
        return out

    def _wrap_v2_uniform(self, runs: list[Inline], first_w: float, rest_w: float,
                         line_h: float, scale_mult: float,
                         track_source: bool) -> list[tuple[int, list[_RichItem]]]:
        """Wrap DocumentV2 inline runs for uniform-width boxes, returning `(line_start, items)` pairs."""
        lines: list[tuple[int, list[_RichItem]]] = []
        cur: list[_RichItem] = []
        cur_w = 0.0
        avail = first_w
        cursor = 0
        line_start = 0

        def push_line(next_start: int):
            nonlocal cur, cur_w, avail, line_start
            lines.append((line_start, cur))
            cur = []
            cur_w = 0.0
            avail = rest_w
            line_start = next_start

        for run in runs:
            if isinstance(run, InlineMath):
                item = self._build_math_item(run, line_h, scale_mult)
                start_pos = cursor
                if track_source:
                    length = _source_length(run)
                    item.source = (cursor, cursor + length)
                    item.atomic = True
                    cursor += length
                if cur and cur_w + item.adv > avail:
                    push_line(start_pos)
                self._fit_inline_math(item, avail)
                cur.append(item)
                cur_w += item.step
                continue

            for idx, ch in enumerate(run.text):
                if ch == '\r':
                    continue
                if ch == '\n':
                    if track_source:
                        cursor += 1
                    push_line(cursor)
                    continue
                item = self._build_char_item(ch, run, line_h, scale_mult)
                start_pos = cursor
                if track_source:
                    length = 2 if ord(ch) > 0xffff else 1
                    if run.source_length is not None:
                        if idx == 0:
                            length = run.source_length
                        else:
                            length = 0
                    item.source = (cursor, cursor + length)
                    cursor += length
                if cur and cur_w + item.adv > avail and ch not in _NO_LINE_START:
                    push_line(start_pos)
                cur.append(item)
                cur_w += item.step

        if cur or not lines or _ends_with_break(runs):
            lines.append((line_start, cur))
        return lines

    def _draw_bullet_marker(self, bx_left: float, y_top: float):
        bx = bx_left + 2.2
        by = y_top + self.line_h * 0.52
        br = max(0.5, min(1.0, self.line_h * 0.11))
        bp = Path()
        for k in range(9):
            a = k * math.tau / 8
            px, py = bx + br * math.cos(a), by + br * math.sin(a)
            bp.move_to(px, py) if k == 0 else bp.line_to(px, py)
        self._cur_page.append(bp)

    def _draw_hr_v2(self, blk: dict[str, Any], fmt: ParagraphFormat):
        self._ensure_lines(1)
        style = blk.get('style') or 'blank'
        if style in ('solid', 'dashed'):
            base_left, avail_base = self._box_frame(fmt, 0.0)
            y_mid = self._line_y() + self.line_h * 0.5
            if style == 'solid':
                p = Path()
                p.move_to(base_left, y_mid)
                p.line_to(base_left + avail_base, y_mid)
                self._cur_page.append(p)
            else:
                dash, gap = 2.0, 1.5
                x = base_left
                x_end = base_left + avail_base
                while x < x_end:
                    p = Path()
                    p.move_to(x, y_mid)
                    p.line_to(min(x_end, x + dash), y_mid)
                    self._cur_page.append(p)
                    x += dash + gap
        self._advance_lines(1)

    def _layout_paragraph_v2(self, blk: dict[str, Any], fmt: ParagraphFormat,
                             default_align: str, list_counters: dict[str, int],
                             variables: Optional[dict[str, Any]], doc_seed: int,
                             uniform_boxes: bool):
        bid = str(blk.get('id') or '')
        style = str(blk.get('style') or 'normal')
        scale_mult = heading_level_factor(style, self.heading_scale)
        lst = blk.get('list')
        quote_depth = max(0, min(8, int(blk.get('quoteDepth') or 0)))
        q_indent = quote_depth * 5.0
        indent_obj = blk.get('indent') or {}
        ind_left = float(indent_obj.get('leftMm') or 0.0)
        ind_right = float(indent_obj.get('rightMm') or 0.0)
        first_line_mm = float(indent_obj.get('firstLineMm') or 0.0)

        align = blk.get('align') or ('L' if lst else default_align)
        if align in ('C', 'R') or lst:
            first_ind = 0.0
            rest_ind = 0.0
        else:
            first_ind = first_line_mm if first_line_mm else (fmt.spe_value if fmt.spe_type == 1 else 0.0)
            rest_ind = fmt.spe_value if fmt.spe_type == 2 else 0.0

        spacing = blk.get('spacing') or {}
        before_lines = max(0, int(round(float(spacing.get('beforeLines') or 0))))
        after_lines = max(0, int(round(float(spacing.get('afterLines') or 0))))
        raw_span = spacing.get('lineSpan')
        line_span = max(1, int(raw_span)) if raw_span is not None else 1

        # Explicit beforeLines (default 0 — NEVER force hardcoded H1 top forehead!)
        if before_lines > 0 and self._line_idx > 0:
            rem = self.line_num - self._line_idx
            if before_lines < rem:
                self._advance_lines(before_lines)
            else:
                self._next_box()

        marker_w = 5.5 if lst else 0.0
        list_level = max(0, min(8, int(lst.get('level') or 0))) if lst else 0
        level_indent = list_level * marker_w if lst else 0.0
        total_left_extra = q_indent + ind_left + level_indent
        list_ordered = bool(lst and lst.get('kind') == 'ordered')
        list_prefix = f'{list_counters.get(bid, 1)}.' if list_ordered else '•'

        runs = self._v2_runs_to_inlines(blk.get('runs') or [], variables)
        para_fmt = ParagraphFormat(
            spe_type=0, spe_value=0.0,
            left=fmt.left + total_left_extra,
            right=fmt.right + ind_right,
        )

        def emit_list_marker(base_left: float, y_top: float):
            if not lst:
                return
            if list_ordered:
                self.draw_text_string(
                    list_prefix, base_left + 0.5,
                    y_top + self.line_h * 0.75 * self.fs.baseLine,
                    self.line_h * self.text_size * 0.9, 'L',
                )
            else:
                self._draw_bullet_marker(base_left, y_top)

        if uniform_boxes:
            base_left0, avail0 = self._box_frame(para_fmt, 0.0)
            text_avail = max(min(8.0, avail0), avail0 - marker_w)
            first_w = max(min(8.0, text_avail), text_avail - first_ind)
            rest_w = max(min(8.0, text_avail), text_avail - rest_ind)

            track_src = self._editor_layout is not None
            cache_key = None
            wrapped: Optional[list[tuple[int, list[_RichItem]]]] = None
            if self._block_cache is not None:
                blk_json = json.dumps(blk, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
                vars_part = ()
                if variables:
                    vars_part = tuple(sorted((str(k), str(v)) for k, v in variables.items()))
                cache_key = (
                    hashlib.sha256(blk_json.encode('utf-8')).digest(),
                    round(first_w, 4), round(rest_w, 4), round(self.line_h, 4),
                    round(scale_mult, 4), round(self.text_size, 4), round(self.char_space, 4),
                    round(self.math_scale, 4), self.missing_glyph,
                    self._fonts_cache_sig(), self._fs_cache_sig(),
                    int(doc_seed), vars_part, track_src,
                )
                hit = self._block_cache.get(cache_key)
                if hit is not None:
                    cached_lines, cached_starts, cached_missing = hit
                    self.missing |= cached_missing
                    wrapped = []
                    for ls, row_items in zip(cached_starts, cached_lines):
                        items_obj = [
                            _RichItem(ps, adv, step, is_space, underline, strike, source, atomic)
                            for ps, adv, step, is_space, underline, strike, source, atomic in row_items
                        ]
                        wrapped.append((ls, items_obj))

            if wrapped is None:
                missing_before = set(self.missing)
                wrapped = self._wrap_v2_uniform(runs, first_w, rest_w, self.line_h, scale_mult, track_src)
                if cache_key is not None and self._block_cache is not None:
                    new_missing = self.missing - missing_before
                    self._block_cache.put(
                        cache_key,
                        [items for _, items in wrapped],
                        new_missing,
                        line_starts=[ls for ls, _ in wrapped],
                    )

            for li, (ls_idx, items) in enumerate(wrapped):
                eff_span = min(line_span, self.line_num)
                self._ensure_lines(eff_span)
                base_left, avail_base = self._box_frame(para_fmt, 0.0)
                text_w_base = max(min(8.0, avail_base), avail_base - marker_w)
                ind = first_ind if li == 0 else rest_ind
                w_line = max(min(8.0, text_w_base), text_w_base - ind)
                y_top = self._line_y()
                if li == 0:
                    emit_list_marker(base_left, y_top)
                self._editor_line_start = ls_idx if track_src else None
                try:
                    self._emit_line(
                        items, base_left + marker_w + ind, w_line, y_top,
                        align, scale_mult=scale_mult, slot_h=eff_span * self.line_h,
                    )
                finally:
                    self._editor_line_start = None
                if quote_depth:
                    self._draw_quote_bars(quote_depth, y_top, eff_span)
                self._advance_lines(eff_span)
        else:
            def _para_geom(li):
                base_left, avail_base = self._box_frame(para_fmt, 0.0)
                text_w_base = max(min(8.0, avail_base), avail_base - marker_w)
                ind = first_ind if li == 0 else rest_ind
                w_line = max(min(8.0, text_w_base), text_w_base - ind)
                return base_left, ind, w_line

            def _prepare(li):
                eff_span = min(line_span, self.line_num)
                self._ensure_lines(eff_span)
                _, _, w_line = _para_geom(li)
                return w_line, self.line_h

            def _emit(li, wl):
                eff_span = min(line_span, self.line_num)
                base_left, ind, w_line = _para_geom(li)
                y_top = self._line_y()
                if li == 0:
                    emit_list_marker(base_left, y_top)
                self._emit_line(
                    wl, base_left + marker_w + ind, w_line, y_top,
                    align, scale_mult=scale_mult, slot_h=eff_span * self.line_h,
                )
                if quote_depth:
                    self._draw_quote_bars(quote_depth, y_top, eff_span)
                self._advance_lines(eff_span)

            self._layout_runs(runs, scale_mult, _prepare, _emit)

        if after_lines > 0 and self._line_idx > 0:
            rem = self.line_num - self._line_idx
            if after_lines < rem:
                self._advance_lines(after_lines)
            else:
                self._next_box()

    def _layout_table_v2(self, blk: dict[str, Any], fmt: ParagraphFormat,
                         variables: Optional[dict[str, Any]]):
        raw_rows = blk.get('rows') or []
        if not raw_rows:
            return
        ncols = max((len(r.get('cells') or []) for r in raw_rows), default=0)
        if ncols <= 0:
            return
        pad_x = 1.5
        tbl_border = blk.get('border')
        raw_edges = blk.get('borderEdges')
        grid = tbl_border == 'grid' or (tbl_border not in ('none', 'vertical') and self.table_hlines)
        if raw_edges is not None:
            edges = set(raw_edges)
        else:
            edges = set() if tbl_border == 'none' else (
                {'top', 'right', 'bottom', 'left', 'horizontal', 'vertical'} if grid
                else {'left', 'right', 'vertical'})
        tbl_aligns = list(blk.get('aligns') or [])
        raw_col_widths = blk.get('colWidths')
        fragment_has_rows = False
        bottom_edge = None

        def border_line(x1, y1, x2, y2):
            path = Path()
            path.move_to(x1, y1)
            path.line_to(x2, y2)
            self._cur_page.append(path)

        def finish_fragment():
            nonlocal fragment_has_rows, bottom_edge
            if bottom_edge is not None:
                border_line(*bottom_edge)
            bottom_edge = None
            fragment_has_rows = False

        def box_table_geom():
            x0, avail_w = self._box_frame(fmt, 0.0)
            if raw_col_widths and len(raw_col_widths) >= ncols and all(float(w or 0) > 0 for w in raw_col_widths[:ncols]):
                total = sum(float(w) for w in raw_col_widths[:ncols])
                col_ws = [avail_w * float(w) / total for w in raw_col_widths[:ncols]]
            else:
                col_ws = [avail_w / ncols] * ncols
            col_xs = [x0]
            for w in col_ws[:-1]:
                col_xs.append(col_xs[-1] + w)
            inner_ws = [max(4.0, w - pad_x * 2) for w in col_ws]
            return x0, avail_w, col_xs, col_ws, inner_ws

        def prepare_row(row_dict: dict[str, Any], inner_ws: list[float], source_start: int):
            cells = row_dict.get('cells') or []
            wrapped_cols = []
            cell_aligns = []
            for ci in range(ncols):
                cell = cells[ci] if ci < len(cells) else {}
                runs = self._v2_runs_to_inlines(cell.get('runs') or [], variables)
                al = cell.get('align') or (tbl_aligns[ci] if ci < len(tbl_aligns) else 'L')
                cell_aligns.append(al)
                wrapped_cols.append(self._runs_to_wrapped_lines(
                    runs, inner_ws[ci], inner_ws[ci], scale_mult=0.92,
                    source_start=source_start if self._editor_layout is not None else None,
                ))
                if self._editor_layout is not None:
                    source_start += sum(map(_source_length, runs)) + 1
            return wrapped_cols, cell_aligns

        def draw_row(wrapped_cols, cell_aligns, x0, avail_w, col_xs, inner_ws):
            nonlocal fragment_has_rows, bottom_edge
            row_lines = max(1, max(len(wc) for wc in wrapped_cols))
            y_row_top = self._line_y()
            for li in range(row_lines):
                y_line = self._line_y()
                for ci, wc in enumerate(wrapped_cols):
                    if li < len(wc):
                        al = cell_aligns[ci] if ci < len(cell_aligns) else 'L'
                        if wc[li] and wc[li][0].source is not None:
                            self._editor_line_start = wc[li][0].source[0]
                        self._emit_line(wc[li], col_xs[ci] + pad_x, inner_ws[ci], y_line, al, scale_mult=0.92)
                        self._editor_line_start = None
                self._line_idx += 1
            self._used_pages = len(self._pages)
            x1 = x0 + avail_w
            y_bottom = y_row_top + row_lines * self.line_h
            if ('horizontal' if fragment_has_rows else 'top') in edges:
                border_line(x0, y_row_top, x1, y_row_top)
            if 'left' in edges:
                border_line(x0, y_row_top, x0, y_bottom)
            if 'right' in edges:
                border_line(x1, y_row_top, x1, y_bottom)
            if 'vertical' in edges:
                for ci in range(1, ncols):
                    vx = col_xs[ci]
                    border_line(vx, y_row_top, vx, y_bottom)
            if 'bottom' in edges:
                bottom_edge = (x0, y_bottom, x1, y_bottom)
            fragment_has_rows = True

        x0, avail_w, col_xs, _col_ws, inner_ws = box_table_geom()
        header_row = raw_rows[0] if raw_rows[0].get('isHeader') else None
        header_source = self._editor_cursor
        row_source = header_source
        hdr_prepared = prepare_row(header_row, inner_ws, header_source) if header_row is not None else None

        for ri, row_dict in enumerate(raw_rows):
            is_hdr = ri == 0 and header_row is not None
            wcols, caligns = hdr_prepared if (is_hdr and hdr_prepared is not None) else prepare_row(row_dict, inner_ws, row_source)
            needed = max(1, max(len(wc) for wc in wcols))
            if self._line_idx > 0 and self._line_idx + needed > self.line_num:
                prev_box = (self.body_w, self.line_h)
                finish_fragment()
                self._next_box()
                x0, avail_w, col_xs, _col_ws, inner_ws = box_table_geom()
                if (self.body_w, self.line_h) != prev_box:
                    hdr_prepared = prepare_row(header_row, inner_ws, header_source) if header_row is not None else None
                    wcols, caligns = hdr_prepared if (is_hdr and hdr_prepared is not None) else prepare_row(row_dict, inner_ws, row_source)
                    needed = max(1, max(len(wc) for wc in wcols))
                if not is_hdr and hdr_prepared and self.table_header_repeat:
                    h_need = max(1, max(len(wc) for wc in hdr_prepared[0]))
                    if self._line_idx + h_need + needed <= self.line_num:
                        draw_row(hdr_prepared[0], hdr_prepared[1], x0, avail_w, col_xs, inner_ws)
            draw_row(wcols, caligns, x0, avail_w, col_xs, inner_ws)
            if self._editor_layout is not None:
                cells = row_dict.get('cells') or []
                total_len = 0
                for ci in range(ncols):
                    cell = cells[ci] if ci < len(cells) else {}
                    runs = self._v2_runs_to_inlines(cell.get('runs') or [], variables)
                    total_len += sum(_source_length(r) for r in runs) + 1
                row_source += total_len
                self._editor_cursor = row_source
            if self._line_idx >= self.line_num:
                prev_box = (self.body_w, self.line_h)
                finish_fragment()
                self._next_box()
                x0, avail_w, col_xs, _col_ws, inner_ws = box_table_geom()
                if (self.body_w, self.line_h) != prev_box:
                    hdr_prepared = prepare_row(header_row, inner_ws, header_source) if header_row is not None else None
        finish_fragment()

    def layout_document_v2(self, doc_v2: FlowDocumentV2 | dict[str, Any],
                           variables: Optional[dict[str, Any]] = None,
                           para_fmt: Optional[ParagraphFormat] = None,
                           align: str = 'L',
                           doc_seed: Optional[int] = None) -> list[list[Path]]:
        """Lay out a Word-like `FlowDocumentV2` directly onto ruled pages with zero MD/HTML parsing.

        - Per-block deterministic Mulberry32 PRNG (`hash_block_seed(doc_seed, block.id)`)
        - Per-block incremental layout cache (`BlockLayoutCache`)
        - Zero hardcoded H1 top forehead (`lineSpan` default 1, `beforeLines` default 0)
        - Flat list paragraphs with contiguous `(listId, level)` numbering
        """
        data = doc_v2.model_dump() if isinstance(doc_v2, FlowDocumentV2) else (doc_v2 or {})
        blocks = data.get('blocks') or []
        seed_val = self._doc_seed if doc_seed is None else int(doc_seed)
        fmt = para_fmt or ParagraphFormat()
        self._reset_pages()
        list_counters = compute_list_counters(blocks)
        uniform_boxes = len({(b['body_w'], b['line_h']) for b in self._boxes}) == 1

        orig_rng, orig_line_rng = self.rng, self._line_rng
        try:
            for block_index, blk in enumerate(blocks):
                if not isinstance(blk, dict):
                    continue
                bid = str(blk.get('id') or f'b_{block_index}')
                btype = blk.get('type') or 'paragraph'
                self.rng = Mulberry32Rng(hash_block_seed(seed_val, bid))
                self._line_rng = Mulberry32Rng(hash_block_seed(seed_val, f'{bid}:line'))
                self._editor_block = block_index
                self._editor_block_id = bid
                self._editor_cursor = 0
                self._editor_line_index = 0

                if btype == 'pageBreak':
                    if self._line_idx > 0 or self._box_idx > 0 or len(self._cur_page) > 0:
                        self._new_page()
                    continue

                if btype == 'hr':
                    self._draw_hr_v2(blk, fmt)
                    continue

                if btype == 'paragraph':
                    self._layout_paragraph_v2(blk, fmt, align, list_counters, variables, seed_val, uniform_boxes)
                    continue

                if btype == 'table':
                    self._layout_table_v2(blk, fmt, variables)
                    continue

                if btype == 'math':
                    latex = str(blk.get('latex') or '')
                    has_border = math_has_border(blk.get('border'))
                    m_align = blk.get('align') or 'C'

                    def _measure_math():
                        base_left, avail_base = self._box_frame(fmt, 0.0)
                        em = self.line_h * self.text_size * 0.98 * self.math_scale
                        mpaths, mw, mh, _mb = render_handwritten_math(latex, em, self._math_glyph, display=True)
                        pad = min(0.7, 0.12 * self.line_h, 0.12 * avail_base) if has_border else 0.0
                        clearance = self.line_h * 0.04 + pad
                        inner_w = avail_base - 2 * pad
                        inner_h = self.line_num * self.line_h - 2 * clearance
                        s = min(1.0, inner_w / mw if mw > 0 else 1.0, inner_h / mh if mh > 0 else 1.0)
                        if s < 1.0:
                            for mp in mpaths:
                                mp.transform(Affine2D().scale(s, s))
                            mw *= s
                            mh *= s
                        needed = max(1, int(math.ceil((mh + 2 * clearance) / self.line_h)))
                        needed = min(needed, self.line_num)
                        return base_left, avail_base, mpaths, mw, mh, needed, pad

                    base_left, avail_base, mpaths, mw, mh, needed, pad = _measure_math()
                    if self._line_idx > 0 and self._line_idx + needed > self.line_num:
                        self._next_box()
                        base_left, avail_base, mpaths, mw, mh, needed, pad = _measure_math()
                    y_top = self._line_y()
                    if m_align == 'L':
                        x_off = base_left + pad
                    elif m_align == 'R':
                        x_off = base_left + max(pad, avail_base - mw - pad)
                    else:
                        x_off = base_left + max(0.0, (avail_base - mw) * 0.5)
                    y_off = y_top + max(0.0, (needed * self.line_h - mh) * 0.5)
                    for mp in mpaths:
                        mp.transform(Affine2D().translate(x_off, y_off))
                        self._cur_page.append(mp)
                    if pad and mpaths:
                        frame = Path()
                        frame.rect(x_off - pad, y_off - pad, mw + 2 * pad, mh + 2 * pad)
                        self._cur_page.append(frame)
                    if self._editor_layout is not None:
                        page = len(self._pages) - 1
                        h = needed * self.line_h
                        x = x_off - pad
                        w = mw + 2 * pad
                        self._editor_layout['charBoxes'].append(dict(
                            blockIdx=block_index, blockId=bid, charIdx=0, endCharIdx=1,
                            atomic=True, page=page, boxIdx=self._box_idx, x=x, y=y_top, w=w, h=h,
                        ))
                        self._editor_layout['lineAnchors'].append(dict(
                            blockIdx=block_index, blockId=bid, lineIndex=0, page=page,
                            boxIdx=self._box_idx, x=x, y=y_top, h=h, baselineY=y_top + h * 0.75,
                            endX=x + w, startCharIdx=0, endCharIdx=1,
                        ))
                    self._advance_lines(needed)
                    continue

                if btype == 'code':
                    pad = 2.0
                    code_str = self._sub_vars(str(blk.get('code') or ''), variables)
                    code_lines = code_str.split('\n')
                    draw_box_flag = self.code_box if blk.get('boxed') is None else bool(blk.get('boxed'))
                    box_start_line: Optional[int] = None
                    box_left = 0.0
                    box_w = 0.0

                    def _flush_code_box():
                        nonlocal box_start_line
                        if draw_box_flag and box_start_line is not None and self._line_idx > box_start_line:
                            self._draw_box(box_left, self._line_y(box_start_line), box_w,
                                           (self._line_idx - box_start_line) * self.line_h)
                        box_start_line = None

                    for cl in code_lines:
                        def _prepare_code(_li):
                            nonlocal box_start_line, box_left, box_w
                            if self._line_idx >= self.line_num:
                                _flush_code_box()
                                self._next_box()
                            base_left, avail_base = self._box_frame(fmt, 0.0)
                            if box_start_line is None:
                                box_start_line = self._line_idx
                                box_left = base_left
                                box_w = avail_base
                            return max(min(8.0, avail_base), avail_base - pad * 2), self.line_h

                        def _emit_code(_li, wl):
                            base_left, avail_base = self._box_frame(fmt, 0.0)
                            cw = max(min(8.0, avail_base), avail_base - pad * 2)
                            y_top = self._line_y()
                            self._emit_line(wl, base_left + pad, cw, y_top, 'L', scale_mult=0.88)
                            self._line_idx += 1
                            if self._line_idx >= self.line_num:
                                _flush_code_box()
                                self._next_box()

                        self._layout_runs([TextRun(cl or ' ', code=True)], 0.88, _prepare_code, _emit_code)

                    _flush_code_box()
                    if self._line_idx >= self.line_num:
                        self._next_box()
                    continue

                if btype == 'chart':
                    spec = blk.get('spec') or {}
                    req_lines = blk.get('lines') or (spec.get('lines') if isinstance(spec, dict) else None) or self.chart_lines
                    needed = min(self.line_num, max(3, int(req_lines)))
                    self._ensure_lines(needed)
                    needed = min(self.line_num, max(3, int(req_lines)))
                    base_left, avail_base = self._box_frame(fmt, 0.0)
                    y_top = self._line_y()
                    ch_h = needed * self.line_h - 1.5

                    def _chart_text(t: str, tx: float, ty: float, th: float, al: str,
                                    _bl=base_left, _yt=y_top) -> float:
                        return self.draw_text_string(t, _bl + tx, _yt + ty, th, al)

                    cpaths = render_chart_paths(spec, avail_base, ch_h, self.line_h * self.text_size, _chart_text)
                    for cp in cpaths:
                        cp.transform(Affine2D().translate(base_left, y_top))
                        self._cur_page.append(cp)
                    self._advance_lines(needed)
                    continue

                if btype == 'svg':
                    svg_str = str(blk.get('svg') or '')
                    h_lines = blk.get('heightLines')

                    def _measure_svg():
                        base_left, avail_base = self._box_frame(fmt, 0.0)
                        max_lines = min(self.line_num, float(h_lines) if h_lines else self.chart_lines)
                        spaths, sw, sh = render_svg_paths(
                            svg_str, avail_base, max_lines * self.line_h,
                            font_for=lambda _fams: self.font,
                            fonts_set=self.fs, rng=self.rng, missing=self.missing,
                            missing_glyph=self.missing_glyph,
                        )
                        needed = max(1, min(self.line_num, int(math.ceil(sh / self.line_h)))) if sh > 0 else 1
                        return base_left, avail_base, spaths, sw, sh, needed

                    base_left, avail_base, spaths, sw, sh, needed = _measure_svg()
                    if self._line_idx > 0 and self._line_idx + needed > self.line_num:
                        self._next_box()
                        base_left, avail_base, spaths, sw, sh, needed = _measure_svg()
                    y_top = self._line_y()
                    x_off = base_left + max(0.0, (avail_base - sw) * 0.5)
                    y_off = y_top + max(0.0, (needed * self.line_h - sh) * 0.5)
                    for sp in spaths:
                        sp.transform(Affine2D().translate(x_off, y_off))
                        self._cur_page.append(sp)
                    self._advance_lines(needed)
                    continue
        finally:
            self.rng, self._line_rng = orig_rng, orig_line_rng
            self._editor_block_id = None

        while len(self._pages) > self._used_pages and not self._pages[-1]:
            self._pages.pop()
        return self._pages or [[]]

    # ------------------------------------------------------------------ public API

    def layout_and_render(self, content: str | list[Block] | dict[str, Any] | FlowDocumentV2,
                          fmt_name: str = 'markdown',
                          para_fmt: Optional[ParagraphFormat] = None,
                          align: str = 'L',
                          variables: Optional[dict[str, Any]] = None,
                          doc_seed: Optional[int] = None) -> list[list[Path]]:
        """Parse rich content (or consume FlowDocumentV2 directly) and lay out into per-page Paths."""
        if isinstance(content, (dict, FlowDocumentV2)):
            return self.layout_document_v2(content, variables=variables, para_fmt=para_fmt,
                                           align=align, doc_seed=doc_seed)
        self._reset_pages()
        blocks = parse_rich(content, fmt_name) if isinstance(content, str) else content
        self._layout_blocks(blocks, para_fmt or ParagraphFormat(), align)
        # Keep laid-out blank lines, including a continuation page ready for typing.
        while len(self._pages) > self._used_pages and not self._pages[-1]:
            self._pages.pop()
        return self._pages or [[]]
