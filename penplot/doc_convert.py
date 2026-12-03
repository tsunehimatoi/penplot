# -*- coding: utf-8 -*-
"""One-way converters from legacy formats (Markdown / HTML / Plain / IR) to FlowDocumentV2.

Used for:
- Old saved projects & seed templates without `props.document`
- `.md`, `.html`, `.txt` file imports
- Migrating `editor_document` (v1) to `FlowDocumentV2` (v2)

Block IDs generated during conversion are deterministic (`b_0`, `b_1`, ...) so
repeated renders of legacy projects produce deterministic per-block RNG seeds
and hit caches cleanly.
"""
from __future__ import annotations

import zlib
from typing import Any, Optional

from .doc_schema import create_empty_doc_v2
from .rich_text import (
    Block,
    ChartBlock,
    CodeBlock,
    HeadingBlock,
    HrBlock,
    Inline,
    InlineMath,
    ListBlock,
    MathBlock,
    PageBreakBlock,
    ParagraphBlock,
    QuoteBlock,
    SvgBlock,
    TableBlock,
    TextRun,
    parse_editor_document,
    parse_html,
    parse_markdown,
    parse_rich,
)


class _IdGen:
    def __init__(self, prefix: str = 'b'):
        self._prefix = prefix
        self._n = 0

    def next(self, sub: Optional[str] = None) -> str:
        p = sub or self._prefix
        val = f'{p}_{self._n}'
        self._n += 1
        return val


def _ir_runs_to_v2(runs: list[Inline], ids: _IdGen) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for run in runs:
        if isinstance(run, InlineMath):
            node: dict[str, Any] = {
                'type': 'math',
                'id': ids.next('m'),
                'latex': run.latex,
            }
            if run.border:
                node['border'] = 'box'
            out.append(node)
            continue

        if isinstance(run, TextRun):
            marks: dict[str, Any] = {}
            if run.bold:
                marks['bold'] = True
            if run.italic:
                marks['italic'] = True
            if run.underline:
                marks['underline'] = True
            if run.strike:
                marks['strike'] = True
            if run.code:
                marks['code'] = True
            if run.sup:
                marks['sup'] = True
            elif run.sub:
                marks['sub'] = True

            text = run.text.replace('\r\n', '\n').replace('\r', '\n')
            parts = text.split('\n')
            for idx, part in enumerate(parts):
                if idx > 0:
                    out.append({'type': 'lineBreak'})
                if part:
                    tnode: dict[str, Any] = {'type': 'text', 'text': part}
                    if marks:
                        tnode['marks'] = dict(marks)
                    # Merge with previous identical text run
                    if (out and out[-1].get('type') == 'text'
                            and out[-1].get('marks') == tnode.get('marks')
                            and out[-1].get('style') == tnode.get('style')):
                        out[-1]['text'] += part
                    else:
                        out.append(tnode)
    return out


def _flatten_ir_blocks(
    blocks: list[Block],
    out: list[dict[str, Any]],
    ids: _IdGen,
    *,
    quote_depth: int = 0,
    list_level: int = 0,
) -> None:
    for blk in blocks:
        if isinstance(blk, HeadingBlock):
            lvl = max(1, min(6, int(blk.level or 1)))
            node: dict[str, Any] = {
                'id': ids.next('b'),
                'type': 'paragraph',
                'style': f'h{lvl}',
                'runs': _ir_runs_to_v2(blk.runs, ids),
            }
            if blk.align in ('L', 'C', 'R', 'D'):
                node['align'] = blk.align
            if quote_depth > 0:
                node['quoteDepth'] = quote_depth
            out.append(node)

        elif isinstance(blk, ParagraphBlock):
            node = {
                'id': ids.next('b'),
                'type': 'paragraph',
                'style': 'normal',
                'runs': _ir_runs_to_v2(blk.runs, ids),
            }
            if blk.align in ('L', 'C', 'R', 'D'):
                node['align'] = blk.align
            if quote_depth > 0:
                node['quoteDepth'] = quote_depth
            out.append(node)

        elif isinstance(blk, QuoteBlock):
            _flatten_ir_blocks(blk.blocks, out, ids, quote_depth=min(8, quote_depth + 1), list_level=list_level)

        elif isinstance(blk, ListBlock):
            list_id = ids.next('lst')
            kind = 'ordered' if blk.ordered else 'bullet'
            for idx, item in enumerate(blk.items):
                list_meta: dict[str, Any] = {
                    'kind': kind,
                    'level': min(8, list_level),
                    'listId': list_id,
                }
                if blk.ordered and idx == 0 and blk.start != 1:
                    list_meta['start'] = int(blk.start)
                node = {
                    'id': ids.next('b'),
                    'type': 'paragraph',
                    'style': 'normal',
                    'list': list_meta,
                    'runs': _ir_runs_to_v2(item.runs, ids),
                }
                if quote_depth > 0:
                    node['quoteDepth'] = quote_depth
                out.append(node)
                if item.children:
                    _flatten_ir_blocks(
                        item.children,
                        out,
                        ids,
                        quote_depth=quote_depth,
                        list_level=min(8, list_level + 1),
                    )

        elif isinstance(blk, CodeBlock):
            node = {
                'id': ids.next('b'),
                'type': 'code',
                'code': blk.code,
            }
            if blk.lang:
                node['lang'] = blk.lang
            out.append(node)

        elif isinstance(blk, MathBlock):
            node = {
                'id': ids.next('b'),
                'type': 'math',
                'latex': blk.latex,
                'align': 'C',
            }
            if blk.border:
                node['border'] = 'box'
            out.append(node)

        elif isinstance(blk, ChartBlock):
            node = {
                'id': ids.next('b'),
                'type': 'chart',
                'spec': dict(blk.spec or {}),
            }
            if isinstance(blk.spec, dict) and blk.spec.get('lines'):
                try:
                    node['lines'] = max(3, min(30, int(blk.spec['lines'])))
                except (TypeError, ValueError):
                    pass
            out.append(node)

        elif isinstance(blk, SvgBlock):
            node = {
                'id': ids.next('b'),
                'type': 'svg',
                'svg': blk.svg,
            }
            if blk.height_lines is not None:
                node['heightLines'] = float(blk.height_lines)
            out.append(node)

        elif isinstance(blk, TableBlock):
            rows_v2: list[dict[str, Any]] = []
            if blk.headers:
                hdr_cells = []
                for ci, cell_runs in enumerate(blk.headers):
                    c: dict[str, Any] = {'id': ids.next('tc'), 'runs': _ir_runs_to_v2(cell_runs, ids)}
                    if ci < len(blk.aligns) and blk.aligns[ci] in ('L', 'C', 'R', 'D'):
                        c['align'] = blk.aligns[ci]
                    hdr_cells.append(c)
                rows_v2.append({'id': ids.next('tr'), 'isHeader': True, 'cells': hdr_cells})
            for row in blk.rows:
                r_cells = []
                for ci, cell_runs in enumerate(row):
                    c = {'id': ids.next('tc'), 'runs': _ir_runs_to_v2(cell_runs, ids)}
                    if ci < len(blk.aligns) and blk.aligns[ci] in ('L', 'C', 'R', 'D'):
                        c['align'] = blk.aligns[ci]
                    r_cells.append(c)
                rows_v2.append({'id': ids.next('tr'), 'isHeader': False, 'cells': r_cells})
            node = {
                'id': ids.next('b'),
                'type': 'table',
                'rows': rows_v2,
            }
            if blk.aligns:
                node['aligns'] = [a if a in ('L', 'C', 'R', 'D') else 'L' for a in blk.aligns]
            if blk.border:
                node['border'] = blk.border
            if blk.border_edges is not None:
                node['borderEdges'] = sorted(blk.border_edges)
            out.append(node)

        elif isinstance(blk, HrBlock):
            out.append({'id': ids.next('b'), 'type': 'hr', 'style': 'blank'})

        elif isinstance(blk, PageBreakBlock):
            out.append({'id': ids.next('b'), 'type': 'pageBreak'})


