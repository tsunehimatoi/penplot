/**
 * Document selection, point arithmetic, inline offset <-> run index mapping,
 * and grapheme-cluster-safe cursor stepping for FlowDocumentV2.
 */
import type {
  DocBlock,
  FlowDocumentV2,
  InlineNode,
  RunStyleOverride,
  TextMarks,
} from './schema'

export interface CellCoord {
  row: number
  col: number
}

export interface DocPoint {
  blockId: string
  offset: number
  cell?: CellCoord
}

export interface DocSelection {
  anchor: DocPoint
  focus: DocPoint
  stickyX?: number
  /** Active marks toggled on a collapsed caret; applied to the next inserted text. */
  pendingMarks?: TextMarks | null
  /** Active run style override toggled on a collapsed caret. */
  pendingStyle?: RunStyleOverride | null
}

export interface RunPosition {
  runIndex: number
  innerOffset: number
  node: InlineNode
}

// ------------------------------------------------------------------ Inline length & offsets

export function inlineNodeLength(node: InlineNode): number {
  return node.type === 'text' ? node.text.length : 1
}

export function runsLength(runs: readonly InlineNode[]): number {
  let len = 0
  for (let i = 0; i < runs.length; i++) {
    len += inlineNodeLength(runs[i])
  }
  return len
}

export function blockContentLength(block: DocBlock, cell?: CellCoord): number {
  switch (block.type) {
    case 'paragraph':
      return runsLength(block.runs)
    case 'code':
      return block.code.length
    case 'table': {
      if (cell) {
        const target = block.rows[cell.row]?.cells[cell.col]
        return target ? runsLength(target.runs) : 0
      }
      return 1
    }
    case 'math':
    case 'chart':
    case 'svg':
    case 'hr':
    case 'pageBreak':
      return 1
  }
}

export function getBlockIndex(doc: FlowDocumentV2, blockId: string): number {
  return doc.blocks.findIndex((b) => b.id === blockId)
}

export function getBlockById(doc: FlowDocumentV2, blockId: string): DocBlock | undefined {
  return doc.blocks.find((b) => b.id === blockId)
}

export function getRunsAtPoint(doc: FlowDocumentV2, point: DocPoint): InlineNode[] | null {
  const blk = getBlockById(doc, point.blockId)
  if (!blk) return null
  if (blk.type === 'paragraph') return blk.runs
  if (blk.type === 'table' && point.cell) {
    return blk.rows[point.cell.row]?.cells[point.cell.col]?.runs ?? null
  }
  return null
}

// ------------------------------------------------------------------ Run <-> Offset mapping

/**
 * Map a character offset inside an inline run array to `(runIndex, innerOffset)`.
 * When `offset === totalLength`, returns the end of the last run (or `null` if `runs` is empty).
 */
export function offsetToRunPosition(runs: readonly InlineNode[], offset: number): RunPosition | null {
  if (runs.length === 0) return null
  let pos = Math.max(0, offset)
  for (let i = 0; i < runs.length; i++) {
    const node = runs[i]
    const len = inlineNodeLength(node)
    if (pos < len || (pos === len && i === runs.length - 1)) {
      return { runIndex: i, innerOffset: pos, node }
    }
    pos -= len
  }
  const lastIdx = runs.length - 1
  const last = runs[lastIdx]
  return { runIndex: lastIdx, innerOffset: inlineNodeLength(last), node: last }
}

export function runPositionToOffset(
  runs: readonly InlineNode[],
  runIndex: number,
  innerOffset: number,
): number {
  let acc = 0
  const clampedIdx = Math.max(0, Math.min(runIndex, runs.length))
  for (let i = 0; i < clampedIdx; i++) {
    acc += inlineNodeLength(runs[i])
  }
  if (clampedIdx < runs.length) {
    acc += Math.max(0, Math.min(innerOffset, inlineNodeLength(runs[clampedIdx])))
  }
  return acc
}

