/**
 * One-way legacy converters (`plain` / `markdown` / `html` / `FlowEditorDocument` -> `FlowDocumentV2`)
 * plus plain-text, character-extraction, and variable-scanning helpers for `FlowDocumentV2`.
 *
 * Legacy converters are strictly read-only migration / import helpers; live editing
 * never serializes back to Markdown or HTML.
 */
import type { EditorDocumentNodeInput as EditorDocumentNode, FlowEditorDocumentInput as FlowEditorDocument } from '@/api/schema'
import { crc32Utf8 } from '@/lib/crc32'
import { markdownToHtml, sanitizePastedHtml } from '@/lib/html-to-md'
import {
  createEmptyDocV2,
  createEmptyParagraph,
  newBlockId,
  normalizeDocV2,
  normalizeMarks,
  normalizeRuns,
  type AlignKind,
  type DocBlock,
  type FlowDocumentV2,
  type InlineNode,
  type ListMeta,
  type ParagraphStyle,
  type TableBorderEdge,
  type TableBorderPreset,
  type TableCell,
  type TableRow,
  type TextMarks,
} from './schema'

const VAR_RE = /\{\{\s*([^{}\s]+)\s*\}\}/g
const VALID_BORDER_EDGES = new Set<TableBorderEdge>([
  'top', 'right', 'bottom', 'left', 'horizontal', 'vertical',
])

function substituteVarString(text: string, vars: Record<string, string>): string {
  if (!text || !text.includes('{{')) return text
  return text.replace(VAR_RE, (m, k: string) => (k in vars ? String(vars[k]) : m))
}

function parseAlignFromElement(el: Element): AlignKind | undefined {
  const style = (el.getAttribute('style') ?? '').toLowerCase()
  const alignAttr = (el.getAttribute('align') ?? '').toLowerCase()
  const m = /text-align\s*:\s*(left|center|right|justify)/.exec(style)
  const val = m ? m[1] : alignAttr
  if (val === 'center') return 'C'
  if (val === 'right') return 'R'
  if (val === 'justify') return 'D'
  if (val === 'left') return 'L'
  return undefined
}

function isPageBreakElement(el: Element): boolean {
  if (el.getAttribute('data-pagebreak') === 'true') return true
  const st = (el.getAttribute('style') ?? '').toLowerCase()
  return (
    (st.includes('page-break-after') && st.includes('always')) ||
    (st.includes('page-break-before') && st.includes('always'))
  )
}

function collectInlineRuns(node: Node, baseMarks: TextMarks = {}): InlineNode[] {
  const out: InlineNode[] = []

  const walk = (n: Node, marks: TextMarks, inPre: boolean) => {
    if (n.nodeType === 3) {
      const raw = n.textContent ?? ''
      if (!inPre && !raw.trim() && raw.includes('\n') && out.length === 0) return
      const txt = inPre ? raw : raw.replace(/[ \t]*[\r\n]+[ \t\r\n]*/g, ' ')
      if (txt) {
        const cleanMarks = normalizeMarks(marks)
        out.push({ type: 'text', text: txt, ...(cleanMarks ? { marks: cleanMarks } : {}) })
      }
      return
    }
    if (n.nodeType !== 1) return
    const el = n as Element
    const tag = el.tagName.toLowerCase()

    if (el.matches('span.math-inline, div.math-display')) {
      const border = el.getAttribute('data-border') === 'box' ? 'box' : undefined
      out.push({
        type: 'math',
        id: newBlockId('m'),
        latex: (el.textContent ?? '').trim(),
        ...(border ? { border } : {}),
      })
      return
    }

    if (tag === 'br') {
      if (!el.hasAttribute('data-editor-sentinel')) {
        out.push({ type: 'lineBreak' })
      }
      return
    }

    const next: TextMarks = { ...marks }
    if (tag === 'strong' || tag === 'b') next.bold = true
    if (tag === 'em' || tag === 'i') next.italic = true
    if (tag === 'u' || tag === 'ins') next.underline = true
    if (tag === 's' || tag === 'del' || tag === 'strike') next.strike = true
    if (tag === 'code') next.code = true
    if (tag === 'sup') {
      next.sup = true
      delete next.sub
    }
    if (tag === 'sub') {
      next.sub = true
      delete next.sup
    }
    if (tag === 'a') {
      const href = el.getAttribute('href')?.trim()
      if (href) next.link = href
    }
    const st = (el.getAttribute('style') ?? '').toLowerCase()
    if (/font-weight\s*:\s*(?:bold|bolder|[6-9]00)\b/.test(st)) next.bold = true
    if (/font-style\s*:\s*(?:italic|oblique)\b/.test(st)) next.italic = true
    if (/text-decoration(?:-line)?\s*:[^;]*underline/.test(st)) next.underline = true
    if (/text-decoration(?:-line)?\s*:[^;]*line-through/.test(st)) next.strike = true

    const nextPre = inPre || tag === 'pre'
    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i], next, nextPre)
    }
  }

  walk(node, baseMarks, false)
  return normalizeRuns(out)
}

