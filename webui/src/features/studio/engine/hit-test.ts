/**
 * O(log L + log C) binary-search hit-testing, caret/selection geometry,
 * and visual-line navigation (ArrowUp/Down, Home/End, PageUp/Down)
 * directly over `StrokeLayoutResult` (`lineAnchors` + `charBoxes`).
 */
import type { CellRef, LayoutCharBox, LayoutLineAnchor, StrokeLayoutResult } from './stroke-layout'

export interface HitDocPoint {
  blockId: string
  offset: number
  cell?: CellRef
}

export interface CaretRect {
  page: number
  boxIdx: number
  x: number
  y: number
  h: number
}

export interface SelectionRect {
  x: number
  y: number
  w: number
  h: number
}

export interface HitTestResult {
  point: HitDocPoint
  anchor: LayoutLineAnchor | null
  atom?: LayoutCharBox
}

function sameCell(a?: CellRef, b?: CellRef): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.row === b.row && a.col === b.col
}

export function compareHitPoints(
  a: HitDocPoint,
  b: HitDocPoint,
  blockOrder: ReadonlyMap<string, number>,
): number {
  const ai = blockOrder.get(a.blockId) ?? 0
  const bi = blockOrder.get(b.blockId) ?? 0
  if (ai !== bi) return ai - bi
  if (a.cell || b.cell) {
    const ar = a.cell?.row ?? -1
    const br = b.cell?.row ?? -1
    if (ar !== br) return ar - br
    const ac = a.cell?.col ?? -1
    const bc = b.cell?.col ?? -1
    if (ac !== bc) return ac - bc
  }
  return a.offset - b.offset
}

/** Find `[start, end)` range of `lineAnchors` belonging to `page` via binary search. */
export function getPageAnchorRange(
  lineAnchors: readonly LayoutLineAnchor[],
  page: number,
): [number, number] {
  const n = lineAnchors.length
  if (n === 0) return [0, 0]
  // Lower bound for `a.page >= page`
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (lineAnchors[mid].page < page) lo = mid + 1
    else hi = mid
  }
  const start = lo
  // Upper bound for `a.page <= page`
  hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (lineAnchors[mid].page <= page) lo = mid + 1
    else hi = mid
  }
  return [start, lo]
}

/** Binary search characters within a single line anchor `[charStartIdx, charEndIdx)` by X. */
function hitTestLineChars(
  localMmX: number,
  anchor: LayoutLineAnchor,
  charBoxes: readonly LayoutCharBox[],
): HitTestResult {
  const start = anchor.charStartIdx
  const end = anchor.charEndIdx
  if (start >= end) {
    return {
      point: { blockId: anchor.blockId, offset: anchor.startOffset, cell: anchor.cell },
      anchor,
    }
  }

  // Binary search first char whose midpoint `cb.x + cb.w * 0.5 > localMmX`
  let lo = start
  let hi = end
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const cb = charBoxes[mid]
    if (localMmX < cb.x + cb.w * 0.5) hi = mid
    else lo = mid + 1
  }

  // Check atomic hit on candidate or previous char
  const checkAtom = (idx: number): HitTestResult | null => {
    if (idx < start || idx >= end) return null
    const cb = charBoxes[idx]
    if (cb.atomic && localMmX > cb.x + cb.w * 0.12 && localMmX < cb.x + cb.w * 0.88) {
      const offset = localMmX < cb.x + cb.w * 0.5 ? cb.offset : cb.endOffset
      return {
        point: { blockId: anchor.blockId, offset, cell: anchor.cell },
        anchor,
        atom: cb,
      }
    }
    return null
  }

  const atomHit = checkAtom(lo) ?? checkAtom(lo - 1)
  if (atomHit) return atomHit

  if (lo < end) {
    const cb = charBoxes[lo]
    return {
      point: { blockId: anchor.blockId, offset: cb.offset, cell: anchor.cell },
      anchor,
    }
  }

  return {
    point: { blockId: anchor.blockId, offset: anchor.endOffset, cell: anchor.cell },
    anchor,
  }
}

