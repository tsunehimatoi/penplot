/**
 * Comprehensive unit tests for FlowDocumentV2 schema, shared metrics/PRNG,
 * selection, Word-like transactions, converters, clipboard, and structural-sharing store.
 *
 * Run with: `npx jiti src/features/studio/doc/__tests__/transactions.test.ts`
 */
import {
  charCategory,
  collapsedSelection,
  computeGlyphAdvance,
  computeListCounters,
  createEmptyDocV2,
  createEmptyParagraph,
  deleteBackward,
  deleteForward,
  docV2ExtractChars,
  docV2ToPlainText,
  docV2UsedVariables,
  hashBlockSeed,
  indentList,
  insertBlockMath,
  insertChartBlock,
  insertCodeBlock,
  insertDocumentFragment,
  insertHr,
  insertInlineMath,
  insertLineBreak,
  insertPageBreak,
  insertSvgBlock,
  insertTable,
  insertText,
  mulberry32,
  NO_LINE_START,
  normalizeDocV2,
  parseClipboardData,
  PENPLOT_CLIPBOARD_MIME,
  plainToDocV2,
  readActiveFormatV2,
  runsLength,
  selectAllSelection,
  serializeClipboard,
  setBlockAlign,
  setParagraphStyle,
  setRunStyle,
  SPACE_WIDTH_EM,
  splitBlock,
  stepPointBackward,
  stepPointForward,
  tableAddCol,
  tableAddRow,
  tableDeleteCol,
  tableDeleteRow,
  tableNavigateTab,
  tableSetBorder,
  toggleList,
  toggleMark,
  toggleQuote,
  updateInlineMath,
  updateMathBlock,
  type FlowDocumentV2,
  type ParagraphBlock,
  type TableBlock,
} from '../index'
import { makeFlow, upgradeLegacyProjectDoc } from '../../model'
import { useStudio } from '../../store'

// ------------------------------------------------------------------ Lightweight test harness

let passed = 0
let failed = 0