/**
 * Strip a single browser placeholder `<br>` from an otherwise empty block's runs
 * so empty paragraphs and headings always have `runs: []`.
 */
function stripPlaceholderBreak(runs: InlineNode[]): InlineNode[] {
  if (runs.length === 1 && runs[0].type === 'lineBreak') return []
  return runs
}

const HTML_BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'ul', 'ol', 'pre', 'table', 'hr', 'svg',
])

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* ignore */
  }
  return null
}

/**
 * Convert sanitized or raw HTML into a clean `FlowDocumentV2` (one-way migration/import).
 * Flattens nested `<ul>`/`<ol>` into Word-like `ParagraphBlock`s with `list: ListMeta`.
 */
export function htmlToDocV2(rawHtml: string): FlowDocumentV2 {
  if (!rawHtml || !rawHtml.trim()) return createEmptyDocV2()
  if (typeof DOMParser === 'undefined') {
    return plainToDocV2(rawHtml.replace(/<[^>]+>/g, ''))
  }

  const sanitized = sanitizePastedHtml(rawHtml)
  if (!sanitized) return createEmptyDocV2()

  const dom = new DOMParser().parseFromString(sanitized, 'text/html')
  const blocks: DocBlock[] = []

  const processChildren = (parent: Node, quoteDepth: number) => {
    let inlineAcc: InlineNode[] = []
    let hasExplicitBr = false

    const flushInline = () => {
      if (inlineAcc.length === 0) return
      const runs = stripPlaceholderBreak(normalizeRuns(inlineAcc))
      const hasContent = runs.length > 0
      if (hasContent || hasExplicitBr) {
        blocks.push(
          createEmptyParagraph({
            ...(quoteDepth > 0 ? { quoteDepth } : {}),
            runs,
          }),
        )
      }
      inlineAcc = []
      hasExplicitBr = false
    }

    const processList = (listEl: Element, level: number, qDepth: number) => {
      const ordered = listEl.tagName.toLowerCase() === 'ol'
      const listId = newBlockId('lst')
      const startAttr = ordered ? Number(listEl.getAttribute('start') ?? '1') : 1
      const explicitStart = ordered && Number.isFinite(startAttr) && startAttr !== 1 ? Math.trunc(startAttr) : undefined
      let isFirstItem = true

      for (let i = 0; i < listEl.children.length; i++) {
        const li = listEl.children[i]
        if (li.tagName.toLowerCase() !== 'li') continue

        const itemRuns: InlineNode[] = []
        const nestedLists: Element[] = []
        const nestedBlocks: Element[] = []

        for (let k = 0; k < li.childNodes.length; k++) {
          const cn = li.childNodes[k]
          if (cn.nodeType === 1) {
            const cel = cn as Element
            const ctag = cel.tagName.toLowerCase()
            if (ctag === 'ul' || ctag === 'ol') {
              nestedLists.push(cel)
              continue
            }
            if (cel.matches('div.math-display') || ctag === 'table' || ctag === 'pre') {
              nestedBlocks.push(cel)
              continue
            }
          }
          itemRuns.push(...collectInlineRuns(cn))
        }

        const cleanRuns = stripPlaceholderBreak(normalizeRuns(itemRuns))
        const listMeta: ListMeta = {
          kind: ordered ? 'ordered' : 'bullet',
          level,
          listId,
          ...(isFirstItem && explicitStart !== undefined ? { start: explicitStart } : {}),
        }
        isFirstItem = false

        blocks.push(
          createEmptyParagraph({
            align: parseAlignFromElement(li),
            list: listMeta,
            ...(qDepth > 0 ? { quoteDepth: qDepth } : {}),
            runs: cleanRuns,
          }),
        )

        for (const nb of nestedBlocks) {
          processElement(nb, qDepth)
        }
        for (const nl of nestedLists) {
          processList(nl, Math.min(8, level + 1), qDepth)
        }
      }
    }

    const processElement = (el: Element, qDepth: number) => {
      const tag = el.tagName.toLowerCase()

      if (isPageBreakElement(el)) {
        flushInline()
        blocks.push({ id: newBlockId('pb'), type: 'pageBreak' })
        return
      }
      if (tag === 'hr') {
        flushInline()
        blocks.push({ id: newBlockId('hr'), type: 'hr' })
        return
      }
      if (tag === 'svg') {
        flushInline()
        blocks.push({ id: newBlockId('svg'), type: 'svg', svg: el.outerHTML })
        return
      }
      if (el.hasAttribute('data-chart')) {
        flushInline()
        const spec = tryParseJsonObject(el.getAttribute('data-chart') ?? '') ?? {}
        blocks.push({ id: newBlockId('chart'), type: 'chart', spec })
        return
      }
      if (el.matches('div.math-display')) {
        flushInline()
        const border = el.getAttribute('data-border') === 'box' ? 'box' : undefined
        blocks.push({
          id: newBlockId('math'),
          type: 'math',
          latex: (el.textContent ?? '').trim(),
          ...(border ? { border } : {}),
          ...(parseAlignFromElement(el) ? { align: parseAlignFromElement(el) } : {}),
        })
        return
      }
      if (/^h[1-6]$/.test(tag)) {
        flushInline()
        const style = tag as ParagraphStyle
        const runs = stripPlaceholderBreak(collectInlineRuns(el))
        blocks.push(
          createEmptyParagraph({
            style,
            align: parseAlignFromElement(el),
            ...(qDepth > 0 ? { quoteDepth: qDepth } : {}),
            runs,
          }),
        )
        return
      }
      if (tag === 'blockquote') {
        flushInline()
        processChildren(el, Math.min(8, qDepth + 1))
        return
      }
      if (tag === 'ul' || tag === 'ol') {
        flushInline()
        processList(el, 0, qDepth)
        return
      }
      if (tag === 'pre') {
        flushInline()
        const codeEl = el.querySelector('code')
        const cls = codeEl?.getAttribute('class') ?? ''
        const lang = /language-([\w+-]+)/.exec(cls)?.[1] ?? ''
        const body = (codeEl?.textContent ?? el.textContent ?? '').replace(/\n$/, '')
        if (lang.toLowerCase() === 'chart') {
          const spec = tryParseJsonObject(body)
          if (spec) {
            blocks.push({ id: newBlockId('chart'), type: 'chart', spec })
            return
          }
        }
        blocks.push({
          id: newBlockId('code'),
          type: 'code',
          code: body,
          ...(lang ? { lang } : {}),
          boxed: true,
        })
        return
      }
      if (tag === 'table') {
        flushInline()
        const trs = el.querySelectorAll('tr')
        const rows: TableRow[] = []
        const aligns: AlignKind[] = []
        trs.forEach((tr, rIdx) => {
          const cellEls = tr.querySelectorAll('th, td')
          const isHeader =
            rIdx === 0 &&
            (tr.parentElement?.tagName.toLowerCase() === 'thead' || tr.querySelector('th') !== null)
          const cells: TableCell[] = []
          cellEls.forEach((cellEl, cIdx) => {
            const al = parseAlignFromElement(cellEl)
            if (rIdx === 0) aligns[cIdx] = al ?? 'L'
            cells.push({
              id: newBlockId('tc'),
              runs: stripPlaceholderBreak(collectInlineRuns(cellEl)),
              ...(al ? { align: al } : {}),
            })
          })
          if (cells.length > 0) {
            rows.push({
              id: newBlockId('tr'),
              ...(isHeader ? { isHeader: true } : {}),
              cells,
            })
          }
        })
        const rawBorder = el.getAttribute('data-border')
        const border: TableBorderPreset | undefined =
          rawBorder === 'none' || rawBorder === 'vertical' || rawBorder === 'grid'
            ? rawBorder
            : undefined
        const rawEdges = el.getAttribute('data-border-edges')
        const borderEdges = rawEdges
          ? rawEdges
              .split(/\s+/)
              .filter((e): e is TableBorderEdge => VALID_BORDER_EDGES.has(e as TableBorderEdge))
          : undefined
        if (rows.length > 0) {
          blocks.push({
            id: newBlockId('tbl'),
            type: 'table',
            ...(border ? { border } : {}),
            ...(borderEdges ? { borderEdges } : {}),
            ...(aligns.length ? { aligns } : {}),
            rows,
          })
        }
        return
      }
      if (tag === 'p' || tag === 'div') {
        flushInline()
        let hasChildBlock = false
        for (let k = 0; k < el.children.length; k++) {
          if (HTML_BLOCK_TAGS.has(el.children[k].tagName.toLowerCase())) {
            hasChildBlock = true
            break
          }
        }
        if (tag === 'div' && hasChildBlock) {
          processChildren(el, qDepth)
          return
        }
        const runs = stripPlaceholderBreak(collectInlineRuns(el))
        blocks.push(
          createEmptyParagraph({
            align: parseAlignFromElement(el),
            ...(qDepth > 0 ? { quoteDepth: qDepth } : {}),
            runs,
          }),
        )
        return
      }

      // Inline element at block level
      if (tag === 'br' || el.querySelector('br') !== null) hasExplicitBr = true
      inlineAcc.push(...collectInlineRuns(el))
    }

    for (let i = 0; i < parent.childNodes.length; i++) {
      const node = parent.childNodes[i]
      if (node.nodeType === 3) {
        const txt = (node.textContent ?? '').replace(/[ \t]*[\r\n]+[ \t\r\n]*/g, ' ')
        if (txt && (txt.trim().length > 0 || inlineAcc.length > 0)) {
          inlineAcc.push({ type: 'text', text: txt })
        }
        continue
      }
      if (node.nodeType !== 1) continue
      processElement(node as Element, quoteDepth)
    }
    flushInline()
  }

  processChildren(dom.body, 0)
  return normalizeDocV2({ version: 2, blocks })
}