def ir_blocks_to_doc_v2(blocks: list[Block]) -> dict[str, Any]:
    """Convert legacy `penplot.rich_text.Block` list into a `FlowDocumentV2` dict."""
    ids = _IdGen('b')
    out: list[dict[str, Any]] = []
    _flatten_ir_blocks(blocks, out, ids)
    if not out:
        return create_empty_doc_v2('b_0')
    return {'version': 2, 'blocks': out}


def markdown_to_doc_v2(md: str) -> dict[str, Any]:
    """One-way conversion from Markdown string to `FlowDocumentV2`."""
    return ir_blocks_to_doc_v2(parse_markdown(md or ''))


def html_to_doc_v2(html_str: str, editor_document: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    """One-way conversion from HTML string (or legacy v1 `editor_document`) to `FlowDocumentV2`."""
    raw = html_str or ''
    if (editor_document and editor_document.get('version') == 1
            and editor_document.get('source_crc32') == zlib.crc32(raw.encode('utf-8', errors='replace'))):
        blocks = parse_editor_document(editor_document)
        if blocks is not None:
            return ir_blocks_to_doc_v2(blocks)
    return ir_blocks_to_doc_v2(parse_html(raw))


def plain_to_doc_v2(text: str, *, parse_inline_math: bool = False) -> dict[str, Any]:
    """One-way conversion from plain text to `FlowDocumentV2`.

    By default keeps text strictly literal (only splitting `\\f` -> pageBreak and `\\n` -> paragraph).
    Pass `parse_inline_math=True` only when upgrading legacy `plain` projects that relied on
    `parse_rich(text, 'plain')` auto-detecting inline `$...$` / bare LaTeX.
    """
    if parse_inline_math:
        return ir_blocks_to_doc_v2(parse_rich(text or '', 'plain'))
    ids = _IdGen('b')
    out: list[dict[str, Any]] = []
    norm = (text or '').replace('\r\n', '\n').replace('\r', '\n')
    for p_idx, part in enumerate(norm.split('\f')):
        if p_idx > 0:
            out.append({'id': ids.next('b'), 'type': 'pageBreak'})
        for line in part.split('\n'):
            runs = [{'type': 'text', 'text': line}] if line else []
            out.append({
                'id': ids.next('b'),
                'type': 'paragraph',
                'style': 'normal',
                'runs': runs,
            })
    if not out:
        return create_empty_doc_v2('b_0')
    return {'version': 2, 'blocks': out}


def legacy_to_doc_v2(
    text: str,
    fmt: str = 'plain',
    editor_document: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Convert any legacy `(text, format, editor_document)` payload to `FlowDocumentV2`."""
    if fmt == 'markdown':
        return markdown_to_doc_v2(text)
    if fmt == 'html':
        return html_to_doc_v2(text, editor_document)
    return plain_to_doc_v2(text, parse_inline_math=True)
