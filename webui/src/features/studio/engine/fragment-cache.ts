/**
 * LRU + subscriber cache for backend-rendered vector fragments (LaTeX math, charts, inline SVG).
 *
 * Calls `POST /api/v1/render/fragment` so formulas/charts/SVGs render natively as stroke `Path2D`s
 * inside the Canvas2D editor without ever freezing live typing on a full-document backend render.
 */
import { create } from 'zustand'
import { api } from '@/api/client'
import { onLinkRestored } from '@/api/net'
import type { FontRoles, RichStyle } from '@/api/studio'
import { buildPath2DFromPolylines, parsePathDToSegs } from '../glyph-cache'

export type FragmentKind = 'math' | 'chart' | 'svg'

export interface FragmentRequest {
  kind: FragmentKind
  payload: string | Record<string, unknown>
  em_mm: number
  width_mm?: number
  height_mm?: number
  line_h_mm?: number
  border?: boolean
  display?: boolean
  font_id?: string | null
  font_roles?: FontRoles | null
  rich_style?: Partial<RichStyle> | null
}

export interface FragmentData {
  key: string
  widthMm: number
  heightMm: number
  baselineMm: number
  linesUsed: number
  polylines: Float32Array[]
  path2d: Path2D | null
  error?: string
}

interface FragmentApiResponse {
  key?: string
  width_mm?: number
  height_mm?: number
  baseline_mm?: number
  lines_used?: number
  /** Accepts `number[][][]` (polylines of [x,y] pairs), `number[][]` (flat [x0,y0,...]), or SVG `d`. */
  paths?: number[][][] | number[][] | string
  path_d?: string
}

interface FragmentCacheState {
  version: number
  bump: () => void
}

export const useFragmentCache = create<FragmentCacheState>((set) => ({
  version: 0,
  bump: () => set((s) => ({ version: s.version + 1 })),
}))

const MAX_LRU = 256
const RETRY_BACKOFF_MS = 4000

const cache = new Map<string, FragmentData>()
const inflight = new Map<string, Promise<FragmentData | null>>()
const failedUntil = new Map<string, number>()

onLinkRestored(() => {
  if (failedUntil.size > 0) {
    failedUntil.clear()
    useFragmentCache.getState().bump()
  }
})

const r3 = (v: number | undefined): number | undefined =>
  v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 1000) / 1000

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  const obj = v as Record<string, unknown>
  return (
    '{' +
    Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k]))
      .join(',') +
    '}'
  )
}

export function fragmentCacheKey(req: FragmentRequest): string {
  return stableStringify({
    k: req.kind,
    p: req.payload,
    em: r3(req.em_mm),
    w: r3(req.width_mm),
    h: r3(req.height_mm),
    lh: r3(req.line_h_mm),
    b: !!req.border,
    d: !!req.display,
    f: req.font_id || 'builtin',
    fr: req.font_roles ?? null,
    rs: req.rich_style
      ? {
          ms: r3(req.rich_style.math_scale),
          cl: req.rich_style.chart_lines,
        }
      : null,
  })
}

function decodeFragmentPaths(res: FragmentApiResponse): Float32Array[] {
  if (typeof res.path_d === 'string' && res.path_d.length > 0) {
    return parsePathDToSegs(res.path_d)
  }
  const raw = res.paths
  if (!raw) return []
  if (typeof raw === 'string') return parsePathDToSegs(raw)
  if (!Array.isArray(raw) || raw.length === 0) return []

  const segs: Float32Array[] = []
  for (const item of raw) {
    if (!Array.isArray(item) || item.length === 0) continue
    if (typeof item[0] === 'number') {
      // Flat [x0, y0, x1, y1, ...]
      const flat = item as number[]
      if (flat.length >= 4) segs.push(new Float32Array(flat))
    } else if (Array.isArray(item[0])) {
      // Nested [[x0, y0], [x1, y1], ...]
      const pts = item as number[][]
      if (pts.length < 2) continue
      const arr = new Float32Array(pts.length * 2)
      for (let i = 0; i < pts.length; i++) {
        arr[i * 2] = pts[i][0] ?? 0
        arr[i * 2 + 1] = pts[i][1] ?? 0
      }
      segs.push(arr)
    }
  }
  return segs
}

function touchLru(key: string, value: FragmentData): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > MAX_LRU) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function getCachedFragment(req: FragmentRequest): {
  data: FragmentData | null
  pending: boolean
} {
  const key = fragmentCacheKey(req)
  const hit = cache.get(key)
  if (hit) {
    touchLru(key, hit)
    return { data: hit, pending: false }
  }
  return { data: null, pending: inflight.has(key) }
}

export function ensureFragment(req: FragmentRequest): Promise<FragmentData | null> {
  const key = fragmentCacheKey(req)
  const hit = cache.get(key)
  if (hit) {
    touchLru(key, hit)
    return Promise.resolve(hit)
  }
  const existing = inflight.get(key)
  if (existing) return existing

  const backoff = failedUntil.get(key)
  if (backoff && backoff > Date.now()) {
    return Promise.resolve(null)
  }

  const job = (async (): Promise<FragmentData | null> => {
    try {
      const res = await api.post<FragmentApiResponse>('/render/fragment', {
        kind: req.kind,
        payload: req.payload,
        em_mm: req.em_mm,
        width_mm: req.width_mm,
        height_mm: req.height_mm,
        line_h_mm: req.line_h_mm,
        border: !!req.border,
        display: !!req.display,
        font_id: req.font_id ?? undefined,
        font_roles: req.font_roles ?? undefined,
        rich_style: req.rich_style ?? undefined,
      })
      const polylines = decodeFragmentPaths(res ?? {})
      const path2d = buildPath2DFromPolylines(polylines, res?.path_d)
      const data: FragmentData = {
        key: res?.key || key,
        widthMm: typeof res?.width_mm === 'number' && Number.isFinite(res.width_mm) ? res.width_mm : 0,
        heightMm: typeof res?.height_mm === 'number' && Number.isFinite(res.height_mm) ? res.height_mm : 0,
        baselineMm: typeof res?.baseline_mm === 'number' && Number.isFinite(res.baseline_mm) ? res.baseline_mm : 0,
        linesUsed: typeof res?.lines_used === 'number' && res.lines_used > 0 ? Math.round(res.lines_used) : 1,
        polylines,
        path2d,
      }
      touchLru(key, data)
      failedUntil.delete(key)
      useFragmentCache.getState().bump()
      return data
    } catch {
      failedUntil.set(key, Date.now() + RETRY_BACKOFF_MS)
      return null
    } finally {
      inflight.delete(key)
    }
  })()

  inflight.set(key, job)
  return job
}

export function subscribeFragments(listener: () => void): () => void {
  return useFragmentCache.subscribe(listener)
}

export function clearFragmentCache(): void {
  cache.clear()
  failedUntil.clear()
  useFragmentCache.getState().bump()
}