/** Convert plain text to `FlowDocumentV2` (100% literal; `\f` -> pageBreak, `\n` -> paragraph). */
export function plainToDocV2(text: string): FlowDocumentV2 {
  if (!text) return createEmptyDocV2()
  const blocks: DocBlock[] = []
  const pages = text.replace(/\r\n?/g, '\n').split('\f')
  pages.forEach((part, pIdx) => {
    if (pIdx > 0) blocks.push({ id: newBlockId('pb'), type: 'pageBreak' })
    for (const line of part.split('\n')) {
      blocks.push(
        createEmptyParagraph({
          runs: line ? [{ type: 'text', text: line }] : [],
        }),
      )
    }
  })
  return normalizeDocV2({ version: 2, blocks })
}

const LEGACY_TAGS: Record<string, string> = {
  paragraph: 'p', group: 'div', heading1: 'h1', heading2: 'h2', heading3: 'h3',
  heading4: 'h4', heading5: 'h5', heading6: 'h6', lineBreak: 'br', rule: 'hr',
  quote: 'blockquote', bulletList: 'ul', numberedList: 'ol', listItem: 'li',
  table: 'table', tableHeader: 'thead', tableBody: 'tbody', tableFooter: 'tfoot', tableRow: 'tr',
  headerCell: 'th', cell: 'td', codeBlock: 'pre', code: 'code',
  bold: 'strong', italic: 'em', underline: 'u', strike: 's', superscript: 'sup', subscript: 'sub',
  span: 'span', link: 'a',
}
const LEGACY_ATTRS = new Set([
  'style', 'align', 'class', 'start', 'data-pagebreak', 'data-chart', 'data-border', 'data-border-edges',
])

