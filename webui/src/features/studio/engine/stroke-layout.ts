/**
 * Two-phase incremental per-block Path2D stroke layout engine for FlowDocumentV2 & TextElement.
 *
 * Performance design (60fps WYSIWYG):
 * - Consumes `FlowDocumentV2` directly (zero `DOMParser`, zero HTML/Markdown round-trips).
 * - Per-block deterministic PRNG (`mulberry32(hashBlockSeed(docSeed, block.id))`) matching
 *   `penplot/doc_metrics.py` bit-for-bit, so editing paragraph `k` never invalidates blocks `!= k`.
 * - Phase 1 (per-block wrap + Path2D cache keyed by `WeakMap<DocBlock, Map<string, CachedBlock>>`):
 *   on a keystroke in paragraph `k`, only paragraph `k` re-wraps and rebuilds its line `Path2D`s.
 * - Phase 2 (O(N_blocks) pagination): places cached lines across `layout_boxes` and pages, emitting
 *   sorted `lineAnchors` and `charBoxes` with direct `[charStartIdx, charEndIdx)` slices for
 *   O(log L + log C) binary-search hit-testing.
 * - Live IME composition splice renders pre-edit strokes + underline directly on Canvas2D without
 *   mutating `FlowDocumentV2` or undo history.
 * - H1 forehead permanently eliminated: uses explicit `spacing.beforeLines / afterLines / lineSpan`
 *   (all defaulting to `0 / 0 / 1`) with zero hardcoded `linesPerRow = 2` or `+0.5 * lineH` dead zone.
 */
import type {
  FlowTextElement,
  FontMixEntry,
  FontRoles,
  Jitter,
  PaperBase,
  RichStyle,
  TextElement,
} from '@/api/studio'
import { crc32Utf8 } from '@/lib/crc32'
import { defaultFontId } from '../actions'
import { legacyToDocV2 } from '../doc/convert'
import {
  computeListCounters,
  isFlowDocumentV2,
  type AlignKind,
  type CodeBlock,
  type DocBlock,
  type FlowDocumentV2,
  type InlineNode,
  type ParagraphBlock,
  type TableBlock,
  type TableBorderEdge,
} from '../doc/schema'
import {
  BASELINE_RATIO,
  ITALIC_SHEAR,
  NO_LINE_START,
  SCRIPT_SCALE,
  SUBSCRIPT_DIGITS,
  SUBSCRIPT_OFFSET,
  computeGlyphAdvance,
  hashBlockSeed,
  headingLevelScale,
  mulberry32,
  randPair,
  spacingWidthEm,
  styleToHeadingLevel,
  symbolBase,
} from '../doc/shared-metrics'
import { buildPath2DFromPolylines, pickFontForChar, useGlyphCache } from '../glyph-cache'
import { boxLineNum, effectiveLayoutBoxes, NO_JITTER } from '../model'
import { ensureFragment, getCachedFragment, useFragmentCache } from './fragment-cache'

// ------------------------------------------------------------------ Public Types

export interface CellRef {
  row: number
  col: number
}

export interface CompositionOverlay {
  blockId: string
  offset: number
  cell?: CellRef
  text: string
  selectionEnd?: number
}

export interface LayoutCharBox {
  blockId: string
  cell?: CellRef
  offset: number
  endOffset: number
  atomic?: boolean
  atomicKind?: 'math' | 'variable' | 'lineBreak' | 'block'
  atomicId?: string
  page: number
  boxIdx: number
  x: number
  y: number
  w: number
  h: number
}

export interface LayoutLineAnchor {
  blockId: string
  blockIndex: number
  cell?: CellRef
  lineIndex: number
  page: number
  boxIdx: number
  x: number
  y: number
  h: number
  baselineY: number
  endX: number
  startOffset: number
  endOffset: number
  /** Slice bounds into `StrokeLayoutResult.charBoxes` for O(log C) binary search. */
  charStartIdx: number
  charEndIdx: number
}

export interface PlacedLine {
  blockId: string
  page: number
  boxIdx: number
  /** Box left X in page mm. Line polylines & Path2D are relative to `(xMm, yMm)`. */
  xMm: number
  /** Line top Y in page mm. */
  yMm: number
  /** Allocated line height in page mm (`lineSpan * lineH`). */
  hMm: number
  path2d: Path2D | null
  dashedPath2d: Path2D | null
  compositionPath2d: Path2D | null
  /** Composition underline segments `[x1, y, x2, y]` relative to `(xMm, yMm)`. */
  compositionUnderlines: [number, number, number, number][] | null
  polylines: Float32Array[]
  strokes: number
  bbox: [number, number, number, number] | null
}

export interface StrokeLayoutPage {
  page: number
  lines: PlacedLine[]
  bbox: [number, number, number, number] | null
  strokes: number
}

export interface StrokeLayoutResult {
  pages: StrokeLayoutPage[]
  lineAnchors: LayoutLineAnchor[]
  charBoxes: LayoutCharBox[]
  missing: string[]
  overflow: boolean
  /** Exact caret geometry while IME composition is active. */
  compositionCaret: {
    page: number
    boxIdx: number
    x: number
    y: number
    h: number
  } | null
}

// ------------------------------------------------------------------ Internal Types

interface LocalCharBox {
  cell?: CellRef
  offset: number
  endOffset: number
  atomic?: boolean
  atomicKind?: 'math' | 'variable' | 'lineBreak' | 'block'
  atomicId?: string
  /** X relative to box left (mm). */
  x: number
  /** Y relative to line top (mm). */
  y: number
  w: number
  h: number
}

interface LocalLineAnchor {
  cell?: CellRef
  lineIndex: number
  /** X relative to box left (mm). */
  x: number
  /** Y relative to line top (mm). */
  y: number
  h: number
  baselineY: number
  endX: number
  startOffset: number
  endOffset: number
  chars: LocalCharBox[]
}

interface CachedLine {
  lineSpan: number
  polylines: Float32Array[]
  dashedPolylines: Float32Array[]
  path2d: Path2D | null
  dashedPath2d: Path2D | null
  compositionPath2d: Path2D | null
  compositionUnderlines: [number, number, number, number][] | null
  compositionCaretLocal: { x: number; y: number; h: number } | null
  strokes: number
  minX: number
  minY: number
  maxX: number
  maxY: number
  anchors: LocalLineAnchor[]
}

interface CachedBlock {
  beforeLines: number
  afterLines: number
  lines: CachedLine[]
  missing: string[]
  /** True for code blocks that draw a surrounding box across continuous lines per box/page. */
  codeBoxed?: boolean
  codeBoxLeft?: number
  codeBoxWidth?: number
  /** True for table blocks whose header rows can repeat on page breaks. */
  tableHeaderRows?: CachedLine[]
  tableRowGroup?: number[]
  /** True when block is a page break. */
  isPageBreak?: boolean
}

interface BuiltItem {
  segs: Float32Array[]
  rects?: [number, number, number, number][]
  adv: number
  step: number
  isSpace: boolean
  underline: boolean
  strike: boolean
  isComposition?: boolean
  offset?: number
  endOffset?: number
  atomic?: boolean
  atomicKind?: 'math' | 'variable' | 'lineBreak' | 'block'
  atomicId?: string
}

interface BoxGeom {
  leftMm: number
  topMm: number
  bodyW: number
  bodyH: number
  lineNum: number
  lineH: number
}

interface BlockLayoutOpts {
  primaryFontId: string | null | undefined
  fontRoles?: FontRoles | null
  fontMix?: FontMixEntry[] | null
  jitter: Jitter
  rng: () => number
  lineRng: () => number
  textSize: number
  charSpace: number
  pageSpace: number
  missingGlyph: 'box' | 'skip'
  richStyle?: Partial<RichStyle> | null
  defaultAlign: AlignKind
  vars: Record<string, string>
  missing: Set<string>
}

// ------------------------------------------------------------------ Geometry Collectors

class LineAccumulator {
  polylines: Float32Array[] = []
  dashedPolylines: Float32Array[] = []
  compositionPolylines: Float32Array[] = []
  compositionUnderlines: [number, number, number, number][] = []
  minX = Infinity
  minY = Infinity
  maxX = -Infinity
  maxY = -Infinity
  strokes = 0

  addSeg(seg: Float32Array, dx: number, dy: number, isComp = false): void {
    const n = seg.length
    if (n < 4) return
    const dst = new Float32Array(n)
    for (let i = 0; i < n; i += 2) {
      const x = seg[i] + dx
      const y = seg[i + 1] + dy
      dst[i] = x
      dst[i + 1] = y
      if (x < this.minX) this.minX = x
      if (x > this.maxX) this.maxX = x
      if (y < this.minY) this.minY = y
      if (y > this.maxY) this.maxY = y
    }
    this.strokes += 1
    if (isComp) this.compositionPolylines.push(dst)
    else this.polylines.push(dst)
  }

