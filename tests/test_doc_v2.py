# -*- coding: utf-8 -*-
"""Comprehensive tests for Word-like FlowDocumentV2 backend (Phase 0 + Phase 1)."""
from __future__ import annotations

import io
import os
import shutil
import zipfile

import pytest

from penplot.compose import Resolver, compose_pages, encode_paths, flow_text_pages, render_document
from penplot.doc_convert import (
    html_to_doc_v2,
    legacy_to_doc_v2,
    markdown_to_doc_v2,
    plain_to_doc_v2,
)
from penplot.doc_metrics import (
    Mulberry32Rng,
    NO_LINE_START,
    SCRIPT_SCALE,
    SPACE_WIDTH_EM,
    SUBSCRIPT_OFFSET,
    char_category,
    compute_glyph_advance,
    hash_block_seed,
    heading_level_factor,
    mulberry32,
)
from penplot.doc_schema import (
    FlowDocumentV2,
    compute_list_counters,
    create_empty_doc_v2,
    doc_v2_to_plain_text,
    normalize_doc_v2,
)
from penplot.geometry import LINE, MOVE, bbox_of
from penplot.gfont import GFont, Glyph
from penplot.importers.rich_doc import import_docx_v2, import_rich_document
from penplot.layout import FontsSet, PageInfo
from penplot.layout_cache import BlockLayoutCache
from penplot.rich_layout import RichTextDocument
from penplot.settings import MachineConfig, Settings


def _make_test_font() -> GFont:
    f = GFont()
    f.name = 'doc-v2-test'
    f.size = 100.0
    chars = (
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
        '0123456789+-=*/^_.%()[]{}#\\:,;!?"\' <>'
        '中文标题正文测试列表公式实验报告段一二三四五'
    )
    for ch in chars:
        f.inline[ord(ch)] = Glyph(ch, [0.0, 0.0, 50.0, -70.0], [MOVE, LINE])
    return f


class _FakeRes:
    def __init__(self, font=None, extra=None):
        self._font = font or _make_test_font()
        self._extra = extra or {}

    def font(self, fid):
        return self._extra.get(fid, self._font)


def _paper(w=150.0, h=100.0, line_num=10, margins=(0.0, 0.0, 0.0, 0.0)):
    return {
        'width_mm': w,
        'height_mm': h,
        'margins': {'l': margins[0], 'r': margins[1], 't': margins[2], 'b': margins[3]},
        'orientation': 'portrait',
        'rotation': 0,
        'ruling': {'line_num': line_num, 'line_gap': 0.0, 'line_gap_offset': 0.0, 'base_line': 1.0},
    }


# ------------------------------------------------------------------ 1. Schema & Counters

def test_schema_validation_and_normalization():
    empty = create_empty_doc_v2('p0')
    validated = FlowDocumentV2.model_validate(empty)
    assert validated.version == 2
    assert len(validated.blocks) == 1
    assert validated.blocks[0].type == 'paragraph'
    assert validated.blocks[0].runs == []

    # Accepts both 'box' and True for math border, and null/optional fields matching TS schema
    raw = {
        'version': 2,
        'blocks': [
            {
                'id': 'dup',
                'type': 'paragraph',
                'style': 'h1',
                'runs': [
                    {'type': 'text', 'text': '1. a^2 H_2O # literal', 'marks': {'bold': True}},
                    {'type': 'math', 'id': 'm1', 'latex': 'x^2', 'border': 'box'},
                    {'type': 'variable', 'name': 'user', 'fallback': 'Guest'},
                    {'type': 'lineBreak'},
                ],
            },
            {'id': 'dup', 'type': 'math', 'latex': r'\frac{a}{b}', 'border': 'box', 'align': None},
            {'id': 'hr1', 'type': 'hr', 'style': 'dashed'},
            {'id': 'pb1', 'type': 'pageBreak'},
        ],
    }
    norm = normalize_doc_v2(raw)
    assert norm['version'] == 2
    assert len(norm['blocks']) == 4
    # Duplicate block IDs are made unique
    assert len({b['id'] for b in norm['blocks']}) == 4
    assert norm['blocks'][0]['runs'][0]['text'] == '1. a^2 H_2O # literal'
    assert '1. a^2 H_2O # literal' in doc_v2_to_plain_text(norm)