export function inlineNodeAtOffset(
  runs: readonly InlineNode[],
  offset: number,
): { node: InlineNode; start: number; end: number; runIndex: number } | null {
  let acc = 0
  for (let i = 0; i < runs.length; i++) {
    const node = runs[i]
    const len = inlineNodeLength(node)
    const end = acc + len
    if (offset >= acc && offset < end) {
      return { node, start: acc, end, runIndex: i }
    }
    acc = end
  }
  return null
}

/**
 * Resolve active inline marks/style at a collapsed caret offset.
 * Prefers the text run immediately preceding the caret (Word behavior) when `offset > 0`.
 */
export function marksAtOffset(
  runs: readonly InlineNode[],
  offset: number,
): { marks?: TextMarks; style?: RunStyleOverride } {
  if (runs.length === 0) return {}
  if (offset > 0) {
    const prev = inlineNodeAtOffset(runs, offset - 1)
    if (prev && prev.node.type === 'text') {
      return { marks: prev.node.marks, style: prev.node.style }
    }
  }
  const at = inlineNodeAtOffset(runs, offset)
  if (at && at.node.type === 'text') {
    return { marks: at.node.marks, style: at.node.style }
  }
  return {}
}

// ------------------------------------------------------------------ Point & Selection comparison

export function pointsEqual(a: DocPoint, b: DocPoint): boolean {
  return (
    a.blockId === b.blockId &&
    a.offset === b.offset &&
    (a.cell?.row ?? -1) === (b.cell?.row ?? -1) &&
    (a.cell?.col ?? -1) === (b.cell?.col ?? -1)
  )
}

export function isCollapsed(sel: DocSelection): boolean {
  return pointsEqual(sel.anchor, sel.focus)
}

export function comparePoints(doc: FlowDocumentV2, a: DocPoint, b: DocPoint): number {
  const ai = getBlockIndex(doc, a.blockId)
  const bi = getBlockIndex(doc, b.blockId)
  if (ai !== bi) return ai - bi
  const aRow = a.cell?.row ?? -1
  const bRow = b.cell?.row ?? -1
  if (aRow !== bRow) return aRow - bRow
  const aCol = a.cell?.col ?? -1
  const bCol = b.cell?.col ?? -1
  if (aCol !== bCol) return aCol - bCol
  return a.offset - b.offset
}

export function normalizeRange(
  doc: FlowDocumentV2,
  sel: DocSelection,
): { start: DocPoint; end: DocPoint; isBackward: boolean } {
  const cmp = comparePoints(doc, sel.anchor, sel.focus)
  if (cmp <= 0) {
    return { start: sel.anchor, end: sel.focus, isBackward: false }
  }
  return { start: sel.focus, end: sel.anchor, isBackward: true }
}

export function clampPoint(doc: FlowDocumentV2, pt: DocPoint): DocPoint {
  const blk = getBlockById(doc, pt.blockId) ?? doc.blocks[0]
  if (!blk) return { blockId: pt.blockId, offset: 0 }
  if (blk.type === 'table') {
    if (pt.cell && blk.rows.length > 0) {
      const row = Math.max(0, Math.min(pt.cell.row, blk.rows.length - 1))
      const cols = blk.rows[row].cells.length
      if (cols > 0) {
        const col = Math.max(0, Math.min(pt.cell.col, cols - 1))
        const maxOff = runsLength(blk.rows[row].cells[col].runs)
        return { blockId: blk.id, cell: { row, col }, offset: Math.max(0, Math.min(pt.offset, maxOff)) }
      }
    }
    return { blockId: blk.id, offset: Math.max(0, Math.min(pt.offset, 1)) }
  }
  const maxOff = blockContentLength(blk)
  return { blockId: blk.id, offset: Math.max(0, Math.min(pt.offset, maxOff)) }
}

export function clampSelection(doc: FlowDocumentV2, sel: DocSelection): DocSelection {
  return {
    anchor: clampPoint(doc, sel.anchor),
    focus: clampPoint(doc, sel.focus),
    ...(sel.stickyX !== undefined ? { stickyX: sel.stickyX } : {}),
    ...(sel.pendingMarks !== undefined ? { pendingMarks: sel.pendingMarks } : {}),
    ...(sel.pendingStyle !== undefined ? { pendingStyle: sel.pendingStyle } : {}),
  }
}