function legacyEditorDocumentHtml(model: FlowEditorDocument | null | undefined, source: string): string | null {
  if (model?.version !== 1 || model.source_crc32 !== crc32Utf8(source) || typeof document === 'undefined') return null
  const dom = document.implementation.createHTMLDocument()
  const render = (node: EditorDocumentNode): Node | null => {
    if (node.kind === 'text') return dom.createTextNode(node.text ?? '')
    const formula = node.kind === 'inlineFormula' || node.kind === 'displayFormula'
    const tag = formula ? (node.kind === 'inlineFormula' ? 'span' : 'div') : LEGACY_TAGS[node.kind]
    if (!tag || (!formula && !Object.hasOwn(LEGACY_TAGS, node.kind))) return null
    const element = dom.createElement(tag)
    for (const [name, value] of Object.entries(node.attributes ?? {})) {
      if (LEGACY_ATTRS.has(name)) element.setAttribute(name, value)
    }
    if (formula) {
      element.className = tag === 'span' ? 'math-inline' : 'math-display'
      element.textContent = node.text ?? ''
    } else {
      for (const child of node.children ?? []) {
        const rendered = render(child)
        if (!rendered) return null
        element.append(rendered)
      }
    }
    return element
  }
  for (const block of model.blocks) {
    const rendered = render(block)
    if (!rendered) return null
    dom.body.append(rendered)
  }
  return dom.body.innerHTML
}