def test_compute_list_counters_matches_word_semantics():
    blocks = [
        {'id': 'a', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 0, 'listId': 'L1', 'start': 3}, 'runs': []},
        {'id': 'b', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 0, 'listId': 'L1'}, 'runs': []},
        {'id': 'c', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 1, 'listId': 'L1'}, 'runs': []},
        {'id': 'd', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 1, 'listId': 'L1'}, 'runs': []},
        {'id': 'e', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 0, 'listId': 'L1'}, 'runs': []},
        # Nested level 1 restarts after returning to level 0
        {'id': 'f', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 1, 'listId': 'L1'}, 'runs': []},
        # Non-list block resets contiguous numbering
        {'id': 'p', 'type': 'paragraph', 'style': 'normal', 'runs': []},
        {'id': 'g', 'type': 'paragraph', 'style': 'normal', 'list': {'kind': 'ordered', 'level': 0, 'listId': 'L1'}, 'runs': []},
    ]
    counters = compute_list_counters(blocks)
    assert counters == {'a': 3, 'b': 4, 'c': 1, 'd': 2, 'e': 5, 'f': 1, 'g': 1}


# ------------------------------------------------------------------ 2. Shared PRNG & Metrics

def test_prng_and_metrics_bit_exact():
    seed = hash_block_seed(42, 'b_alpha')
    assert 0 <= seed <= 0xFFFFFFFF
    assert seed == hash_block_seed(42, 'b_alpha')
    assert seed != hash_block_seed(42, 'b_beta')
    assert seed != hash_block_seed(43, 'b_alpha')

    gen1 = mulberry32(seed)
    gen2 = Mulberry32Rng(seed)
    seq1 = [gen1() for _ in range(10)]
    seq2 = [gen2.random() for _ in range(10)]
    assert seq1 == seq2
    assert all(0.0 <= v < 1.0 for v in seq1)

    # Exact golden cross-language parity with TypeScript (`shared-metrics.ts`)
    zh_seed = hash_block_seed(42, 'p_中文_1')
    assert zh_seed == 1213517242
    zh_rng = mulberry32(zh_seed)
    assert [zh_rng() for _ in range(5)] == [
        0.07686728960834444,
        0.5234852349385619,
        0.09508698503486812,
        0.9195284564048052,
        0.20687913708388805,
    ]
    assert SCRIPT_SCALE == 0.68
    assert SUBSCRIPT_OFFSET == 0.16
    assert SPACE_WIDTH_EM[' '] == 0.3
    assert '。' in NO_LINE_START
    assert char_category('A') == 'en'
    assert char_category('中') == 'zh'
    assert char_category('，') == 'symbol'
    assert heading_level_factor('normal', 1.35) == 1.0
    assert heading_level_factor('h1', 1.35) == pytest.approx(1.35)
    assert heading_level_factor('h2', 1.35) == pytest.approx(1.23)

    shift, adv = compute_glyph_advance('A', -1.0, 5.0, None, 100.0, 10.0, 1.0)
    assert shift == 1.0
    assert adv == 6.0


# ------------------------------------------------------------------ 3. H1 Forehead Fix & Literal Text Invariant