  addLine(x1: number, y1: number, x2: number, y2: number, dashed = false): void {
    const arr = new Float32Array([x1, y1, x2, y2])
    this.updateBounds(x1, y1)
    this.updateBounds(x2, y2)
    this.strokes += 1
    if (dashed) this.dashedPolylines.push(arr)
    else this.polylines.push(arr)
  }

  addRect(x: number, y: number, w: number, h: number): void {
    const x2 = x + w
    const y2 = y + h
    const arr = new Float32Array([x, y, x2, y, x2, y2, x, y2, x, y])
    this.updateBounds(x, y)
    this.updateBounds(x2, y2)
    this.strokes += 1
    this.polylines.push(arr)
  }

  addCircle(cx: number, cy: number, r: number): void {
    const pts = new Float32Array(18)
    for (let k = 0; k <= 8; k++) {
      const a = (k * Math.PI * 2) / 8
      const px = cx + r * Math.cos(a)
      const py = cy + r * Math.sin(a)
      pts[k * 2] = px
      pts[k * 2 + 1] = py
      this.updateBounds(px, py)
    }
    this.strokes += 1
    this.polylines.push(pts)
  }

  private updateBounds(x: number, y: number): void {
    if (x < this.minX) this.minX = x
    if (x > this.maxX) this.maxX = x
    if (y < this.minY) this.minY = y
    if (y > this.maxY) this.maxY = y
  }

  finish(
    lineSpan: number,
    anchors: LocalLineAnchor[],
    compositionCaretLocal: { x: number; y: number; h: number } | null = null,
  ): CachedLine {
    return {
      lineSpan,
      polylines: this.polylines,
      dashedPolylines: this.dashedPolylines,
      path2d: buildPath2DFromPolylines(this.polylines),
      dashedPath2d: this.dashedPolylines.length > 0 ? buildPath2DFromPolylines(this.dashedPolylines) : null,
      compositionPath2d:
        this.compositionPolylines.length > 0 ? buildPath2DFromPolylines(this.compositionPolylines) : null,
      compositionUnderlines: this.compositionUnderlines.length > 0 ? this.compositionUnderlines : null,
      compositionCaretLocal,
      strokes: this.strokes,
      minX: this.minX,
      minY: this.minY,
      maxX: this.maxX,
      maxY: this.maxY,
      anchors,
    }
  }
}

// ------------------------------------------------------------------ Glyph Builder (1:1 parity with penplot/rich_layout.py)

function buildGlyphItem(
  ch: string,
  lineH: number,
  scaleMult: number,
  italic: boolean,
  underline: boolean,
  strike: boolean,
  applyJitter: boolean,
  opts: BlockLayoutOpts,
  runFontId?: string,
  runCharSpace?: number,
  baselineOffsetMm = 0,
): BuiltItem {
  const fs = opts.jitter
  let baseline = baselineOffsetMm + lineH * BASELINE_RATIO * (fs.baseLine ?? 1)
  let effSize = opts.textSize * scaleMult
  const extraCharSpace = runCharSpace ?? 0

  const spaceWidth = spacingWidthEm(ch)
  if (spaceWidth !== undefined) {
    const adv = lineH * effSize * spaceWidth
    const step =
      spaceWidth === 0
        ? 0
        : adv + opts.charSpace + extraCharSpace + opts.pageSpace * randPair(fs.randomSpace, opts.rng, 1)
    return { segs: [], adv, step, isSpace: true, underline, strike }
  }

  const primaryFont = runFontId || opts.primaryFontId
  const roles = runFontId ? undefined : opts.fontRoles
  const mix = runFontId ? undefined : opts.fontMix

  let picked = pickFontForChar(ch, primaryFont, roles, mix, opts.rng)
  let syntheticSubscript = false
  const subDigit = SUBSCRIPT_DIGITS[ch]
  const base = subDigit ?? symbolBase(ch)
  if (base && !picked.pending && !picked.glyph?.polylines.length) {
    const fallback = pickFontForChar(base, primaryFont, roles, mix, opts.rng)
    if (fallback.glyph?.polylines.length || fallback.pending) {
      picked = fallback
      if (subDigit !== undefined) {
        syntheticSubscript = true
        effSize *= SCRIPT_SCALE
        baseline += lineH * SUBSCRIPT_OFFSET
      }
    }
  }
  const g = picked.glyph

  if (g && g.polylines.length > 0) {
    const jSize = applyJitter ? randPair(fs.randomFontSize, opts.rng, 1) : 1
    const jXs = applyJitter ? randPair(fs.randomXScale, opts.rng, 1) : 1
    const jYs = applyJitter ? randPair(fs.randomYScale, opts.rng, 1) : 1
    const jRot = applyJitter ? randPair(fs.randomRotate, opts.rng, 0) : 0
    const jY = applyJitter && fs.randomY ? (-fs.randomY + 2 * fs.randomY * opts.rng()) * lineH : 0

    const sc = (lineH / picked.refSize) * jSize * effSize
    const sx = sc * jXs
    const sy = sc * jYs
    const cosR = jRot ? Math.cos((jRot * Math.PI) / 180) : 1
    const sinR = jRot ? Math.sin((jRot * Math.PI) / 180) : 0

    let minX = Infinity
    let maxX = -Infinity
    const transformedSegs: Float32Array[] = new Array(g.polylines.length)

    for (let sIdx = 0; sIdx < g.polylines.length; sIdx++) {
      const src = g.polylines[sIdx]
      const dst = new Float32Array(src.length)
      for (let i = 0; i < src.length; i += 2) {
        let x = src[i] * sx
        let y = src[i + 1] * sy
        if (jRot) {
          const rx = x * cosR - y * sinR
          const ry = x * sinR + y * cosR
          x = rx
          y = ry
        }
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        dst[i] = x
        dst[i + 1] = y
      }
      transformedSegs[sIdx] = dst
    }

    if (!Number.isFinite(minX)) {
      return { segs: [], adv: 0, step: opts.charSpace + extraCharSpace, isSpace: false, underline, strike }
    }

    const preliminary = computeGlyphAdvance({
      ch,
      minX,
      maxX,
      glyphAdvance: g.advance,
      hasAdvance: g.hasAdvance,
      refSize: picked.refSize,
      lineHMm: lineH,
      effSize,
      italic: false,
      syntheticSubscript,
      applyJitter,
      specialChars: fs.chars,
      widthAdd: fs.widthAdd,
    })

    const shift = preliminary.shift
    const yOff = baseline + jY
    let italicMaxX = -Infinity

    for (let sIdx = 0; sIdx < transformedSegs.length; sIdx++) {
      const dst = transformedSegs[sIdx]
      for (let i = 0; i < dst.length; i += 2) {
        const x = dst[i] + shift
        const y = dst[i + 1] + yOff
        const fx = italic ? x - ITALIC_SHEAR * (y - baseline) : x
        dst[i] = fx
        dst[i + 1] = y
        if (fx > italicMaxX) italicMaxX = fx
      }
    }

    const { adv } = italic
      ? computeGlyphAdvance({
          ch,
          minX,
          maxX,
          italicMaxX,
          glyphAdvance: g.advance,
          hasAdvance: g.hasAdvance,
          refSize: picked.refSize,
          lineHMm: lineH,
          effSize,
          italic: true,
          syntheticSubscript,
          applyJitter,
          specialChars: fs.chars,
          widthAdd: fs.widthAdd,
        })
      : preliminary

    const pGap = opts.pageSpace * randPair(fs.randomSpace, opts.rng, 1)
    return {
      segs: transformedSegs,
      adv,
      step: adv + opts.charSpace + extraCharSpace + pGap,
      isSpace: false,
      underline,
      strike,
    }
  }

  if (g && g.advance > 0) {
    const adv = g.advance * (lineH / picked.refSize) * effSize
    const pGap = opts.pageSpace * randPair(fs.randomSpace, opts.rng, 1)
    return { segs: [], adv, step: adv + opts.charSpace + extraCharSpace + pGap, isSpace: false, underline, strike }
  }

  if (picked.pending) {
    const code = ch.codePointAt(0) ?? 0
    const adv = lineH * effSize * (code > 0x2e7f ? 0.85 : 0.45)
    const pGap = opts.pageSpace * randPair(fs.randomSpace, opts.rng, 1)
    return { segs: [], adv, step: adv + opts.charSpace + extraCharSpace + pGap, isSpace: false, underline, strike }
  }

  opts.missing.add(ch)
  const adv = lineH * effSize * 0.3
  const pGap = opts.pageSpace * randPair(fs.randomSpace, opts.rng, 1)
  if (opts.missingGlyph === 'skip') {
    return { segs: [], adv, step: adv + opts.charSpace + extraCharSpace + pGap, isSpace: false, underline, strike }
  }
  return {
    segs: [],
    rects: [[0, baseline - lineH * effSize * 0.7, adv, lineH * effSize * 0.75]],
    adv,
    step: adv + opts.charSpace + extraCharSpace + pGap,
    isSpace: false,
    underline,
    strike,
  }
}

