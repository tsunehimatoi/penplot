/**
 * Pure immutable Word-like editing transactions for FlowDocumentV2.
 *
 * Uses structural sharing: ONLY clones touched blocks and arrays (never `structuredClone`).
 * Every transaction returns `{ doc, selection, dirtyBlockIds }`.
 */
import {
  createEmptyParagraph,
  marksEqual,
  newBlockId,
  normalizeMarks,
  normalizeRuns,
  normalizeRunStyle,
  type AlignKind,
  type ChartBlock,
  type CodeBlock,
  type DocBlock,
  type FlowDocumentV2,
  type HrBlock,
  type InlineMathNode,
  type InlineNode,
  type ListKind,
  type MathBlock,
  type PageBreakBlock,
  type ParagraphBlock,
  type ParagraphIndent,
  type ParagraphSpacing,
  type ParagraphStyle,
  type RunStyleOverride,
  type SvgBlock,
  type TableBlock,
  type TableBorderEdge,
  type TableBorderPreset,
  type TableCell,
  type TableRow,
  type TextMarks,
} from './schema'
import {
  blockContentLength,
  clampSelection,
  collapsedSelection,
  firstEditablePoint,
  getBlockIndex,
  getSelectedBlockIds,
  inlineNodeLength,
  isCollapsed,
  lastEditablePoint,
  marksAtOffset,
  nextGraphemeOffset,
  normalizeRange,
  prevGraphemeOffset,
  runsLength,
  type CellCoord,
  type DocPoint,
  type DocSelection,
} from './selection'

export interface TxResult {
  doc: FlowDocumentV2
  selection: DocSelection
  dirtyBlockIds: string[]
}

// ------------------------------------------------------------------ Run-level immutable helpers

export function sliceRuns(runs: readonly InlineNode[], start: number, end: number): InlineNode[] {
  const lo = Math.max(0, start)
  const hi = Math.max(lo, end)
  if (lo === hi || runs.length === 0) return []
  const out: InlineNode[] = []
  let pos = 0
  for (let i = 0; i < runs.length; i++) {
    const node = runs[i]
    const len = inlineNodeLength(node)
    const nodeEnd = pos + len
    if (nodeEnd > lo && pos < hi) {
      if (node.type === 'text') {
        const s = Math.max(0, lo - pos)
        const e = Math.min(len, hi - pos)
        const sub = node.text.slice(s, e)
        if (sub) {
          out.push({
            type: 'text',
            text: sub,
            ...(node.marks ? { marks: node.marks } : {}),
            ...(node.style ? { style: node.style } : {}),
          })
        }
      } else {
        out.push(node)
      }
    }
    pos = nodeEnd
    if (pos >= hi) break
  }
  return normalizeRuns(out)
}

export function spliceRuns(
  runs: readonly InlineNode[],
  start: number,
  end: number,
  inserted: readonly InlineNode[],
): InlineNode[] {
  const total = runsLength(runs)
  const lo = Math.max(0, Math.min(start, total))
  const hi = Math.max(lo, Math.min(end, total))
  const before = sliceRuns(runs, 0, lo)
  const after = sliceRuns(runs, hi, total)
  return normalizeRuns([...before, ...inserted, ...after])
}

function mapTextRunsInRange(
  runs: readonly InlineNode[],
  start: number,
  end: number,
  transform: (node: Extract<InlineNode, { type: 'text' }>) => Extract<InlineNode, { type: 'text' }>,
): InlineNode[] {
  const lo = Math.max(0, start)
  const hi = Math.max(lo, end)
  if (lo === hi || runs.length === 0) return [...runs]
  const out: InlineNode[] = []
  let pos = 0
  for (let i = 0; i < runs.length; i++) {
    const node = runs[i]
    const len = inlineNodeLength(node)
    const nodeEnd = pos + len
    if (node.type !== 'text' || nodeEnd <= lo || pos >= hi) {
      out.push(node)
    } else {
      const s = Math.max(0, lo - pos)
      const e = Math.min(len, hi - pos)
      if (s > 0) {
        out.push({
          type: 'text',
          text: node.text.slice(0, s),
          ...(node.marks ? { marks: node.marks } : {}),
          ...(node.style ? { style: node.style } : {}),
        })
      }
      out.push(
        transform({
          type: 'text',
          text: node.text.slice(s, e),
          ...(node.marks ? { marks: node.marks } : {}),
          ...(node.style ? { style: node.style } : {}),
        }),
      )
      if (e < len) {
        out.push({
          type: 'text',
          text: node.text.slice(e),
          ...(node.marks ? { marks: node.marks } : {}),
          ...(node.style ? { style: node.style } : {}),
        })
      }
    }
    pos = nodeEnd
  }
  return normalizeRuns(out)
}

function runsToPlainString(runs: readonly InlineNode[]): string {
  let out = ''
  for (const r of runs) {
    if (r.type === 'text') out += r.text
    else if (r.type === 'lineBreak') out += '\n'
    else if (r.type === 'variable') out += `{{${r.name}}}`
    else if (r.type === 'math') out += r.latex
  }
  return out
}

// ------------------------------------------------------------------ Structural-sharing doc helpers

function replaceBlock(doc: FlowDocumentV2, index: number, nextBlock: DocBlock): FlowDocumentV2 {
  const blocks = doc.blocks.slice()
  blocks[index] = nextBlock
  return { version: 2, blocks }
}

function updateTableCell(
  table: TableBlock,
  cell: CellCoord,
  fn: (c: TableCell) => TableCell,
): TableBlock {
  const row = table.rows[cell.row]
  if (!row || !row.cells[cell.col]) return table
  const nextCells = row.cells.slice()
  nextCells[cell.col] = fn(row.cells[cell.col])
  const nextRows = table.rows.slice()
  nextRows[cell.row] = { ...row, cells: nextCells }
  return { ...table, rows: nextRows }
}

function isAtomicBlock(blk: DocBlock): boolean {
  return (
    blk.type === 'math' ||
    blk.type === 'chart' ||
    blk.type === 'svg' ||
    blk.type === 'hr' ||
    blk.type === 'pageBreak'
  )
}

function ensureNonEmptyBlocks(blocks: DocBlock[]): { blocks: DocBlock[]; fallbackId?: string } {
  if (blocks.length > 0) return { blocks }
  const p = createEmptyParagraph()
  return { blocks: [p], fallbackId: p.id }
}

function insertBlockRelative(
  doc: FlowDocumentV2,
  sel: DocSelection,
  newBlock: DocBlock,
  opts: { ensureTrailingParagraph?: boolean; focusInserted?: boolean } = {},
): TxResult {
  const base = isCollapsed(sel) ? { doc, selection: clampSelection(doc, sel), dirtyBlockIds: [] } : deleteSelection(doc, sel)
  const curDoc = base.doc
  const pt = base.selection.focus
  const bi = getBlockIndex(curDoc, pt.blockId)
  if (bi < 0) return base
  const curBlk = curDoc.blocks[bi]
  const dirty = new Set<string>(base.dirtyBlockIds)
  dirty.add(newBlock.id)

  const blocks = curDoc.blocks.slice()
  let insertedIdx: number

  if (curBlk.type === 'paragraph' && curBlk.runs.length === 0 && !curBlk.list && curBlk.style === 'normal' && !curBlk.quoteDepth) {
    // Replace empty normal paragraph in place
    blocks[bi] = newBlock
    insertedIdx = bi
  } else if (curBlk.type === 'paragraph' && pt.offset > 0 && pt.offset < runsLength(curBlk.runs)) {
    // Split paragraph around inserted block
    const head: ParagraphBlock = { ...curBlk, runs: sliceRuns(curBlk.runs, 0, pt.offset) }
    const tail: ParagraphBlock = createEmptyParagraph({
      align: curBlk.align ?? undefined,
      runs: sliceRuns(curBlk.runs, pt.offset, runsLength(curBlk.runs)),
    })
    blocks.splice(bi, 1, head, newBlock, tail)
    dirty.add(head.id)
    dirty.add(tail.id)
    insertedIdx = bi + 1
  } else if (pt.offset === 0 && curBlk.type === 'paragraph' && curBlk.runs.length > 0) {
    blocks.splice(bi, 0, newBlock)
    insertedIdx = bi
  } else {
    blocks.splice(bi + 1, 0, newBlock)
    insertedIdx = bi + 1
  }

  let nextSel: DocSelection
  if (opts.focusInserted) {
    const focusPt = firstEditablePoint(newBlock)
    nextSel = { anchor: focusPt, focus: focusPt }
  } else if (opts.ensureTrailingParagraph) {
    const after = blocks[insertedIdx + 1]
    if (!after || after.type !== 'paragraph') {
      const trailing = createEmptyParagraph()
      blocks.splice(insertedIdx + 1, 0, trailing)
      dirty.add(trailing.id)
      nextSel = collapsedSelection(trailing.id, 0)
    } else {
      nextSel = collapsedSelection(after.id, 0)
    }
  } else {
    const after = blocks[insertedIdx + 1]
    if (after) {
      const f = firstEditablePoint(after)
      nextSel = { anchor: f, focus: f }
    } else {
      nextSel = collapsedSelection(newBlock.id, blockContentLength(newBlock))
    }
  }

  return { doc: { version: 2, blocks }, selection: nextSel, dirtyBlockIds: [...dirty] }
}

// ------------------------------------------------------------------ Delete Selection