def test_h1_has_zero_forehead_and_exact_line_anchor():
    doc_v2 = {
        'version': 2,
        'blocks': [
            {'id': 'h1_blk', 'type': 'paragraph', 'style': 'h1', 'runs': [{'type': 'text', 'text': 'Title'}]},
            {'id': 'p_blk', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'Body'}]},
        ],
    }
    page = PageInfo(pageWidth=150, pageHeight=100, leftGap=0, rightGap=0, topGap=0, bottomGap=0, lineNum=10)
    layout_info = {'charBoxes': [], 'lineAnchors': []}
    rdoc = RichTextDocument(page, _make_test_font(), editor_layout=layout_info, doc_seed=7, block_cache=None)
    pages = rdoc.layout_document_v2(doc_v2)
    assert len(pages) == 1

    anchors = layout_info['lineAnchors']
    assert len(anchors) == 2
    h1_line, body_line = anchors
    # H1 starts at y=0 (NO +0.5*line_h forehead!), height=1*line_h=10, baselineY=7.5
    assert h1_line['blockId'] == 'h1_blk'
    assert h1_line['lineIndex'] == 0
    assert h1_line['y'] == pytest.approx(0.0)
    assert h1_line['h'] == pytest.approx(10.0)
    assert h1_line['baselineY'] == pytest.approx(7.5)
    # Next paragraph starts immediately at line 1 (y=10.0), NOT line 2 (y=20.0)!
    assert body_line['blockId'] == 'p_blk'
    assert body_line['y'] == pytest.approx(10.0)

    # Explicit spacing IS honored when requested
    spaced_doc = {
        'version': 2,
        'blocks': [
            {'id': 'b0', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'Top'}]},
            {
                'id': 'b1', 'type': 'paragraph', 'style': 'h1',
                'spacing': {'beforeLines': 1, 'afterLines': 1, 'lineSpan': 2},
                'runs': [{'type': 'text', 'text': 'Spaced'}],
            },
            {'id': 'b2', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'Bottom'}]},
        ],
    }
    spaced_layout = {'charBoxes': [], 'lineAnchors': []}
    rdoc2 = RichTextDocument(page, _make_test_font(), editor_layout=spaced_layout, doc_seed=7, block_cache=None)
    rdoc2.layout_document_v2(spaced_doc)
    ys = [(a['blockId'], a['y'], a['h']) for a in spaced_layout['lineAnchors']]
    assert ys == [('b0', 0.0, 10.0), ('b1', 20.0, 20.0), ('b2', 50.0, 10.0)]


def test_v2_text_is_strictly_literal_no_markdown_or_bare_latex(monkeypatch):
    from penplot import rich_text

    def forbid(*_a, **_kw):
        raise AssertionError('DocumentV2 must never invoke Markdown/HTML/bare-LaTeX parsers')

    monkeypatch.setattr(rich_text, 'parse_markdown', forbid)
    monkeypatch.setattr(rich_text, 'parse_html', forbid)
    monkeypatch.setattr(rich_text, '_split_bare_latex', forbid)
    monkeypatch.setattr(rich_text, '_split_bare_scripts', forbid)

    literal = '# 1. - a^2 + H_2O + \\frac{1}{2}'
    doc_v2 = {
        'version': 2,
        'blocks': [
            {'id': 'lit', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': literal}]},
            {'id': 'empty_h1', 'type': 'paragraph', 'style': 'h1', 'runs': []},
        ],
    }
    el = {'id': 'v2el', 'type': 'flow_text', 'props': {'format': 'document_v2', 'document': doc_v2, 'seed': 3}}
    layouts = {}
    pages = compose_pages({'pages': [{'elements': [el]}]}, [_paper()], _FakeRes(), MachineConfig(), editor_layouts=layouts)
    assert len(pages) == 1
    boxes = [b for b in layouts[0]['charBoxes'] if b['blockId'] == 'lit']
    # Every character of `literal` is laid out literally (no regex collapsing)
    assert len(boxes) == len(literal)
    lit_anchors = [a for a in layouts[0]['lineAnchors'] if a['blockId'] == 'lit']
    # Empty heading still emits a line anchor immediately after the literal paragraph
    empty_anchors = [a for a in layouts[0]['lineAnchors'] if a['blockId'] == 'empty_h1']
    assert len(empty_anchors) == 1 and empty_anchors[0]['y'] == pytest.approx(len(lit_anchors) * 10.0)


# ------------------------------------------------------------------ 4. Per-block RNG & Block Cache

def test_per_block_rng_isolation_and_block_cache():
    cache = BlockLayoutCache()
    page = PageInfo(pageWidth=150, pageHeight=100, leftGap=0, rightGap=0, topGap=0, bottomGap=0, lineNum=10)
    jitter = FontsSet(randomY=0.08, randomRotate=[-4.0, 4.0], randomFontSize=[0.9, 1.1], randomSpace=[0.8, 1.2])
    font = _make_test_font()

    doc_a = {
        'version': 2,
        'blocks': [
            {'id': 'p0', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'ABC'}]},
            {'id': 'p1', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'DEF'}]},
            {'id': 'p2', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'GHI'}]},
        ],
    }
    doc_b = {
        'version': 2,
        'blocks': [
            doc_a['blocks'][0],
            {'id': 'p1', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'XYZ123'}]},
            doc_a['blocks'][2],
        ],
    }

    r1 = RichTextDocument(page, font, jitter, doc_seed=99, block_cache=cache)
    p_a = r1.layout_document_v2(doc_a)[0]
    assert len(cache.entries) == 3

    r2 = RichTextDocument(page, font, jitter, doc_seed=99, block_cache=cache)
    p_b = r2.layout_document_v2(doc_b)[0]
    # Only p1 missed; p0 and p2 reused from cache
    assert len(cache.entries) == 4
    # First 3 strokes (p0: ABC) and last 3 strokes (p2: GHI) are bit-identical!
    assert [(p.ops, list(p.coords)) for p in p_a[:3]] == [(p.ops, list(p.coords)) for p in p_b[:3]]
    assert [(p.ops, list(p.coords)) for p in p_a[-3:]] == [(p.ops, list(p.coords)) for p in p_b[-3:]]

    # Cold layout without cache matches cached layout identically
    r_cold = RichTextDocument(page, font, jitter, doc_seed=99, block_cache=None)
    p_cold = r_cold.layout_document_v2(doc_b)[0]
    assert [(p.ops, list(p.coords)) for p in p_b] == [(p.ops, list(p.coords)) for p in p_cold]