function buildInlineMathItem(
  latex: string,
  border: 'box' | null | undefined,
  lineH: number,
  scaleMult: number,
  opts: BlockLayoutOpts,
  baselineOffsetMm: number,
): BuiltItem {
  const mathScale = Number(opts.richStyle?.math_scale ?? 1.0) || 1.0
  const emMm = lineH * opts.textSize * scaleMult * mathScale * 0.9
  const req = {
    kind: 'math' as const,
    payload: latex,
    em_mm: emMm,
    line_h_mm: lineH,
    border: border === 'box',
    display: false,
    font_id: opts.primaryFontId,
    font_roles: opts.fontRoles,
    rich_style: opts.richStyle,
  }
  const { data } = getCachedFragment(req)
  if (!data) {
    void ensureFragment(req)
    // Reserve clean approximate width while fragment loads asynchronously
    const adv = Math.max(lineH * 0.8, latex.length * 0.32 * lineH * opts.textSize * scaleMult)
    const y0 = baselineOffsetMm + lineH * 0.14
    const h = lineH * 0.72
    return {
      segs: [],
      rects: [[0, y0, adv, h]],
      adv,
      step: adv + opts.charSpace + opts.pageSpace,
      isSpace: false,
      underline: false,
      strike: false,
      atomic: true,
      atomicKind: 'math',
    }
  }

  const textBase = baselineOffsetMm + lineH * BASELINE_RATIO * (opts.jitter.baseLine ?? 1)
  const clearance = lineH * 0.04
  const availH = Math.max(1, lineH - 2 * clearance)
  const fitScale = data.heightMm > availH && data.heightMm > 0 ? availH / data.heightMm : 1.0
  const mw = data.widthMm * fitScale
  const mh = data.heightMm * fitScale
  const yOff = Math.max(
    baselineOffsetMm + clearance,
    Math.min(textBase - data.baselineMm * fitScale, baselineOffsetMm + lineH - clearance - mh),
  )

  const segs: Float32Array[] = data.polylines.map((src) => {
    const dst = new Float32Array(src.length)
    for (let i = 0; i < src.length; i += 2) {
      dst[i] = src[i] * fitScale
      dst[i + 1] = src[i + 1] * fitScale + yOff
    }
    return dst
  })

  return {
    segs,
    adv: mw,
    step: mw + opts.charSpace + opts.pageSpace,
    isSpace: false,
    underline: false,
    strike: false,
    atomic: true,
    atomicKind: 'math',
  }
}

function buildVariableItem(
  name: string,
  fallback: string | undefined,
  lineH: number,
  scaleMult: number,
  opts: BlockLayoutOpts,
  baselineOffsetMm: number,
): BuiltItem {
  const resolved = name in opts.vars ? String(opts.vars[name]) : (fallback ?? `{{${name}}}`)
  const segs: Float32Array[] = []
  const rects: [number, number, number, number][] = []
  let curX = 0
  for (const ch of resolved) {
    if (ch === '\r' || ch === '\n') continue
    const gi = buildGlyphItem(ch, lineH, scaleMult, false, false, false, true, opts, undefined, undefined, baselineOffsetMm)
    for (const s of gi.segs) {
      const shifted = new Float32Array(s.length)
      for (let i = 0; i < s.length; i += 2) {
        shifted[i] = s[i] + curX
        shifted[i + 1] = s[i + 1]
      }
      segs.push(shifted)
    }
    if (gi.rects) {
      for (const r of gi.rects) rects.push([r[0] + curX, r[1], r[2], r[3]])
    }
    curX += gi.step
  }
  const adv = Math.max(lineH * 0.4, curX - (curX > 0 ? opts.charSpace : 0))
  return {
    segs,
    rects: rects.length ? rects : undefined,
    adv,
    step: curX > 0 ? curX : adv + opts.charSpace,
    isSpace: false,
    underline: false,
    strike: false,
    atomic: true,
    atomicKind: 'variable',
  }
}

function drawPlainMarker(
  acc: LineAccumulator,
  text: string,
  xMm: number,
  baselineY: number,
  fontHMm: number,
  opts: BlockLayoutOpts,
): void {
  const virtLh = fontHMm / Math.max(0.2, opts.textSize)
  const items: BuiltItem[] = []
  for (const ch of text) {
    items.push(buildGlyphItem(ch, virtLh, 1.0, false, false, false, false, opts))
  }
  let curX = xMm
  const dy = baselineY - virtLh * BASELINE_RATIO * (opts.jitter.baseLine ?? 1)
  for (const it of items) {
    for (const seg of it.segs) acc.addSeg(seg, curX, dy)
    curX += it.adv + opts.charSpace
  }
}

// ------------------------------------------------------------------ Inline Run Wrapper (with optional transient IME composition)

interface WrappedLineItems {
  items: BuiltItem[]
  startOffset: number
  endOffset: number
  compositionCaretAfterIdx?: number
}

function wrapInlineRuns(
  runs: readonly InlineNode[],
  firstAvailW: number,
  restAvailW: number,
  lineH: number,
  scaleMult: number,
  opts: BlockLayoutOpts,
  baselineOffsetMm: number,
  composition?: { offset: number; text: string; selectionEnd?: number } | null,
): WrappedLineItems[] {
  const lines: WrappedLineItems[] = []
  let cur: BuiltItem[] = []
  let curW = 0
  let lineStart = 0
  let offset = 0
  let avail = firstAvailW
  let compInserted = false
  let compCaretIdx: number | undefined

  const pushLine = (endOffset: number) => {
    lines.push({
      items: cur,
      startOffset: lineStart,
      endOffset,
      compositionCaretAfterIdx: compCaretIdx,
    })
    cur = []
    curW = 0
    avail = restAvailW
    compCaretIdx = undefined
  }

  const spliceCompositionIfAtOffset = () => {
    if (!composition || !composition.text || compInserted || offset !== composition.offset) return
    compInserted = true
    const compText = composition.text
    const selEnd = composition.selectionEnd ?? compText.length
    let compPos = 0
    if (selEnd === 0) compCaretIdx = cur.length - 1
    for (const ch of compText) {
      if (ch === '\r' || ch === '\n') {
        compPos += ch.length
        continue
      }
      const item = buildGlyphItem(ch, lineH, scaleMult, false, false, false, false, opts, undefined, undefined, baselineOffsetMm)
      item.isComposition = true
      if (cur.length > 0 && curW + item.adv > avail && !NO_LINE_START.has(ch)) {
        pushLine(offset)
        lineStart = offset
      }
      cur.push(item)
      curW += item.step
      compPos += ch.length
      if (compPos === selEnd) {
        compCaretIdx = cur.length - 1
      }
    }
    if (compCaretIdx === undefined) {
      compCaretIdx = cur.length - 1
    }
  }

  for (const node of runs) {
    if (node.type === 'lineBreak') {
      spliceCompositionIfAtOffset()
      const endOff = offset
      offset += 1
      pushLine(endOff)
      lineStart = offset
      continue
    }

    if (node.type === 'math') {
      spliceCompositionIfAtOffset()
      const item = buildInlineMathItem(node.latex, node.border, lineH, scaleMult, opts, baselineOffsetMm)
      item.offset = offset
      item.endOffset = offset + 1
      item.atomicId = node.id
      if (cur.length > 0 && curW + item.adv > avail) {
        pushLine(offset)
        lineStart = offset
      }
      cur.push(item)
      curW += item.step
      offset += 1
      continue
    }

    if (node.type === 'variable') {
      spliceCompositionIfAtOffset()
      const item = buildVariableItem(node.name, node.fallback, lineH, scaleMult, opts, baselineOffsetMm)
      item.offset = offset
      item.endOffset = offset + 1
      item.atomicId = node.name
      if (cur.length > 0 && curW + item.adv > avail) {
        pushLine(offset)
        lineStart = offset
      }
      cur.push(item)
      curW += item.step
      offset += 1
      continue
    }

    // TextRunNode — 100% literal characters
    const marks = node.marks
    const style = node.style
    const runScale = scaleMult * (style?.scale ?? 1) * (marks?.sup || marks?.sub ? SCRIPT_SCALE : 1) * (marks?.code ? 0.92 : 1)
    const yShift = marks?.sup ? -lineH * 0.22 : marks?.sub ? lineH * SUBSCRIPT_OFFSET : 0

    let i = 0
    const txt = node.text
    while (i < txt.length) {
      spliceCompositionIfAtOffset()
      const cp = txt.codePointAt(i)!
      const ch = String.fromCodePoint(cp)
      const chLen = ch.length
      i += chLen
      if (ch === '\r') {
        offset += chLen
        continue
      }
      if (ch === '\n') {
        const endOff = offset
        offset += chLen
        pushLine(endOff)
        lineStart = offset
        continue
      }
      const item = buildGlyphItem(
        ch,
        lineH,
        runScale,
        !!marks?.italic,
        !!marks?.underline,
        !!marks?.strike,
        true,
        opts,
        style?.fontId,
        style?.charSpace,
        baselineOffsetMm,
      )
      if (yShift) {
        for (const seg of item.segs) {
          for (let k = 1; k < seg.length; k += 2) seg[k] += yShift
        }
        if (item.rects) {
          for (const r of item.rects) r[1] += yShift
        }
      }
      item.offset = offset
      item.endOffset = offset + chLen
      if (cur.length > 0 && curW + item.adv > avail && !NO_LINE_START.has(ch)) {
        pushLine(offset)
        lineStart = offset
      }
      cur.push(item)
      curW += item.step
      offset += chLen
    }
  }

  spliceCompositionIfAtOffset()

  if (cur.length > 0 || lines.length === 0 || runs[runs.length - 1]?.type === 'lineBreak') {
    pushLine(offset)
  }

  return lines
}

