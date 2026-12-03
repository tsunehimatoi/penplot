/**
 * Word-like structured document model (FlowDocumentV2) — single source of truth
 * for PenPlot Studio rich text editing, client stroke layout, and backend G-code export.
 *
 * Keeps 1:1 schema parity with `penplot/doc_schema.py`.
 *
 * Hard invariants:
 * - `TextRunNode.text` is 100% literal (no Markdown/LaTeX regex re-interpretation).
 * - Empty paragraphs and headings have `runs: []` (no `<br>` placeholders).
 * - Lists are flat `ParagraphBlock`s carrying `list?: ListMeta | null` (Word/OOXML model).
 * - Every block has a stable `id` for per-block deterministic RNG & incremental layout caching.
 */

export type AlignKind = 'L' | 'C' | 'R' | 'D'
export type ParagraphStyle = 'normal' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
export type ListKind = 'bullet' | 'ordered'
export type TableBorderPreset = 'default' | 'none' | 'vertical' | 'grid'
export type TableBorderEdge = 'top' | 'right' | 'bottom' | 'left' | 'horizontal' | 'vertical'

export interface ListMeta {
  kind: ListKind
  level: number
  listId: string
  start?: number | null
}

export interface ParagraphIndent {
  leftMm?: number
  rightMm?: number
  firstLineMm?: number
}

export interface ParagraphSpacing {
  beforeLines?: number
  afterLines?: number
  lineSpan?: number | null
}

export interface TextMarks {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  code?: boolean
  sup?: boolean
  sub?: boolean
  link?: string
}

export interface RunStyleOverride {
  fontId?: string
  scale?: number
  charSpace?: number
}

export interface TextRunNode {
  type: 'text'
  text: string
  marks?: TextMarks
  style?: RunStyleOverride
}

export interface InlineMathNode {
  type: 'math'
  id: string
  latex: string
  border?: 'box' | null
}

export interface VariableNode {
  type: 'variable'
  name: string
  fallback?: string
}

export interface LineBreakNode {
  type: 'lineBreak'
}

export type InlineNode = TextRunNode | InlineMathNode | VariableNode | LineBreakNode

export interface ParagraphBlock {
  id: string
  type: 'paragraph'
  style: ParagraphStyle
  align?: AlignKind | null
  list?: ListMeta | null
  quoteDepth?: number
  indent?: ParagraphIndent | null
  spacing?: ParagraphSpacing | null
  runs: InlineNode[]
}

export interface TableCell {
  id: string
  runs: InlineNode[]
  align?: AlignKind | null
}

export interface TableRow {
  id: string
  isHeader?: boolean
  cells: TableCell[]
}

export interface TableBlock {
  id: string
  type: 'table'
  border?: TableBorderPreset | null
  borderEdges?: TableBorderEdge[] | null
  aligns?: AlignKind[]
  colWidths?: number[] | null
  rows: TableRow[]
}

export interface MathBlock {
  id: string
  type: 'math'
  latex: string
  border?: 'box' | null
  align?: AlignKind | null
}

export interface CodeBlock {
  id: string
  type: 'code'
  code: string
  lang?: string
  boxed?: boolean | null
}

export interface ChartBlock {
  id: string
  type: 'chart'
  spec: Record<string, unknown>
  lines?: number | null
}

export interface SvgBlock {
  id: string
  type: 'svg'
  svg: string
  heightLines?: number | null
}

export interface HrBlock {
  id: string
  type: 'hr'
  style?: 'solid' | 'dashed'
}

export interface PageBreakBlock {
  id: string
  type: 'pageBreak'
}

export type DocBlock =
  | ParagraphBlock
  | TableBlock
  | MathBlock
  | CodeBlock
  | ChartBlock
  | SvgBlock
  | HrBlock
  | PageBreakBlock

export interface FlowDocumentV2 {
  version: 2
  blocks: DocBlock[]
}

// ------------------------------------------------------------------ ID generation

let idCounter = 0

export function newBlockId(prefix = 'b'): string {
  idCounter = (idCounter + 1) >>> 0
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
    : Math.random().toString(36).slice(2, 10)
  return `${prefix}_${rand}${idCounter.toString(36)}`
}

// ------------------------------------------------------------------ Factories & guards