export function deleteSelection(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const sel = clampSelection(doc, rawSel)
  if (isCollapsed(sel)) {
    return { doc, selection: sel, dirtyBlockIds: [] }
  }

  const { start, end } = normalizeRange(doc, sel)
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  if (si < 0 || ei < 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const startBlk = doc.blocks[si]
  const endBlk = doc.blocks[ei]

  // Check full-document select-all deletion -> clean empty paragraph (never leaves empty list!)
  const startAtDocBeginning =
    si === 0 &&
    start.offset === 0 &&
    (!start.cell || (start.cell.row === 0 && start.cell.col === 0))
  const endAtDocEnd =
    ei === doc.blocks.length - 1 &&
    end.offset >= blockContentLength(endBlk, end.cell) &&
    (endBlk.type !== 'table' ||
      !end.cell ||
      (end.cell.row === endBlk.rows.length - 1 &&
        end.cell.col === endBlk.rows[endBlk.rows.length - 1].cells.length - 1))

  if (startAtDocBeginning && endAtDocEnd) {
    const fresh = createEmptyParagraph()
    return {
      doc: { version: 2, blocks: [fresh] },
      selection: collapsedSelection(fresh.id, 0),
      dirtyBlockIds: [fresh.id],
    }
  }

  // Same block
  if (si === ei) {
    if (startBlk.type === 'paragraph') {
      const nextRuns = spliceRuns(startBlk.runs, start.offset, end.offset, [])
      const nextBlk: ParagraphBlock = { ...startBlk, runs: nextRuns }
      return {
        doc: replaceBlock(doc, si, nextBlk),
        selection: collapsedSelection(nextBlk.id, start.offset),
        dirtyBlockIds: [nextBlk.id],
      }
    }
    if (startBlk.type === 'code') {
      const nextCode = startBlk.code.slice(0, start.offset) + startBlk.code.slice(end.offset)
      const nextBlk: CodeBlock = { ...startBlk, code: nextCode }
      return {
        doc: replaceBlock(doc, si, nextBlk),
        selection: collapsedSelection(nextBlk.id, start.offset),
        dirtyBlockIds: [nextBlk.id],
      }
    }
    if (startBlk.type === 'table' && start.cell && end.cell) {
      if (start.cell.row === end.cell.row && start.cell.col === end.cell.col) {
        const nextTbl = updateTableCell(startBlk, start.cell, (c) => ({
          ...c,
          runs: spliceRuns(c.runs, start.offset, end.offset, []),
        }))
        return {
          doc: replaceBlock(doc, si, nextTbl),
          selection: collapsedSelection(nextTbl.id, start.offset, start.cell),
          dirtyBlockIds: [nextTbl.id],
        }
      }
      // Range across multiple cells inside the same table
      const nextRows = startBlk.rows.map((row, rIdx) => {
        if (rIdx < start.cell!.row || rIdx > end.cell!.row) return row
        const nextCells = row.cells.map((cell, cIdx) => {
          const isStart = rIdx === start.cell!.row && cIdx === start.cell!.col
          const isEnd = rIdx === end.cell!.row && cIdx === end.cell!.col
          const afterStart = rIdx > start.cell!.row || (rIdx === start.cell!.row && cIdx > start.cell!.col)
          const beforeEnd = rIdx < end.cell!.row || (rIdx === end.cell!.row && cIdx < end.cell!.col)
          if (isStart) return { ...cell, runs: sliceRuns(cell.runs, 0, start.offset) }
          if (isEnd) return { ...cell, runs: sliceRuns(cell.runs, end.offset, runsLength(cell.runs)) }
          if (afterStart && beforeEnd) return { ...cell, runs: [] }
          return cell
        })
        return { ...row, cells: nextCells }
      })
      const nextTbl: TableBlock = { ...startBlk, rows: nextRows }
      return {
        doc: replaceBlock(doc, si, nextTbl),
        selection: collapsedSelection(nextTbl.id, start.offset, start.cell),
        dirtyBlockIds: [nextTbl.id],
      }
    }
    // Atomic block selected [0..1]
    const remaining = doc.blocks.filter((_, idx) => idx !== si)
    const { blocks, fallbackId } = ensureNonEmptyBlocks(remaining)
    const focusBlk = blocks[Math.min(si, blocks.length - 1)]
    const pt = si > 0 && blocks[si - 1] ? lastEditablePoint(blocks[si - 1]) : firstEditablePoint(focusBlk)
    return {
      doc: { version: 2, blocks },
      selection: { anchor: pt, focus: pt },
      dirtyBlockIds: fallbackId ? [fallbackId] : [],
    }
  }

  // Multi-block deletion
  const dirty: string[] = []
  const prefixBlocks = doc.blocks.slice(0, si)
  const suffixBlocks = doc.blocks.slice(ei + 1)

  if (startBlk.type === 'paragraph' && endBlk.type === 'paragraph') {
    const mergedRuns = normalizeRuns([
      ...sliceRuns(startBlk.runs, 0, start.offset),
      ...sliceRuns(endBlk.runs, end.offset, runsLength(endBlk.runs)),
    ])
    const merged: ParagraphBlock = { ...startBlk, runs: mergedRuns }
    dirty.push(merged.id)
    return {
      doc: { version: 2, blocks: [...prefixBlocks, merged, ...suffixBlocks] },
      selection: collapsedSelection(merged.id, start.offset),
      dirtyBlockIds: dirty,
    }
  }

  if (startBlk.type === 'paragraph' && endBlk.type === 'code') {
    const tailText = endBlk.code.slice(end.offset)
    const mergedRuns = normalizeRuns([
      ...sliceRuns(startBlk.runs, 0, start.offset),
      ...(tailText ? [{ type: 'text' as const, text: tailText }] : []),
    ])
    const merged: ParagraphBlock = { ...startBlk, runs: mergedRuns }
    dirty.push(merged.id)
    return {
      doc: { version: 2, blocks: [...prefixBlocks, merged, ...suffixBlocks] },
      selection: collapsedSelection(merged.id, start.offset),
      dirtyBlockIds: dirty,
    }
  }

  if (startBlk.type === 'code' && endBlk.type === 'paragraph') {
    const tailPlain = runsToPlainString(sliceRuns(endBlk.runs, end.offset, runsLength(endBlk.runs)))
    const merged: CodeBlock = { ...startBlk, code: startBlk.code.slice(0, start.offset) + tailPlain }
    dirty.push(merged.id)
    return {
      doc: { version: 2, blocks: [...prefixBlocks, merged, ...suffixBlocks] },
      selection: collapsedSelection(merged.id, start.offset),
      dirtyBlockIds: dirty,
    }
  }

  // General mixed-block range deletion (e.g. spanning table / math / pageBreak)
  const kept: DocBlock[] = []
  let caretPt: DocPoint | null = null

  if (startBlk.type === 'paragraph') {
    const head: ParagraphBlock = { ...startBlk, runs: sliceRuns(startBlk.runs, 0, start.offset) }
    kept.push(head)
    dirty.push(head.id)
    caretPt = { blockId: head.id, offset: start.offset }
  } else if (startBlk.type === 'code') {
    const head: CodeBlock = { ...startBlk, code: startBlk.code.slice(0, start.offset) }
    kept.push(head)
    dirty.push(head.id)
    caretPt = { blockId: head.id, offset: start.offset }
  } else if (startBlk.type === 'table' && start.cell) {
    const nextRows = startBlk.rows.map((row, rIdx) => {
      if (rIdx < start.cell!.row) return row
      return {
        ...row,
        cells: row.cells.map((cell, cIdx) => {
          if (rIdx === start.cell!.row && cIdx < start.cell!.col) return cell
          if (rIdx === start.cell!.row && cIdx === start.cell!.col) {
            return { ...cell, runs: sliceRuns(cell.runs, 0, start.offset) }
          }
          return { ...cell, runs: [] }
        }),
      }
    })
    const head: TableBlock = { ...startBlk, rows: nextRows }
    kept.push(head)
    dirty.push(head.id)
    caretPt = { blockId: head.id, cell: start.cell, offset: start.offset }
  } else if (start.offset > 0) {
    kept.push(startBlk)
    caretPt = { blockId: startBlk.id, offset: 1 }
  }

  if (endBlk.type === 'paragraph') {
    const tailRuns = sliceRuns(endBlk.runs, end.offset, runsLength(endBlk.runs))
    if (tailRuns.length > 0 || kept.length === 0) {
      const tail: ParagraphBlock = { ...endBlk, runs: tailRuns }
      kept.push(tail)
      dirty.push(tail.id)
      if (!caretPt) caretPt = { blockId: tail.id, offset: 0 }
    }
  } else if (endBlk.type === 'code') {
    const tailCode = endBlk.code.slice(end.offset)
    if (tailCode.length > 0 || kept.length === 0) {
      const tail: CodeBlock = { ...endBlk, code: tailCode }
      kept.push(tail)
      dirty.push(tail.id)
      if (!caretPt) caretPt = { blockId: tail.id, offset: 0 }
    }
  } else if (endBlk.type === 'table' && end.cell) {
    const nextRows = endBlk.rows.map((row, rIdx) => {
      if (rIdx > end.cell!.row) return row
      return {
        ...row,
        cells: row.cells.map((cell, cIdx) => {
          if (rIdx === end.cell!.row && cIdx > end.cell!.col) return cell
          if (rIdx === end.cell!.row && cIdx === end.cell!.col) {
            return { ...cell, runs: sliceRuns(cell.runs, end.offset, runsLength(cell.runs)) }
          }
          return { ...cell, runs: [] }
        }),
      }
    })
    const tail: TableBlock = { ...endBlk, rows: nextRows }
    kept.push(tail)
    dirty.push(tail.id)
    if (!caretPt) caretPt = { blockId: tail.id, cell: end.cell, offset: 0 }
  } else if (end.offset === 0) {
    kept.push(endBlk)
    if (!caretPt) caretPt = { blockId: endBlk.id, offset: 0 }
  }

  const { blocks, fallbackId } = ensureNonEmptyBlocks([...prefixBlocks, ...kept, ...suffixBlocks])
  if (fallbackId) dirty.push(fallbackId)
  const finalPt = caretPt ?? firstEditablePoint(blocks[Math.min(si, blocks.length - 1)])
  return {
    doc: { version: 2, blocks },
    selection: { anchor: finalPt, focus: finalPt },
    dirtyBlockIds: dirty,
  }
}

// ------------------------------------------------------------------ Insert Text (100% literal)

/**
 * Insert literal text at the selection.
 * NEVER triggers Markdown auto-conversion (`1. `, `- `, `# `, `$x$`, `a^2` all stay literal).
 */
export function insertText(doc: FlowDocumentV2, rawSel: DocSelection, rawText: string): TxResult {
  const cleanText = rawText.replace(/\r\n?/g, '\n')
  const base = isCollapsed(rawSel)
    ? { doc, selection: clampSelection(doc, rawSel), dirtyBlockIds: [] }
    : deleteSelection(doc, rawSel)
  if (!cleanText) return base

  const curDoc = base.doc
  const sel = base.selection
  const pt = sel.focus
  const bi = getBlockIndex(curDoc, pt.blockId)
  if (bi < 0) return base
  const blk = curDoc.blocks[bi]
  const dirty = new Set<string>(base.dirtyBlockIds)

  if (blk.type === 'code') {
    const nextCode = blk.code.slice(0, pt.offset) + cleanText + blk.code.slice(pt.offset)
    const nextBlk: CodeBlock = { ...blk, code: nextCode }
    dirty.add(nextBlk.id)
    return {
      doc: replaceBlock(curDoc, bi, nextBlk),
      selection: collapsedSelection(nextBlk.id, pt.offset + cleanText.length),
      dirtyBlockIds: [...dirty],
    }
  }

  if (blk.type === 'table' && pt.cell) {
    const cell = blk.rows[pt.cell.row]?.cells[pt.cell.col]
    if (!cell) return base
    const inherited = marksAtOffset(cell.runs, pt.offset)
    const marks = normalizeMarks(sel.pendingMarks !== undefined ? sel.pendingMarks : inherited.marks)
    const style = normalizeRunStyle(sel.pendingStyle !== undefined ? sel.pendingStyle : inherited.style)
    const parts = cleanText.split('\n')
    const nodes: InlineNode[] = []
    let insertedLen = 0
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        nodes.push({ type: 'lineBreak' })
        insertedLen += 1
      }
      if (parts[i]) {
        nodes.push({
          type: 'text',
          text: parts[i],
          ...(marks ? { marks } : {}),
          ...(style ? { style } : {}),
        })
        insertedLen += parts[i].length
      }
    }
    const nextTbl = updateTableCell(blk, pt.cell, (c) => ({
      ...c,
      runs: spliceRuns(c.runs, pt.offset, pt.offset, nodes),
    }))
    dirty.add(nextTbl.id)
    return {
      doc: replaceBlock(curDoc, bi, nextTbl),
      selection: collapsedSelection(nextTbl.id, pt.offset + insertedLen, pt.cell),
      dirtyBlockIds: [...dirty],
    }
  }

  if (blk.type === 'paragraph') {
    const inherited = marksAtOffset(blk.runs, pt.offset)
    const marks = normalizeMarks(sel.pendingMarks !== undefined ? sel.pendingMarks : inherited.marks)
    const style = normalizeRunStyle(sel.pendingStyle !== undefined ? sel.pendingStyle : inherited.style)

    if (!cleanText.includes('\n')) {
      const node: InlineNode = {
        type: 'text',
        text: cleanText,
        ...(marks ? { marks } : {}),
        ...(style ? { style } : {}),
      }
      const nextBlk: ParagraphBlock = {
        ...blk,
        runs: spliceRuns(blk.runs, pt.offset, pt.offset, [node]),
      }
      dirty.add(nextBlk.id)
      return {
        doc: replaceBlock(curDoc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, pt.offset + cleanText.length),
        dirtyBlockIds: [...dirty],
      }
    }

    // Multi-line literal text -> split into plain paragraphs
    const lines = cleanText.split('\n')
    const headRuns = sliceRuns(blk.runs, 0, pt.offset)
    const tailRuns = sliceRuns(blk.runs, pt.offset, runsLength(blk.runs))
    const makeRun = (t: string): InlineNode[] =>
      t
        ? [{ type: 'text', text: t, ...(marks ? { marks } : {}), ...(style ? { style } : {}) }]
        : []

    const firstBlk: ParagraphBlock = {
      ...blk,
      runs: normalizeRuns([...headRuns, ...makeRun(lines[0])]),
    }
    dirty.add(firstBlk.id)
    const added: ParagraphBlock[] = []
    for (let i = 1; i < lines.length; i++) {
      const isLast = i === lines.length - 1
      const p = createEmptyParagraph({
        align: blk.align ?? undefined,
        runs: isLast ? [...makeRun(lines[i]), ...tailRuns] : makeRun(lines[i]),
      })
      dirty.add(p.id)
      added.push(p)
    }
    const blocks = curDoc.blocks.slice()
    blocks.splice(bi, 1, firstBlk, ...added)
    const lastAdded = added[added.length - 1]
    return {
      doc: { version: 2, blocks },
      selection: collapsedSelection(lastAdded.id, lines[lines.length - 1].length),
      dirtyBlockIds: [...dirty],
    }
  }

  // Atomic block -> insert new paragraph before (offset 0) or after (offset > 0)
  const lines = cleanText.split('\n')
  const newParas = lines.map((line) =>
    createEmptyParagraph({ runs: line ? [{ type: 'text', text: line }] : [] }),
  )
  for (const p of newParas) dirty.add(p.id)
  const blocks = curDoc.blocks.slice()
  blocks.splice(pt.offset === 0 ? bi : bi + 1, 0, ...newParas)
  const lastP = newParas[newParas.length - 1]
  return {
    doc: { version: 2, blocks },
    selection: collapsedSelection(lastP.id, lines[lines.length - 1].length),
    dirtyBlockIds: [...dirty],
  }
}

