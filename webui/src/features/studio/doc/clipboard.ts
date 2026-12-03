/**
 * Structured clipboard copy/cut/paste for FlowDocumentV2.
 *
 * - Copy/Cut emits `application/x-penplot-doc-v2+json`, `text/html`, and `text/plain`.
 * - Paste prefers `application/x-penplot-doc-v2+json`, falls back to sanitized `text/html`
 *   (Word / web rich copy), and falls back to 100% literal `text/plain` (zero Markdown auto-conversion).
 */
import { escapeHtml, sanitizePastedHtml } from '@/lib/html-to-md'
import { docV2ToPlainText, htmlToDocV2, plainToDocV2 } from './convert'
import {
  isFlowDocumentV2,
  normalizeDocV2,
  type DocBlock,
  type FlowDocumentV2,
  type InlineNode,
  type ParagraphBlock,
  type TableBlock,
} from './schema'
import {
  clampSelection,
  getBlockIndex,
  isCollapsed,
  normalizeRange,
  runsLength,
  type DocSelection,
} from './selection'
import { sliceRuns } from './transactions'

export const PENPLOT_CLIPBOARD_MIME = 'application/x-penplot-doc-v2+json'

export interface SerializedClipboard {
  json: string
  html: string
  plain: string
  blocks: DocBlock[]
}

/** Extract the selected slice of a `FlowDocumentV2` as an array of `DocBlock`s. */
export function extractSelectedBlocks(doc: FlowDocumentV2, rawSel: DocSelection): DocBlock[] {
  const sel = clampSelection(doc, rawSel)
  if (isCollapsed(sel)) return []
  const { start, end } = normalizeRange(doc, sel)
  const si = getBlockIndex(doc, start.blockId)
  const ei = getBlockIndex(doc, end.blockId)
  if (si < 0 || ei < 0) return []

  if (si === ei) {
    const b = doc.blocks[si]
    if (b.type === 'paragraph') {
      return [{ ...b, runs: sliceRuns(b.runs, start.offset, end.offset) }]
    }
    if (b.type === 'code') {
      return [{ ...b, code: b.code.slice(start.offset, end.offset) }]
    }
    if (b.type === 'table' && start.cell && end.cell) {
      if (start.cell.row === end.cell.row && start.cell.col === end.cell.col) {
        const cell = b.rows[start.cell.row]?.cells[start.cell.col]
        if (!cell) return []
        const runs = sliceRuns(cell.runs, start.offset, end.offset)
        return [{ id: cell.id, type: 'paragraph', style: 'normal', runs }]
      }
      const subRows = b.rows.slice(start.cell.row, end.cell.row + 1).map((row, rOff) => {
        const rIdx = start.cell!.row + rOff
        return {
          ...row,
          cells: row.cells.map((cell, cIdx) => {
            if (rIdx === start.cell!.row && cIdx < start.cell!.col) return { ...cell, runs: [] }
            if (rIdx === end.cell!.row && cIdx > end.cell!.col) return { ...cell, runs: [] }
            if (rIdx === start.cell!.row && cIdx === start.cell!.col) {
              return { ...cell, runs: sliceRuns(cell.runs, start.offset, runsLength(cell.runs)) }
            }
            if (rIdx === end.cell!.row && cIdx === end.cell!.col) {
              return { ...cell, runs: sliceRuns(cell.runs, 0, end.offset) }
            }
            return cell
          }),
        }
      })
      const tbl: TableBlock = { ...b, rows: subRows }
      return [tbl]
    }
    return [b]
  }

  const out: DocBlock[] = []
  for (let i = si; i <= ei; i++) {
    const b = doc.blocks[i]
    if (i === si) {
      if (b.type === 'paragraph') {
        out.push({ ...b, runs: sliceRuns(b.runs, start.offset, runsLength(b.runs)) })
      } else if (b.type === 'code') {
        out.push({ ...b, code: b.code.slice(start.offset) })
      } else {
        out.push(b)
      }
    } else if (i === ei) {
      if (b.type === 'paragraph') {
        out.push({ ...b, runs: sliceRuns(b.runs, 0, end.offset) })
      } else if (b.type === 'code') {
        out.push({ ...b, code: b.code.slice(0, end.offset) })
      } else {
        out.push(b)
      }
    } else {
      out.push(b)
    }
  }
  return out
}

function runsToExportHtml(runs: readonly InlineNode[]): string {
  return runs
    .map((r) => {
      if (r.type === 'lineBreak') return '<br>'
      if (r.type === 'variable') return escapeHtml(`{{${r.name}}}`)
      if (r.type === 'math') {
        const b = r.border === 'box' ? ' data-border="box"' : ''
        return `<span class="math-inline"${b}>${escapeHtml(r.latex)}</span>`
      }
      let html = escapeHtml(r.text)
      if (r.marks?.code) html = `<code>${html}</code>`
      if (r.marks?.sub) html = `<sub>${html}</sub>`
      if (r.marks?.sup) html = `<sup>${html}</sup>`
      if (r.marks?.strike) html = `<s>${html}</s>`
      if (r.marks?.underline) html = `<u>${html}</u>`
      if (r.marks?.italic) html = `<em>${html}</em>`
      if (r.marks?.bold) html = `<strong>${html}</strong>`
      if (r.marks?.link) html = `<a href="${escapeHtml(r.marks.link)}">${html}</a>`
      return html
    })
    .join('')
}

function alignToCss(align?: 'L' | 'C' | 'R' | 'D' | null): string {
  if (align === 'C') return ' style="text-align:center"'
  if (align === 'R') return ' style="text-align:right"'
  if (align === 'D') return ' style="text-align:justify"'
  return ''
}