export function collapsedSelection(blockId: string, offset: number, cell?: CellCoord): DocSelection {
  const pt: DocPoint = cell ? { blockId, offset, cell } : { blockId, offset }
  return { anchor: pt, focus: pt }
}

export function firstEditablePoint(block: DocBlock): DocPoint {
  if (block.type === 'table' && block.rows[0]?.cells[0]) {
    return { blockId: block.id, offset: 0, cell: { row: 0, col: 0 } }
  }
  return { blockId: block.id, offset: 0 }
}

export function lastEditablePoint(block: DocBlock): DocPoint {
  if (block.type === 'table' && block.rows.length > 0) {
    const r = block.rows.length - 1
    const c = Math.max(0, block.rows[r].cells.length - 1)
    const cell = block.rows[r].cells[c]
    return { blockId: block.id, offset: cell ? runsLength(cell.runs) : 0, cell: { row: r, col: c } }
  }
  return { blockId: block.id, offset: blockContentLength(block) }
}

export function docStartSelection(doc: FlowDocumentV2): DocSelection {
  const first = doc.blocks[0]
  if (!first) return collapsedSelection('', 0)
  const pt = firstEditablePoint(first)
  return { anchor: pt, focus: pt }
}

export function docEndSelection(doc: FlowDocumentV2): DocSelection {
  const last = doc.blocks[doc.blocks.length - 1]
  if (!last) return collapsedSelection('', 0)
  const pt = lastEditablePoint(last)
  return { anchor: pt, focus: pt }
}

export function selectAllSelection(doc: FlowDocumentV2): DocSelection {
  const first = doc.blocks[0]
  const last = doc.blocks[doc.blocks.length - 1]
  if (!first || !last) return collapsedSelection('', 0)
  return { anchor: firstEditablePoint(first), focus: lastEditablePoint(last) }
}

export function getSelectedBlockIds(doc: FlowDocumentV2, sel: DocSelection): string[] {
  const { start, end } = normalizeRange(doc, sel)
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  if (si < 0 || ei < 0) return []
  const out: string[] = []
  for (let i = si; i <= ei; i++) out.push(doc.blocks[i].id)
  return out
}

// ------------------------------------------------------------------ Grapheme-safe cursor stepping

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

export function prevGraphemeOffset(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length))
  if (clamped <= 0) return 0
  if (graphemeSegmenter) {
    let prev = 0
    for (const seg of graphemeSegmenter.segment(text)) {
      if (seg.index >= clamped) break
      prev = seg.index
    }
    return prev
  }
  const prevCode = text.charCodeAt(clamped - 1)
  if (prevCode >= 0xdc00 && prevCode <= 0xdfff && clamped >= 2) {
    const hi = text.charCodeAt(clamped - 2)
    if (hi >= 0xd800 && hi <= 0xdbff) return clamped - 2
  }
  return clamped - 1
}

export function nextGraphemeOffset(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length))
  if (clamped >= text.length) return text.length
  if (graphemeSegmenter) {
    for (const seg of graphemeSegmenter.segment(text)) {
      const end = seg.index + seg.segment.length
      if (end > clamped) return end
    }
    return text.length
  }
  const code = text.charCodeAt(clamped)
  if (code >= 0xd800 && code <= 0xdbff && clamped + 1 < text.length) {
    const lo = text.charCodeAt(clamped + 1)
    if (lo >= 0xdc00 && lo <= 0xdfff) return clamped + 2
  }
  return clamped + 1
}

function stepRunsBackward(runs: readonly InlineNode[], offset: number): number {
  if (offset <= 0) return 0
  const hit = inlineNodeAtOffset(runs, offset - 1)
  if (!hit) return offset - 1
  if (hit.node.type === 'text') {
    const localOff = offset - hit.start
    return hit.start + prevGraphemeOffset(hit.node.text, localOff)
  }
  return hit.start
}