function emitWrappedLineToAcc(
  acc: LineAccumulator,
  wl: WrappedLineItems,
  xStart: number,
  availW: number,
  lineH: number,
  lineSpan: number,
  align: AlignKind,
  scaleMult: number,
  opts: BlockLayoutOpts,
  lineIndex: number,
  cell?: CellRef,
): { anchor: LocalLineAnchor; compCaret: { x: number; y: number; h: number } | null } {
  let contentW = 0
  for (const it of wl.items) contentW += it.step

  let off = 0
  if (align === 'R') off = Math.max(0, availW - contentW)
  else if (align === 'C') off = Math.max(0, (availW - contentW) * 0.5)
  if (opts.jitter.randomFirstPos) off += opts.lineRng() * opts.jitter.randomFirstPos

  let extra = 0
  if (align === 'D' && wl.items.length > 1) {
    let nonZero = 0
    for (const it of wl.items) {
      if (!it.isSpace && it.adv > 0) nonZero++
    }
    if (nonZero > 1) extra = Math.max(0, (availW - contentW) / (nonZero - 1))
  }

  const totalH = lineSpan * lineH
  const baselineOffsetMm = (lineSpan - 1) * lineH
  const baselineY = baselineOffsetMm + lineH * BASELINE_RATIO * (opts.jitter.baseLine ?? 1)
  const chars: LocalCharBox[] = []
  let compStartX: number | null = null
  let compEndX = 0
  let compCaret: { x: number; y: number; h: number } | null = null

  let rel = 0
  for (let idx = 0; idx < wl.items.length; idx++) {
    const it = wl.items[idx]
    const x = xStart + off + rel
    for (const seg of it.segs) acc.addSeg(seg, x, 0, !!it.isComposition)
    if (it.rects) {
      for (const r of it.rects) acc.addRect(x + r[0], r[1], r[2], r[3])
    }
    if (it.underline && it.adv > 0) {
      const uy = baselineY + lineH * opts.textSize * scaleMult * 0.14
      acc.addLine(x, uy, x + it.step, uy)
    }
    if (it.strike && it.adv > 0) {
      const sy = baselineY - lineH * opts.textSize * scaleMult * 0.28
      acc.addLine(x, sy, x + it.step, sy)
    }
    const stepW = it.step + extra
    if (it.isComposition) {
      if (compStartX === null) compStartX = x
      compEndX = x + stepW
    } else if (it.offset !== undefined) {
      chars.push({
        cell,
        offset: it.offset,
        endOffset: it.endOffset ?? it.offset + 1,
        atomic: it.atomic,
        atomicKind: it.atomicKind,
        atomicId: it.atomicId,
        x,
        y: 0,
        w: stepW,
        h: totalH,
      })
    }
    if (wl.compositionCaretAfterIdx === idx) {
      compCaret = { x: x + stepW, y: 0, h: totalH }
    }
    rel += stepW
  }

  if (compStartX !== null && compEndX > compStartX) {
    const uy = baselineY + lineH * opts.textSize * scaleMult * 0.18
    acc.compositionUnderlines.push([compStartX, uy, compEndX, uy])
  }
  if (wl.compositionCaretAfterIdx === -1) {
    compCaret = { x: xStart + off, y: 0, h: totalH }
  }

  return {
    anchor: {
      cell,
      lineIndex,
      x: xStart + off,
      y: 0,
      h: totalH,
      baselineY,
      endX: xStart + off + rel,
      startOffset: wl.startOffset,
      endOffset: wl.endOffset,
      chars,
    },
    compCaret,
  }
}

// ------------------------------------------------------------------ Phase 1: Per-Block Builders

function layoutParagraphBlock(
  blk: ParagraphBlock,
  bodyW: number,
  lineH: number,
  orderedNum: number | undefined,
  opts: BlockLayoutOpts,
  composition?: { offset: number; text: string; selectionEnd?: number } | null,
): CachedBlock {
  const headingScale = Number(opts.richStyle?.heading_scale ?? 1.35) || 1.35
  const level = styleToHeadingLevel(blk.style)
  const scaleMult = level > 0 ? headingLevelScale(level, headingScale) : 1.0
  const align: AlignKind = blk.align ?? opts.defaultAlign

  // Explicitly NO hardcoded H1 2-line forehead! Uses explicit spacing only.
  const lineSpan = Math.max(1, blk.spacing?.lineSpan ?? 1)
  const beforeLines = Math.max(0, blk.spacing?.beforeLines ?? 0)
  const afterLines = Math.max(0, blk.spacing?.afterLines ?? 0)

  const quoteDepth = Math.max(0, blk.quoteDepth ?? 0)
  const quoteIndent = quoteDepth * 5.0
  const listLevel = blk.list ? Math.max(0, blk.list.level) : 0
  const markerW = blk.list ? 5.5 : 0
  const listIndent = blk.list ? listLevel * 5.5 : 0

  const indLeft = (blk.indent?.leftMm ?? 0) + quoteIndent + listIndent
  const indRight = blk.indent?.rightMm ?? 0
  const firstLineInd = align === 'C' || align === 'R' || blk.list ? 0 : (blk.indent?.firstLineMm ?? 0)

  const baseLeft = indLeft + markerW
  const restAvail = Math.max(Math.min(10, bodyW), bodyW - baseLeft - indRight)
  const firstAvail = Math.max(Math.min(10, bodyW), restAvail - firstLineInd)
  const baselineOffsetMm = (lineSpan - 1) * lineH

  const wrapped = wrapInlineRuns(
    blk.runs,
    firstAvail,
    restAvail,
    lineH,
    scaleMult,
    opts,
    baselineOffsetMm,
    composition,
  )

  const lines: CachedLine[] = wrapped.map((wl, li) => {
    const acc = new LineAccumulator()
    const xStart = li === 0 ? baseLeft + firstLineInd : baseLeft
    const availW = li === 0 ? firstAvail : restAvail
    const totalH = lineSpan * lineH
    const baselineY = baselineOffsetMm + lineH * BASELINE_RATIO * (opts.jitter.baseLine ?? 1)

    // List bullet or ordered number marker on first line of list paragraph
    if (li === 0 && blk.list) {
      const markerLeft = indLeft
      if (blk.list.kind === 'ordered') {
        const prefix = `${orderedNum ?? blk.list.start ?? 1}.`
        drawPlainMarker(acc, prefix, markerLeft + 0.5, baselineY, lineH * opts.textSize * 0.9, opts)
      } else {
        const br = Math.max(0.5, Math.min(1.0, lineH * 0.11))
        acc.addCircle(markerLeft + 2.2, baselineOffsetMm + lineH * 0.52, br)
      }
    }

    // Quote vertical bars
    if (quoteDepth > 0) {
      for (let d = 0; d < quoteDepth; d++) {
        const bx = d * 5.0 + 1.5
        acc.addLine(bx, 0.4, bx, totalH - 0.4)
      }
    }

    const { anchor, compCaret } = emitWrappedLineToAcc(
      acc,
      wl,
      xStart,
      availW,
      lineH,
      lineSpan,
      blk.list ? 'L' : align,
      scaleMult,
      opts,
      li,
    )

    return acc.finish(lineSpan, [anchor], compCaret)
  })

  return {
    beforeLines,
    afterLines,
    lines,
    missing: [...opts.missing],
  }
}

