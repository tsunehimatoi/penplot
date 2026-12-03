import { useMemo } from 'react'
import type { Element, PaperBase } from '@/api/studio'
import { useFragmentCache } from './engine/fragment-cache'
import {
  layoutFlowDocV2,
  layoutFreeTextStrokes,
  resolveFlowDocV2,
  strokePageToSvgD,
  type StrokeLayoutPage,
  type StrokeLayoutResult,
} from './engine/stroke-layout'
import { renderedElementPage, useElementRender } from './element-render'
import { useGlyphCache } from './glyph-cache'
import { variableValues } from './model'
import { useStudio } from './store'

/**
 * Unified element preview hook.
 * - Text (`flow_text` / `text`): 100% client-side incremental `StrokeLayoutResult` (`Path2D`s),
 *   zero backend swap/flicker. Pass `needSvgD: false` (default for Canvas2D) to skip SVG string
 *   serialization completely.
 * - Non-text (`image`, `svg`, `dxf`, `shape`, `gcode`): backend element render cache.
 */
export function useElementPreview(
  el: Element,
  paper: PaperBase,
  sub: number,
  opts?: { needSvgD?: boolean },
) {
  const isText = el.type === 'flow_text' || el.type === 'text'
  const { r, stale } = useElementRender(el)
  const doc = useStudio((s) => (isText ? s.doc : null))
  const glyphVersion = useGlyphCache((s) => (isText ? s.version : 0))
  const fragmentVersion = useFragmentCache((s) => (el.type === 'flow_text' ? s.version : 0))
  const needSvgD = opts?.needSvgD ?? false

  return useMemo(() => {
    if (!isText) {
      const exact = renderedElementPage(el, sub, r)
      return {
        d: exact?.d,
        bbox: exact?.bbox ?? null,
        page: undefined as StrokeLayoutPage | undefined,
        layout: undefined as StrokeLayoutResult | undefined,
        r,
        stale,
        isText: false,
      }
    }

    void glyphVersion
    void fragmentVersion
    const vars = doc ? variableValues(doc) : {}
    const layout =
      el.type === 'flow_text'
        ? layoutFlowDocV2(el, resolveFlowDocV2(el), paper, vars)
        : layoutFreeTextStrokes(el, vars)
    const page = el.type === 'flow_text' ? layout.pages[sub] : layout.pages[0]

    return {
      d: needSvgD ? strokePageToSvgD(page) : undefined,
      bbox: page?.bbox ?? null,
      page,
      layout,
      r: undefined,
      stale: false,
      isText: true,
    }
  }, [el, paper, sub, r, stale, isText, doc, glyphVersion, fragmentVersion, needSvgD])
}