function stepRunsForward(runs: readonly InlineNode[], offset: number): number {
  const total = runsLength(runs)
  if (offset >= total) return total
  const hit = inlineNodeAtOffset(runs, offset)
  if (!hit) return Math.min(total, offset + 1)
  if (hit.node.type === 'text') {
    const localOff = offset - hit.start
    return hit.start + nextGraphemeOffset(hit.node.text, localOff)
  }
  return hit.end
}

export function stepPointBackward(doc: FlowDocumentV2, rawPt: DocPoint): DocPoint {
  const pt = clampPoint(doc, rawPt)
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return pt
  const blk = doc.blocks[bi]

  if (blk.type === 'paragraph') {
    if (pt.offset > 0) {
      return { blockId: blk.id, offset: stepRunsBackward(blk.runs, pt.offset) }
    }
    if (bi > 0) return lastEditablePoint(doc.blocks[bi - 1])
    return pt
  }

  if (blk.type === 'code') {
    if (pt.offset > 0) {
      return { blockId: blk.id, offset: prevGraphemeOffset(blk.code, pt.offset) }
    }
    if (bi > 0) return lastEditablePoint(doc.blocks[bi - 1])
    return pt
  }

  if (blk.type === 'table' && pt.cell) {
    const { row, col } = pt.cell
    const cell = blk.rows[row]?.cells[col]
    if (cell && pt.offset > 0) {
      return { blockId: blk.id, cell: { row, col }, offset: stepRunsBackward(cell.runs, pt.offset) }
    }
    if (col > 0) {
      const prevCell = blk.rows[row].cells[col - 1]
      return { blockId: blk.id, cell: { row, col: col - 1 }, offset: runsLength(prevCell.runs) }
    }
    if (row > 0) {
      const prevCol = blk.rows[row - 1].cells.length - 1
      const prevCell = blk.rows[row - 1].cells[prevCol]
      return { blockId: blk.id, cell: { row: row - 1, col: prevCol }, offset: runsLength(prevCell.runs) }
    }
    if (bi > 0) return lastEditablePoint(doc.blocks[bi - 1])
    return pt
  }

  // Atomic block
  if (pt.offset > 0) return { blockId: blk.id, offset: 0 }
  if (bi > 0) return lastEditablePoint(doc.blocks[bi - 1])
  return pt
}

export function stepPointForward(doc: FlowDocumentV2, rawPt: DocPoint): DocPoint {
  const pt = clampPoint(doc, rawPt)
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return pt
  const blk = doc.blocks[bi]

  if (blk.type === 'paragraph') {
    const total = runsLength(blk.runs)
    if (pt.offset < total) {
      return { blockId: blk.id, offset: stepRunsForward(blk.runs, pt.offset) }
    }
    if (bi + 1 < doc.blocks.length) return firstEditablePoint(doc.blocks[bi + 1])
    return pt
  }

  if (blk.type === 'code') {
    if (pt.offset < blk.code.length) {
      return { blockId: blk.id, offset: nextGraphemeOffset(blk.code, pt.offset) }
    }
    if (bi + 1 < doc.blocks.length) return firstEditablePoint(doc.blocks[bi + 1])
    return pt
  }

  if (blk.type === 'table' && pt.cell) {
    const { row, col } = pt.cell
    const cell = blk.rows[row]?.cells[col]
    const total = cell ? runsLength(cell.runs) : 0
    if (cell && pt.offset < total) {
      return { blockId: blk.id, cell: { row, col }, offset: stepRunsForward(cell.runs, pt.offset) }
    }
    if (col + 1 < blk.rows[row].cells.length) {
      return { blockId: blk.id, cell: { row, col: col + 1 }, offset: 0 }
    }
    if (row + 1 < blk.rows.length) {
      return { blockId: blk.id, cell: { row: row + 1, col: 0 }, offset: 0 }
    }
    if (bi + 1 < doc.blocks.length) return firstEditablePoint(doc.blocks[bi + 1])
    return pt
  }

  // Atomic block
  if (pt.offset < 1) return { blockId: blk.id, offset: 1 }
  if (bi + 1 < doc.blocks.length) return firstEditablePoint(doc.blocks[bi + 1])
  return pt
}