/**
 * O(log L + log C) hit-test of page-local `(localMmX, localMmY)` against `layout`.
 * Handles single-box binary search, multi-column `layout_boxes`, and multi-cell table rows.
 */
export function hitTestStrokeLayout(
  layout: StrokeLayoutResult,
  page: number,
  localMmX: number,
  localMmY: number,
): HitTestResult {
  const { lineAnchors, charBoxes } = layout
  const [pStart, pEnd] = getPageAnchorRange(lineAnchors, page)
  if (pStart >= pEnd) {
    return { point: { blockId: '', offset: 0 }, anchor: null }
  }

  const firstBox = lineAnchors[pStart].boxIdx
  const lastBox = lineAnchors[pEnd - 1].boxIdx

  let bestAnchor = lineAnchors[pStart]
  let bestDy = Infinity
  let bestDx = Infinity

  const consider = (a: LayoutLineAnchor) => {
    const dy =
      localMmY >= a.y && localMmY <= a.y + a.h
        ? 0
        : Math.min(Math.abs(localMmY - a.y), Math.abs(localMmY - (a.y + a.h)))
    const dx =
      localMmX >= a.x && localMmX <= a.endX
        ? 0
        : Math.min(Math.abs(localMmX - a.x), Math.abs(localMmX - a.endX))
    if (dy < bestDy - 1e-4 || (Math.abs(dy - bestDy) <= 1e-4 && dx < bestDx)) {
      bestDy = dy
      bestDx = dx
      bestAnchor = a
    }
  }

  if (firstBox === lastBox) {
    // Pure O(log L) binary search by Y within the single box on this page
    let lo = pStart
    let hi = pEnd - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (lineAnchors[mid].y + lineAnchors[mid].h < localMmY) lo = mid + 1
      else hi = mid
    }
    // Inspect a small window around `lo` to cover multi-column table cells sharing the same Y
    let left = lo
    while (left > pStart && Math.abs(lineAnchors[left - 1].y - lineAnchors[lo].y) <= 1e-3) left--
    if (left > pStart) consider(lineAnchors[left - 1])
    let right = lo
    while (right + 1 < pEnd && Math.abs(lineAnchors[right + 1].y - lineAnchors[lo].y) <= 1e-3) right++
    for (let i = left; i <= right; i++) consider(lineAnchors[i])
    if (right + 1 < pEnd) consider(lineAnchors[right + 1])
  } else {
    // Multi-box page (e.g. 2-column / 2x2 grid): scan box spans (usually 2–4 boxes, binary search within each)
    let segStart = pStart
    while (segStart < pEnd) {
      const curBoxIdx = lineAnchors[segStart].boxIdx
      let segEnd = segStart + 1
      while (segEnd < pEnd && lineAnchors[segEnd].boxIdx === curBoxIdx) segEnd++

      let lo = segStart
      let hi = segEnd - 1
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (lineAnchors[mid].y + lineAnchors[mid].h < localMmY) lo = mid + 1
        else hi = mid
      }
      let left = lo
      while (left > segStart && Math.abs(lineAnchors[left - 1].y - lineAnchors[lo].y) <= 1e-3) left--
      if (left > segStart) consider(lineAnchors[left - 1])
      let right = lo
      while (right + 1 < segEnd && Math.abs(lineAnchors[right + 1].y - lineAnchors[lo].y) <= 1e-3) right++
      for (let i = left; i <= right; i++) consider(lineAnchors[i])
      if (right + 1 < segEnd) consider(lineAnchors[right + 1])

      segStart = segEnd
    }
  }

  return hitTestLineChars(localMmX, bestAnchor, charBoxes)
}