// ------------------------------------------------------------------ Split Block (Enter)

/**
 * Word-like `Enter` behavior matching user requirements:
 * - In list paragraph (`block.list != null`): ALWAYS creates a plain `normal` paragraph (`list: undefined`)
 *   below — NO automatic Markdown-style list continuation!
 * - In heading (`h1..h6`): at `offset === 0` of a non-empty heading, inserts a plain `normal` paragraph
 *   above keeping the heading intact; otherwise splits and sets the new second block `style: 'normal'`.
 * - In table cell: inserts a `lineBreak` inside the cell.
 * - In code block: inserts `\n`.
 */
export function splitBlock(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const base = isCollapsed(rawSel)
    ? { doc, selection: clampSelection(doc, rawSel), dirtyBlockIds: [] }
    : deleteSelection(doc, rawSel)
  const curDoc = base.doc
  const pt = base.selection.focus
  const bi = getBlockIndex(curDoc, pt.blockId)
  if (bi < 0) return base
  const blk = curDoc.blocks[bi]
  const dirty = new Set<string>(base.dirtyBlockIds)

  if (blk.type === 'table' && pt.cell) {
    return insertLineBreak(curDoc, base.selection)
  }

  if (blk.type === 'code') {
    const nextCode = blk.code.slice(0, pt.offset) + '\n' + blk.code.slice(pt.offset)
    const nextBlk: CodeBlock = { ...blk, code: nextCode }
    dirty.add(nextBlk.id)
    return {
      doc: replaceBlock(curDoc, bi, nextBlk),
      selection: collapsedSelection(nextBlk.id, pt.offset + 1),
      dirtyBlockIds: [...dirty],
    }
  }

  if (blk.type === 'paragraph') {
    const total = runsLength(blk.runs)
    // Heading at offset 0 with text: insert plain paragraph ABOVE keeping heading intact (no empty H1 forehead!)
    if (blk.style !== 'normal' && pt.offset === 0 && total > 0) {
      const above = createEmptyParagraph()
      const blocks = curDoc.blocks.slice()
      blocks.splice(bi, 0, above)
      dirty.add(above.id)
      return {
        doc: { version: 2, blocks },
        selection: collapsedSelection(blk.id, 0),
        dirtyBlockIds: [...dirty],
      }
    }

    const headRuns = sliceRuns(blk.runs, 0, pt.offset)
    const tailRuns = sliceRuns(blk.runs, pt.offset, total)
    const firstBlk: ParagraphBlock = { ...blk, runs: headRuns }

    // List item OR heading -> new block below is ALWAYS plain `normal` paragraph with NO list!
    const isList = blk.list != null
    const isHeading = blk.style !== 'normal'
    const secondBlk = createEmptyParagraph({
      style: isHeading ? 'normal' : blk.style,
      align: isList || isHeading ? undefined : blk.align ?? undefined,
      quoteDepth: isList ? undefined : blk.quoteDepth,
      indent: isList || isHeading ? undefined : blk.indent ?? undefined,
      runs: tailRuns,
    })

    const blocks = curDoc.blocks.slice()
    blocks.splice(bi, 1, firstBlk, secondBlk)
    dirty.add(firstBlk.id)
    dirty.add(secondBlk.id)
    return {
      doc: { version: 2, blocks },
      selection: collapsedSelection(secondBlk.id, 0),
      dirtyBlockIds: [...dirty],
    }
  }

  // Atomic block -> insert empty normal paragraph before (offset 0) or after (offset > 0)
  const p = createEmptyParagraph()
  const blocks = curDoc.blocks.slice()
  blocks.splice(pt.offset === 0 ? bi : bi + 1, 0, p)
  dirty.add(p.id)
  return {
    doc: { version: 2, blocks },
    selection: collapsedSelection(p.id, 0),
    dirtyBlockIds: [...dirty],
  }
}

// ------------------------------------------------------------------ Insert Soft Line Break (Shift+Enter)

export function insertLineBreak(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const base = isCollapsed(rawSel)
    ? { doc, selection: clampSelection(doc, rawSel), dirtyBlockIds: [] }
    : deleteSelection(doc, rawSel)
  const curDoc = base.doc
  const pt = base.selection.focus
  const bi = getBlockIndex(curDoc, pt.blockId)
  if (bi < 0) return base
  const blk = curDoc.blocks[bi]
  const dirty = new Set<string>(base.dirtyBlockIds)

  if (blk.type === 'paragraph') {
    const nextBlk: ParagraphBlock = {
      ...blk,
      runs: spliceRuns(blk.runs, pt.offset, pt.offset, [{ type: 'lineBreak' }]),
    }
    dirty.add(nextBlk.id)
    return {
      doc: replaceBlock(curDoc, bi, nextBlk),
      selection: collapsedSelection(nextBlk.id, pt.offset + 1),
      dirtyBlockIds: [...dirty],
    }
  }

  if (blk.type === 'table' && pt.cell) {
    const nextTbl = updateTableCell(blk, pt.cell, (c) => ({
      ...c,
      runs: spliceRuns(c.runs, pt.offset, pt.offset, [{ type: 'lineBreak' }]),
    }))
    dirty.add(nextTbl.id)
    return {
      doc: replaceBlock(curDoc, bi, nextTbl),
      selection: collapsedSelection(nextTbl.id, pt.offset + 1, pt.cell),
      dirtyBlockIds: [...dirty],
    }
  }

  if (blk.type === 'code') {
    const nextBlk: CodeBlock = {
      ...blk,
      code: blk.code.slice(0, pt.offset) + '\n' + blk.code.slice(pt.offset),
    }
    dirty.add(nextBlk.id)
    return {
      doc: replaceBlock(curDoc, bi, nextBlk),
      selection: collapsedSelection(nextBlk.id, pt.offset + 1),
      dirtyBlockIds: [...dirty],
    }
  }

  return splitBlock(curDoc, base.selection)
}

// ------------------------------------------------------------------ Delete Backward (Backspace)