# ------------------------------------------------------------------ 5. Flat Lists, Quotes, All Block Types

def test_flat_lists_quotes_indents_and_all_v2_blocks():
    doc_v2 = {
        'version': 2,
        'blocks': [
            {'id': 'li1', 'type': 'paragraph', 'style': 'normal',
             'list': {'kind': 'ordered', 'level': 0, 'listId': 'L1', 'start': 5},
             'runs': [{'type': 'text', 'text': 'First'}]},
            {'id': 'li2', 'type': 'paragraph', 'style': 'normal',
             'list': {'kind': 'ordered', 'level': 1, 'listId': 'L1'},
             'runs': [{'type': 'text', 'text': 'Nested'}]},
            {'id': 'li3', 'type': 'paragraph', 'style': 'normal',
             'list': {'kind': 'bullet', 'level': 0, 'listId': 'L2'},
             'runs': [{'type': 'text', 'text': 'Bullet'}]},
            {'id': 'q1', 'type': 'paragraph', 'style': 'normal', 'quoteDepth': 2,
             'indent': {'leftMm': 4.0, 'firstLineMm': 6.0},
             'runs': [{'type': 'variable', 'name': 'who', 'fallback': 'World'}]},
            {'id': 'hr1', 'type': 'hr', 'style': 'solid'},
            {'id': 'hr2', 'type': 'hr', 'style': 'dashed'},
            {'id': 'tbl1', 'type': 'table', 'border': 'grid', 'colWidths': [1, 2],
             'rows': [
                 {'id': 'r0', 'isHeader': True, 'cells': [{'id': 'c0', 'runs': [{'type': 'text', 'text': 'K'}]},
                                                          {'id': 'c1', 'runs': [{'type': 'text', 'text': 'V'}]}]},
                 {'id': 'r1', 'isHeader': False, 'cells': [{'id': 'c2', 'runs': [{'type': 'text', 'text': 'A'}]},
                                                           {'id': 'c3', 'runs': [{'type': 'math', 'id': 'm1', 'latex': 'x^2'}]}]},
             ]},
            {'id': 'mblk', 'type': 'math', 'latex': r'\frac{1}{2}', 'border': 'box', 'align': 'C'},
            {'id': 'cblk', 'type': 'code', 'code': 'x = 1\ny = 2', 'lang': 'py', 'boxed': True},
            {'id': 'pb', 'type': 'pageBreak'},
            {'id': 'chblk', 'type': 'chart', 'lines': 5,
             'spec': {'type': 'bar', 'x': ['A', 'B'], 'series': [{'name': 'S', 'data': [1, 2]}]}},
        ],
    }
    el = {'id': 'all', 'type': 'flow_text', 'props': {'format': 'document_v2', 'document': doc_v2, 'seed': 1}}
    layouts = {}
    pages = compose_pages(
        {'pages': [{'elements': [el]}]},
        [_paper(w=150, h=200, line_num=20)],
        _FakeRes(),
        MachineConfig(),
        variables={'who': 'Alice'},
        editor_layouts=layouts,
    )
    assert len(pages) == 2
    assert all(len(p[2]) > 0 for p in pages)
    # Every list item has its own distinct blockId and nested item is further right than level 0
    li_anchors = {a['blockId']: a for a in layouts[0]['lineAnchors'] if a.get('blockId') in ('li1', 'li2', 'li3')}
    assert set(li_anchors.keys()) == {'li1', 'li2', 'li3'}
    assert li_anchors['li2']['x'] > li_anchors['li1']['x']