function assert(cond: unknown, msg = 'assertion failed'): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`)
}

function assertEq<T>(actual: T, expected: T, label = ''): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) {
    throw new Error(`${label ? `${label}: ` : ''}expected ${b}, got ${a}`)
  }
}

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name}`)
    console.error(`        ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ------------------------------------------------------------------ 1. Shared Metrics & PRNG

console.log('\n[FlowDocumentV2 Unit Tests]')

test('hashBlockSeed & mulberry32 are deterministic uint32/float sequences', () => {
  const s1 = hashBlockSeed(42, 'p_1')
  const s2 = hashBlockSeed(42, 'p_1')
  const s3 = hashBlockSeed(42, 'p_2')
  assert(s1 === s2, 'same input produces identical hash')
  assert(s1 !== s3, 'different blockId produces different hash')
  assert(Number.isInteger(s1) && s1 >= 0 && s1 <= 0xffffffff, 'unsigned uint32')

  const rA = mulberry32(s1)
  const rB = mulberry32(s1)
  for (let i = 0; i < 10; i++) {
    const a = rA()
    const b = rB()
    assert(a === b, `draw ${i} identical`)
    assert(a >= 0 && a < 1, `draw ${i} in [0, 1)`)
  }
})

test('shared metrics constants & charCategory & computeGlyphAdvance match backend rules', () => {
  assertEq(SPACE_WIDTH_EM.get(' '), 0.3, 'ASCII space width')
  assertEq(SPACE_WIDTH_EM.get('\t'), 0.6, 'tab width')
  assertEq(SPACE_WIDTH_EM.get('\u3000'), 1.0, 'ideographic space')
  assertEq(SPACE_WIDTH_EM.get('\u200b'), 0.0, 'zero-width space')
  assert(NO_LINE_START.has('，') && NO_LINE_START.has('。'), 'kinsoku punctuation')

  assertEq(charCategory('A'), 'en')
  assertEq(charCategory('9'), 'en')
  assertEq(charCategory('汉'), 'zh')
  assertEq(charCategory('，'), 'symbol')

  const res = computeGlyphAdvance({
    ch: 'A',
    minX: -0.5,
    maxX: 3.0,
    glyphAdvance: 2.0,
    hasAdvance: true,
    refSize: 1000,
    lineHMm: 10,
    effSize: 1,
  })
  assertEq(res.shift, 0.5, 'negative minX shifted right')
  assert(res.adv >= 3.5, 'ASCII alnum preserves right edge max(adv, maxX + shift)')
})

// ------------------------------------------------------------------ 2. Literal Text & Structural Sharing

test('insertText is 100% literal — zero Markdown auto-numbering/heading/formula conversion', () => {
  const doc0 = createEmptyDocV2()
  const p0Id = doc0.blocks[0].id
  let res = insertText(doc0, collapsedSelection(p0Id, 0), '1. 第一项')
  const blk0 = res.doc.blocks[0] as ParagraphBlock
  assertEq(blk0.style, 'normal', 'stays normal')
  assertEq(blk0.list ?? null, null, 'no auto ordered list')
  assertEq(blk0.runs, [{ type: 'text', text: '1. 第一项' }], 'literal 1. text')

  res = splitBlock(res.doc, res.selection)
  res = insertText(res.doc, res.selection, '# 不是标题 - 也不是列表 $E=mc^2$ a^2')
  const blk1 = res.doc.blocks[1] as ParagraphBlock
  assertEq(blk1.style, 'normal', '# does not create heading')
  assertEq(blk1.list ?? null, null, '- does not create list')
  assertEq(blk1.runs.length, 1, 'no auto-materialized formula run')
  assertEq(blk1.runs[0], { type: 'text', text: '# 不是标题 - 也不是列表 $E=mc^2$ a^2' })
})

test('structural sharing preserves unchanged block references on insertText', () => {
  const p0 = createEmptyParagraph({ id: 'b0', runs: [{ type: 'text', text: 'unchanged' }] })
  const p1 = createEmptyParagraph({ id: 'b1', runs: [{ type: 'text', text: 'edit me' }] })
  const doc: FlowDocumentV2 = { version: 2, blocks: [p0, p1] }
  const res = insertText(doc, collapsedSelection('b1', 7), '!')
  assert(res.doc.blocks[0] === p0, 'untouched block keeps exact reference')
  assert(res.doc.blocks[1] !== p1, 'edited block is cloned')
  assertEq(res.dirtyBlockIds, ['b1'])
})

// ------------------------------------------------------------------ 3. Enter (splitBlock) Rules

test('Enter after list item creates a PLAIN normal paragraph (NO auto-list continuation)', () => {
  const p0 = createEmptyParagraph({ id: 'l1', runs: [{ type: 'text', text: '项目一' }] })
  let doc: FlowDocumentV2 = { version: 2, blocks: [p0] }
  let res = toggleList(doc, collapsedSelection('l1', 3), 'ordered')
  assert((res.doc.blocks[0] as ParagraphBlock).list?.kind === 'ordered', 'item 1 is ordered list')

  // Press Enter at end of ordered list item
  res = splitBlock(res.doc, collapsedSelection('l1', 3))
  assertEq(res.doc.blocks.length, 2, 'two blocks after Enter')
  assertEq((res.doc.blocks[0] as ParagraphBlock).list?.kind, 'ordered', 'first stays ordered')
  const second = res.doc.blocks[1] as ParagraphBlock
  assertEq(second.style, 'normal', 'second is normal')
  assertEq(second.list ?? null, null, 'second has NO list marker!')
  assertEq(second.runs, [], 'second has empty runs (no <br> placeholder!)')
  assertEq(res.selection.focus, { blockId: second.id, offset: 0 })

  // Same check for bullet list
  res = toggleList(res.doc, collapsedSelection(second.id, 0), 'bullet')
  res = insertText(res.doc, res.selection, '无序项')
  res = splitBlock(res.doc, res.selection)
  const third = res.doc.blocks[2] as ParagraphBlock
  assertEq(third.list ?? null, null, 'Enter after bullet item produces plain paragraph')
})

test('Enter on H1 at start inserts plain paragraph ABOVE keeping H1 intact (no H1 forehead!)', () => {
  const h1 = createEmptyParagraph({ id: 'h1', style: 'h1', runs: [{ type: 'text', text: '主标题' }] })
  const doc: FlowDocumentV2 = { version: 2, blocks: [h1] }

  // Enter at offset 0 of non-empty H1
  let res = splitBlock(doc, collapsedSelection('h1', 0))
  assertEq(res.doc.blocks.length, 2)
  assertEq((res.doc.blocks[0] as ParagraphBlock).style, 'normal', 'inserted block above is normal')
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs, [], 'inserted block above is empty')
  assertEq((res.doc.blocks[1] as ParagraphBlock).style, 'h1', 'H1 stays intact below')
  assertEq((res.doc.blocks[1] as ParagraphBlock).id, 'h1')
  assertEq(res.selection.focus, { blockId: 'h1', offset: 0 })

  // Enter at end of H1 -> creates plain normal paragraph below
  res = splitBlock(doc, collapsedSelection('h1', 3))
  assertEq((res.doc.blocks[0] as ParagraphBlock).style, 'h1')
  assertEq((res.doc.blocks[1] as ParagraphBlock).style, 'normal', 'new block after H1 is normal')
  assertEq((res.doc.blocks[1] as ParagraphBlock).runs, [])
})

// ------------------------------------------------------------------ 4. Backspace Rules

test('Backspace right after bullet/number (offset 0) directly deletes marker itself without merging', () => {
  const p0 = createEmptyParagraph({ id: 'p0', runs: [{ type: 'text', text: '上一段' }] })
  const p1 = createEmptyParagraph({
    id: 'p1',
    list: { kind: 'bullet', level: 0, listId: 'lst1' },
    runs: [{ type: 'text', text: '列表内容' }],
  })
  const doc: FlowDocumentV2 = { version: 2, blocks: [p0, p1] }

  // 1st Backspace at offset 0 of list item -> deletes bullet marker only!
  let res = deleteBackward(doc, collapsedSelection('p1', 0))
  assertEq(res.doc.blocks.length, 2, 'still 2 blocks (did NOT merge!)')
  assertEq((res.doc.blocks[1] as ParagraphBlock).list ?? null, null, 'bullet removed')
  assertEq((res.doc.blocks[1] as ParagraphBlock).runs, [{ type: 'text', text: '列表内容' }], 'text preserved')
  assertEq(res.selection.focus, { blockId: 'p1', offset: 0 }, 'caret stays at offset 0')

  // 2nd Backspace at offset 0 of now-plain paragraph -> merges with previous paragraph
  res = deleteBackward(res.doc, res.selection)
  assertEq(res.doc.blocks.length, 1, 'merged into previous paragraph')
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs, [{ type: 'text', text: '上一段列表内容' }])
  assertEq(res.selection.focus, { blockId: 'p0', offset: 3 })
})

test('Backspace at offset 0 of quote decrements depth; on H1 converts to normal; never leaves empty H1', () => {
  const q = createEmptyParagraph({
    id: 'q1',
    style: 'h1',
    quoteDepth: 2,
    runs: [{ type: 'text', text: '引用标题' }],
  })
  let res = deleteBackward({ version: 2, blocks: [q] }, collapsedSelection('q1', 0))
  assertEq((res.doc.blocks[0] as ParagraphBlock).quoteDepth, 1, 'quoteDepth 2 -> 1')

  res = deleteBackward(res.doc, res.selection)
  assertEq((res.doc.blocks[0] as ParagraphBlock).quoteDepth ?? 0, 0, 'quoteDepth 1 -> 0')
  assertEq((res.doc.blocks[0] as ParagraphBlock).style, 'h1', 'still h1 until next backspace')

  res = deleteBackward(res.doc, res.selection)
  assertEq((res.doc.blocks[0] as ParagraphBlock).style, 'normal', 'h1 -> normal')

  // Deleting all chars in an H1 leaves runs: [] (zero <br> placeholders!)
  const h1 = createEmptyParagraph({ id: 'h', style: 'h1', runs: [{ type: 'text', text: 'A' }] })
  res = deleteBackward({ version: 2, blocks: [h1] }, collapsedSelection('h', 1))
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs, [], 'empty H1 has runs: []')
})

test('Select All + Backspace on a list clears document cleanly with NO orphaned list shell', () => {
  const b1 = createEmptyParagraph({
    id: 'a',
    list: { kind: 'ordered', level: 0, listId: 'L1', start: 2 },
    runs: [{ type: 'text', text: '第一项' }],
  })
  const b2 = createEmptyParagraph({
    id: 'b',
    list: { kind: 'ordered', level: 0, listId: 'L1' },
    runs: [{ type: 'text', text: '第二项' }],
  })
  const doc: FlowDocumentV2 = { version: 2, blocks: [b1, b2] }
  const res = deleteBackward(doc, selectAllSelection(doc))
  assertEq(res.doc.blocks.length, 1)
  const only = res.doc.blocks[0] as ParagraphBlock
  assertEq(only.style, 'normal')
  assertEq(only.list ?? null, null, 'no orphaned ordered list!')
  assertEq(only.runs, [])
})

test('deleteForward merges paragraphs and removes atomic blocks', () => {
  const p1 = createEmptyParagraph({ id: 'p1', runs: [{ type: 'text', text: 'AB' }] })
  const p2 = createEmptyParagraph({ id: 'p2', runs: [{ type: 'text', text: 'CD' }] })
  let res = deleteForward({ version: 2, blocks: [p1, p2] }, collapsedSelection('p1', 0))
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs, [{ type: 'text', text: 'B' }])

  res = deleteForward(res.doc, collapsedSelection('p1', 1))
  assertEq(res.doc.blocks.length, 1)
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs, [{ type: 'text', text: 'BCD' }])
})

// ------------------------------------------------------------------ 5. Lists, Counters, Marks & Graphemes

test('computeListCounters numbers contiguous ordered list items with start & nesting', () => {
  const doc: FlowDocumentV2 = {
    version: 2,
    blocks: [
      createEmptyParagraph({ id: 'i1', list: { kind: 'ordered', level: 0, listId: 'L1', start: 3 }, runs: [{ type: 'text', text: 'a' }] }),
      createEmptyParagraph({ id: 'i2', list: { kind: 'ordered', level: 1, listId: 'L1' }, runs: [{ type: 'text', text: 'sub1' }] }),
      createEmptyParagraph({ id: 'i3', list: { kind: 'ordered', level: 0, listId: 'L1' }, runs: [{ type: 'text', text: 'b' }] }),
      createEmptyParagraph({ id: 'i4', list: { kind: 'ordered', level: 1, listId: 'L1' }, runs: [{ type: 'text', text: 'sub-reset' }] }),
    ],
  }
  const counts = computeListCounters(doc.blocks)
  assertEq(counts.get('i1'), 3)
  assertEq(counts.get('i2'), 1)
  assertEq(counts.get('i3'), 4)
  assertEq(counts.get('i4'), 1, 'nested level resets after parent level resumes')
})

test('toggleMark works on ranges, collapsed pendingMarks, and sup/sub mutual exclusion', () => {
  const p0 = createEmptyParagraph({ id: 'p0', runs: [{ type: 'text', text: 'Hello World' }] })
  let res = toggleMark({ version: 2, blocks: [p0] }, { anchor: { blockId: 'p0', offset: 0 }, focus: { blockId: 'p0', offset: 5 } }, 'bold')
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs, [
    { type: 'text', text: 'Hello', marks: { bold: true } },
    { type: 'text', text: ' World' },
  ])

  // Collapsed pendingMarks applies to subsequent typed text
  res = toggleMark(res.doc, collapsedSelection('p0', 11), 'italic')
  res = insertText(res.doc, res.selection, '!')
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs[2], { type: 'text', text: '!', marks: { italic: true } })

  // sup/sub mutual exclusion + setRunStyle
  const range = { anchor: { blockId: 'p0', offset: 6 }, focus: { blockId: 'p0', offset: 11 } }
  res = toggleMark(res.doc, range, 'sup')
  res = toggleMark(res.doc, range, 'sub')
  res = setRunStyle(res.doc, range, { scale: 1.2, fontId: 'f1' })
  const worldRun = (res.doc.blocks[0] as ParagraphBlock).runs[2]
  assert(worldRun.type === 'text')
  assertEq(worldRun.text, 'World')
  assertEq(worldRun.marks, { sub: true }, 'sub cleared sup')
  assertEq(worldRun.style, { fontId: 'f1', scale: 1.2 })
})

test('toggleList, indentList, setParagraphStyle, setBlockAlign, toggleQuote, readActiveFormatV2', () => {
  const doc = createEmptyDocV2()
  const id = doc.blocks[0].id
  let res = setParagraphStyle(doc, collapsedSelection(id, 0), 'h2')
  res = setBlockAlign(res.doc, res.selection, 'C')
  res = toggleQuote(res.doc, res.selection)
  res = toggleList(res.doc, res.selection, 'bullet')
  res = indentList(res.doc, res.selection, 1)

  const fmt = readActiveFormatV2(res.doc, res.selection)
  assertEq(fmt.style, 'h2')
  assertEq(fmt.align, 'C')
  assertEq(fmt.quoteDepth, 1)
  assertEq(fmt.listKind, 'bullet')
  assertEq(fmt.listLevel, 1)

  // Toggle style back to normal
  res = setParagraphStyle(res.doc, res.selection, 'h2', { toggle: true })
  assertEq((res.doc.blocks[0] as ParagraphBlock).style, 'normal')
})

test('grapheme-safe stepping handles surrogate-pair emoji cleanly', () => {
  const doc = normalizeDocV2({
    version: 2,
    blocks: [createEmptyParagraph({ id: 'e', runs: [{ type: 'text', text: 'A😀B' }] })],
  })
  const p1 = stepPointForward(doc, { blockId: 'e', offset: 0 })
  assertEq(p1.offset, 1, 'step over A')
  const p2 = stepPointForward(doc, p1)
  assertEq(p2.offset, 3, 'step over 2-code-unit emoji 😀')
  const pBack = stepPointBackward(doc, p2)
  assertEq(pBack.offset, 1, 'step back over emoji')

  const del = deleteBackward(doc, collapsedSelection('e', 3))
  assertEq((del.doc.blocks[0] as ParagraphBlock).runs, [{ type: 'text', text: 'AB' }], 'Backspace deletes full emoji')
})

// ------------------------------------------------------------------ 6. Tables, Math, Charts, SVG, Code, HR, PageBreak

test('table insert, cell editing, Enter -> lineBreak, Backspace at offset 0 no-op, Tab navigation & auto-append row', () => {
  let res = insertTable(createEmptyDocV2(), collapsedSelection('', 0), 2, 2)
  const tbl = res.doc.blocks[0] as TableBlock
  assertEq(tbl.type, 'table')
  assertEq(tbl.rows.length, 2)
  assertEq(tbl.rows[0].cells.length, 2)
  assertEq(res.selection.focus.cell, { row: 0, col: 0 })

  // Enter inside cell -> inserts lineBreak inside cell
  res = splitBlock(res.doc, collapsedSelection(tbl.id, 0, { row: 1, col: 0 }))
  const c10 = (res.doc.blocks[0] as TableBlock).rows[1].cells[0]
  assertEq(c10.runs, [{ type: 'lineBreak' }], 'Enter in table cell inserts lineBreak')

  // Backspace at offset 0 of cell -> no-op
  const beforeNoop = res.doc
  res = deleteBackward(res.doc, collapsedSelection(tbl.id, 0, { row: 1, col: 0 }))
  assert(res.doc === beforeNoop, 'Backspace at offset 0 in cell is a no-op')

  // Tab across cells -> at last cell appends a new row!
  res = tableNavigateTab(res.doc, collapsedSelection(tbl.id, 0, { row: 1, col: 0 }), false)
  assertEq(res.selection.focus.cell, { row: 1, col: 1 }, 'Tab moves to (1,1)')
  res = tableNavigateTab(res.doc, res.selection, false)
  assertEq((res.doc.blocks[0] as TableBlock).rows.length, 3, 'Tab on last cell appends row')
  assertEq(res.selection.focus.cell, { row: 2, col: 0 }, 'caret moves to new row col 0')

  // Shift+Tab moves back
  res = tableNavigateTab(res.doc, res.selection, true)
  assertEq(res.selection.focus.cell, { row: 1, col: 1 })

  // Add/delete row & col + set border
  res = tableAddCol(res.doc, res.selection, 'right')
  assertEq((res.doc.blocks[0] as TableBlock).rows[0].cells.length, 3)
  res = tableDeleteCol(res.doc, res.selection)
  assertEq((res.doc.blocks[0] as TableBlock).rows[0].cells.length, 2)
  res = tableAddRow(res.doc, res.selection, 'above')
  assertEq((res.doc.blocks[0] as TableBlock).rows.length, 4)
  res = tableDeleteRow(res.doc, res.selection)
  assertEq((res.doc.blocks[0] as TableBlock).rows.length, 3)
  res = tableSetBorder(res.doc, res.selection, null, ['top', 'bottom', 'horizontal'], tbl.id)
  assertEq((res.doc.blocks[0] as TableBlock).borderEdges, ['top', 'bottom', 'horizontal'])
})

test('inline math, block math, chart, svg, code, hr, pageBreak, Shift+Enter', () => {
  const doc0 = createEmptyDocV2()
  const pId = doc0.blocks[0].id
  let res = insertText(doc0, collapsedSelection(pId, 0), '公式:')
  res = insertInlineMath(res.doc, res.selection, 'E=mc^2', 'box')
  const p = res.doc.blocks[0] as ParagraphBlock
  assertEq(runsLength(p.runs), 4, '3 chars + 1 atomic inline math = length 4')
  const mathNode = p.runs[1]
  assert(mathNode.type === 'math')
  res = updateInlineMath(res.doc, res.selection, mathNode.id, { latex: 'a^2+b^2=c^2' })
  assertEq(((res.doc.blocks[0] as ParagraphBlock).runs[1] as Extract<typeof mathNode, { type: 'math' }>).latex, 'a^2+b^2=c^2')

  res = insertLineBreak(res.doc, res.selection)
  assertEq((res.doc.blocks[0] as ParagraphBlock).runs.at(-1), { type: 'lineBreak' })

  res = insertBlockMath(res.doc, res.selection, '\\frac{1}{2}')
  const mBlk = res.doc.blocks.find((b) => b.type === 'math')!
  assert(mBlk && mBlk.type === 'math')
  res = updateMathBlock(res.doc, res.selection, mBlk.id, { border: 'box', align: 'C' })
  assertEq((res.doc.blocks.find((b) => b.id === mBlk.id) as typeof mBlk).border, 'box')

  res = insertChartBlock(res.doc, res.selection, { type: 'bar', x: ['A'], series: [{ data: [1] }] }, 6)
  res = insertSvgBlock(res.doc, res.selection, '<svg viewBox="0 0 10 10"></svg>')
  res = insertCodeBlock(res.doc, res.selection, 'print(1)', 'python')
  res = insertHr(res.doc, res.selection)
  res = insertPageBreak(res.doc, res.selection)

  const types = new Set(res.doc.blocks.map((b) => b.type))
  for (const t of ['paragraph', 'math', 'chart', 'svg', 'code', 'hr', 'pageBreak'] as const) {
    assert(types.has(t), `contains block type ${t}`)
  }
})

// ------------------------------------------------------------------ 7. Converters & Clipboard

test('plainToDocV2, docV2ToPlainText, docV2ExtractChars, docV2UsedVariables', () => {
  const doc = plainToDocV2('你好 {{姓名}}\n1. 保持原样\f第二页')
  assertEq(doc.blocks.length, 4, '2 paras + 1 pageBreak + 1 para')
  assertEq(doc.blocks[2].type, 'pageBreak')
  assertEq(docV2UsedVariables(doc), ['姓名'])
  assertEq(docV2ToPlainText(doc, { 姓名: '张三' }), '你好 张三\n1. 保持原样\n\f\n第二页')
  assert(docV2ExtractChars(doc, { 姓名: '张三' }).includes('张三'), 'extracted chars include variable value')
})

test('structured clipboard JSON round-trips losslessly and plain paste stays literal', () => {
  const p = createEmptyParagraph({
    id: 'cp1',
    style: 'h2',
    align: 'C',
    runs: [
      { type: 'text', text: 'Bold', marks: { bold: true } },
      { type: 'math', id: 'm1', latex: 'x^2', border: 'box' },
    ],
  })
  const doc: FlowDocumentV2 = { version: 2, blocks: [p] }
  const clip = serializeClipboard(doc, selectAllSelection(doc))
  const parsed = parseClipboardData({
    getData: (mime) => (mime === PENPLOT_CLIPBOARD_MIME ? clip.json : mime === 'text/plain' ? clip.plain : ''),
  })
  assertEq(parsed.length, 1)
  assertEq((parsed[0] as ParagraphBlock).style, 'h2')
  assertEq((parsed[0] as ParagraphBlock).runs[0], { type: 'text', text: 'Bold', marks: { bold: true } })

  // Plain paste with Markdown-like syntax stays literal
  const literalBlocks = parseClipboardData({
    getData: (mime) => (mime === 'text/plain' ? '1. 列表\n# 标题' : ''),
  })
  assertEq(literalBlocks.length, 2)
  assertEq((literalBlocks[0] as ParagraphBlock).list ?? null, null)
  assertEq((literalBlocks[1] as ParagraphBlock).style, 'normal')

  // Fragment paste into empty doc
  const dst = createEmptyDocV2()
  const pasted = insertDocumentFragment(dst, collapsedSelection(dst.blocks[0].id, 0), parsed)
  assertEq((pasted.doc.blocks[0] as ParagraphBlock).style, 'h2')
})

// ------------------------------------------------------------------ 8. Store editFlowDocument & Undo/Redo

test('store.editFlowDocument uses structural sharing and undo/redo restores caret selection', () => {
  const flowEl = makeFlow('builtin')
  const otherPage = { id: 'p2', paper: null, origin: null, elements: [] }
  const project = {
    id: 'proj_test',
    name: 'Test',
    rev: 1,
    is_template: false,
    updated_at: 0,
    doc: {
      version: 1 as const,
      name: 'Test',
      variables: [],
      paper: { paper_id: 'a4-normal', spec: null },
      print: {},
      pages: [
        { id: 'p1', paper: null, origin: null, elements: [flowEl] },
        otherPage,
      ],
    },
  }

  useStudio.getState().load(project as never)
  const beforeDoc = useStudio.getState().doc!
  const beforeOtherPage = beforeDoc.pages[1]
  const el = beforeDoc.pages[0].elements[0]
  assert(el.type === 'flow_text' && el.props.document)

  const initSel = collapsedSelection(el.props.document.blocks[0].id, 0)
  useStudio.getState().setTextSelection(el.id, initSel)

  const tx1 = insertText(el.props.document, initSel, '第一行')
  useStudio.getState().editFlowDocument(el.id, tx1.doc, tx1.selection)

  const afterDoc = useStudio.getState().doc!
  assert(afterDoc.pages[1] === beforeOtherPage, 'untouched page keeps exact reference (no structuredClone!)')
  assertEq(useStudio.getState().textSelection?.selection.focus.offset, 3)

  // Undo restores doc + selection + pendingCaretRestore
  useStudio.getState().undo()
  const undoneEl = useStudio.getState().doc!.pages[0].elements[0]
  assert(undoneEl.type === 'flow_text' && undoneEl.props.document)
  assertEq(docV2ToPlainText(undoneEl.props.document), '')
  assertEq(useStudio.getState().textSelection?.selection.focus.offset, 0)
  assert(useStudio.getState().pendingCaretRestore !== null, 'pendingCaretRestore fired on undo')

  // Redo restores doc + selection
  useStudio.getState().redo()
  const redoneEl = useStudio.getState().doc!.pages[0].elements[0]
  assert(redoneEl.type === 'flow_text' && redoneEl.props.document)
  assertEq(docV2ToPlainText(redoneEl.props.document), '第一行')
  assertEq(useStudio.getState().textSelection?.selection.focus.offset, 3)

  useStudio.getState().close()
})

test('upgradeLegacyProjectDoc migrates legacy plain flow_text without mutating input', () => {
  const legacyDoc = {
    version: 1 as const,
    name: 'Legacy',
    variables: [],
    paper: { paper_id: 'a4-normal', spec: null },
    print: {},
    pages: [{
      id: 'p1',
      paper: null,
      origin: null,
      elements: [{
        id: 'f1',
        type: 'flow_text' as const,
        page_offset: 0,
        name: null,
        transform: { x: 0, y: 0, scale: 1, sx: 1, sy: 1, rotation: 0 },
        z: 0,
        locked: false,
        hidden: false,
        pen: 1,
        props: {
          text: '旧版文本\n第二行',
          format: 'plain' as const,
          text_size: 1,
          char_space: 0,
          align: 'L' as const,
          paragraph: { spe_type: 0, spe_value: 0, left: 0, right: 0 },
          jitter: {
            randomY: 0, randomRotate: [0, 0], randomFontSize: [1, 1], randomSpace: [1, 1],
            randomXScale: [1, 1], randomYScale: [1, 1], randomFirstPos: 0, simple: 0,
            widthAdd: 0, spaceWidthAdd: 0, tabWidthAdd: 0, baseLine: 1, chars: '，,.。',
          },
          missing_glyph: 'box' as const,
        },
      }],
    }],
  }
  const upgraded = upgradeLegacyProjectDoc(legacyDoc as never)
  const el = upgraded.pages[0].elements[0]
  assert(el.type === 'flow_text')
  assertEq(el.props.format, 'document_v2')
  assert(el.props.document && el.props.document.version === 2)
  assertEq(docV2ToPlainText(el.props.document), '旧版文本\n第二行')
  assertEq((legacyDoc.pages[0].elements[0].props as { format: string }).format, 'plain', 'input not mutated')
})

console.log(`\nResult: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  throw new Error(`${failed} test(s) failed`)
}
