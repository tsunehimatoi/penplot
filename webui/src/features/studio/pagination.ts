import { useMemo } from 'react'
import type { ProjectDoc } from '@/api/studio'
import { usePapers } from './data'
import { useFragmentCache } from './engine/fragment-cache'
import { layoutFlowDocV2, resolveFlowDocV2 } from './engine/stroke-layout'
import { useGlyphCache } from './glyph-cache'
import { pagePaperRef, resolvePaper, variableValues } from './model'

/** Physical pages in print order — 100% incremental client-side FlowDocumentV2 layout (zero DOMParser, zero backend wait). */
export function usePagination(doc: ProjectDoc | null) {
  const glyphVersion = useGlyphCache((s) => s.version)
  const fragmentVersion = useFragmentCache((s) => s.version)
  const papers = usePapers()

  return useMemo(() => {
    void glyphVersion
    void fragmentVersion
    const vars = doc ? variableValues(doc) : {}
    return (doc?.pages ?? []).flatMap((page, index) => {
      let count = 1
      const paper = resolvePaper(pagePaperRef(doc!, page), papers.data)
      for (const el of page.elements) {
        if (el.hidden) continue
        if (el.type !== 'flow_text') {
          count = Math.max(count, (el.page_offset ?? 0) + 1)
          continue
        }
        const layout = layoutFlowDocV2(el, resolveFlowDocV2(el), paper, vars)
        count = Math.max(count, layout.pages.length)
      }
      return Array.from({ length: count }, (_, sub) => ({ page: index, sub }))
    })
  }, [doc, glyphVersion, fragmentVersion, papers.data])
}