# ------------------------------------------------------------------ 6. Legacy Converters

def test_legacy_converters_deterministic():
    md_doc = markdown_to_doc_v2('# Heading\n\n- A\n  - B\n- C\n\n> Quote\n\n---')
    assert md_doc == markdown_to_doc_v2('# Heading\n\n- A\n  - B\n- C\n\n> Quote\n\n---')
    assert md_doc['version'] == 2
    assert md_doc['blocks'][0]['style'] == 'h1'
    list_blocks = [b for b in md_doc['blocks'] if b.get('list')]
    assert [b['list']['level'] for b in list_blocks] == [0, 1, 0]

    html_doc = html_to_doc_v2('<ol start="4"><li>Four</li><li>Five</li></ol>')
    assert html_doc['blocks'][0]['list']['start'] == 4
    assert html_doc['blocks'][0]['list']['kind'] == 'ordered'

    plain_doc = plain_to_doc_v2('Line 1\nLine 2\fPage 2')
    assert [b['type'] for b in plain_doc['blocks']] == ['paragraph', 'paragraph', 'pageBreak', 'paragraph']

    assert legacy_to_doc_v2('Hello', 'plain')['version'] == 2


# ------------------------------------------------------------------ 7. Direct DOCX -> DocumentV2 Importer

def _make_rich_docx() -> bytes:
    numbering_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>'''

    doc_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
      <w:body>
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr>
          <w:r><w:t>Word标题</w:t></w:r>
        </w:p>
        <w:p/>
        <w:p>
          <w:pPr>
            <w:ind w:left="567" w:firstLine="283"/>
            <w:spacing w:before="240" w:after="240"/>
          </w:pPr>
          <w:r><w:rPr><w:b/></w:rPr><w:t>粗体正文</w:t></w:r>
          <m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath>
        </w:p>
        <w:p>
          <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr>
          <w:r><w:t>Third</w:t></w:r>
        </w:p>
        <w:p>
          <w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="10"/></w:numPr></w:pPr>
          <w:r><w:t>Nested bullet</w:t></w:r>
        </w:p>
        <w:p><w:r><w:br w:type="page"/></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>列1</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>列2</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>值1</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>值2</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      </w:body>
    </w:document>'''
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as zf:
        zf.writestr('word/numbering.xml', numbering_xml.encode('utf-8'))
        zf.writestr('word/document.xml', doc_xml.encode('utf-8'))
    return buf.getvalue()


def test_import_docx_v2_preserves_structure():
    doc_v2, warnings = import_docx_v2(_make_rich_docx())
    assert warnings == []
    FlowDocumentV2.model_validate(doc_v2)
    blocks = doc_v2['blocks']

    # 0: centered H1
    assert blocks[0]['style'] == 'h1' and blocks[0]['align'] == 'C'
    assert blocks[0]['runs'][0]['text'] == 'Word标题'
    # 1: empty <w:p/> preserved as empty paragraph
    assert blocks[1]['type'] == 'paragraph' and blocks[1]['runs'] == []
    # 2: bold text + inline math + indent + spacing
    assert blocks[2]['indent']['leftMm'] == pytest.approx(10.0, abs=0.1)
    assert blocks[2]['indent']['firstLineMm'] == pytest.approx(5.0, abs=0.1)
    assert blocks[2]['spacing']['beforeLines'] == pytest.approx(1.0)
    assert blocks[2]['spacing']['afterLines'] == pytest.approx(1.0)
    assert blocks[2]['runs'][0]['marks']['bold'] is True
    assert blocks[2]['runs'][1]['type'] == 'math' and blocks[2]['runs'][1]['latex'] == r'\frac{a}{b}'
    # 3 & 4: ordered start=3 at ilvl=0, bullet at ilvl=1
    assert blocks[3]['list'] == {'kind': 'ordered', 'level': 0, 'listId': 'docx_10', 'start': 3}
    assert blocks[4]['list'] == {'kind': 'bullet', 'level': 1, 'listId': 'docx_10'}
    # 5: pageBreak
    assert blocks[5]['type'] == 'pageBreak'
    # 6: table
    assert blocks[6]['type'] == 'table' and len(blocks[6]['rows']) == 2

    # import_rich_document returns format='document_v2' for all document types
    res = import_rich_document(_make_rich_docx(), 'demo.docx')
    assert res['format'] == 'document_v2' and res['document']['version'] == 2
    res_md = import_rich_document(b'# Hi\n\nBody', 'notes.md')
    assert res_md['format'] == 'document_v2' and res_md['document']['blocks'][0]['style'] == 'h1'