function prevInlineOffset(runs: readonly InlineNode[], offset: number): number {
  let pos = 0
  for (let i = 0; i < runs.length; i++) {
    const node = runs[i]
    const len = inlineNodeLength(node)
    const end = pos + len
    if (offset > pos && offset <= end) {
      if (node.type === 'text') {
        return pos + prevGraphemeOffset(node.text, offset - pos)
      }
      return pos
    }
    pos = end
  }
  return Math.max(0, offset - 1)
}

function nextInlineOffset(runs: readonly InlineNode[], offset: number): number {
  let pos = 0
  for (let i = 0; i < runs.length; i++) {
    const node = runs[i]
    const len = inlineNodeLength(node)
    const end = pos + len
    if (offset >= pos && offset < end) {
      if (node.type === 'text') {
        return pos + nextGraphemeOffset(node.text, offset - pos)
      }
      return end
    }
    pos = end
  }
  return runsLength(runs)
}

/**
 * Word-like `Backspace` behavior:
 * - Non-collapsed -> exact range deletion via `deleteSelection`.
 * - Collapsed at `offset === 0`:
 *   1. If `block.list != null` -> directly removes `list` (deletes bullet/number itself; caret stays at offset 0!).
 *   2. Else if `block.quoteDepth > 0` -> decrements `quoteDepth`.
 *   3. Else if `block.style !== 'normal'` -> converts `block.style = 'normal'`.
 *   4. Else if inside table cell -> no-op.
 *   5. Else merges with previous paragraph or removes previous atomic block.
 */
export function deleteBackward(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const sel = clampSelection(doc, rawSel)
  if (!isCollapsed(sel)) {
    return deleteSelection(doc, sel)
  }

  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const blk = doc.blocks[bi]

  if (blk.type === 'table' && pt.cell) {
    if (pt.offset === 0) return { doc, selection: sel, dirtyBlockIds: [] }
    const cell = blk.rows[pt.cell.row]?.cells[pt.cell.col]
    if (!cell) return { doc, selection: sel, dirtyBlockIds: [] }
    const prevOff = prevInlineOffset(cell.runs, pt.offset)
    const nextTbl = updateTableCell(blk, pt.cell, (c) => ({
      ...c,
      runs: spliceRuns(c.runs, prevOff, pt.offset, []),
    }))
    return {
      doc: replaceBlock(doc, bi, nextTbl),
      selection: collapsedSelection(nextTbl.id, prevOff, pt.cell),
      dirtyBlockIds: [nextTbl.id],
    }
  }

  if (blk.type === 'code') {
    if (pt.offset > 0) {
      const prevOff = prevGraphemeOffset(blk.code, pt.offset)
      const nextBlk: CodeBlock = {
        ...blk,
        code: blk.code.slice(0, prevOff) + blk.code.slice(pt.offset),
      }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, prevOff),
        dirtyBlockIds: [nextBlk.id],
      }
    }
    if (blk.code.length === 0) {
      const p = createEmptyParagraph({ id: blk.id })
      return {
        doc: replaceBlock(doc, bi, p),
        selection: collapsedSelection(p.id, 0),
        dirtyBlockIds: [p.id],
      }
    }
    return { doc, selection: sel, dirtyBlockIds: [] }
  }

  if (blk.type === 'paragraph') {
    if (pt.offset > 0) {
      const prevOff = prevInlineOffset(blk.runs, pt.offset)
      const nextBlk: ParagraphBlock = {
        ...blk,
        runs: spliceRuns(blk.runs, prevOff, pt.offset, []),
      }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, prevOff),
        dirtyBlockIds: [nextBlk.id],
      }
    }

    // offset === 0 priority rules:
    // 1. List marker -> delete marker itself!
    if (blk.list != null) {
      const { list: _removed, ...rest } = blk
      const nextBlk: ParagraphBlock = { ...rest }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, 0),
        dirtyBlockIds: [nextBlk.id],
      }
    }

    // 2. Quote depth -> decrement
    if ((blk.quoteDepth ?? 0) > 0) {
      const nextDepth = (blk.quoteDepth ?? 1) - 1
      const { quoteDepth: _q, ...rest } = blk
      const nextBlk: ParagraphBlock = nextDepth > 0 ? { ...rest, quoteDepth: nextDepth } : { ...rest }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, 0),
        dirtyBlockIds: [nextBlk.id],
      }
    }

    // 3. Heading -> convert to normal paragraph
    if (blk.style !== 'normal') {
      const nextBlk: ParagraphBlock = { ...blk, style: 'normal' }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, 0),
        dirtyBlockIds: [nextBlk.id],
      }
    }

    // 4. First block -> no-op
    if (bi === 0) return { doc, selection: sel, dirtyBlockIds: [] }

    // 5. Merge with previous block
    const prev = doc.blocks[bi - 1]
    if (prev.type === 'paragraph') {
      const prevLen = runsLength(prev.runs)
      const merged: ParagraphBlock = {
        ...prev,
        runs: normalizeRuns([...prev.runs, ...blk.runs]),
      }
      const blocks = doc.blocks.slice()
      blocks.splice(bi - 1, 2, merged)
      return {
        doc: { version: 2, blocks },
        selection: collapsedSelection(merged.id, prevLen),
        dirtyBlockIds: [merged.id],
      }
    }

    if (isAtomicBlock(prev)) {
      const blocks = doc.blocks.slice()
      blocks.splice(bi - 1, 1)
      return {
        doc: { version: 2, blocks },
        selection: collapsedSelection(blk.id, 0),
        dirtyBlockIds: [blk.id],
      }
    }

    // Previous is table or code: if current paragraph is empty, remove it and move caret to prev end
    if (blk.runs.length === 0) {
      const blocks = doc.blocks.slice()
      blocks.splice(bi, 1)
      const endPt = lastEditablePoint(prev)
      return {
        doc: { version: 2, blocks },
        selection: { anchor: endPt, focus: endPt },
        dirtyBlockIds: [],
      }
    }
    const endPt = lastEditablePoint(prev)
    return { doc, selection: { anchor: endPt, focus: endPt }, dirtyBlockIds: [] }
  }

  // Atomic block -> remove it
  const remaining = doc.blocks.filter((_, idx) => idx !== bi)
  const { blocks, fallbackId } = ensureNonEmptyBlocks(remaining)
  const targetPt =
    bi > 0 && blocks[bi - 1]
      ? lastEditablePoint(blocks[bi - 1])
      : firstEditablePoint(blocks[0])
  return {
    doc: { version: 2, blocks },
    selection: { anchor: targetPt, focus: targetPt },
    dirtyBlockIds: fallbackId ? [fallbackId] : [],
  }
}

// ------------------------------------------------------------------ Delete Forward (Delete)

export function deleteForward(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const sel = clampSelection(doc, rawSel)
  if (!isCollapsed(sel)) {
    return deleteSelection(doc, sel)
  }

  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const blk = doc.blocks[bi]

  if (blk.type === 'table' && pt.cell) {
    const cell = blk.rows[pt.cell.row]?.cells[pt.cell.col]
    if (!cell || pt.offset >= runsLength(cell.runs)) return { doc, selection: sel, dirtyBlockIds: [] }
    const nextOff = nextInlineOffset(cell.runs, pt.offset)
    const nextTbl = updateTableCell(blk, pt.cell, (c) => ({
      ...c,
      runs: spliceRuns(c.runs, pt.offset, nextOff, []),
    }))
    return {
      doc: replaceBlock(doc, bi, nextTbl),
      selection: collapsedSelection(nextTbl.id, pt.offset, pt.cell),
      dirtyBlockIds: [nextTbl.id],
    }
  }

  if (blk.type === 'code') {
    if (pt.offset < blk.code.length) {
      const nextOff = nextGraphemeOffset(blk.code, pt.offset)
      const nextBlk: CodeBlock = {
        ...blk,
        code: blk.code.slice(0, pt.offset) + blk.code.slice(nextOff),
      }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, pt.offset),
        dirtyBlockIds: [nextBlk.id],
      }
    }
    return { doc, selection: sel, dirtyBlockIds: [] }
  }

  if (blk.type === 'paragraph') {
    const total = runsLength(blk.runs)
    if (pt.offset < total) {
      const nextOff = nextInlineOffset(blk.runs, pt.offset)
      const nextBlk: ParagraphBlock = {
        ...blk,
        runs: spliceRuns(blk.runs, pt.offset, nextOff, []),
      }
      return {
        doc: replaceBlock(doc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, pt.offset),
        dirtyBlockIds: [nextBlk.id],
      }
    }

    if (bi + 1 >= doc.blocks.length) return { doc, selection: sel, dirtyBlockIds: [] }
    const next = doc.blocks[bi + 1]
    if (next.type === 'paragraph') {
      const merged: ParagraphBlock = {
        ...blk,
        runs: normalizeRuns([...blk.runs, ...next.runs]),
      }
      const blocks = doc.blocks.slice()
      blocks.splice(bi, 2, merged)
      return {
        doc: { version: 2, blocks },
        selection: collapsedSelection(merged.id, pt.offset),
        dirtyBlockIds: [merged.id],
      }
    }
    if (isAtomicBlock(next)) {
      const blocks = doc.blocks.slice()
      blocks.splice(bi + 1, 1)
      return {
        doc: { version: 2, blocks },
        selection: collapsedSelection(blk.id, pt.offset),
        dirtyBlockIds: [blk.id],
      }
    }
    return { doc, selection: sel, dirtyBlockIds: [] }
  }

  // Atomic block -> remove it
  const remaining = doc.blocks.filter((_, idx) => idx !== bi)
  const { blocks, fallbackId } = ensureNonEmptyBlocks(remaining)
  const targetPt = firstEditablePoint(blocks[Math.min(bi, blocks.length - 1)])
  return {
    doc: { version: 2, blocks },
    selection: { anchor: targetPt, focus: targetPt },
    dirtyBlockIds: fallbackId ? [fallbackId] : [],
  }
}

// ------------------------------------------------------------------ Block & Paragraph Formatting