function layoutCodeBlock(
  blk: CodeBlock,
  bodyW: number,
  lineH: number,
  opts: BlockLayoutOpts,
  composition?: { offset: number; text: string; selectionEnd?: number } | null,
): CachedBlock {
  const pad = 2.0
  const cw = Math.max(Math.min(8, bodyW), bodyW - pad * 2)
  const boxed = blk.boxed ?? opts.richStyle?.code_box ?? true

  const runs: InlineNode[] = blk.code ? [{ type: 'text', text: blk.code, marks: { code: true } }] : []
  const wrapped = wrapInlineRuns(runs, cw, cw, lineH, 0.88, opts, 0, composition)

  const lines: CachedLine[] = wrapped.map((wl, li) => {
    const acc = new LineAccumulator()
    const { anchor, compCaret } = emitWrappedLineToAcc(acc, wl, pad, cw, lineH, 1, 'L', 0.88, opts, li)
    return acc.finish(1, [anchor], compCaret)
  })

  return {
    beforeLines: 0,
    afterLines: 0,
    lines,
    missing: [...opts.missing],
    codeBoxed: boxed,
    codeBoxLeft: 0,
    codeBoxWidth: bodyW,
  }
}

function resolveTableBorderSet(blk: TableBlock, defaultHlines: boolean): Set<TableBorderEdge> {
  if (blk.borderEdges) return new Set(blk.borderEdges)
  const preset = blk.border ?? 'default'
  if (preset === 'none') return new Set()
  if (preset === 'grid') return new Set(['top', 'right', 'bottom', 'left', 'horizontal', 'vertical'])
  if (preset === 'vertical') return new Set(['left', 'right', 'vertical'])
  return defaultHlines
    ? new Set(['top', 'right', 'bottom', 'left', 'horizontal', 'vertical'])
    : new Set(['left', 'right', 'vertical'])
}

function layoutTableBlock(
  blk: TableBlock,
  bodyW: number,
  lineH: number,
  opts: BlockLayoutOpts,
  composition?: { offset: number; cell?: CellRef; text: string; selectionEnd?: number } | null,
): CachedBlock {
  const ncols = Math.max(...blk.rows.map((r) => r.cells.length), 0)
  if (ncols <= 0) {
    return { beforeLines: 0, afterLines: 0, lines: [], missing: [] }
  }
  const padX = 1.5
  const rawWidths =
    blk.colWidths && blk.colWidths.length === ncols
      ? blk.colWidths
      : Array.from({ length: ncols }, () => 1 / ncols)
  const sumW = rawWidths.reduce((a, b) => a + Math.max(0.05, b), 0)
  const colWidths = rawWidths.map((w) => (Math.max(0.05, w) / sumW) * bodyW)
  const colStarts: number[] = []
  let accX = 0
  for (let c = 0; c < ncols; c++) {
    colStarts.push(accX)
    accX += colWidths[c]
  }

  const edges = resolveTableBorderSet(blk, !!opts.richStyle?.table_hlines)
  const drawTop = edges.has('top')
  const drawBottom = edges.has('bottom')
  const drawLeft = edges.has('left')
  const drawRight = edges.has('right')
  const drawH = edges.has('horizontal')
  const drawV = edges.has('vertical')

  const lines: CachedLine[] = []
  const headerRows: CachedLine[] = []
  const rowGroup: number[] = []

  blk.rows.forEach((row, rIdx) => {
    const isFirstRow = rIdx === 0
    const isLastRow = rIdx === blk.rows.length - 1
    const wrappedCols = Array.from({ length: ncols }, (_, cIdx) => {
      const cell = row.cells[cIdx]
      const innerW = Math.max(4, colWidths[cIdx] - padX * 2)
      const cellComp =
        composition && composition.cell?.row === rIdx && composition.cell?.col === cIdx
          ? { offset: composition.offset, text: composition.text, selectionEnd: composition.selectionEnd }
          : null
      return wrapInlineRuns(cell?.runs ?? [], innerW, innerW, lineH, 0.92, opts, 0, cellComp)
    })

    const rowLines = Math.max(1, ...wrappedCols.map((wc) => wc.length))
    const rowH = rowLines * lineH
    const acc = new LineAccumulator()
    const anchors: LocalLineAnchor[] = []
    let rowCompCaret: { x: number; y: number; h: number } | null = null

    for (let li = 0; li < rowLines; li++) {
      const ySub = li * lineH
      for (let cIdx = 0; cIdx < ncols; cIdx++) {
        const wc = wrappedCols[cIdx]
        if (li >= wc.length) continue
        const cell = row.cells[cIdx]
        const al: AlignKind = cell?.align ?? blk.aligns?.[cIdx] ?? 'L'
        const innerW = Math.max(4, colWidths[cIdx] - padX * 2)
        const cellAcc = new LineAccumulator()
        const { anchor, compCaret } = emitWrappedLineToAcc(
          cellAcc,
          wc[li],
          colStarts[cIdx] + padX,
          innerW,
          lineH,
          1,
          al,
          0.92,
          opts,
          li,
          { row: rIdx, col: cIdx },
        )
        // Shift sub-line into row-local Y
        for (const seg of cellAcc.polylines) acc.addSeg(seg, 0, ySub, false)
        for (const seg of cellAcc.compositionPolylines) acc.addSeg(seg, 0, ySub, true)
        for (const u of cellAcc.compositionUnderlines) {
          acc.compositionUnderlines.push([u[0], u[1] + ySub, u[2], u[3] + ySub])
        }
        anchor.y += ySub
        anchor.baselineY += ySub
        for (const cb of anchor.chars) cb.y += ySub
        anchors.push(anchor)
        if (compCaret) {
          rowCompCaret = { x: compCaret.x, y: compCaret.y + ySub, h: compCaret.h }
        }
      }
    }

    // Borders for this row
    if ((isFirstRow && drawTop) || (!isFirstRow && drawH)) {
      acc.addLine(0, 0, bodyW, 0)
    }
    if (isLastRow && drawBottom) {
      acc.addLine(0, rowH, bodyW, rowH)
    } else if (!isLastRow && drawH) {
      acc.addLine(0, rowH, bodyW, rowH)
    }
    if (drawLeft) acc.addLine(0, 0, 0, rowH)
    if (drawRight) acc.addLine(bodyW, 0, bodyW, rowH)
    if (drawV) {
      for (let c = 1; c < ncols; c++) {
        acc.addLine(colStarts[c], 0, colStarts[c], rowH)
      }
    }
    if (row.isHeader && (drawH || drawBottom)) {
      acc.addLine(0, rowH - 0.35, bodyW, rowH - 0.35)
    }

    const cachedRow = acc.finish(rowLines, anchors, rowCompCaret)
    lines.push(cachedRow)
    rowGroup.push(rIdx)
    if (row.isHeader) headerRows.push(cachedRow)
  })

  return {
    beforeLines: 0,
    afterLines: 0,
    lines,
    missing: [...opts.missing],
    tableHeaderRows: headerRows.length > 0 ? headerRows : undefined,
    tableRowGroup: rowGroup,
  }
}

