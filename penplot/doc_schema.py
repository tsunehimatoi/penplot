# -*- coding: utf-8 -*-
"""Word-like structured document schema (DocumentV2) for PenPlot flow_text.

Shared by core layout (`penplot/rich_layout.py`, `penplot/doc_convert.py`,
`penplot/importers/rich_doc.py`) and web API schemas (`penplot/web/schemas/`).

Hard invariants:
- `TextInline.text` is 100% literal — NEVER run Markdown, bare-LaTeX, or
  bare-script regexes over DocumentV2 text runs.
- Empty paragraphs and headings have `runs == []` (no `<br>` placeholders).
- Flat Word-like block list (lists are paragraphs with `list: ListMeta`,
  never nested `ListBlock` trees).
"""
from __future__ import annotations

import secrets
from typing import Annotated, Any, List, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field


class _DocModel(BaseModel):
    model_config = ConfigDict(extra='ignore', populate_by_name=True)


Align = Literal['L', 'C', 'R', 'D']
ParagraphStyle = Literal['normal', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']
ListKind = Literal['bullet', 'ordered']
HrStyle = Literal['blank', 'solid', 'dashed']


# ------------------------------------------------------------------ Inline nodes

class TextMarks(_DocModel):
    bold: Optional[bool] = None
    italic: Optional[bool] = None
    underline: Optional[bool] = None
    strike: Optional[bool] = None
    code: Optional[bool] = None
    sup: Optional[bool] = None
    sub: Optional[bool] = None
    link: Optional[str] = None


class RunStyleOverride(_DocModel):
    fontId: Optional[str] = None
    scale: Optional[float] = Field(None, gt=0.1, le=10.0)
    charSpace: Optional[float] = None


class TextInline(_DocModel):
    type: Literal['text'] = 'text'
    text: str = ''
    marks: Optional[TextMarks] = None
    style: Optional[RunStyleOverride] = None


class MathInline(_DocModel):
    type: Literal['math'] = 'math'
    id: str = ''
    latex: str = ''
    border: Optional[Union[bool, Literal['box']]] = None


def math_has_border(border: Any) -> bool:
    return border is True or border == 'box'


class VariableInline(_DocModel):
    type: Literal['variable'] = 'variable'
    name: str
    fallback: Optional[str] = None


class LineBreakInline(_DocModel):
    type: Literal['lineBreak'] = 'lineBreak'


InlineNode = Annotated[
    Union[TextInline, MathInline, VariableInline, LineBreakInline],
    Field(discriminator='type'),
]


# ------------------------------------------------------------------ Block metadata

class ListMeta(_DocModel):
    kind: ListKind
    level: int = Field(0, ge=0, le=8)
    listId: str
    start: Optional[int] = None


class ParagraphIndent(_DocModel):
    leftMm: Optional[float] = None
    rightMm: Optional[float] = None
    firstLineMm: Optional[float] = None


class ParagraphSpacing(_DocModel):
    beforeLines: Optional[float] = None
    afterLines: Optional[float] = None
    lineSpan: Optional[int] = Field(None, ge=1, le=20)


# ------------------------------------------------------------------ Block nodes

class ParagraphBlockV2(_DocModel):
    id: str
    type: Literal['paragraph'] = 'paragraph'
    style: ParagraphStyle = 'normal'
    align: Optional[Align] = None
    list: Optional[ListMeta] = None
    quoteDepth: int = Field(0, ge=0, le=8)
    indent: Optional[ParagraphIndent] = None
    spacing: Optional[ParagraphSpacing] = None
    runs: List[InlineNode] = Field(default_factory=lambda: [])


class TableCellV2(_DocModel):
    id: str = ''
    runs: list[InlineNode] = Field(default_factory=list)
    align: Optional[Align] = None


class TableRowV2(_DocModel):
    id: str = ''
    isHeader: bool = False
    cells: list[TableCellV2] = Field(default_factory=list)


class TableBlockV2(_DocModel):
    id: str
    type: Literal['table'] = 'table'
    border: Optional[str] = None
    borderEdges: Optional[list[str]] = None
    aligns: list[Align] = Field(default_factory=list)
    colWidths: Optional[list[float]] = None
    rows: list[TableRowV2] = Field(default_factory=list)


class MathBlockV2(_DocModel):
    id: str
    type: Literal['math'] = 'math'
    latex: str = ''
    border: Optional[Union[bool, Literal['box']]] = None
    align: Optional[Align] = None


class CodeBlockV2(_DocModel):
    id: str
    type: Literal['code'] = 'code'
    code: str = ''
    lang: str = ''
    boxed: Optional[bool] = None


class ChartBlockV2(_DocModel):
    id: str
    type: Literal['chart'] = 'chart'
    spec: dict[str, Any] = Field(default_factory=dict)
    lines: Optional[int] = Field(None, ge=3, le=30)


class SvgBlockV2(_DocModel):
    id: str
    type: Literal['svg'] = 'svg'
    svg: str = ''
    heightLines: Optional[float] = Field(None, gt=0, le=50)


class HrBlockV2(_DocModel):
    id: str
    type: Literal['hr'] = 'hr'
    style: Optional[HrStyle] = None


class PageBreakBlockV2(_DocModel):
    id: str
    type: Literal['pageBreak'] = 'pageBreak'


DocBlock = Annotated[
    Union[
        ParagraphBlockV2,
        TableBlockV2,
        MathBlockV2,
        CodeBlockV2,
        ChartBlockV2,
        SvgBlockV2,
        HrBlockV2,
        PageBreakBlockV2,
    ],
    Field(discriminator='type'),
]


class FlowDocumentV2(_DocModel):
    version: Literal[2] = 2
    blocks: list[DocBlock] = Field(min_length=1)


# ------------------------------------------------------------------ Helpers

def new_block_id(prefix: str = 'b') -> str:
    """Generate a compact unique block/node id."""
    return f'{prefix}_{secrets.token_hex(4)}'


def create_empty_doc_v2(block_id: Optional[str] = None) -> dict[str, Any]:
    """Create a canonical empty FlowDocumentV2 dict with one empty normal paragraph."""
    return {
        'version': 2,
        'blocks': [
            {
                'id': block_id or new_block_id(),
                'type': 'paragraph',
                'style': 'normal',
                'runs': [],
            }
        ],
    }


def _normalize_inline_dict(node: dict[str, Any]) -> dict[str, Any]:
    ntype = node.get('type', 'text')
    if ntype == 'text':
        out: dict[str, Any] = {'type': 'text', 'text': str(node.get('text') or '')}
        marks = node.get('marks')
        if isinstance(marks, dict):
            cleaned_marks = {k: v for k, v in marks.items() if v is not None and v is not False}
            if cleaned_marks:
                out['marks'] = cleaned_marks
        style = node.get('style')
        if isinstance(style, dict):
            cleaned_style = {k: v for k, v in style.items() if v is not None}
            if cleaned_style:
                out['style'] = cleaned_style
        return out
    if ntype == 'math':
        out = {'type': 'math', 'id': node.get('id') or new_block_id('m'), 'latex': str(node.get('latex') or '')}
        if math_has_border(node.get('border')):
            out['border'] = 'box'
        return out
    if ntype == 'variable':
        out = {'type': 'variable', 'name': str(node.get('name') or '')}
        if node.get('fallback') is not None:
            out['fallback'] = str(node['fallback'])
        return out
    if ntype == 'lineBreak':
        return {'type': 'lineBreak'}
    return {'type': 'text', 'text': str(node.get('text') or '')}


def normalize_doc_v2(raw: FlowDocumentV2 | dict[str, Any] | None) -> dict[str, Any]:
    """Validate and normalize a FlowDocumentV2 (model or dict) into a clean dict.

    Guarantees:
    - `version == 2`
    - at least 1 block in `blocks`
    - every block has a non-empty `id`
    - preserves literal `TextInline.text` untouched
    """
    if raw is None:
        return create_empty_doc_v2()
    if isinstance(raw, FlowDocumentV2):
        data = raw.model_dump(exclude_none=True)
    elif isinstance(raw, dict):
        data = dict(raw)
    else:
        return create_empty_doc_v2()

    raw_blocks = data.get('blocks')
    if not isinstance(raw_blocks, list) or not raw_blocks:
        return create_empty_doc_v2()

    seen_ids: set[str] = set()

    def unique_id(candidate: Any, prefix: str = 'b') -> str:
        cid = str(candidate).strip() if candidate else ''
        if not cid or cid in seen_ids:
            cid = new_block_id(prefix)
            while cid in seen_ids:
                cid = new_block_id(prefix)
        seen_ids.add(cid)
        return cid

    norm_blocks: list[dict[str, Any]] = []
    for blk in raw_blocks:
        if not isinstance(blk, dict):
            continue
        b = dict(blk)
        btype = b.get('type') or 'paragraph'
        b['type'] = btype
        b['id'] = unique_id(b.get('id'))
        if btype == 'paragraph':
            style = b.get('style') or 'normal'
            if style not in ('normal', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'):
                style = 'normal'
            b['style'] = style
            runs = b.get('runs')
            b['runs'] = [_normalize_inline_dict(r) for r in runs if isinstance(r, dict)] if isinstance(runs, list) else []
            if not b.get('quoteDepth'):
                b['quoteDepth'] = 0
        elif btype == 'table':
            rows = []
            for ri, row in enumerate(b.get('rows') or []):
                if not isinstance(row, dict):
                    continue
                cells = []
                for ci, cell in enumerate(row.get('cells') or []):
                    if not isinstance(cell, dict):
                        continue
                    c_runs = [_normalize_inline_dict(r) for r in (cell.get('runs') or []) if isinstance(r, dict)]
                    c_out: dict[str, Any] = {'id': cell.get('id') or f'c_{ri}_{ci}', 'runs': c_runs}
                    if cell.get('align') in ('L', 'C', 'R', 'D'):
                        c_out['align'] = cell['align']
                    cells.append(c_out)
                rows.append({
                    'id': row.get('id') or f'r_{ri}',
                    'isHeader': bool(row.get('isHeader', False)),
                    'cells': cells,
                })
            b['rows'] = rows
        norm_blocks.append(b)

    if not norm_blocks:
        return create_empty_doc_v2()

    validated = FlowDocumentV2.model_validate({'version': 2, 'blocks': norm_blocks})
    return validated.model_dump(exclude_none=True)


def doc_v2_to_plain_text(doc: FlowDocumentV2 | dict[str, Any]) -> str:
    """Extract readable plain text from a FlowDocumentV2 (for summaries/search/fallback)."""
    data = doc.model_dump() if isinstance(doc, FlowDocumentV2) else (doc or {})
    lines: list[str] = []

    def runs_text(runs: list[dict[str, Any]]) -> str:
        parts: list[str] = []
        for r in runs or []:
            t = r.get('type')
            if t == 'text':
                parts.append(r.get('text') or '')
            elif t == 'math':
                parts.append(r.get('latex') or '')
            elif t == 'variable':
                parts.append('{{%s}}' % (r.get('name') or ''))
            elif t == 'lineBreak':
                parts.append('\n')
        return ''.join(parts)

    for blk in data.get('blocks') or []:
        bt = blk.get('type')
        if bt == 'paragraph':
            lines.append(runs_text(blk.get('runs') or []))
        elif bt == 'math':
            lines.append(blk.get('latex') or '')
        elif bt == 'code':
            lines.append(blk.get('code') or '')
        elif bt == 'table':
            for row in blk.get('rows') or []:
                lines.append('\t'.join(runs_text(c.get('runs') or []) for c in (row.get('cells') or [])))
        elif bt == 'pageBreak':
            lines.append('\f')
        elif bt == 'hr':
            lines.append('')
    return '\n'.join(lines)


def compute_list_counters(blocks: list[dict[str, Any]]) -> dict[str, int]:
    """Compute ordered-list item numbers across contiguous list paragraphs sharing (listId, level).

    Mirrors `webui/src/features/studio/doc/schema.ts:computeListCounters` 1:1.
    """
    counters: dict[str, int] = {}
    active: dict[tuple[str, int], int] = {}
    for blk in blocks:
        if blk.get('type') != 'paragraph' or not blk.get('list'):
            active.clear()
            continue
        lst = blk['list']
        kind = lst.get('kind')
        level = int(lst.get('level') or 0)
        list_id = str(lst.get('listId') or '')
        start = lst.get('start')
        for k in [key for key in active if key[0] == list_id and key[1] > level]:
            del active[k]
        if kind != 'ordered':
            continue
        key = (list_id, level)
        prev = active.get(key)
        nxt = (int(start) if start is not None else 1) if prev is None else prev + 1
        active[key] = nxt
        counters[str(blk.get('id') or '')] = nxt
    return counters