function blocksToExportHtml(blocks: readonly DocBlock[]): string {
  const parts: string[] = []
  let i = 0
  while (i < blocks.length) {
    const b = blocks[i]
    if (b.type === 'paragraph' && b.list) {
      const kind = b.list.kind
      const listId = b.list.listId
      const tag = kind === 'ordered' ? 'ol' : 'ul'
      const startAttr = kind === 'ordered' && b.list.start && b.list.start !== 1 ? ` start="${b.list.start}"` : ''
      const items: string[] = []
      while (i < blocks.length) {
        const cur = blocks[i]
        if (cur.type !== 'paragraph' || !cur.list || cur.list.kind !== kind || cur.list.listId !== listId) break
        items.push(`<li${alignToCss(cur.align)}>${runsToExportHtml(cur.runs) || '<br>'}</li>`)
        i++
      }
      parts.push(`<${tag}${startAttr}>${items.join('')}</${tag}>`)
      continue
    }
    i++
    if (b.type === 'paragraph') {
      const p = b as ParagraphBlock
      const tag = p.style === 'normal' ? 'p' : p.style
      let inner = `<${tag}${alignToCss(p.align)}>${runsToExportHtml(p.runs) || '<br>'}</${tag}>`
      for (let q = 0; q < (p.quoteDepth ?? 0); q++) inner = `<blockquote>${inner}</blockquote>`
      parts.push(inner)
    } else if (b.type === 'math') {
      const border = b.border === 'box' ? ' data-border="box"' : ''
      parts.push(`<div class="math-display"${border}>${escapeHtml(b.latex)}</div>`)
    } else if (b.type === 'code') {
      const cls = b.lang ? ` class="language-${escapeHtml(b.lang)}"` : ''
      parts.push(`<pre><code${cls}>${escapeHtml(b.code)}</code></pre>`)
    } else if (b.type === 'table') {
      const rowsHtml = b.rows
        .map((row) => {
          const cellTag = row.isHeader ? 'th' : 'td'
          const cells = row.cells
            .map((c) => `<${cellTag}${alignToCss(c.align)}>${runsToExportHtml(c.runs)}</${cellTag}>`)
            .join('')
          return `<tr>${cells}</tr>`
        })
        .join('')
      parts.push(`<table><tbody>${rowsHtml}</tbody></table>`)
    } else if (b.type === 'hr') {
      parts.push('<hr>')
    } else if (b.type === 'pageBreak') {
      parts.push('<div data-pagebreak="true" style="page-break-after: always"></div>')
    } else if (b.type === 'svg') {
      parts.push(b.svg)
    } else if (b.type === 'chart') {
      parts.push(`<pre><code class="language-chart">${escapeHtml(JSON.stringify(b.spec, null, 2))}</code></pre>`)
    }
  }
  return parts.join('')
}

/** Serialize the current selection for `copy` / `cut` clipboard events. */
export function serializeClipboard(doc: FlowDocumentV2, sel: DocSelection): SerializedClipboard {
  const blocks = extractSelectedBlocks(doc, sel)
  const frag: FlowDocumentV2 = { version: 2, blocks }
  return {
    blocks,
    json: JSON.stringify(frag),
    html: blocksToExportHtml(blocks),
    plain: docV2ToPlainText(frag),
  }
}

/** Write serialized selection data onto a browser ClipboardEvent's `clipboardData`. */
export function writeClipboardData(
  dt: Pick<DataTransfer, 'setData'>,
  doc: FlowDocumentV2,
  sel: DocSelection,
): SerializedClipboard {
  const data = serializeClipboard(doc, sel)
  if (data.blocks.length > 0) {
    dt.setData(PENPLOT_CLIPBOARD_MIME, data.json)
    dt.setData('text/html', data.html)
    dt.setData('text/plain', data.plain)
  }
  return data
}

const RICH_HTML_SIGNAL_RE =
  /<(h[1-6]|b|strong|i|em|u|ins|s|del|strike|sup|sub|ul|ol|li|table|blockquote|pre|code|svg|math|hr)\b|class="[^"]*(?:katex|math-)|text-align\s*:|data-pagebreak=/i

/**
 * Parse pasted clipboard data into `DocBlock[]`:
 * 1. Native `application/x-penplot-doc-v2+json` (lossless).
 * 2. Rich `text/html` from Word / web (sanitized, discarding empty list shells).
 * 3. `text/plain` -> 100% literal `plainToDocV2` (zero Markdown auto-conversion!).
 */
export function parseClipboardData(
  dt: Pick<DataTransfer, 'getData'>,
): DocBlock[] {
  const nativeJson = dt.getData(PENPLOT_CLIPBOARD_MIME)
  if (nativeJson) {
    try {
      const parsed = JSON.parse(nativeJson) as unknown
      if (isFlowDocumentV2(parsed) && parsed.blocks.length > 0) {
        return normalizeDocV2(parsed).blocks
      }
    } catch {
      /* fall through */
    }
  }

  const plain = dt.getData('text/plain') ?? ''
  const rawHtml = dt.getData('text/html') ?? ''

  if (rawHtml && typeof DOMParser !== 'undefined') {
    const sanitized = sanitizePastedHtml(rawHtml, { discardEmptyLists: true })
    if (sanitized && (!plain || RICH_HTML_SIGNAL_RE.test(sanitized))) {
      const doc = htmlToDocV2(sanitized)
      if (doc.blocks.length > 0) return doc.blocks
    }
  }

  if (plain) {
    return plainToDocV2(plain).blocks
  }

  return []
}