const VALID_STYLES = new Set<ParagraphStyle>(['normal', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const VALID_ALIGNS = new Set<AlignKind>(['L', 'C', 'R', 'D'])
const VALID_BORDER_EDGES = new Set<TableBorderEdge>(['top', 'right', 'bottom', 'left', 'horizontal', 'vertical'])

export function isFlowDocumentV2(v: unknown): v is FlowDocumentV2 {
  return (
    !!v &&
    typeof v === 'object' &&
    (v as { version?: unknown }).version === 2 &&
    Array.isArray((v as { blocks?: unknown }).blocks)
  )
}

export function createEmptyParagraph(overrides: Partial<Omit<ParagraphBlock, 'type'>> = {}): ParagraphBlock {
  return {
    id: overrides.id ?? newBlockId('p'),
    type: 'paragraph',
    style: overrides.style ?? 'normal',
    ...(overrides.align !== undefined ? { align: overrides.align } : {}),
    ...(overrides.list !== undefined ? { list: overrides.list } : {}),
    ...(overrides.quoteDepth ? { quoteDepth: overrides.quoteDepth } : {}),
    ...(overrides.indent !== undefined ? { indent: overrides.indent } : {}),
    ...(overrides.spacing !== undefined ? { spacing: overrides.spacing } : {}),
    runs: overrides.runs ? normalizeRuns(overrides.runs) : [],
  }
}

export function createEmptyDocV2(): FlowDocumentV2 {
  return {
    version: 2,
    blocks: [createEmptyParagraph()],
  }
}

// ------------------------------------------------------------------ Mark & run normalization

export function normalizeMarks(marks?: TextMarks | null): TextMarks | undefined {
  if (!marks) return undefined
  const out: TextMarks = {}
  if (marks.bold) out.bold = true
  if (marks.italic) out.italic = true
  if (marks.underline) out.underline = true
  if (marks.strike) out.strike = true
  if (marks.code) out.code = true
  if (marks.sup) out.sup = true
  else if (marks.sub) out.sub = true
  if (marks.link && marks.link.trim()) out.link = marks.link.trim()
  return Object.keys(out).length > 0 ? out : undefined
}

export function normalizeRunStyle(style?: RunStyleOverride | null): RunStyleOverride | undefined {
  if (!style) return undefined
  const out: RunStyleOverride = {}
  if (style.fontId && style.fontId.trim()) out.fontId = style.fontId.trim()
  if (typeof style.scale === 'number' && Number.isFinite(style.scale) && style.scale > 0 && style.scale !== 1) {
    out.scale = style.scale
  }
  if (typeof style.charSpace === 'number' && Number.isFinite(style.charSpace) && style.charSpace !== 0) {
    out.charSpace = style.charSpace
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function marksEqual(a?: TextMarks | null, b?: TextMarks | null): boolean {
  const na = normalizeMarks(a)
  const nb = normalizeMarks(b)
  if (!na && !nb) return true
  if (!na || !nb) return false
  return (
    !!na.bold === !!nb.bold &&
    !!na.italic === !!nb.italic &&
    !!na.underline === !!nb.underline &&
    !!na.strike === !!nb.strike &&
    !!na.code === !!nb.code &&
    !!na.sup === !!nb.sup &&
    !!na.sub === !!nb.sub &&
    (na.link ?? '') === (nb.link ?? '')
  )
}

export function runStyleEqual(a?: RunStyleOverride | null, b?: RunStyleOverride | null): boolean {
  const na = normalizeRunStyle(a)
  const nb = normalizeRunStyle(b)
  if (!na && !nb) return true
  if (!na || !nb) return false
  return (
    (na.fontId ?? '') === (nb.fontId ?? '') &&
    (na.scale ?? 1) === (nb.scale ?? 1) &&
    (na.charSpace ?? 0) === (nb.charSpace ?? 0)
  )
}

/**
 * Normalize an inline run array:
 * - Drops empty `text` runs (`text === ''`).
 * - Merges adjacent `text` runs that share identical `marks` and `style`.
 * - Strips `\r` from literal text while keeping all other characters verbatim.
 */
export function normalizeRuns(runs: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = []
  for (const node of runs) {
    if (node.type === 'text') {
      const clean = node.text.includes('\r') ? node.text.replace(/\r\n?/g, '\n') : node.text
      if (!clean) continue
      const marks = normalizeMarks(node.marks)
      const style = normalizeRunStyle(node.style)
      const prev = out[out.length - 1]
      if (prev && prev.type === 'text' && marksEqual(prev.marks, marks) && runStyleEqual(prev.style, style)) {
        out[out.length - 1] = {
          type: 'text',
          text: prev.text + clean,
          ...(marks ? { marks } : {}),
          ...(style ? { style } : {}),
        }
      } else {
        out.push({
          type: 'text',
          text: clean,
          ...(marks ? { marks } : {}),
          ...(style ? { style } : {}),
        })
      }
    } else if (node.type === 'math') {
      out.push({
        type: 'math',
        id: node.id || newBlockId('m'),
        latex: node.latex ?? '',
        ...(node.border === 'box' ? { border: 'box' } : {}),
      })
    } else if (node.type === 'variable') {
      out.push({
        type: 'variable',
        name: node.name,
        ...(node.fallback !== undefined ? { fallback: node.fallback } : {}),
      })
    } else if (node.type === 'lineBreak') {
      out.push({ type: 'lineBreak' })
    }
  }
  return out
}

function normalizeAlign(align?: AlignKind | null): AlignKind | null | undefined {
  if (align === undefined) return undefined
  if (align === null) return null
  return VALID_ALIGNS.has(align) ? align : null
}

function normalizeListMeta(list?: ListMeta | null): ListMeta | null | undefined {
  if (!list) return list === null ? null : undefined
  const kind: ListKind = list.kind === 'ordered' ? 'ordered' : 'bullet'
  const level = Math.max(0, Math.min(8, Math.trunc(list.level || 0)))
  const listId = list.listId || newBlockId('lst')
  const start =
    kind === 'ordered' && typeof list.start === 'number' && Number.isFinite(list.start) && list.start >= 0
      ? Math.trunc(list.start)
      : undefined
  return { kind, level, listId, ...(start !== undefined ? { start } : {}) }
}

function normalizeSpacing(spacing?: ParagraphSpacing | null): ParagraphSpacing | null | undefined {
  if (!spacing) return spacing === null ? null : undefined
  const out: ParagraphSpacing = {}
  if (typeof spacing.beforeLines === 'number' && Number.isFinite(spacing.beforeLines) && spacing.beforeLines >= 0) {
    out.beforeLines = spacing.beforeLines
  }
  if (typeof spacing.afterLines === 'number' && Number.isFinite(spacing.afterLines) && spacing.afterLines >= 0) {
    out.afterLines = spacing.afterLines
  }
  if (spacing.lineSpan === null) {
    out.lineSpan = null
  } else if (typeof spacing.lineSpan === 'number' && Number.isFinite(spacing.lineSpan) && spacing.lineSpan >= 1) {
    out.lineSpan = Math.trunc(spacing.lineSpan)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeIndent(indent?: ParagraphIndent | null): ParagraphIndent | null | undefined {
  if (!indent) return indent === null ? null : undefined
  const out: ParagraphIndent = {}
  if (typeof indent.leftMm === 'number' && Number.isFinite(indent.leftMm) && indent.leftMm !== 0) {
    out.leftMm = indent.leftMm
  }
  if (typeof indent.rightMm === 'number' && Number.isFinite(indent.rightMm) && indent.rightMm !== 0) {
    out.rightMm = indent.rightMm
  }
  if (typeof indent.firstLineMm === 'number' && Number.isFinite(indent.firstLineMm) && indent.firstLineMm !== 0) {
    out.firstLineMm = indent.firstLineMm
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeBlock(block: DocBlock, seenIds: Set<string>): DocBlock {
  let id = block.id && typeof block.id === 'string' ? block.id : newBlockId()
  if (seenIds.has(id)) id = newBlockId()
  seenIds.add(id)

  switch (block.type) {
    case 'paragraph': {
      const style: ParagraphStyle = VALID_STYLES.has(block.style) ? block.style : 'normal'
      const align = normalizeAlign(block.align)
      const list = normalizeListMeta(block.list)
      const quoteDepth = typeof block.quoteDepth === 'number' && block.quoteDepth > 0
        ? Math.min(8, Math.trunc(block.quoteDepth))
        : undefined
      const indent = normalizeIndent(block.indent)
      const spacing = normalizeSpacing(block.spacing)
      const runs = normalizeRuns(block.runs ?? [])
      return {
        id,
        type: 'paragraph',
        style,
        ...(align !== undefined && align !== null ? { align } : {}),
        ...(list ? { list } : {}),
        ...(quoteDepth ? { quoteDepth } : {}),
        ...(indent ? { indent } : {}),
        ...(spacing ? { spacing } : {}),
        runs,
      }
    }
    case 'table': {
      const seenCells = new Set<string>()
      const rows: TableRow[] = (block.rows ?? []).map((row) => ({
        id: row.id || newBlockId('tr'),
        ...(row.isHeader ? { isHeader: true } : {}),
        cells: (row.cells ?? []).map((cell) => {
          let cid = cell.id || newBlockId('tc')
          if (seenCells.has(cid)) cid = newBlockId('tc')
          seenCells.add(cid)
          const calign = normalizeAlign(cell.align)
          return {
            id: cid,
            runs: normalizeRuns(cell.runs ?? []),
            ...(calign ? { align: calign } : {}),
          }
        }),
      }))
      const borderEdges = Array.isArray(block.borderEdges)
        ? block.borderEdges.filter((e): e is TableBorderEdge => VALID_BORDER_EDGES.has(e))
        : undefined
      return {
        id,
        type: 'table',
        ...(block.border ? { border: block.border } : {}),
        ...(borderEdges ? { borderEdges } : {}),
        ...(block.aligns?.length ? { aligns: block.aligns.map((a) => (VALID_ALIGNS.has(a) ? a : 'L')) } : {}),
        ...(block.colWidths?.length ? { colWidths: block.colWidths } : {}),
        rows: rows.length
          ? rows
          : [{ id: newBlockId('tr'), cells: [{ id: newBlockId('tc'), runs: [] }] }],
      }
    }
    case 'math':
      return {
        id,
        type: 'math',
        latex: block.latex ?? '',
        ...(block.border === 'box' ? { border: 'box' } : {}),
        ...(normalizeAlign(block.align) ? { align: normalizeAlign(block.align) } : {}),
      }
    case 'code':
      return {
        id,
        type: 'code',
        code: (block.code ?? '').replace(/\r\n?/g, '\n'),
        ...(block.lang ? { lang: block.lang } : {}),
        ...(block.boxed !== undefined && block.boxed !== null ? { boxed: !!block.boxed } : {}),
      }
    case 'chart':
      return {
        id,
        type: 'chart',
        spec: block.spec && typeof block.spec === 'object' ? block.spec : {},
        ...(typeof block.lines === 'number' && Number.isFinite(block.lines) && block.lines > 0
          ? { lines: Math.trunc(block.lines) }
          : {}),
      }
    case 'svg':
      return {
        id,
        type: 'svg',
        svg: block.svg ?? '',
        ...(typeof block.heightLines === 'number' && Number.isFinite(block.heightLines) && block.heightLines > 0
          ? { heightLines: Math.trunc(block.heightLines) }
          : {}),
      }
    case 'hr':
      return {
        id,
        type: 'hr',
        ...(block.style === 'dashed' ? { style: 'dashed' } : {}),
      }
    case 'pageBreak':
      return {
        id,
        type: 'pageBreak',
      }
  }
}

/**
 * Normalize a FlowDocumentV2: guarantees version === 2, at least 1 block,
 * unique block IDs, and merged/clean inline runs.
 */
export function normalizeDocV2(doc: FlowDocumentV2): FlowDocumentV2 {
  const seenIds = new Set<string>()
  const blocks = (doc.blocks ?? []).map((b) => normalizeBlock(b, seenIds))
  return {
    version: 2,
    blocks: blocks.length > 0 ? blocks : [createEmptyParagraph()],
  }
}

/** Compute displayed ordered-list numbers across contiguous list paragraphs sharing `(listId, level)`. */
export function computeListCounters(blocks: readonly DocBlock[]): Map<string, number> {
  const counters = new Map<string, number>()
  const active = new Map<string, number>() // key = `${listId}:${level}`

  for (const blk of blocks) {
    if (blk.type !== 'paragraph' || !blk.list) {
      // Non-list block resets contiguous numbering unless explicit listId resumes
      active.clear()
      continue
    }
    const { kind, level, listId, start } = blk.list
    // Clear deeper nested counters when returning to a shallower level
    for (const k of [...active.keys()]) {
      const [idPart, lvlPart] = k.split(':')
      if (idPart === listId && Number(lvlPart) > level) active.delete(k)
    }
    if (kind !== 'ordered') continue
    const key = `${listId}:${level}`
    const prev = active.get(key)
    const next = prev === undefined ? (start ?? 1) : prev + 1
    active.set(key, next)
    counters.set(blk.id, next)
  }

  return counters
}