# ------------------------------------------------------------------ 8. Web Services & API Schema Integration

@pytest.fixture
def web_ctx(tmp_path):
    pytest.importorskip('fastapi')
    from penplot.web.config import Config
    from penplot.web.context import AppContext
    from penplot.web.db import DB
    from penplot.web.events import EventBus
    from penplot.web.fonts import FontIndex
    from penplot.web.library import Files, Imports, Papers, Projects
    from penplot.web.profiles import AppSettingsStore, Profiles
    from penplot.web.render import RenderService
    from penplot.web.seed import load_seed
    from penplot.web.tasks.runner import TaskRunner

    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    font_dir = tmp_path / 'fonts'
    font_dir.mkdir(parents=True, exist_ok=True)
    src = os.path.join(repo, 'fonts', 'penplot-sans.psf')
    if os.path.exists(src):
        shutil.copy2(src, font_dir / 'penplot-sans.psf')

    env = {
        'PENPLOT_DATA_DIR': str(tmp_path / 'data'),
        'PENPLOT_CACHE_DIR': str(tmp_path / 'cache'),
        'PENPLOT_FONT_DIR': str(font_dir),
        'PENPLOT_SERIAL_PORT': 'test-serial',
        'PENPLOT_SERIAL_LOCK': str(tmp_path / 'serial.lock'),
        'PENPLOT_TASK_MODE': 'thread',
        'PENPLOT_DEV': '1',
        'PENPLOT_SEED_PROFILE': os.path.join(repo, 'tests', 'web', 'fixtures', 'test-profile.json'),
    }
    cfg = Config.from_env(env=env)
    cfg.ensure_dirs()
    ctx = AppContext(cfg)
    ctx.db = DB(cfg.db_path)
    ctx.db.migrate()
    ctx.bus = EventBus()
    ctx.settings = AppSettingsStore(ctx.db)
    ctx.tasks = TaskRunner(ctx, 1, 'thread')
    ctx.tasks.start()
    ctx.papers = Papers(ctx.db)
    ctx.papers.seed()
    ctx.profiles = Profiles(ctx)
    ctx.profiles.seed(cfg.seed_profile)
    ctx.files = Files(ctx.db, cfg, ctx)
    ctx.imports = Imports(ctx)
    ctx.projects = Projects(ctx)
    ctx.fonts = FontIndex(ctx.db, cfg, ctx.tasks)
    ctx.render = RenderService(ctx)
    load_seed(ctx)
    ctx.fonts.scan()
    try:
        yield ctx
    finally:
        ctx.tasks.stop()
        ctx.db.close()


