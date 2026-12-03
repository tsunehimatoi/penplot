/**
 * Unit tests for Track C Stroke Layout Engine (`stroke-layout.ts`) & Binary-Search Hit-Testing (`hit-test.ts`).
 */
import type { FlowTextElement, PaperBase } from '@/api/studio'
import { NO_JITTER } from '../../model'
import {
  createEmptyParagraph,
  insertText,
  splitBlock,
  type FlowDocumentV2,
  type ParagraphBlock,
  type TableBlock,
} from '../../doc'
import {
  computeSelectionGeometry,
  hitTestStrokeLayout,
  layoutFlowDocV2,
  locateCaret,
  moveCaretLineEdge,
  moveCaretVertical,
} from '../index'

const assert = {
  ok(cond: unknown, msg = 'assertion failed'): void {
    if (!cond) throw new Error(msg)
  },
  equal<T>(actual: T, expected: T, msg?: string): void {
    if (actual !== expected) {
      throw new Error(msg ?? `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  },
  notEqual<T>(actual: T, expected: T, msg?: string): void {
    if (actual === expected) {
      throw new Error(msg ?? `Expected values to differ: ${JSON.stringify(actual)}`)
    }
  },
  deepEqual(actual: unknown, expected: unknown, msg?: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(msg ?? `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  },
}

const A4_PAPER: PaperBase = {
  name: 'A4',
  width_mm: 210,
  height_mm: 297,
  orientation: 'portrait',
  rotation: 0,
  margins: { t: 20, r: 20, b: 20, l: 20 },
  ruling: { line_num: 20, line_gap: 0, line_gap_offset: 0, base_line: 1 },
  layout_boxes: undefined,
}

function makeFlowEl(doc: FlowDocumentV2): FlowTextElement {
  return {
    id: 'el_flow_1',
    type: 'flow_text',
    page_offset: 0,
    transform: { x: 0, y: 0, scale: 1, sx: 1, sy: 1, rotation: 0 },
    z: 0,
    locked: false,
    hidden: false,
    pen: 1,
    name: '正文',
    props: {
      text: '',
      format: 'document_v2',
      document: doc,
      rich_style: {
        heading_scale: 1.35,
        chart_lines: 8,
        math_scale: 1.0,
        table_header_repeat: true,
        table_hlines: false,
        code_box: true,
      },
      font_id: 'builtin',
      font_mix: null,
      text_size: 1,
      char_space: 0,
      align: 'L',
      paragraph: { spe_type: 0, spe_value: 0, left: 0, right: 0 },
      line_num: null,
      jitter: { ...NO_JITTER },
      seed: 42,
      missing_glyph: 'box',
    },
  }
}

let passed = 0
function test(name: string, fn: () => void) {
  fn()
  passed++
  console.log(`  PASS  ${name}`)
}

test('H1 has zero unanchored forehead and exact 1-line span by default', () => {
  const h1: ParagraphBlock = {
    id: 'b_h1',
    type: 'paragraph',
    style: 'h1',
    runs: [{ type: 'text', text: '一级标题' }],
  }
  const p2: ParagraphBlock = {
    id: 'b_p2',
    type: 'paragraph',
    style: 'normal',
    runs: [{ type: 'text', text: '正文第二行' }],
  }
  const doc: FlowDocumentV2 = { version: 2, blocks: [h1, p2] }
  const el = makeFlowEl(doc)
  const res = layoutFlowDocV2(el, doc, A4_PAPER, {})

  const expectedLineH = (297 - 40) / 20
  assert.equal(res.lineAnchors.length, 2)
  // H1 starts right at top margin (20mm), zero +0.5*lineH forehead!
  assert.ok(Math.abs(res.lineAnchors[0].y - 20) < 1e-6)
  assert.ok(Math.abs(res.lineAnchors[0].h - expectedLineH) < 1e-6)
  // Paragraph immediately below starts at exactly 20 + lineH
  assert.ok(Math.abs(res.lineAnchors[1].y - (20 + expectedLineH)) < 1e-6)

  // Empty H1 after deleting all text still occupies exactly 1 line (never 4 lines!)
  const emptyH1Doc: FlowDocumentV2 = {
    version: 2,
    blocks: [{ ...h1, runs: [] }, p2],
  }
  const resEmpty = layoutFlowDocV2(makeFlowEl(emptyH1Doc), emptyH1Doc, A4_PAPER, {})
  assert.equal(resEmpty.lineAnchors.length, 2)
  assert.ok(Math.abs(resEmpty.lineAnchors[0].y - 20) < 1e-6)
  assert.ok(Math.abs(resEmpty.lineAnchors[1].y - (20 + expectedLineH)) < 1e-6)
})

test('Per-block incremental layout preserves untouched block coordinates & references', () => {
  const b1: ParagraphBlock = { id: 'p_1', type: 'paragraph', style: 'normal', runs: [{ type: 'text', text: 'First paragraph' }] }
  const b2: ParagraphBlock = { id: 'p_2', type: 'paragraph', style: 'normal', runs: [{ type: 'text', text: 'Second paragraph' }] }
  const doc1: FlowDocumentV2 = { version: 2, blocks: [b1, b2] }
  const el1 = makeFlowEl(doc1)
  const r1 = layoutFlowDocV2(el1, doc1, A4_PAPER, {})

  // Structural-sharing edit only touching b2
  const edited = insertText(doc1, { anchor: { blockId: 'p_2', offset: 6 }, focus: { blockId: 'p_2', offset: 6 } }, ' edited')
  assert.equal(edited.doc.blocks[0], b1) // untouched block keeps exact reference
  const el2 = makeFlowEl(edited.doc)
  const r2 = layoutFlowDocV2(el2, edited.doc, A4_PAPER, {})

  // Block 1's placed line polylines are reused from WeakMap cache
  assert.equal(r1.pages[0].lines[0].polylines, r2.pages[0].lines[0].polylines)
  assert.notEqual(r1.pages[0].lines[1].polylines, r2.pages[0].lines[1].polylines)
})

test('Live IME composition splice generates compositionUnderlines & compositionCaret without mutating doc', () => {
  const b1: ParagraphBlock = { id: 'p_ime', type: 'paragraph', style: 'normal', runs: [{ type: 'text', text: 'AB' }] }
  const doc: FlowDocumentV2 = { version: 2, blocks: [b1] }
  const el = makeFlowEl(doc)

  const res = layoutFlowDocV2(el, doc, A4_PAPER, {}, {
    blockId: 'p_ime',
    offset: 1,
    text: 'nihao',
    selectionEnd: 5,
  })

  assert.equal(b1.runs[0].type === 'text' ? b1.runs[0].text : '', 'AB')
  assert.ok(res.compositionCaret !== null, 'expected live compositionCaret')
  assert.equal(res.compositionCaret!.page, 0)
  const line = res.pages[0].lines[0]
  assert.ok(line.compositionUnderlines && line.compositionUnderlines.length > 0, 'expected IME underline segment')
  // Real charBoxes only exist for 'A' (offset 0) and 'B' (offset 1)
  assert.equal(res.charBoxes.length, 2)
  assert.equal(res.charBoxes[0].offset, 0)
  assert.equal(res.charBoxes[1].offset, 1)
  assert.ok(res.charBoxes[1].x > res.charBoxes[0].x + res.charBoxes[0].w, 'B shifts right to make room for IME pre-edit text')
})

test('Binary-search hitTestStrokeLayout, locateCaret, selection rects, and vertical/edge nav', () => {
  const b1: ParagraphBlock = { id: 'p_a', type: 'paragraph', style: 'normal', runs: [{ type: 'text', text: 'Hello' }] }
  const b2: ParagraphBlock = { id: 'p_b', type: 'paragraph', style: 'normal', runs: [{ type: 'text', text: 'World' }] }
  const doc: FlowDocumentV2 = { version: 2, blocks: [b1, b2] }
  const res = layoutFlowDocV2(makeFlowEl(doc), doc, A4_PAPER, {})

  const blockOrder = new Map([['p_a', 0], ['p_b', 1]])

  // Hit-test middle of second line
  const a2 = res.lineAnchors[1]
  const hit = hitTestStrokeLayout(res, 0, a2.x + 0.01, a2.y + a2.h * 0.5)
  assert.equal(hit.point.blockId, 'p_b')
  assert.equal(hit.point.offset, 0)

  // Locate caret at end of first line & move down vertically to second line
  const endLoc = locateCaret(res, { blockId: 'p_a', offset: 5 })
  assert.ok(endLoc !== null)
  const down = moveCaretVertical(res, { blockId: 'p_a', offset: 5 }, 'down')
  assert.ok(down !== null)
  assert.equal(down!.point.blockId, 'p_b')

  // Home / End on line
  const home = moveCaretLineEdge(res, { blockId: 'p_b', offset: 3 }, 'home')
  assert.equal(home?.point.offset, 0)
  const end = moveCaretLineEdge(res, { blockId: 'p_b', offset: 3 }, 'end')
  assert.equal(end?.point.offset, 5)

  // Multi-block selection geometry produces 2 line rects
  const geom = computeSelectionGeometry(
    res,
    0,
    { blockId: 'p_a', offset: 1 },
    { blockId: 'p_b', offset: 3 },
    blockOrder,
  )
  assert.equal(geom.caret, null)
  assert.equal(geom.rects.length, 2)
})

test('Multi-page overflow pagination via splitBlock produces clean page 2 anchors', () => {
  let doc: FlowDocumentV2 = { version: 2, blocks: [createEmptyParagraph({ id: 'p0' })] }
  let sel = { anchor: { blockId: 'p0', offset: 0 }, focus: { blockId: 'p0', offset: 0 } }
  for (let i = 0; i < 24; i++) {
    const r = splitBlock(doc, sel)
    doc = r.doc
    sel = r.selection
  }
  const res = layoutFlowDocV2(makeFlowEl(doc), doc, A4_PAPER, {})
  assert.equal(res.pages.length, 2)
  assert.equal(res.lineAnchors.length, 25)
  assert.equal(res.lineAnchors[20].page, 1)
})

test('Table block renders cell anchors and supports per-cell hit-testing', () => {
  const tbl: TableBlock = {
    id: 'tbl_1',
    type: 'table',
    border: 'grid',
    rows: [
      {
        id: 'r0',
        isHeader: true,
        cells: [
          { id: 'c00', runs: [{ type: 'text', text: 'H1' }] },
          { id: 'c01', runs: [{ type: 'text', text: 'H2' }] },
        ],
      },
      {
        id: 'r1',
        cells: [
          { id: 'c10', runs: [{ type: 'text', text: 'A' }] },
          { id: 'c11', runs: [{ type: 'text', text: 'B' }] },
        ],
      },
    ],
  }
  const doc: FlowDocumentV2 = { version: 2, blocks: [tbl] }
  const res = layoutFlowDocV2(makeFlowEl(doc), doc, A4_PAPER, {})
  assert.equal(res.lineAnchors.length, 4)
  const cell11 = res.lineAnchors.find((a) => a.cell?.row === 1 && a.cell?.col === 1)
  assert.ok(cell11, 'expected cell (1,1) anchor')
  const hit = hitTestStrokeLayout(res, 0, cell11!.x + 0.1, cell11!.y + cell11!.h * 0.5)
  assert.deepEqual(hit.point.cell, { row: 1, col: 1 })
})

console.log(`\nAll ${passed} Track C engine tests passed!`)