/**
 * One-way migration of any legacy `FlowTextProps` (`plain` | `markdown` | `html` + optional `editor_document`)
 * into `FlowDocumentV2`.
 */
export function legacyToDocV2(
  text: string,
  format?: 'plain' | 'markdown' | 'html' | 'document_v2' | null,
  editorDocument?: FlowEditorDocument | null,
): FlowDocumentV2 {
  if (!text && !editorDocument) return createEmptyDocV2()
  if (format === 'html') {
    const recovered = legacyEditorDocumentHtml(editorDocument, text)
    return htmlToDocV2(recovered ?? text)
  }
  if (format === 'markdown') {
    return htmlToDocV2(markdownToHtml(text))
  }
  return plainToDocV2(text)
}

// ------------------------------------------------------------------ Inspection & Extraction Helpers

function runsPlainText(runs: readonly InlineNode[], vars?: Record<string, string>): string {
  let out = ''
  for (const r of runs) {
    if (r.type === 'text') {
      out += vars ? substituteVarString(r.text, vars) : r.text
    } else if (r.type === 'lineBreak') {
      out += '\n'
    } else if (r.type === 'variable') {
      if (vars && r.name in vars) out += String(vars[r.name])
      else out += r.fallback ?? `{{${r.name}}}`
    } else if (r.type === 'math') {
      out += r.latex
    }
  }
  return out
}

export function docV2ToPlainText(doc: FlowDocumentV2, vars?: Record<string, string>): string {
  const parts: string[] = []
  for (const blk of doc.blocks) {
    switch (blk.type) {
      case 'paragraph':
        parts.push(runsPlainText(blk.runs, vars))
        break
      case 'code':
        parts.push(vars ? substituteVarString(blk.code, vars) : blk.code)
        break
      case 'math':
        parts.push(blk.latex)
        break
      case 'table':
        for (const row of blk.rows) {
          parts.push(row.cells.map((c) => runsPlainText(c.runs, vars).replace(/\n/g, ' ')).join('\t'))
        }
        break
      case 'pageBreak':
        parts.push('\f')
        break
      case 'hr':
        parts.push('---')
        break
      case 'chart':
      case 'svg':
        break
    }
  }
  return parts.join('\n')
}

/** Extract all characters needing stroke glyphs (for font coverage & glyph preloading). */
export function docV2ExtractChars(doc: FlowDocumentV2, vars: Record<string, string> = {}): string {
  let acc = ''
  const appendRuns = (runs: readonly InlineNode[]) => {
    for (const r of runs) {
      if (r.type === 'text') acc += substituteVarString(r.text, vars)
      else if (r.type === 'variable') acc += r.name in vars ? String(vars[r.name]) : (r.fallback ?? '')
    }
  }
  for (const blk of doc.blocks) {
    if (blk.type === 'paragraph') {
      appendRuns(blk.runs)
      if (blk.list?.kind === 'ordered') acc += '0123456789.'
    } else if (blk.type === 'code') {
      acc += substituteVarString(blk.code, vars)
    } else if (blk.type === 'table') {
      for (const row of blk.rows) {
        for (const cell of row.cells) appendRuns(cell.runs)
      }
    }
  }
  return acc
}

export function docV2CharCount(doc: FlowDocumentV2): number {
  return docV2ToPlainText(doc).replace(/\s+/g, '').length
}

export function docV2UsedVariables(doc: FlowDocumentV2): string[] {
  const set = new Set<string>()
  const scanStr = (s: string) => {
    if (!s || !s.includes('{{')) return
    for (const m of s.matchAll(/\{\{\s*([\w\u4e00-\u9fff]+)\s*\}\}/g)) {
      set.add(m[1])
    }
  }
  const scanRuns = (runs: readonly InlineNode[]) => {
    for (const r of runs) {
      if (r.type === 'variable' && r.name) set.add(r.name)
      else if (r.type === 'text') scanStr(r.text)
    }
  }
  for (const blk of doc.blocks) {
    if (blk.type === 'paragraph') scanRuns(blk.runs)
    else if (blk.type === 'code') scanStr(blk.code)
    else if (blk.type === 'table') {
      for (const row of blk.rows) {
        for (const cell of row.cells) scanRuns(cell.runs)
      }
    }
  }
  return [...set]
}