def test_api_glyph_metrics_fragment_import_and_v2_project(web_ctx):
    from penplot.web.app import create_app
    from penplot.web.schemas import (
        ElementPreviewResult,
        GlyphPage,
        ProjectCreate,
        RenderFragmentRequest,
        RenderFragmentResult,
        RenderRequest,
        RenderResult,
        RichImportResult,
    )

    # 0. OpenAPI generation succeeds and exposes /api/v1/render/fragment + FlowDocumentV2
    app = create_app(web_ctx.cfg, start_services=False)
    spec = app.openapi()
    assert '/api/v1/render/fragment' in spec['paths']
    assert 'FlowDocumentV2' in spec['components']['schemas']

    # 1. /fonts/{id}/glyphs exposes unrounded x0, x1, y0, y1, advance
    gdata = GlyphPage.model_validate(web_ctx.fonts.glyph_page('penplot-sans', 0, 500, 'AB')).model_dump()
    assert gdata['ref_size'] > 0
    assert len(gdata['glyphs']) == 2
    for g in gdata['glyphs']:
        for field in ('x0', 'x1', 'y0', 'y1', 'w', 'has_advance', 'path_d'):
            assert field in g
        assert 'advance' in g
        assert g['x1'] >= g['x0']

    # 2. /render/fragment (math, chart, svg) + LRU cache hit
    math_req = RenderFragmentRequest(
        kind='math',
        payload={'latex': r'\frac{a+b}{c}', 'display': True, 'border': True},
        em_mm=8.0,
        width_mm=120.0,
        line_h_mm=10.0,
        font_id='penplot-sans',
    )
    m1 = RenderFragmentResult.model_validate(web_ctx.render.render_fragment(math_req)).model_dump()
    assert m1['width_mm'] > 0 and m1['height_mm'] > 0 and m1['lines_used'] >= 1
    assert len(m1['paths']) > 0
    # Repeat hits LRU cache with exact same key & output
    m2 = RenderFragmentResult.model_validate(web_ctx.render.render_fragment(math_req)).model_dump()
    assert m2 == m1

    chart_req = RenderFragmentRequest(
        kind='chart',
        payload={'type': 'bar', 'title': 'T', 'x': ['A', 'B'], 'series': [{'name': 'S', 'data': [2, 5]}]},
        em_mm=6.0,
        width_mm=100.0,
        line_h_mm=8.0,
    )
    c_res = RenderFragmentResult.model_validate(web_ctx.render.render_fragment(chart_req)).model_dump()
    assert len(c_res['paths']) > 0

    svg_req = RenderFragmentRequest(
        kind='svg',
        payload='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><line x1="0" y1="0" x2="20" y2="20"/></svg>',
        em_mm=6.0,
        width_mm=50.0,
        line_h_mm=8.0,
    )
    s_res = RenderFragmentResult.model_validate(web_ctx.render.render_fragment(svg_req)).model_dump()
    assert len(s_res['paths']) >= 1

    # 3. /import/document returns FlowDocumentV2
    imp = RichImportResult.model_validate(
        web_ctx.imports.rich_document(_make_rich_docx(), 'demo.docx')
    ).model_dump()
    assert imp['format'] == 'document_v2'
    assert imp['document']['version'] == 2
    assert imp['document']['blocks'][0]['style'] == 'h1'

    # 4. Project save + preview + render with FlowDocumentV2
    doc_v2 = {
        'version': 2,
        'blocks': [
            {'id': 'h1', 'type': 'paragraph', 'style': 'h1', 'runs': [{'type': 'text', 'text': 'Hello'}]},
            {'id': 'p1', 'type': 'paragraph', 'style': 'normal', 'runs': [{'type': 'text', 'text': 'World'}]},
        ],
    }
    proj = web_ctx.projects.create(ProjectCreate.model_validate({
        'name': 'v2-test',
        'doc': {
            'version': 1,
            'name': 'v2-test',
            'pages': [{
                'id': 'p1',
                'elements': [{
                    'id': 'f1',
                    'type': 'flow_text',
                    'props': {'format': 'document_v2', 'document': doc_v2, 'font_id': 'penplot-sans', 'seed': 7},
                }],
            }],
        },
    }))
    pid = proj['id']

    prev_task = web_ctx.render.submit_project(pid, RenderRequest(), preview_only=True)
    assert prev_task.done_ev.wait(15) and prev_task.state == 'done', prev_task.error
    pdata = ElementPreviewResult.model_validate(prev_task.result).model_dump()
    assert pdata['preview_only'] is True
    anchors = pdata['editor_layouts'][0]['lineAnchors']
    assert [a['blockId'] for a in anchors] == ['h1', 'p1']
    assert anchors[0]['y'] < anchors[1]['y']

    rend_task = web_ctx.render.submit_project(pid, RenderRequest(), preview_only=False)
    assert rend_task.done_ev.wait(15) and rend_task.state == 'done', rend_task.error
    rdata = RenderResult.model_validate(rend_task.result).model_dump()
    assert len(rdata['pages']) == 1 and rdata['pages'][0]['gcode_lines'] > 0