function layoutAtomicFragmentBlock(
  blk: Extract<DocBlock, { type: 'math' | 'chart' | 'svg' }>,
  bodyW: number,
  lineH: number,
  opts: BlockLayoutOpts,
): CachedBlock {
  const mathScale = Number(opts.richStyle?.math_scale ?? 1.0) || 1.0
  const req =
    blk.type === 'math'
      ? {
          kind: 'math' as const,
          payload: blk.latex,
          em_mm: lineH * opts.textSize * mathScale * 1.15,
          width_mm: bodyW,
          line_h_mm: lineH,
          border: blk.border === 'box',
          display: true,
          font_id: opts.primaryFontId,
          font_roles: opts.fontRoles,
          rich_style: opts.richStyle,
        }
      : blk.type === 'chart'
        ? {
            kind: 'chart' as const,
            payload: blk.spec,
            em_mm: lineH * opts.textSize,
            width_mm: bodyW,
            height_mm: (blk.lines ?? opts.richStyle?.chart_lines ?? 8) * lineH,
            line_h_mm: lineH,
            font_id: opts.primaryFontId,
            font_roles: opts.fontRoles,
            rich_style: opts.richStyle,
          }
        : {
            kind: 'svg' as const,
            payload: blk.svg,
            em_mm: lineH * opts.textSize,
            width_mm: bodyW,
            height_mm: (blk.heightLines ?? 6) * lineH,
            line_h_mm: lineH,
            font_id: opts.primaryFontId,
            font_roles: opts.fontRoles,
            rich_style: opts.richStyle,
          }

  const { data } = getCachedFragment(req)
  if (!data) void ensureFragment(req)

  const defaultSpan =
    blk.type === 'math'
      ? 2
      : blk.type === 'chart'
        ? Math.max(2, blk.lines ?? opts.richStyle?.chart_lines ?? 8)
        : Math.max(2, blk.heightLines ?? 6)
  const lineSpan = data ? Math.max(1, data.linesUsed) : defaultSpan
  const totalH = lineSpan * lineH
  const acc = new LineAccumulator()

  let drawW = bodyW
  let xOff = 0
  if (data && data.polylines.length > 0) {
    const scale = data.widthMm > bodyW && data.widthMm > 0 ? bodyW / data.widthMm : 1.0
    drawW = data.widthMm * scale
    const drawH = data.heightMm * scale
    const align: AlignKind = blk.type === 'math' ? (blk.align ?? 'C') : 'C'
    if (align === 'C') xOff = Math.max(0, (bodyW - drawW) * 0.5)
    else if (align === 'R') xOff = Math.max(0, bodyW - drawW)
    const yOff = Math.max(0, (totalH - drawH) * 0.5)
    for (const seg of data.polylines) {
      if (scale === 1.0) {
        acc.addSeg(seg, xOff, yOff)
      } else {
        const scaled = new Float32Array(seg.length)
        for (let i = 0; i < seg.length; i += 2) {
          scaled[i] = seg[i] * scale
          scaled[i + 1] = seg[i + 1] * scale
        }
        acc.addSeg(scaled, xOff, yOff)
      }
    }
  } else {
    // Clean placeholder frame while fragment renders on server
    acc.addRect(0.5, 0.5, Math.max(4, bodyW - 1), Math.max(2, totalH - 1))
  }

  const anchor: LocalLineAnchor = {
    lineIndex: 0,
    x: xOff,
    y: 0,
    h: totalH,
    baselineY: totalH * 0.75,
    endX: xOff + drawW,
    startOffset: 0,
    endOffset: 1,
    chars: [
      {
        offset: 0,
        endOffset: 1,
        atomic: true,
        atomicKind: 'block',
        atomicId: blk.id,
        x: xOff,
        y: 0,
        w: drawW,
        h: totalH,
      },
    ],
  }

  return {
    beforeLines: 0,
    afterLines: 0,
    lines: [acc.finish(lineSpan, [anchor])],
    missing: [],
  }
}

function layoutHrBlock(blk: Extract<DocBlock, { type: 'hr' }>, bodyW: number, lineH: number): CachedBlock {
  const acc = new LineAccumulator()
  const yMid = lineH * 0.5
  acc.addLine(0, yMid, bodyW, yMid, blk.style === 'dashed')
  const anchor: LocalLineAnchor = {
    lineIndex: 0,
    x: 0,
    y: 0,
    h: lineH,
    baselineY: yMid,
    endX: bodyW,
    startOffset: 0,
    endOffset: 1,
    chars: [
      {
        offset: 0,
        endOffset: 1,
        atomic: true,
        atomicKind: 'block',
        atomicId: blk.id,
        x: 0,
        y: 0,
        w: bodyW,
        h: lineH,
      },
    ],
  }
  return {
    beforeLines: 0,
    afterLines: 0,
    lines: [acc.finish(1, [anchor])],
    missing: [],
  }
}

// ------------------------------------------------------------------ Block Cache

const blockCache = new WeakMap<DocBlock, Map<string, CachedBlock>>()

function getOrLayoutBlock(
  blk: DocBlock,
  bodyW: number,
  lineH: number,
  orderedNum: number | undefined,
  docSeed: number,
  styleSig: string,
  optsBase: Omit<BlockLayoutOpts, 'rng' | 'lineRng' | 'missing'>,
  composition?: CompositionOverlay | null,
): CachedBlock {
  if (blk.type === 'pageBreak') {
    return { beforeLines: 0, afterLines: 0, lines: [], missing: [], isPageBreak: true }
  }

  const hasComp = !!composition && composition.blockId === blk.id && composition.text.length > 0
  const key = `${bodyW.toFixed(3)}|${lineH.toFixed(3)}|${orderedNum ?? ''}|${styleSig}`

  if (!hasComp) {
    const byKey = blockCache.get(blk)
    const hit = byKey?.get(key)
    if (hit) return hit
  }

  const blockSeed = hashBlockSeed(docSeed, blk.id)
  const lineSeed = hashBlockSeed(docSeed, `${blk.id}:line`)
  const opts: BlockLayoutOpts = {
    ...optsBase,
    rng: mulberry32(blockSeed),
    lineRng: mulberry32(lineSeed),
    missing: new Set<string>(),
  }

  let built: CachedBlock
  switch (blk.type) {
    case 'paragraph':
      built = layoutParagraphBlock(
        blk,
        bodyW,
        lineH,
        orderedNum,
        opts,
        hasComp ? { offset: composition!.offset, text: composition!.text, selectionEnd: composition!.selectionEnd } : null,
      )
      break
    case 'code':
      built = layoutCodeBlock(
        blk,
        bodyW,
        lineH,
        opts,
        hasComp ? { offset: composition!.offset, text: composition!.text, selectionEnd: composition!.selectionEnd } : null,
      )
      break
    case 'table':
      built = layoutTableBlock(
        blk,
        bodyW,
        lineH,
        opts,
        hasComp
          ? {
              offset: composition!.offset,
              cell: composition!.cell,
              text: composition!.text,
              selectionEnd: composition!.selectionEnd,
            }
          : null,
      )
      break
    case 'math':
    case 'chart':
    case 'svg':
      built = layoutAtomicFragmentBlock(blk, bodyW, lineH, opts)
      break
    case 'hr':
      built = layoutHrBlock(blk, bodyW, lineH)
      break
  }

  if (!hasComp) {
    let byKey = blockCache.get(blk)
    if (!byKey) {
      byKey = new Map()
      blockCache.set(blk, byKey)
    }
    if (byKey.size > 6) byKey.clear()
    byKey.set(key, built)
  }

  return built
}

// ------------------------------------------------------------------ Phase 2: Fast Flow Pagination

const legacyDocCache = new WeakMap<FlowTextElement['props'], FlowDocumentV2>()

/**
 * Resolve a `FlowTextElement`'s `FlowDocumentV2`.
 * Uses `el.props.document` directly when present (O(1)), or lazily converts legacy
 * `text`/`format`/`editor_document` once and caches by `el.props` object identity.
 */
export function resolveFlowDocV2(el: FlowTextElement): FlowDocumentV2 {
  const maybeDoc = (el.props as FlowTextElement['props'] & { document?: FlowDocumentV2 | null }).document
  if (isFlowDocumentV2(maybeDoc)) return maybeDoc
  const cached = legacyDocCache.get(el.props)
  if (cached) return cached
  const converted = legacyToDocV2(el.props.text ?? '', el.props.format, el.props.editor_document)
  legacyDocCache.set(el.props, converted)
  return converted
}

const flowDocResultCache = new WeakMap<
  FlowDocumentV2,
  { sig: string; result: StrokeLayoutResult }
>()