/** Find caret geometry for a document point across ALL pages. */
export function locateCaret(
  layout: StrokeLayoutResult,
  point: HitDocPoint,
): { caret: CaretRect; anchorIndex: number } | null {
  const { lineAnchors, charBoxes } = layout
  let matchedIdx = -1

  for (let i = 0; i < lineAnchors.length; i++) {
    const a = lineAnchors[i]
    if (a.blockId !== point.blockId || !sameCell(a.cell, point.cell)) continue
    if (point.offset >= a.startOffset && point.offset <= a.endOffset) {
      matchedIdx = i
      // Check if an exact charBox starts at point.offset inside this line
      let lo = a.charStartIdx
      let hi = a.charEndIdx
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (charBoxes[mid].offset < point.offset) lo = mid + 1
        else hi = mid
      }
      if (lo < a.charEndIdx && charBoxes[lo].offset === point.offset) {
        const cb = charBoxes[lo]
        return {
          caret: { page: cb.page, boxIdx: cb.boxIdx, x: cb.x, y: cb.y, h: cb.h },
          anchorIndex: i,
        }
      }
    }
  }

  if (matchedIdx >= 0) {
    const a = lineAnchors[matchedIdx]
    const x = point.offset <= a.startOffset ? a.x : a.endX
    return {
      caret: { page: a.page, boxIdx: a.boxIdx, x, y: a.y, h: a.h },
      anchorIndex: matchedIdx,
    }
  }

  // Fallback to last anchor of the block
  for (let i = lineAnchors.length - 1; i >= 0; i--) {
    const a = lineAnchors[i]
    if (a.blockId === point.blockId && sameCell(a.cell, point.cell)) {
      return {
        caret: { page: a.page, boxIdx: a.boxIdx, x: a.endX, y: a.y, h: a.h },
        anchorIndex: i,
      }
    }
  }

  return null
}

/**
 * Compute caret and selection highlight rectangles for a specific visible `page`.
 */
export function computeSelectionGeometry(
  layout: StrokeLayoutResult,
  page: number,
  anchor: HitDocPoint,
  focus: HitDocPoint,
  blockOrder: ReadonlyMap<string, number>,
): { caret: CaretRect | null; rects: SelectionRect[] } {
  const cmp = compareHitPoints(anchor, focus, blockOrder)
  if (cmp === 0) {
    if (layout.compositionCaret && layout.compositionCaret.page === page) {
      return { caret: layout.compositionCaret, rects: [] }
    }
    const loc = locateCaret(layout, focus)
    if (loc && loc.caret.page === page) {
      return { caret: loc.caret, rects: [] }
    }
    return { caret: null, rects: [] }
  }

  const [selStart, selEnd] = cmp < 0 ? [anchor, focus] : [focus, anchor]
  const [pStart, pEnd] = getPageAnchorRange(layout.lineAnchors, page)
  if (pStart >= pEnd) return { caret: null, rects: [] }

  const rects: SelectionRect[] = []

  for (let i = pStart; i < pEnd; i++) {
    const line = layout.lineAnchors[i]
    const lineStartPt: HitDocPoint = { blockId: line.blockId, offset: line.startOffset, cell: line.cell }
    const lineEndPt: HitDocPoint = { blockId: line.blockId, offset: line.endOffset, cell: line.cell }

    // Skip lines completely outside [selStart, selEnd]
    if (compareHitPoints(lineEndPt, selStart, blockOrder) < 0) continue
    if (compareHitPoints(lineStartPt, selEnd, blockOrder) > 0) continue

    let x0 = Infinity
    let x1 = -Infinity
    let hasChar = false

    for (let ci = line.charStartIdx; ci < line.charEndIdx; ci++) {
      const cb = layout.charBoxes[ci]
      const pt: HitDocPoint = { blockId: cb.blockId, offset: cb.offset, cell: cb.cell }
      if (compareHitPoints(pt, selStart, blockOrder) >= 0 && compareHitPoints(pt, selEnd, blockOrder) < 0) {
        if (cb.x < x0) x0 = cb.x
        if (cb.x + cb.w > x1) x1 = cb.x + cb.w
        hasChar = true
      }
    }

    if (hasChar) {
      rects.push({ x: x0, y: line.y, w: Math.max(0.5, x1 - x0), h: line.h })
    } else if (
      line.startOffset === line.endOffset &&
      compareHitPoints(lineStartPt, selStart, blockOrder) >= 0 &&
      compareHitPoints(lineStartPt, selEnd, blockOrder) < 0
    ) {
      // Highlight empty line spanned by multi-block selection
      rects.push({ x: line.x, y: line.y, w: 2.5, h: line.h })
    }
  }

  return { caret: null, rects }
}