export function toggleList(doc: FlowDocumentV2, rawSel: DocSelection, kind: ListKind): TxResult {
  const sel = clampSelection(doc, rawSel)
  const ids = getSelectedBlockIds(doc, sel)
  const idSet = new Set(ids)
  const targetIndices: number[] = []
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]
    if (idSet.has(b.id) && b.type === 'paragraph') targetIndices.push(i)
  }
  if (targetIndices.length === 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const allSameKind = targetIndices.every(
    (i) => (doc.blocks[i] as ParagraphBlock).list?.kind === kind,
  )

  // Inherit listId from immediately adjacent matching list block if enabling
  let sharedListId = newBlockId('lst')
  if (!allSameKind) {
    const firstIdx = targetIndices[0]
    const lastIdx = targetIndices[targetIndices.length - 1]
    const prev = firstIdx > 0 ? doc.blocks[firstIdx - 1] : null
    const next = lastIdx + 1 < doc.blocks.length ? doc.blocks[lastIdx + 1] : null
    if (prev?.type === 'paragraph' && prev.list?.kind === kind) {
      sharedListId = prev.list.listId
    } else if (next?.type === 'paragraph' && next.list?.kind === kind) {
      sharedListId = next.list.listId
    }
  }

  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  for (const idx of targetIndices) {
    const p = blocks[idx] as ParagraphBlock
    if (allSameKind) {
      const { list: _removed, ...rest } = p
      blocks[idx] = { ...rest }
    } else {
      blocks[idx] = {
        ...p,
        list: {
          kind,
          level: p.list?.level ?? 0,
          listId: sharedListId,
          ...(kind === 'ordered' && p.list?.start !== undefined ? { start: p.list.start } : {}),
        },
      }
    }
    dirty.push(p.id)
  }

  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

export function indentList(doc: FlowDocumentV2, rawSel: DocSelection, delta: 1 | -1): TxResult {
  const sel = clampSelection(doc, rawSel)
  const ids = new Set(getSelectedBlockIds(doc, sel))
  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (!ids.has(b.id) || b.type !== 'paragraph' || !b.list) continue
    const nextLevel = Math.max(0, Math.min(8, b.list.level + delta))
    if (nextLevel === b.list.level) continue
    blocks[i] = { ...b, list: { ...b.list, level: nextLevel } }
    dirty.push(b.id)
  }
  if (dirty.length === 0) return { doc, selection: sel, dirtyBlockIds: [] }
  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

export function setParagraphStyle(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  style: ParagraphStyle,
  opts: { toggle?: boolean } = {},
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const ids = new Set(getSelectedBlockIds(doc, sel))
  const targetIndices: number[] = []
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]
    if (ids.has(b.id) && b.type === 'paragraph') targetIndices.push(i)
  }
  if (targetIndices.length === 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const allHave =
    opts.toggle &&
    style !== 'normal' &&
    targetIndices.every((i) => (doc.blocks[i] as ParagraphBlock).style === style)
  const nextStyle: ParagraphStyle = allHave ? 'normal' : style

  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  for (const idx of targetIndices) {
    const p = blocks[idx] as ParagraphBlock
    if (p.style === nextStyle) continue
    blocks[idx] = { ...p, style: nextStyle }
    dirty.push(p.id)
  }
  if (dirty.length === 0) return { doc, selection: sel, dirtyBlockIds: [] }
  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

export function setBlockAlign(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  align: AlignKind | null,
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const { start, end } = normalizeRange(doc, sel)
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  if (si < 0 || ei < 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const blocks = doc.blocks.slice()
  const dirty: string[] = []

  for (let i = si; i <= ei; i++) {
    const b = blocks[i]
    if (b.type === 'paragraph') {
      const next: ParagraphBlock = align ? { ...b, align } : { ...b, align: undefined }
      if (!align) delete next.align
      blocks[i] = next
      dirty.push(b.id)
    } else if (b.type === 'math') {
      const next: MathBlock = align ? { ...b, align } : { ...b, align: undefined }
      if (!align) delete next.align
      blocks[i] = next
      dirty.push(b.id)
    } else if (b.type === 'table' && si === ei && start.cell) {
      const r0 = start.cell.row
      const c0 = start.cell.col
      const r1 = end.cell?.row ?? r0
      const c1 = end.cell?.col ?? c0
      const nextRows = b.rows.map((row, rIdx) => {
        if (rIdx < r0 || rIdx > r1) return row
        return {
          ...row,
          cells: row.cells.map((cell, cIdx) => {
            const inSpan =
              (rIdx > r0 || cIdx >= c0) && (rIdx < r1 || cIdx <= c1)
            if (!inSpan) return cell
            const nextCell: TableCell = align ? { ...cell, align } : { ...cell }
            if (!align) delete nextCell.align
            return nextCell
          }),
        }
      })
      blocks[i] = { ...b, rows: nextRows }
      dirty.push(b.id)
    }
  }

  if (dirty.length === 0) return { doc, selection: sel, dirtyBlockIds: [] }
  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

export function toggleQuote(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const sel = clampSelection(doc, rawSel)
  const ids = new Set(getSelectedBlockIds(doc, sel))
  const targetIndices: number[] = []
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]
    if (ids.has(b.id) && b.type === 'paragraph') targetIndices.push(i)
  }
  if (targetIndices.length === 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const allQuoted = targetIndices.every((i) => ((doc.blocks[i] as ParagraphBlock).quoteDepth ?? 0) > 0)
  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  for (const idx of targetIndices) {
    const p = blocks[idx] as ParagraphBlock
    if (allQuoted) {
      const { quoteDepth: _q, ...rest } = p
      blocks[idx] = { ...rest }
    } else {
      blocks[idx] = { ...p, quoteDepth: Math.max(1, p.quoteDepth ?? 0) }
    }
    dirty.push(p.id)
  }
  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

export function setParagraphSpacing(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  spacing: ParagraphSpacing | null,
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const ids = new Set(getSelectedBlockIds(doc, sel))
  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (!ids.has(b.id) || b.type !== 'paragraph') continue
    if (spacing) blocks[i] = { ...b, spacing: { ...b.spacing, ...spacing } }
    else {
      const { spacing: _s, ...rest } = b
      blocks[i] = { ...rest }
    }
    dirty.push(b.id)
  }
  return dirty.length ? { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty } : { doc, selection: sel, dirtyBlockIds: [] }
}

export function setParagraphIndent(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  indent: ParagraphIndent | null,
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const ids = new Set(getSelectedBlockIds(doc, sel))
  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (!ids.has(b.id) || b.type !== 'paragraph') continue
    if (indent) blocks[i] = { ...b, indent: { ...b.indent, ...indent } }
    else {
      const { indent: _ind, ...rest } = b
      blocks[i] = { ...rest }
    }
    dirty.push(b.id)
  }
  return dirty.length ? { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty } : { doc, selection: sel, dirtyBlockIds: [] }
}

// ------------------------------------------------------------------ Inline Marks & Run Style

function applyMarkValue(
  marks: TextMarks | undefined,
  key: keyof TextMarks,
  val: boolean | string | undefined,
): TextMarks | undefined {
  const next: TextMarks = { ...(marks ?? {}) }
  if (key === 'link') {
    if (typeof val === 'string' && val.trim()) next.link = val.trim()
    else delete next.link
  } else {
    if (val) {
      ;(next as Record<string, boolean>)[key] = true
      if (key === 'sup') delete next.sub
      if (key === 'sub') delete next.sup
    } else {
      delete next[key]
    }
  }
  return normalizeMarks(next)
}

function selectionRunsForMarkCheck(doc: FlowDocumentV2, start: DocPoint, end: DocPoint): InlineNode[] {
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  const collected: InlineNode[] = []
  for (let i = si; i <= ei; i++) {
    const b = doc.blocks[i]
    if (b.type === 'paragraph') {
      const s = i === si ? start.offset : 0
      const e = i === ei ? end.offset : runsLength(b.runs)
      collected.push(...sliceRuns(b.runs, s, e))
    } else if (b.type === 'table' && si === ei && start.cell && end.cell) {
      for (let r = start.cell.row; r <= end.cell.row; r++) {
        const row = b.rows[r]
        if (!row) continue
        const cStart = r === start.cell.row ? start.cell.col : 0
        const cEnd = r === end.cell.row ? end.cell.col : row.cells.length - 1
        for (let c = cStart; c <= cEnd; c++) {
          const cell = row.cells[c]
          if (!cell) continue
          const s = r === start.cell.row && c === start.cell.col ? start.offset : 0
          const e = r === end.cell.row && c === end.cell.col ? end.offset : runsLength(cell.runs)
          collected.push(...sliceRuns(cell.runs, s, e))
        }
      }
    }
  }
  return collected
}

export function toggleMark(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  mark: keyof TextMarks,
  explicitValue?: boolean | string,
): TxResult {
  const sel = clampSelection(doc, rawSel)

  if (isCollapsed(sel)) {
    const pt = sel.focus
    const bi = getBlockIndex(doc, pt.blockId)
    const blk = doc.blocks[bi]
    const runs =
      blk?.type === 'paragraph'
        ? blk.runs
        : blk?.type === 'table' && pt.cell
          ? blk.rows[pt.cell.row]?.cells[pt.cell.col]?.runs ?? []
          : []
    const current =
      sel.pendingMarks !== undefined ? sel.pendingMarks ?? undefined : marksAtOffset(runs, pt.offset).marks
    const nextVal =
      explicitValue !== undefined
        ? explicitValue
        : mark === 'link'
          ? undefined
          : !current?.[mark]
    const nextPending = applyMarkValue(current, mark, nextVal) ?? null
    return {
      doc,
      selection: { ...sel, pendingMarks: nextPending },
      dirtyBlockIds: [],
    }
  }

  const { start, end } = normalizeRange(doc, sel)
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  if (si < 0 || ei < 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const spanned = selectionRunsForMarkCheck(doc, start, end).filter(
    (n): n is Extract<InlineNode, { type: 'text' }> => n.type === 'text' && n.text.length > 0,
  )
  const allMarked = spanned.length > 0 && spanned.every((n) => !!n.marks?.[mark])
  const targetVal = explicitValue !== undefined ? explicitValue : !allMarked

  const blocks = doc.blocks.slice()
  const dirty: string[] = []

  const applyToRuns = (runs: readonly InlineNode[], lo: number, hi: number) =>
    mapTextRunsInRange(runs, lo, hi, (node) => {
      const nextMarks = applyMarkValue(node.marks, mark, targetVal)
      if (marksEqual(node.marks, nextMarks)) return node
      const next: Extract<InlineNode, { type: 'text' }> = {
        type: 'text',
        text: node.text,
        ...(nextMarks ? { marks: nextMarks } : {}),
        ...(node.style ? { style: node.style } : {}),
      }
      return next
    })

  for (let i = si; i <= ei; i++) {
    const b = blocks[i]
    if (b.type === 'paragraph') {
      const lo = i === si ? start.offset : 0
      const hi = i === ei ? end.offset : runsLength(b.runs)
      if (lo === hi) continue
      blocks[i] = { ...b, runs: applyToRuns(b.runs, lo, hi) }
      dirty.push(b.id)
    } else if (b.type === 'table' && si === ei && start.cell && end.cell) {
      const nextRows = b.rows.map((row, r) => {
        if (r < start.cell!.row || r > end.cell!.row) return row
        const cStart = r === start.cell!.row ? start.cell!.col : 0
        const cEnd = r === end.cell!.row ? end.cell!.col : row.cells.length - 1
        return {
          ...row,
          cells: row.cells.map((cell, c) => {
            if (c < cStart || c > cEnd) return cell
            const lo = r === start.cell!.row && c === start.cell!.col ? start.offset : 0
            const hi = r === end.cell!.row && c === end.cell!.col ? end.offset : runsLength(cell.runs)
            if (lo === hi) return cell
            return { ...cell, runs: applyToRuns(cell.runs, lo, hi) }
          }),
        }
      })
      blocks[i] = { ...b, rows: nextRows }
      dirty.push(b.id)
    }
  }

  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

export function setRunStyle(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  patch: Partial<RunStyleOverride> | null,
): TxResult {
  const sel = clampSelection(doc, rawSel)
  if (isCollapsed(sel)) {
    const pt = sel.focus
    const bi = getBlockIndex(doc, pt.blockId)
    const blk = doc.blocks[bi]
    const runs =
      blk?.type === 'paragraph'
        ? blk.runs
        : blk?.type === 'table' && pt.cell
          ? blk.rows[pt.cell.row]?.cells[pt.cell.col]?.runs ?? []
          : []
    const cur = sel.pendingStyle !== undefined ? sel.pendingStyle ?? undefined : marksAtOffset(runs, pt.offset).style
    const next = patch === null ? null : normalizeRunStyle({ ...(cur ?? {}), ...patch }) ?? null
    return { doc, selection: { ...sel, pendingStyle: next }, dirtyBlockIds: [] }
  }

  const { start, end } = normalizeRange(doc, sel)
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  if (si < 0 || ei < 0) return { doc, selection: sel, dirtyBlockIds: [] }

  const blocks = doc.blocks.slice()
  const dirty: string[] = []
  const applyToRuns = (runs: readonly InlineNode[], lo: number, hi: number) =>
    mapTextRunsInRange(runs, lo, hi, (node) => {
      const nextStyle =
        patch === null ? undefined : normalizeRunStyle({ ...(node.style ?? {}), ...patch })
      return {
        type: 'text',
        text: node.text,
        ...(node.marks ? { marks: node.marks } : {}),
        ...(nextStyle ? { style: nextStyle } : {}),
      }
    })

  for (let i = si; i <= ei; i++) {
    const b = blocks[i]
    if (b.type === 'paragraph') {
      const lo = i === si ? start.offset : 0
      const hi = i === ei ? end.offset : runsLength(b.runs)
      if (lo === hi) continue
      blocks[i] = { ...b, runs: applyToRuns(b.runs, lo, hi) }
      dirty.push(b.id)
    } else if (b.type === 'table' && si === ei && start.cell && end.cell) {
      const nextRows = b.rows.map((row, r) => {
        if (r < start.cell!.row || r > end.cell!.row) return row
        const cStart = r === start.cell!.row ? start.cell!.col : 0
        const cEnd = r === end.cell!.row ? end.cell!.col : row.cells.length - 1
        return {
          ...row,
          cells: row.cells.map((cell, c) => {
            if (c < cStart || c > cEnd) return cell
            const lo = r === start.cell!.row && c === start.cell!.col ? start.offset : 0
            const hi = r === end.cell!.row && c === end.cell!.col ? end.offset : runsLength(cell.runs)
            if (lo === hi) return cell
            return { ...cell, runs: applyToRuns(cell.runs, lo, hi) }
          }),
        }
      })
      blocks[i] = { ...b, rows: nextRows }
      dirty.push(b.id)
    }
  }

  return { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty }
}

// ------------------------------------------------------------------ Math, Table, Chart, SVG, Code, HR, PageBreak

export function insertInlineMath(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  latex: string,
  border?: 'box' | null,
): TxResult {
  const base = isCollapsed(rawSel)
    ? { doc, selection: clampSelection(doc, rawSel), dirtyBlockIds: [] }
    : deleteSelection(doc, rawSel)
  const curDoc = base.doc
  const pt = base.selection.focus
  const bi = getBlockIndex(curDoc, pt.blockId)
  if (bi < 0) return base
  const blk = curDoc.blocks[bi]
  const dirty = new Set<string>(base.dirtyBlockIds)

  const mathNode: InlineMathNode = {
    type: 'math',
    id: newBlockId('m'),
    latex: latex.trim(),
    ...(border === 'box' ? { border: 'box' } : {}),
  }

  if (blk.type === 'paragraph') {
    const nextBlk: ParagraphBlock = {
      ...blk,
      runs: spliceRuns(blk.runs, pt.offset, pt.offset, [mathNode]),
    }
    dirty.add(nextBlk.id)
    return {
      doc: replaceBlock(curDoc, bi, nextBlk),
      selection: collapsedSelection(nextBlk.id, pt.offset + 1),
      dirtyBlockIds: [...dirty],
    }
  }

  if (blk.type === 'table' && pt.cell) {
    const nextTbl = updateTableCell(blk, pt.cell, (c) => ({
      ...c,
      runs: spliceRuns(c.runs, pt.offset, pt.offset, [mathNode]),
    }))
    dirty.add(nextTbl.id)
    return {
      doc: replaceBlock(curDoc, bi, nextTbl),
      selection: collapsedSelection(nextTbl.id, pt.offset + 1, pt.cell),
      dirtyBlockIds: [...dirty],
    }
  }

  const p = createEmptyParagraph({ runs: [mathNode] })
  const blocks = curDoc.blocks.slice()
  blocks.splice(bi + 1, 0, p)
  dirty.add(p.id)
  return {
    doc: { version: 2, blocks },
    selection: collapsedSelection(p.id, 1),
    dirtyBlockIds: [...dirty],
  }
}

export function updateInlineMath(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  mathId: string,
  patch: { latex?: string; border?: 'box' | null },
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const blocks = doc.blocks.slice()
  const dirty: string[] = []

  const updateRuns = (runs: readonly InlineNode[]): { runs: InlineNode[]; changed: boolean } => {
    let changed = false
    const next = runs.map((node) => {
      if (node.type === 'math' && node.id === mathId) {
        changed = true
        const nextBorder = patch.border !== undefined ? patch.border : node.border
        return {
          type: 'math' as const,
          id: node.id,
          latex: patch.latex !== undefined ? patch.latex.trim() : node.latex,
          ...(nextBorder === 'box' ? { border: 'box' as const } : {}),
        }
      }
      return node
    })
    return { runs: next, changed }
  }

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (b.type === 'paragraph') {
      const res = updateRuns(b.runs)
      if (res.changed) {
        blocks[i] = { ...b, runs: res.runs }
        dirty.push(b.id)
        break
      }
    } else if (b.type === 'table') {
      let tableChanged = false
      const nextRows = b.rows.map((row) => ({
        ...row,
        cells: row.cells.map((cell) => {
          const res = updateRuns(cell.runs)
          if (res.changed) {
            tableChanged = true
            return { ...cell, runs: res.runs }
          }
          return cell
        }),
      }))
      if (tableChanged) {
        blocks[i] = { ...b, rows: nextRows }
        dirty.push(b.id)
        break
      }
    }
  }

  return dirty.length ? { doc: { version: 2, blocks }, selection: sel, dirtyBlockIds: dirty } : { doc, selection: sel, dirtyBlockIds: [] }
}

export function insertBlockMath(
  doc: FlowDocumentV2,
  sel: DocSelection,
  latex: string,
  border?: 'box' | null,
): TxResult {
  const mathBlk: MathBlock = {
    id: newBlockId('math'),
    type: 'math',
    latex: latex.trim(),
    ...(border === 'box' ? { border: 'box' } : {}),
  }
  return insertBlockRelative(doc, sel, mathBlk, { ensureTrailingParagraph: true })
}

export function updateMathBlock(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  blockId: string,
  patch: { latex?: string; border?: 'box' | null; align?: AlignKind | null },
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const bi = getBlockIndex(doc, blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const b = doc.blocks[bi]
  if (b.type !== 'math') return { doc, selection: sel, dirtyBlockIds: [] }
  const nextBorder = patch.border !== undefined ? patch.border : b.border
  const nextAlign = patch.align !== undefined ? patch.align : b.align
  const nextBlk: MathBlock = {
    id: b.id,
    type: 'math',
    latex: patch.latex !== undefined ? patch.latex.trim() : b.latex,
    ...(nextBorder === 'box' ? { border: 'box' } : {}),
    ...(nextAlign ? { align: nextAlign } : {}),
  }
  return { doc: replaceBlock(doc, bi, nextBlk), selection: sel, dirtyBlockIds: [b.id] }
}

export function insertTable(
  doc: FlowDocumentV2,
  sel: DocSelection,
  rowCount = 2,
  colCount = 2,
  opts: { withHeader?: boolean } = {},
): TxResult {
  const rCount = Math.max(1, Math.trunc(rowCount))
  const cCount = Math.max(1, Math.trunc(colCount))
  const withHeader = opts.withHeader ?? true
  const rows: TableRow[] = Array.from({ length: rCount }, (_, r) => ({
    id: newBlockId('tr'),
    ...(withHeader && r === 0 ? { isHeader: true } : {}),
    cells: Array.from({ length: cCount }, (_, c) => ({
      id: newBlockId('tc'),
      runs:
        withHeader && r === 0
          ? [{ type: 'text' as const, text: `列${c + 1}` }]
          : [],
    })),
  }))
  const tbl: TableBlock = {
    id: newBlockId('tbl'),
    type: 'table',
    aligns: Array.from({ length: cCount }, () => 'L' as AlignKind),
    rows,
  }
  return insertBlockRelative(doc, sel, tbl, { focusInserted: true, ensureTrailingParagraph: true })
}

export function tableAddRow(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  position: 'below' | 'above' = 'below',
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const tbl = doc.blocks[bi]
  if (tbl.type !== 'table' || !pt.cell) return { doc, selection: sel, dirtyBlockIds: [] }
  const colCount = Math.max(1, tbl.rows[0]?.cells.length ?? 1)
  const newRow: TableRow = {
    id: newBlockId('tr'),
    cells: Array.from({ length: colCount }, () => ({ id: newBlockId('tc'), runs: [] })),
  }
  const insertAt = position === 'above' ? pt.cell.row : pt.cell.row + 1
  const nextRows = tbl.rows.slice()
  nextRows.splice(insertAt, 0, newRow)
  const nextTbl: TableBlock = { ...tbl, rows: nextRows }
  return {
    doc: replaceBlock(doc, bi, nextTbl),
    selection: collapsedSelection(nextTbl.id, 0, { row: insertAt, col: Math.min(pt.cell.col, colCount - 1) }),
    dirtyBlockIds: [nextTbl.id],
  }
}

export function tableAddCol(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  position: 'right' | 'left' = 'right',
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const tbl = doc.blocks[bi]
  if (tbl.type !== 'table' || !pt.cell) return { doc, selection: sel, dirtyBlockIds: [] }
  const insertAt = position === 'left' ? pt.cell.col : pt.cell.col + 1
  const nextRows = tbl.rows.map((row) => {
    const nextCells = row.cells.slice()
    nextCells.splice(insertAt, 0, { id: newBlockId('tc'), runs: [] })
    return { ...row, cells: nextCells }
  })
  const nextAligns = tbl.aligns ? tbl.aligns.slice() : Array.from({ length: tbl.rows[0]?.cells.length ?? 1 }, () => 'L' as AlignKind)
  nextAligns.splice(insertAt, 0, 'L')
  const nextTbl: TableBlock = { ...tbl, aligns: nextAligns, rows: nextRows }
  return {
    doc: replaceBlock(doc, bi, nextTbl),
    selection: collapsedSelection(nextTbl.id, 0, { row: pt.cell.row, col: insertAt }),
    dirtyBlockIds: [nextTbl.id],
  }
}

export function tableDeleteRow(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const sel = clampSelection(doc, rawSel)
  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const tbl = doc.blocks[bi]
  if (tbl.type !== 'table' || !pt.cell) return { doc, selection: sel, dirtyBlockIds: [] }

  if (tbl.rows.length <= 1) {
    // Delete entire table
    const remaining = doc.blocks.filter((_, idx) => idx !== bi)
    const { blocks, fallbackId } = ensureNonEmptyBlocks(remaining)
    const nextPt = firstEditablePoint(blocks[Math.min(bi, blocks.length - 1)])
    return {
      doc: { version: 2, blocks },
      selection: { anchor: nextPt, focus: nextPt },
      dirtyBlockIds: fallbackId ? [fallbackId] : [],
    }
  }

  const nextRows = tbl.rows.filter((_, idx) => idx !== pt.cell!.row)
  const nextRowIdx = Math.min(pt.cell.row, nextRows.length - 1)
  const nextTbl: TableBlock = { ...tbl, rows: nextRows }
  return {
    doc: replaceBlock(doc, bi, nextTbl),
    selection: collapsedSelection(nextTbl.id, 0, { row: nextRowIdx, col: Math.min(pt.cell.col, nextRows[nextRowIdx].cells.length - 1) }),
    dirtyBlockIds: [nextTbl.id],
  }
}

export function tableDeleteCol(doc: FlowDocumentV2, rawSel: DocSelection): TxResult {
  const sel = clampSelection(doc, rawSel)
  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const tbl = doc.blocks[bi]
  if (tbl.type !== 'table' || !pt.cell) return { doc, selection: sel, dirtyBlockIds: [] }
  const colCount = tbl.rows[0]?.cells.length ?? 0

  if (colCount <= 1) {
    const remaining = doc.blocks.filter((_, idx) => idx !== bi)
    const { blocks, fallbackId } = ensureNonEmptyBlocks(remaining)
    const nextPt = firstEditablePoint(blocks[Math.min(bi, blocks.length - 1)])
    return {
      doc: { version: 2, blocks },
      selection: { anchor: nextPt, focus: nextPt },
      dirtyBlockIds: fallbackId ? [fallbackId] : [],
    }
  }

  const nextRows = tbl.rows.map((row) => ({
    ...row,
    cells: row.cells.filter((_, idx) => idx !== pt.cell!.col),
  }))
  const nextAligns = tbl.aligns ? tbl.aligns.filter((_, idx) => idx !== pt.cell!.col) : undefined
  const nextColIdx = Math.min(pt.cell.col, colCount - 2)
  const nextTbl: TableBlock = {
    ...tbl,
    ...(nextAligns ? { aligns: nextAligns } : {}),
    rows: nextRows,
  }
  return {
    doc: replaceBlock(doc, bi, nextTbl),
    selection: collapsedSelection(nextTbl.id, 0, { row: pt.cell.row, col: nextColIdx }),
    dirtyBlockIds: [nextTbl.id],
  }
}

export function tableSetBorder(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  border: TableBorderPreset | null,
  borderEdges?: TableBorderEdge[] | null,
  tableBlockId?: string,
): TxResult {
  const sel = clampSelection(doc, rawSel)
  const targetId = tableBlockId ?? sel.focus.blockId
  const bi = getBlockIndex(doc, targetId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const tbl = doc.blocks[bi]
  if (tbl.type !== 'table') return { doc, selection: sel, dirtyBlockIds: [] }
  const nextTbl: TableBlock = { ...tbl }
  if (borderEdges !== undefined) {
    if (borderEdges === null) {
      delete nextTbl.borderEdges
    } else {
      nextTbl.borderEdges = [...borderEdges]
      delete nextTbl.border
    }
  }
  if (border !== undefined) {
    if (border === null || border === 'default') delete nextTbl.border
    else nextTbl.border = border
    if (borderEdges === undefined) delete nextTbl.borderEdges
  }
  return { doc: replaceBlock(doc, bi, nextTbl), selection: sel, dirtyBlockIds: [nextTbl.id] }
}

/**
 * Tab / Shift+Tab handler:
 * - Inside a table cell: Tab moves to next cell (appending a new row at the last cell);
 *   Shift+Tab moves to previous cell.
 * - On a list paragraph: Tab indents (`+1`), Shift+Tab outdents (`-1`).
 * - Otherwise: Tab inserts a literal `\t` character; Shift+Tab is a no-op.
 */
export function tableNavigateTab(doc: FlowDocumentV2, rawSel: DocSelection, shift = false): TxResult {
  const sel = clampSelection(doc, rawSel)
  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  if (bi < 0) return { doc, selection: sel, dirtyBlockIds: [] }
  const blk = doc.blocks[bi]

  if (blk.type === 'table' && pt.cell) {
    const { row, col } = pt.cell
    const cols = blk.rows[row]?.cells.length ?? 1
    if (!shift) {
      if (col + 1 < cols) {
        const nextCell = blk.rows[row].cells[col + 1]
        return {
          doc,
          selection: collapsedSelection(blk.id, runsLength(nextCell.runs), { row, col: col + 1 }),
          dirtyBlockIds: [],
        }
      }
      if (row + 1 < blk.rows.length) {
        const nextCell = blk.rows[row + 1].cells[0]
        return {
          doc,
          selection: collapsedSelection(blk.id, runsLength(nextCell.runs), { row: row + 1, col: 0 }),
          dirtyBlockIds: [],
        }
      }
      // At very last cell: append a new row and move to its first cell
      const added = tableAddRow(doc, sel, 'below')
      const lastRow = added.doc.blocks[bi] as TableBlock
      return {
        doc: added.doc,
        selection: collapsedSelection(lastRow.id, 0, { row: lastRow.rows.length - 1, col: 0 }),
        dirtyBlockIds: added.dirtyBlockIds,
      }
    }
    // Shift+Tab
    if (col > 0) {
      const prevCell = blk.rows[row].cells[col - 1]
      return {
        doc,
        selection: collapsedSelection(blk.id, runsLength(prevCell.runs), { row, col: col - 1 }),
        dirtyBlockIds: [],
      }
    }
    if (row > 0) {
      const prevRow = blk.rows[row - 1]
      const lastCol = prevRow.cells.length - 1
      return {
        doc,
        selection: collapsedSelection(blk.id, runsLength(prevRow.cells[lastCol].runs), { row: row - 1, col: lastCol }),
        dirtyBlockIds: [],
      }
    }
    return { doc, selection: sel, dirtyBlockIds: [] }
  }

  if (blk.type === 'paragraph' && blk.list) {
    return indentList(doc, sel, shift ? -1 : 1)
  }

  if (!shift) {
    return insertText(doc, sel, '\t')
  }
  return { doc, selection: sel, dirtyBlockIds: [] }
}

export function insertChartBlock(
  doc: FlowDocumentV2,
  sel: DocSelection,
  spec: Record<string, unknown>,
  lines?: number | null,
): TxResult {
  const chart: ChartBlock = {
    id: newBlockId('chart'),
    type: 'chart',
    spec,
    ...(lines ? { lines: Math.trunc(lines) } : {}),
  }
  return insertBlockRelative(doc, sel, chart, { ensureTrailingParagraph: true })
}

export function insertSvgBlock(
  doc: FlowDocumentV2,
  sel: DocSelection,
  svg: string,
  heightLines?: number | null,
): TxResult {
  const blk: SvgBlock = {
    id: newBlockId('svg'),
    type: 'svg',
    svg,
    ...(heightLines ? { heightLines: Math.trunc(heightLines) } : {}),
  }
  return insertBlockRelative(doc, sel, blk, { ensureTrailingParagraph: true })
}

export function insertCodeBlock(
  doc: FlowDocumentV2,
  sel: DocSelection,
  code = '',
  lang = '',
  boxed = true,
): TxResult {
  const blk: CodeBlock = {
    id: newBlockId('code'),
    type: 'code',
    code: code.replace(/\r\n?/g, '\n'),
    ...(lang ? { lang } : {}),
    boxed,
  }
  return insertBlockRelative(doc, sel, blk, { focusInserted: true, ensureTrailingParagraph: true })
}

export function insertHr(
  doc: FlowDocumentV2,
  sel: DocSelection,
  style?: 'solid' | 'dashed',
): TxResult {
  const blk: HrBlock = {
    id: newBlockId('hr'),
    type: 'hr',
    ...(style === 'dashed' ? { style: 'dashed' } : {}),
  }
  return insertBlockRelative(doc, sel, blk, { ensureTrailingParagraph: true })
}

export function insertPageBreak(doc: FlowDocumentV2, sel: DocSelection): TxResult {
  const blk: PageBreakBlock = {
    id: newBlockId('pb'),
    type: 'pageBreak',
  }
  return insertBlockRelative(doc, sel, blk, { ensureTrailingParagraph: true })
}

// ------------------------------------------------------------------ Fragment Insertion (Clipboard Paste)

function cloneBlockWithFreshIds(blk: DocBlock): DocBlock {
  switch (blk.type) {
    case 'paragraph':
      return {
        ...blk,
        id: newBlockId('p'),
        runs: normalizeRuns(
          blk.runs.map((r) => (r.type === 'math' ? { ...r, id: newBlockId('m') } : r)),
        ),
      }
    case 'table':
      return {
        ...blk,
        id: newBlockId('tbl'),
        rows: blk.rows.map((row) => ({
          ...row,
          id: newBlockId('tr'),
          cells: row.cells.map((cell) => ({
            ...cell,
            id: newBlockId('tc'),
            runs: normalizeRuns(
              cell.runs.map((r) => (r.type === 'math' ? { ...r, id: newBlockId('m') } : r)),
            ),
          })),
        })),
      }
    case 'math':
      return { ...blk, id: newBlockId('math') }
    case 'code':
      return { ...blk, id: newBlockId('code') }
    case 'chart':
      return { ...blk, id: newBlockId('chart') }
    case 'svg':
      return { ...blk, id: newBlockId('svg') }
    case 'hr':
      return { ...blk, id: newBlockId('hr') }
    case 'pageBreak':
      return { ...blk, id: newBlockId('pb') }
  }
}

export function insertDocumentFragment(
  doc: FlowDocumentV2,
  rawSel: DocSelection,
  fragmentBlocks: readonly DocBlock[],
): TxResult {
  if (fragmentBlocks.length === 0) {
    return { doc, selection: clampSelection(doc, rawSel), dirtyBlockIds: [] }
  }
  const base = isCollapsed(rawSel)
    ? { doc, selection: clampSelection(doc, rawSel), dirtyBlockIds: [] }
    : deleteSelection(doc, rawSel)
  const curDoc = base.doc
  const pt = base.selection.focus
  const bi = getBlockIndex(curDoc, pt.blockId)
  if (bi < 0) return base
  const curBlk = curDoc.blocks[bi]
  const dirty = new Set<string>(base.dirtyBlockIds)

  const fresh = fragmentBlocks.map(cloneBlockWithFreshIds)

  // Single paragraph pasted inline into a paragraph or table cell
  if (fresh.length === 1 && fresh[0].type === 'paragraph') {
    const pasted = fresh[0]
    if (curBlk.type === 'paragraph') {
      const curEmpty = curBlk.runs.length === 0
      if (curEmpty && (pasted.style !== 'normal' || pasted.list || pasted.align || pasted.quoteDepth)) {
        const replaced: ParagraphBlock = { ...pasted, id: curBlk.id }
        dirty.add(replaced.id)
        return {
          doc: replaceBlock(curDoc, bi, replaced),
          selection: collapsedSelection(replaced.id, runsLength(replaced.runs)),
          dirtyBlockIds: [...dirty],
        }
      }
      const insertedLen = runsLength(pasted.runs)
      const nextBlk: ParagraphBlock = {
        ...curBlk,
        runs: spliceRuns(curBlk.runs, pt.offset, pt.offset, pasted.runs),
      }
      dirty.add(nextBlk.id)
      return {
        doc: replaceBlock(curDoc, bi, nextBlk),
        selection: collapsedSelection(nextBlk.id, pt.offset + insertedLen),
        dirtyBlockIds: [...dirty],
      }
    }
    if (curBlk.type === 'table' && pt.cell) {
      const insertedLen = runsLength(pasted.runs)
      const nextTbl = updateTableCell(curBlk, pt.cell, (c) => ({
        ...c,
        runs: spliceRuns(c.runs, pt.offset, pt.offset, pasted.runs),
      }))
      dirty.add(nextTbl.id)
      return {
        doc: replaceBlock(curDoc, bi, nextTbl),
        selection: collapsedSelection(nextTbl.id, pt.offset + insertedLen, pt.cell),
        dirtyBlockIds: [...dirty],
      }
    }
  }

  // Pasting inside a table cell -> flatten fragment into inline runs with lineBreaks
  if (curBlk.type === 'table' && pt.cell) {
    const flatRuns: InlineNode[] = []
    fresh.forEach((b, idx) => {
      if (idx > 0) flatRuns.push({ type: 'lineBreak' })
      if (b.type === 'paragraph') flatRuns.push(...b.runs)
      else if (b.type === 'code') flatRuns.push({ type: 'text', text: b.code, marks: { code: true } })
      else if (b.type === 'math') flatRuns.push({ type: 'math', id: newBlockId('m'), latex: b.latex, border: b.border })
    })
    const insertedLen = runsLength(flatRuns)
    const nextTbl = updateTableCell(curBlk, pt.cell, (c) => ({
      ...c,
      runs: spliceRuns(c.runs, pt.offset, pt.offset, flatRuns),
    }))
    dirty.add(nextTbl.id)
    return {
      doc: replaceBlock(curDoc, bi, nextTbl),
      selection: collapsedSelection(nextTbl.id, pt.offset + insertedLen, pt.cell),
      dirtyBlockIds: [...dirty],
    }
  }

  // Pasting into a code block -> insert plain text
  if (curBlk.type === 'code') {
    const plain = fresh
      .map((b) =>
        b.type === 'paragraph' ? runsToPlainString(b.runs) : b.type === 'code' ? b.code : b.type === 'math' ? b.latex : '',
      )
      .join('\n')
    return insertText(curDoc, base.selection, plain)
  }

  // Multi-block paste into a paragraph
  if (curBlk.type === 'paragraph') {
    const headRuns = sliceRuns(curBlk.runs, 0, pt.offset)
    const tailRuns = sliceRuns(curBlk.runs, pt.offset, runsLength(curBlk.runs))
    const replacement: DocBlock[] = []

    const first = fresh[0]
    if (headRuns.length > 0) {
      if (first.type === 'paragraph') {
        replacement.push({ ...curBlk, runs: normalizeRuns([...headRuns, ...first.runs]) })
        replacement.push(...fresh.slice(1))
      } else {
        replacement.push({ ...curBlk, runs: headRuns })
        replacement.push(...fresh)
      }
    } else {
      replacement.push(...fresh)
    }

    let finalSelection: DocSelection
    const lastInserted = replacement[replacement.length - 1]
    if (tailRuns.length > 0) {
      if (lastInserted.type === 'paragraph') {
        const caretOff = runsLength(lastInserted.runs)
        const mergedLast: ParagraphBlock = {
          ...lastInserted,
          runs: normalizeRuns([...lastInserted.runs, ...tailRuns]),
        }
        replacement[replacement.length - 1] = mergedLast
        finalSelection = collapsedSelection(mergedLast.id, caretOff)
      } else {
        const tailPara = createEmptyParagraph({ runs: tailRuns })
        replacement.push(tailPara)
        finalSelection = collapsedSelection(tailPara.id, 0)
      }
    } else {
      const endPt = lastEditablePoint(lastInserted)
      finalSelection = { anchor: endPt, focus: endPt }
    }

    for (const b of replacement) dirty.add(b.id)
    const blocks = curDoc.blocks.slice()
    blocks.splice(bi, 1, ...replacement)
    return { doc: { version: 2, blocks }, selection: finalSelection, dirtyBlockIds: [...dirty] }
  }

  // Atomic block -> splice after
  for (const b of fresh) dirty.add(b.id)
  const blocks = curDoc.blocks.slice()
  blocks.splice(pt.offset === 0 ? bi : bi + 1, 0, ...fresh)
  const endPt = lastEditablePoint(fresh[fresh.length - 1])
  return {
    doc: { version: 2, blocks },
    selection: { anchor: endPt, focus: endPt },
    dirtyBlockIds: [...dirty],
  }
}

// ------------------------------------------------------------------ Active Format Inspector Helper

export interface ActiveFormatV2 {
  style: ParagraphStyle
  align: AlignKind | null
  listKind: ListKind | null
  listLevel: number
  quoteDepth: number
  marks: TextMarks
  runStyle: RunStyleOverride
  inTable: boolean
  tableBlockId: string | null
  inCode: boolean
}

export function readActiveFormatV2(doc: FlowDocumentV2, rawSel: DocSelection | null): ActiveFormatV2 {
  const empty: ActiveFormatV2 = {
    style: 'normal',
    align: null,
    listKind: null,
    listLevel: 0,
    quoteDepth: 0,
    marks: {},
    runStyle: {},
    inTable: false,
    tableBlockId: null,
    inCode: false,
  }
  if (!rawSel) return empty
  const sel = clampSelection(doc, rawSel)
  const pt = sel.focus
  const bi = getBlockIndex(doc, pt.blockId)
  const blk = doc.blocks[bi]
  if (!blk) return empty

  if (blk.type === 'paragraph') {
    const at = marksAtOffset(blk.runs, pt.offset)
    const marks = sel.pendingMarks !== undefined ? sel.pendingMarks ?? {} : at.marks ?? {}
    const runStyle = sel.pendingStyle !== undefined ? sel.pendingStyle ?? {} : at.style ?? {}
    return {
      style: blk.style,
      align: blk.align ?? null,
      listKind: blk.list?.kind ?? null,
      listLevel: blk.list?.level ?? 0,
      quoteDepth: blk.quoteDepth ?? 0,
      marks,
      runStyle,
      inTable: false,
      tableBlockId: null,
      inCode: false,
    }
  }

  if (blk.type === 'table') {
    const cell = pt.cell ? blk.rows[pt.cell.row]?.cells[pt.cell.col] : undefined
    const at = cell ? marksAtOffset(cell.runs, pt.offset) : {}
    return {
      ...empty,
      align: cell?.align ?? null,
      marks: sel.pendingMarks !== undefined ? sel.pendingMarks ?? {} : at.marks ?? {},
      runStyle: sel.pendingStyle !== undefined ? sel.pendingStyle ?? {} : at.style ?? {},
      inTable: true,
      tableBlockId: blk.id,
    }
  }

  if (blk.type === 'code') {
    return { ...empty, inCode: true }
  }

  if (blk.type === 'math') {
    return { ...empty, align: blk.align ?? null }
  }

  return empty
}