export function layoutFlowDocV2(
  el: FlowTextElement,
  doc: FlowDocumentV2,
  paper: PaperBase,
  vars: Record<string, string>,
  composition?: CompositionOverlay | null,
): StrokeLayoutResult {
  const pr = el.props
  const docSeed = pr.seed != null ? Math.trunc(pr.seed) : crc32Utf8(el.id)
  const glyphVersion = useGlyphCache.getState().version
  const fragmentVersion = useFragmentCache.getState().version
  const jitter: Jitter = { ...NO_JITTER, ...(pr.jitter ?? {}) }

  const styleSig = JSON.stringify([
    docSeed,
    pr.font_id ?? defaultFontId() ?? 'builtin',
    pr.font_roles ?? null,
    pr.font_mix ?? null,
    pr.text_size ?? 1,
    pr.char_space ?? 0,
    pr.align ?? 'L',
    pr.missing_glyph ?? 'box',
    pr.rich_style ?? null,
    jitter,
    glyphVersion,
    fragmentVersion,
    vars,
  ])

  const geomSig = JSON.stringify([
    paper.width_mm,
    paper.height_mm,
    paper.orientation,
    paper.margins,
    paper.ruling?.line_num,
    paper.layout_boxes,
    pr.line_num ?? null,
    styleSig,
  ])

  const hasComp = !!composition && composition.text.length > 0
  if (!hasComp) {
    const cached = flowDocResultCache.get(doc)
    if (cached && cached.sig === geomSig) return cached.result
  }

  const rawBoxes = effectiveLayoutBoxes(paper)
  const boxes: BoxGeom[] = rawBoxes.map((b) => {
    const ln = boxLineNum(paper, b, pr.line_num)
    return {
      leftMm: b.x_mm,
      topMm: b.y_mm,
      bodyW: b.w_mm,
      bodyH: b.h_mm,
      lineNum: ln,
      lineH: Math.max(1, b.h_mm) / ln,
    }
  })

  const optsBase: Omit<BlockLayoutOpts, 'rng' | 'lineRng' | 'missing'> = {
    primaryFontId: pr.font_id,
    fontRoles: pr.font_roles,
    fontMix: pr.font_mix,
    jitter,
    textSize: Number(pr.text_size ?? 1.0) || 1.0,
    charSpace: Number(pr.char_space ?? 0.0) || 0.0,
    pageSpace: 1.0,
    missingGlyph: pr.missing_glyph ?? 'box',
    richStyle: pr.rich_style,
    defaultAlign: pr.align ?? 'L',
    vars,
  }

  const listCounters = computeListCounters(doc.blocks)
  const tableHeaderRepeat = pr.rich_style?.table_header_repeat ?? true

  interface MutablePage {
    page: number
    lines: PlacedLine[]
    minX: number
    minY: number
    maxX: number
    maxY: number
    strokes: number
    hasLines: boolean
  }

  const makePage = (idx: number): MutablePage => ({
    page: idx,
    lines: [],
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    strokes: 0,
    hasLines: false,
  })

  const pages: MutablePage[] = [makePage(0)]
  let curPageIdx = 0
  let boxIdx = 0
  let lineIdx = 0
  const lineAnchors: LayoutLineAnchor[] = []
  const charBoxes: LayoutCharBox[] = []
  const missingSet = new Set<string>()
  let compositionCaret: StrokeLayoutResult['compositionCaret'] = null

  const curBox = () => boxes[boxIdx]
  const curPage = () => pages[curPageIdx]
  const lineY = (li = lineIdx) => curBox().topMm + li * curBox().lineH

  const newPage = () => {
    curPageIdx = pages.length
    pages.push(makePage(curPageIdx))
    boxIdx = 0
    lineIdx = 0
  }

  const nextBox = () => {
    if (boxIdx + 1 < boxes.length) {
      boxIdx += 1
      lineIdx = 0
    } else {
      newPage()
    }
  }

  const placeLine = (
    blockId: string,
    blockIndex: number,
    cachedLine: CachedLine,
    recordGeometry: boolean,
  ) => {
    const b = curBox()
    const p = curPage()
    const xMm = b.leftMm
    const yMm = lineY()
    const hMm = cachedLine.lineSpan * b.lineH

    const lineBBox: [number, number, number, number] | null =
      cachedLine.strokes > 0 && Number.isFinite(cachedLine.minX)
        ? [cachedLine.minX + xMm, cachedLine.minY + yMm, cachedLine.maxX + xMm, cachedLine.maxY + yMm]
        : null

    p.lines.push({
      blockId,
      page: curPageIdx,
      boxIdx,
      xMm,
      yMm,
      hMm,
      path2d: cachedLine.path2d,
      dashedPath2d: cachedLine.dashedPath2d,
      compositionPath2d: cachedLine.compositionPath2d,
      compositionUnderlines: cachedLine.compositionUnderlines,
      polylines: cachedLine.polylines,
      strokes: cachedLine.strokes,
      bbox: lineBBox,
    })

    p.strokes += cachedLine.strokes
    p.hasLines = true
    if (lineBBox) {
      if (lineBBox[0] < p.minX) p.minX = lineBBox[0]
      if (lineBBox[1] < p.minY) p.minY = lineBBox[1]
      if (lineBBox[2] > p.maxX) p.maxX = lineBBox[2]
      if (lineBBox[3] > p.maxY) p.maxY = lineBBox[3]
    }

    if (cachedLine.compositionCaretLocal) {
      compositionCaret = {
        page: curPageIdx,
        boxIdx,
        x: xMm + cachedLine.compositionCaretLocal.x,
        y: yMm + cachedLine.compositionCaretLocal.y,
        h: cachedLine.compositionCaretLocal.h,
      }
    }

    if (recordGeometry) {
      for (const la of cachedLine.anchors) {
        const charStartIdx = charBoxes.length
        for (const cb of la.chars) {
          charBoxes.push({
            blockId,
            cell: cb.cell,
            offset: cb.offset,
            endOffset: cb.endOffset,
            atomic: cb.atomic,
            atomicKind: cb.atomicKind,
            atomicId: cb.atomicId,
            page: curPageIdx,
            boxIdx,
            x: xMm + cb.x,
            y: yMm + cb.y,
            w: cb.w,
            h: cb.h,
          })
        }
        const charEndIdx = charBoxes.length
        lineAnchors.push({
          blockId,
          blockIndex,
          cell: la.cell,
          lineIndex: la.lineIndex,
          page: curPageIdx,
          boxIdx,
          x: xMm + la.x,
          y: yMm + la.y,
          h: la.h,
          baselineY: yMm + la.baselineY,
          endX: xMm + la.endX,
          startOffset: la.startOffset,
          endOffset: la.endOffset,
          charStartIdx,
          charEndIdx,
        })
      }
    }

    lineIdx += cachedLine.lineSpan
  }

  for (let bi = 0; bi < doc.blocks.length; bi++) {
    const blk = doc.blocks[bi]
    if (blk.type === 'pageBreak') {
      if (lineIdx > 0 || boxIdx > 0 || curPage().strokes > 0) {
        newPage()
      }
      continue
    }

    const orderedNum = blk.type === 'paragraph' && blk.list?.kind === 'ordered' ? listCounters.get(blk.id) : undefined
    let built = getOrLayoutBlock(blk, curBox().bodyW, curBox().lineH, orderedNum, docSeed, styleSig, optsBase, composition)
    for (const m of built.missing) missingSet.add(m)

    // Optional explicit spacing before block
    if (built.beforeLines > 0 && lineIdx > 0) {
      lineIdx += built.beforeLines
      if (lineIdx >= curBox().lineNum) nextBox()
    }

    // Track code block box border across box/page breaks
    let codeStartLine: number | null = null
    const flushCodeBox = () => {
      if (!built.codeBoxed || codeStartLine === null || lineIdx <= codeStartLine) {
        codeStartLine = null
        return
      }
      const b = curBox()
      const y0 = lineY(codeStartLine)
      const h = (lineIdx - codeStartLine) * b.lineH
      const acc = new LineAccumulator()
      acc.addRect(built.codeBoxLeft ?? 0, 0.3, built.codeBoxWidth ?? b.bodyW, Math.max(0.5, h - 0.6))
      const boxLine = acc.finish(0, [])
      const p = curPage()
      p.lines.push({
        blockId: blk.id,
        page: curPageIdx,
        boxIdx,
        xMm: b.leftMm,
        yMm: y0,
        hMm: h,
        path2d: boxLine.path2d,
        dashedPath2d: null,
        compositionPath2d: null,
        compositionUnderlines: null,
        polylines: boxLine.polylines,
        strokes: boxLine.strokes,
        bbox: [b.leftMm, y0 + 0.3, b.leftMm + (built.codeBoxWidth ?? b.bodyW), y0 + h - 0.3],
      })
      p.strokes += boxLine.strokes
      codeStartLine = null
    }

    let prevBoxGeom = `${curBox().bodyW}:${curBox().lineH}`

    for (let li = 0; li < built.lines.length; li++) {
      let line = built.lines[li]
      if (lineIdx > 0 && lineIdx + line.lineSpan > curBox().lineNum) {
        flushCodeBox()
        nextBox()
        const nextGeom = `${curBox().bodyW}:${curBox().lineH}`
        if (nextGeom !== prevBoxGeom) {
          built = getOrLayoutBlock(blk, curBox().bodyW, curBox().lineH, orderedNum, docSeed, styleSig, optsBase, composition)
          prevBoxGeom = nextGeom
          line = built.lines[Math.min(li, built.lines.length - 1)]
        }
        // Repeat table header row on new box/page
        if (
          blk.type === 'table' &&
          tableHeaderRepeat &&
          built.tableHeaderRows?.length &&
          li >= built.tableHeaderRows.length
        ) {
          const hdrSpan = built.tableHeaderRows.reduce((s, r) => s + r.lineSpan, 0)
          if (lineIdx + hdrSpan + line.lineSpan <= curBox().lineNum) {
            for (const hdr of built.tableHeaderRows) {
              placeLine(blk.id, bi, hdr, false)
            }
          }
        }
      }

      if (built.codeBoxed && codeStartLine === null) {
        codeStartLine = lineIdx
      }

      placeLine(blk.id, bi, line, true)

      if (lineIdx >= curBox().lineNum) {
        flushCodeBox()
        nextBox()
        const nextGeom = `${curBox().bodyW}:${curBox().lineH}`
        if (nextGeom !== prevBoxGeom && li + 1 < built.lines.length) {
          built = getOrLayoutBlock(blk, curBox().bodyW, curBox().lineH, orderedNum, docSeed, styleSig, optsBase, composition)
          prevBoxGeom = nextGeom
        }
      }
    }

    flushCodeBox()

    if (built.afterLines > 0 && lineIdx > 0) {
      lineIdx += built.afterLines
      if (lineIdx >= curBox().lineNum) nextBox()
    }
  }

  // Trim trailing empty page
  while (
    pages.length > 1 &&
    !pages[pages.length - 1].hasLines &&
    pages[pages.length - 1].strokes === 0 &&
    lineAnchors.at(-1)?.page !== pages.length - 1
  ) {
    pages.pop()
  }

  const result: StrokeLayoutResult = {
    pages: pages.map((p) => ({
      page: p.page,
      lines: p.lines,
      bbox: p.strokes > 0 && Number.isFinite(p.minX) ? [p.minX, p.minY, p.maxX, p.maxY] : null,
      strokes: p.strokes,
    })),
    lineAnchors,
    charBoxes,
    missing: [...missingSet].sort(),
    overflow: false,
    compositionCaret,
  }

  if (!hasComp) {
    flowDocResultCache.set(doc, { sig: geomSig, result })
  }
  return result
}