// ------------------------------------------------------------------ Visual-Line Navigation

export function moveCaretVertical(
  layout: StrokeLayoutResult,
  current: HitDocPoint,
  dir: 'up' | 'down',
  stickyX?: number,
): { point: HitDocPoint; stickyX: number; page: number } | null {
  const loc = locateCaret(layout, current)
  if (!loc) return null
  const { lineAnchors, charBoxes } = layout
  const curAnchor = lineAnchors[loc.anchorIndex]
  const targetX = stickyX ?? loc.caret.x
  const step = dir === 'up' ? -1 : 1

  // If inside a table cell, try staying in the same column first
  let idx = loc.anchorIndex + step
  while (idx >= 0 && idx < lineAnchors.length) {
    const cand = lineAnchors[idx]
    const sameRowY =
      cand.page === curAnchor.page &&
      cand.boxIdx === curAnchor.boxIdx &&
      Math.abs(cand.y - curAnchor.y) < 1e-3
    if (sameRowY) {
      idx += step
      continue
    }
    if (curAnchor.cell && cand.blockId === curAnchor.blockId && cand.cell && cand.cell.col !== curAnchor.cell.col) {
      idx += step
      continue
    }
    const hit = hitTestLineChars(targetX, cand, charBoxes)
    return { point: hit.point, stickyX: targetX, page: cand.page }
  }

  // Hit document boundary: clamp to start or end of current line
  const boundaryOffset = dir === 'up' ? curAnchor.startOffset : curAnchor.endOffset
  return {
    point: { blockId: curAnchor.blockId, offset: boundaryOffset, cell: curAnchor.cell },
    stickyX: targetX,
    page: curAnchor.page,
  }
}

export function moveCaretLineEdge(
  layout: StrokeLayoutResult,
  current: HitDocPoint,
  edge: 'home' | 'end',
): { point: HitDocPoint; page: number } | null {
  const loc = locateCaret(layout, current)
  if (!loc) return null
  const a = layout.lineAnchors[loc.anchorIndex]
  return {
    point: {
      blockId: a.blockId,
      offset: edge === 'home' ? a.startOffset : a.endOffset,
      cell: a.cell,
    },
    page: a.page,
  }
}

export function moveCaretPage(
  layout: StrokeLayoutResult,
  current: HitDocPoint,
  dir: 'pageUp' | 'pageDown',
  stickyX?: number,
): { point: HitDocPoint; stickyX: number; page: number } | null {
  const loc = locateCaret(layout, current)
  if (!loc) return null
  const curPage = loc.caret.page
  const targetPage =
    dir === 'pageUp'
      ? Math.max(0, curPage - 1)
      : Math.min(Math.max(0, layout.pages.length - 1), curPage + 1)
  const targetX = stickyX ?? loc.caret.x
  const targetY =
    targetPage === curPage
      ? dir === 'pageUp'
        ? -1e9
        : 1e9
      : loc.caret.y
  const hit = hitTestStrokeLayout(layout, targetPage, targetX, targetY)
  if (!hit.anchor) return null
  return { point: hit.point, stickyX: targetX, page: hit.anchor.page }
}