// ------------------------------------------------------------------ Cached Free TextElement Layout

const freeTextCache = new WeakMap<TextElement['props'], { sig: string; result: StrokeLayoutResult }>()

const VAR_RE = /\{\{\s*([^{}\s]+)\s*\}\}/g
export function substituteVars(text: string, vars: Record<string, string>): string {
  if (!text || !text.includes('{{')) return text
  return text.replace(VAR_RE, (m, k: string) => (k in vars ? String(vars[k]) : m))
}

export function layoutFreeTextStrokes(
  el: TextElement,
  vars: Record<string, string>,
  composition?: CompositionOverlay | null,
): StrokeLayoutResult {
  const pr = el.props
  const rawText = substituteVars(pr.text ?? '', vars)
  const glyphVersion = useGlyphCache.getState().version
  const sig = JSON.stringify([rawText, glyphVersion, defaultFontId() ?? 'builtin', el.id])
  const hasComp = !!composition && composition.text.length > 0

  if (!hasComp) {
    const hit = freeTextCache.get(pr)
    if (hit && hit.sig === sig) return hit.result
  }

  const size = Number(pr.size_mm ?? 8.0) || 8.0
  const lh = Number(pr.line_height ?? 1.3) || 1.3
  const pitch = size * lh
  const box = pr.box
  const availW = box?.w ? Number(box.w) : 100000
  const maxLines = box?.w
    ? Math.max(1, Math.floor((Number(box.h || pitch * Math.max(1, rawText.split('\n').length))) / pitch + 1e-9))
    : Infinity

  const docSeed = pr.seed != null ? Math.trunc(pr.seed) : crc32Utf8(el.id)
  const blockSeed = hashBlockSeed(docSeed, el.id)
  const lineSeed = hashBlockSeed(docSeed, `${el.id}:line`)
  const jitter: Jitter = { ...NO_JITTER, ...(pr.jitter ?? {}) }

  const opts: BlockLayoutOpts = {
    primaryFontId: pr.font_id,
    fontRoles: pr.font_roles,
    fontMix: pr.font_mix,
    jitter,
    rng: mulberry32(blockSeed),
    lineRng: mulberry32(lineSeed),
    textSize: 1.0 / lh,
    charSpace: Number(pr.char_space ?? 0.0) || 0.0,
    pageSpace: 1.0,
    missingGlyph: pr.missing_glyph ?? 'box',
    defaultAlign: pr.align ?? 'L',
    vars,
    missing: new Set(),
  }

  const runs: InlineNode[] = rawText ? [{ type: 'text', text: rawText }] : []
  const wrapped = wrapInlineRuns(
    runs,
    availW,
    availW,
    pitch,
    1.0,
    opts,
    0,
    hasComp ? { offset: composition!.offset, text: composition!.text, selectionEnd: composition!.selectionEnd } : null,
  )

  const overflow = wrapped.length > maxLines
  const drawCount = Math.min(wrapped.length, maxLines)
  const emitW = box?.w ? availW : 0
  const align: AlignKind = pr.align ?? 'L'

  const placedLines: PlacedLine[] = []
  const lineAnchors: LayoutLineAnchor[] = []
  const charBoxes: LayoutCharBox[] = []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let totalStrokes = 0
  let compositionCaret: StrokeLayoutResult['compositionCaret'] = null

  for (let i = 0; i < drawCount; i++) {
    const acc = new LineAccumulator()
    const { anchor, compCaret } = emitWrappedLineToAcc(acc, wrapped[i], 0, emitW, pitch, 1, align, 1.0, opts, i)
    const finished = acc.finish(1, [anchor], compCaret)
    const yMm = i * pitch
    const bbox: [number, number, number, number] | null =
      finished.strokes > 0 && Number.isFinite(finished.minX)
        ? [finished.minX, finished.minY + yMm, finished.maxX, finished.maxY + yMm]
        : null

    placedLines.push({
      blockId: el.id,
      page: 0,
      boxIdx: 0,
      xMm: 0,
      yMm,
      hMm: pitch,
      path2d: finished.path2d,
      dashedPath2d: null,
      compositionPath2d: finished.compositionPath2d,
      compositionUnderlines: finished.compositionUnderlines,
      polylines: finished.polylines,
      strokes: finished.strokes,
      bbox,
    })

    totalStrokes += finished.strokes
    if (bbox) {
      if (bbox[0] < minX) minX = bbox[0]
      if (bbox[1] < minY) minY = bbox[1]
      if (bbox[2] > maxX) maxX = bbox[2]
      if (bbox[3] > maxY) maxY = bbox[3]
    }

    if (finished.compositionCaretLocal) {
      compositionCaret = {
        page: 0,
        boxIdx: 0,
        x: finished.compositionCaretLocal.x,
        y: yMm + finished.compositionCaretLocal.y,
        h: finished.compositionCaretLocal.h,
      }
    }

    const charStartIdx = charBoxes.length
    for (const cb of anchor.chars) {
      charBoxes.push({
        blockId: el.id,
        offset: cb.offset,
        endOffset: cb.endOffset,
        atomic: cb.atomic,
        atomicKind: cb.atomicKind,
        atomicId: cb.atomicId,
        page: 0,
        boxIdx: 0,
        x: cb.x,
        y: yMm + cb.y,
        w: cb.w,
        h: cb.h,
      })
    }
    const charEndIdx = charBoxes.length
    lineAnchors.push({
      blockId: el.id,
      blockIndex: 0,
      lineIndex: i,
      page: 0,
      boxIdx: 0,
      x: anchor.x,
      y: yMm + anchor.y,
      h: anchor.h,
      baselineY: yMm + anchor.baselineY,
      endX: anchor.endX,
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      charStartIdx,
      charEndIdx,
    })
  }

  const result: StrokeLayoutResult = {
    pages: [
      {
        page: 0,
        lines: placedLines,
        bbox: totalStrokes > 0 && Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null,
        strokes: totalStrokes,
      },
    ],
    lineAnchors,
    charBoxes,
    missing: [...opts.missing].sort(),
    overflow,
    compositionCaret,
  }

  if (!hasComp) {
    freeTextCache.set(pr, { sig, result })
  }
  return result
}

// ------------------------------------------------------------------ Lazy SVG fallback serializer (never called during live Canvas2D typing)

const f2 = (v: number): string => (Math.round(v * 100) / 100).toFixed(2)

export function strokePageToSvgD(page: StrokeLayoutPage | undefined): string {
  if (!page || page.lines.length === 0) return ''
  const chunks: string[] = []
  for (const line of page.lines) {
    const dx = line.xMm
    const dy = line.yMm
    for (const seg of line.polylines) {
      if (seg.length < 4) continue
      let s = `M${f2(seg[0] + dx)} ${f2(seg[1] + dy)}`
      for (let i = 2; i < seg.length; i += 2) {
        s += `L${f2(seg[i] + dx)} ${f2(seg[i + 1] + dy)}`
      }
      chunks.push(s)
    }
  }
  return chunks.join('')
}
