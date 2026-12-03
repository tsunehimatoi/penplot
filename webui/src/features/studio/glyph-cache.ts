/**
 * Client-side incremental glyph cache for 60fps Canvas2D single-stroke rendering.
 *
 * Features:
 * - Stores unrounded glyph metrics (`x0, x1, y0, y1, advance, hasAdvance, refSize`),
 *   pre-parsed `Float32Array[]` polylines, and pre-built `Path2D` objects in font units.
 * - Persists glyphs in IndexedDB (`penplot-glyph-cache-v2`) so reloads hit 0ms local cache.
 * - Background idle prewarm of ASCII + Top-1000 common CJK characters in chunks.
 * - Role-aware character routing (`en` / `zh` / `symbol` / `fallback`) to avoid spamming
 *   unrelated fonts with every character in the document.
 * - Transient HTTP/network errors use short retry backoff instead of permanently poisoning
 *   characters as missing.
 */
import { create } from 'zustand'
import { api, isApiError } from '@/api/client'
import { onLinkRestored } from '@/api/net'
import { qk, queryClient } from '@/api/query'
import type { FontMixEntry, FontRoles, FontSummary } from '@/api/studio'
import { defaultFontId } from './actions'
import { needsStrokeGlyph } from './text-spacing'

export interface GlyphData {
  /** Backwards-compatible alias for `advance`. */
  w: number
  advance: number
  x0: number
  x1: number
  y0: number
  y1: number
  hasAdvance: boolean
  refSize: number
  /** Backwards-compatible alias for `polylines`. */
  segs: Float32Array[]
  polylines: Float32Array[]
  /** Pre-built Path2D in font units (null when Path2D is unavailable or glyph has no strokes). */
  path2d: Path2D | null
}

export interface FontGlyphMap {
  refSize: number
  version: string
  glyphs: Map<string, GlyphData | null>
}

interface GlyphApiItem {
  cp?: number
  char?: string
  w?: number
  advance?: number
  x0?: number
  x1?: number
  y0?: number
  y1?: number
  has_advance?: boolean
  path_d?: string
}

interface GlyphApiResponse {
  font_id?: string
  ref_size?: number
  version?: string
  total?: number
  next_from?: number | null
  glyphs?: GlyphApiItem[]
}

interface StoredGlyphRecord {
  missing?: boolean
  refSize: number
  advance: number
  x0: number
  x1: number
  y0: number
  y1: number
  hasAdvance: boolean
  /** Serialized polylines as plain Float32Array[] (structured-cloneable in IndexedDB). */
  polylines: Float32Array[]
}

interface GlyphCacheState {
  version: number
  bump: () => void
}

export const useGlyphCache = create<GlyphCacheState>((set) => ({
  version: 0,
  bump: () => set((s) => ({ version: s.version + 1 })),
}))

const fontCache = new Map<string, FontGlyphMap>()
const inflightChars = new Map<string, Set<string>>()
const prewarmedAsciiFonts = new Set<string>()
const prewarmedCjkFonts = new Set<string>()
const failedUntil = new Map<string, number>()
const missingFonts = new Set<string>()

function isFontUnavailable(fid: string): boolean {
  if (!fid || fid === 'builtin' || fid === 'penplot-sans') return false
  if (missingFonts.has(fid)) return true
  const installed = queryClient.getQueryData<FontSummary[]>(qk.fonts.list({}))
  if (Array.isArray(installed) && installed.length > 0 && !installed.some((f) => f.id === fid)) {
    return true
  }
  return false
}

function fallbackFontId(): string {
  const def = defaultFontId()
  if (def && !isFontUnavailable(def)) return def
  const installed = queryClient.getQueryData<FontSummary[]>(qk.fonts.list({}))
  const firstUsable = installed?.find((f) => !f.hidden && !missingFonts.has(f.id))?.id
  return firstUsable || 'builtin'
}

export function resolveAvailableFontId(fontId: string | null | undefined): string {
  const raw = fontId || defaultFontId() || 'builtin'
  if (isFontUnavailable(raw)) return fallbackFontId()
  return raw
}

const RETRY_BACKOFF_MS = 3000
const DEFAULT_FONT_VERSION = 'v2'

const PREWARM_CHARS = (() => {
  let s = ''
  for (let c = 0x20; c <= 0x7e; c++) s += String.fromCharCode(c)
  s += '，。！？；：“”‘’（）、—…《》·【】￥'
  return s
})()

/** ~800 highest-frequency Simplified Chinese characters for idle background prewarm. */
const PREWARM_CJK_TOP =
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严' +
  '龙飞阳云星雨雪风雷电山川河海湖江溪林木草花叶果苗竹松梅兰菊荷桃李杏梨枣瓜豆麦米粮菜茶酒肉鱼虾蟹鸡鸭牛羊马猪狗猫鸟虫蝶蜂蚁' +
  '春夏秋冬早晚晨暮昨今明午夜刻秒钟岁纪元旦节庆贺喜乐欢笑哭悲怒哀愁思念爱恨情仇友伴侣亲父母爸妈爷奶兄姐弟妹儿子女孙夫妻婚嫁' +
  '衣帽鞋袜裤裙衫袖袋布丝棉毛皮金银铜铁锡铅钢铝玉石砖瓦陶磁玻纸笔墨砚书画琴棋诗歌词曲剧影舞乐歌声音调拍节奏章篇页句段字词' +
  '红橙黄绿青蓝紫黑白灰棕粉彩光暗亮明清浊净洁脏臭香甜酸苦辣咸鲜淡冷热温凉暖寒冻冰霜雾露霞虹' +
  '东西南北中左右前后上下里外内外远近高低深浅长短宽窄厚薄粗细轻重大小多少快慢早迟新旧好坏美丑善恶真假对错正误是非有无空满' +
  '吃喝玩乐睡醒站坐走跑跳飞游爬躺卧看听闻说读写画唱弹吹拉推拉提拿抓握抱背扛抬举放扔丢捡拾买买卖借还送收赠支付存贷赚赔贵贱' +
  '衣食住行医教娱乐工作学习研究开发设计测试运维管理销售市场财务人事行政法务客服采购物流仓储生产制造加工装配检验包装运输配送' +
  '请谢谢对不起没关系再见你好早安晚安欢迎光临请问打扰麻烦帮忙支持配合理解原谅祝愿祝福恭喜加油努力坚持相信希望梦想目标计划总结汇报报告通知公告声明合同协议方案建议意见反馈问题解决处理'

// ------------------------------------------------------------------ IndexedDB glyph store

const IDB_NAME = 'penplot-glyph-cache-v2'
const IDB_STORE = 'glyphs'
let idbPromise: Promise<IDBDatabase | null> | null = null

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (idbPromise) return idbPromise
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return idbPromise
}

function idbKey(fontId: string, version: string, ch: string): string {
  return `${fontId}:${version}:${ch.codePointAt(0) ?? 0}`
}

async function idbGetMany(
  fontId: string,
  version: string,
  chars: string[],
): Promise<Map<string, StoredGlyphRecord>> {
  const out = new Map<string, StoredGlyphRecord>()
  if (!chars.length) return out
  const db = await openIdb()
  if (!db) return out
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const store = tx.objectStore(IDB_STORE)
      for (const ch of chars) {
        const req = store.get(idbKey(fontId, version, ch))
        req.onsuccess = () => {
          if (req.result) out.set(ch, req.result as StoredGlyphRecord)
        }
      }
      tx.oncomplete = () => resolve(out)
      tx.onerror = () => resolve(out)
    } catch {
      resolve(out)
    }
  })
}

let idbWrites = 0
async function idbPutMany(
  fontId: string,
  version: string,
  entries: Map<string, StoredGlyphRecord>,
): Promise<void> {
  if (!entries.size) return
  const db = await openIdb()
  if (!db) return
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    const store = tx.objectStore(IDB_STORE)
    for (const [ch, rec] of entries) {
      store.put(rec, idbKey(fontId, version, ch))
    }
    if (++idbWrites % 80 === 0) {
      const countReq = store.count()
      countReq.onsuccess = () => {
        if (countReq.result > 60_000) store.clear()
      }
    }
  } catch {
    /* quota / private browsing */
  }
}

// ------------------------------------------------------------------ Path2D & SVG path parsing

export function buildPath2DFromPolylines(segs: Float32Array[], rawPathD?: string): Path2D | null {
  if (typeof Path2D === 'undefined') return null
  if (rawPathD && rawPathD.length > 0) {
    try {
      return new Path2D(rawPathD)
    } catch {
      // fall through to polyline construction
    }
  }
  if (segs.length === 0) return null
  const path = new Path2D()
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s]
    if (seg.length < 4) continue
    path.moveTo(seg[0], seg[1])
    for (let i = 2; i < seg.length; i += 2) {
      path.lineTo(seg[i], seg[i + 1])
    }
  }
  return path
}

/** Parse an SVG path_d string (M/L/H/V/Z commands) into Float32Array polylines [x0,y0,x1,y1,...]. */
export function parsePathDToSegs(d: string | undefined | null): Float32Array[] {
  if (!d) return []
  const segs: Float32Array[] = []
  let cur: number[] = []
  let cmd = ''
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0
  let i = 0
  const n = d.length

  const skipSep = () => {
    while (i < n) {
      const ch = d.charCodeAt(i)
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 44) i++
      else break
    }
  }

  const readNum = (): number | null => {
    skipSep()
    if (i >= n) return null
    const start = i
    if (d[i] === '-' || d[i] === '+') i++
    let hasDigit = false
    while (i < n && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) {
      hasDigit = true
      i++
    }
    if (i < n && d[i] === '.') {
      i++
      while (i < n && d.charCodeAt(i) <= 57 && d.charCodeAt(i) >= 48) {
        hasDigit = true
        i++
      }
    }
    if (!hasDigit) {
      i = start
      return null
    }
    if (i < n && (d[i] === 'e' || d[i] === 'E')) {
      const expStart = i
      i++
      if (i < n && (d[i] === '+' || d[i] === '-')) i++
      let expDigits = false
      while (i < n && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) {
        expDigits = true
        i++
      }
      if (!expDigits) i = expStart
    }
    return Number(d.slice(start, i))
  }

  const flush = () => {
    if (cur.length >= 4) segs.push(new Float32Array(cur))
    cur = []
  }

  while (i < n) {
    skipSep()
    if (i >= n) break
    const ch = d[i]
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      cmd = ch
      i++
      if (cmd === 'Z' || cmd === 'z') {
        if (cur.length >= 2) {
          cur.push(sx, sy)
          cx = sx
          cy = sy
        }
        flush()
        continue
      }
    }
    if (cmd === 'M' || cmd === 'm') {
      const x = readNum()
      const y = readNum()
      if (x == null || y == null) { i++; continue }
      flush()
      cx = cmd === 'm' ? cx + x : x
      cy = cmd === 'm' ? cy + y : y
      sx = cx
      sy = cy
      cur.push(cx, cy)
      cmd = cmd === 'm' ? 'l' : 'L'
    } else if (cmd === 'L' || cmd === 'l') {
      const x = readNum()
      const y = readNum()
      if (x == null || y == null) { i++; continue }
      cx = cmd === 'l' ? cx + x : x
      cy = cmd === 'l' ? cy + y : y
      cur.push(cx, cy)
    } else if (cmd === 'H' || cmd === 'h') {
      const x = readNum()
      if (x == null) { i++; continue }
      cx = cmd === 'h' ? cx + x : x
      cur.push(cx, cy)
    } else if (cmd === 'V' || cmd === 'v') {
      const y = readNum()
      if (y == null) { i++; continue }
      cy = cmd === 'v' ? cy + y : y
      cur.push(cx, cy)
    } else {
      i++
    }
  }
  flush()
  return segs
}

function hydrateStoredGlyph(rec: StoredGlyphRecord): GlyphData | null {
  if (rec.missing) return null
  const polylines = rec.polylines.map((seg) => (seg instanceof Float32Array ? seg : new Float32Array(seg)))
  const path2d = buildPath2DFromPolylines(polylines)
  return {
    w: rec.advance,
    advance: rec.advance,
    x0: rec.x0,
    x1: rec.x1,
    y0: rec.y0,
    y1: rec.y1,
    hasAdvance: rec.hasAdvance,
    refSize: rec.refSize,
    segs: polylines,
    polylines,
    path2d,
  }
}

function parseApiGlyph(item: GlyphApiItem, refSize: number): { glyph: GlyphData; stored: StoredGlyphRecord } {
  const polylines = parsePathDToSegs(item.path_d)
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const seg of polylines) {
    for (let k = 0; k < seg.length; k += 2) {
      const x = seg[k]
      const y = seg[k + 1]
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  const x0 = typeof item.x0 === 'number' && Number.isFinite(item.x0)
    ? item.x0
    : Number.isFinite(minX) ? minX : 0
  const x1 = typeof item.x1 === 'number' && Number.isFinite(item.x1)
    ? item.x1
    : Number.isFinite(maxX) ? maxX : 0
  const y0 = typeof item.y0 === 'number' && Number.isFinite(item.y0)
    ? item.y0
    : Number.isFinite(minY) ? minY : 0
  const y1 = typeof item.y1 === 'number' && Number.isFinite(item.y1)
    ? item.y1
    : Number.isFinite(maxY) ? maxY : 0
  const rawAdv = typeof item.advance === 'number' && Number.isFinite(item.advance)
    ? item.advance
    : typeof item.w === 'number' && Number.isFinite(item.w)
      ? item.w
      : Number.isFinite(maxX) ? (maxX - minX) + Math.max(0, minX) : 0
  const hasAdvance = Boolean(item.has_advance)
  const path2d = buildPath2DFromPolylines(polylines, item.path_d)
  const glyph: GlyphData = {
    w: rawAdv,
    advance: rawAdv,
    x0,
    x1,
    y0,
    y1,
    hasAdvance,
    refSize,
    segs: polylines,
    polylines,
    path2d,
  }
  const stored: StoredGlyphRecord = {
    refSize,
    advance: rawAdv,
    x0,
    x1,
    y0,
    y1,
    hasAdvance,
    polylines,
  }
  return { glyph, stored }
}

// ------------------------------------------------------------------ Font cache accessors

function getOrCreateFont(fontId: string, version = DEFAULT_FONT_VERSION): FontGlyphMap {
  let entry = fontCache.get(fontId)
  if (!entry) {
    entry = { refSize: 100, version, glyphs: new Map() }
    fontCache.set(fontId, entry)
  }
  return entry
}

export function getCachedFont(fontId: string | null | undefined): FontGlyphMap | undefined {
  return fontCache.get(fontId || 'builtin')
}

export function getFontRefSize(fontId: string | null | undefined): number {
  return fontCache.get(fontId || 'builtin')?.refSize ?? 100
}

export function clearGlyphCache(fontId?: string): void {
  if (fontId) {
    fontCache.delete(fontId)
    prewarmedAsciiFonts.delete(fontId)
    prewarmedCjkFonts.delete(fontId)
    missingFonts.delete(fontId)
    for (const key of failedUntil.keys()) {
      if (key.startsWith(`${fontId}:`)) failedUntil.delete(key)
    }
  } else {
    fontCache.clear()
    prewarmedAsciiFonts.clear()
    prewarmedCjkFonts.clear()
    missingFonts.clear()
    failedUntil.clear()
  }
  useGlyphCache.getState().bump()
}

export function getCachedGlyph(
  fontId: string | null | undefined,
  ch: string,
): { glyph: GlyphData | null | undefined; refSize: number; pending: boolean } {
  const fid = resolveAvailableFontId(fontId)
  const entry = fontCache.get(fid)
  const pending = inflightChars.get(fid)?.has(ch) ?? false
  if (!entry) return { glyph: undefined, refSize: 100, pending }
  return { glyph: entry.glyphs.get(ch), refSize: entry.refSize, pending }
}

// Clear transient error cooldowns when network link recovers.
onLinkRestored(() => {
  if (failedUntil.size > 0) {
    failedUntil.clear()
    useGlyphCache.getState().bump()
  }
})

// ------------------------------------------------------------------ Idle prewarm

function scheduleIdle(fn: () => void): void {
  if (typeof globalThis.requestIdleCallback === 'function') {
    globalThis.requestIdleCallback(() => fn(), { timeout: 2500 })
  } else {
    setTimeout(fn, 120)
  }
}

/** Prewarm ASCII printable chars and common CJK punctuation for a newly encountered font. */
export function prewarmFont(fontId: string | null | undefined, includeCjk = false): void {
  const fid = resolveAvailableFontId(fontId)
  if (!prewarmedAsciiFonts.has(fid)) {
    prewarmedAsciiFonts.add(fid)
    void ensureGlyphs(fid, PREWARM_CHARS)
  }
  if (includeCjk && !prewarmedCjkFonts.has(fid)) {
    prewarmedCjkFonts.add(fid)
    const chars = [...PREWARM_CJK_TOP]
    const BATCH = 260
    let offset = 0
    const pump = () => {
      if (offset >= chars.length) return
      const slice = chars.slice(offset, offset + BATCH).join('')
      offset += BATCH
      void ensureGlyphs(fid, slice).finally(() => {
        if (offset < chars.length) scheduleIdle(pump)
      })
    }
    scheduleIdle(pump)
  }
}

/**
 * Ensure all unique characters that need strokes are cached for `fontId`.
 * Checks memory -> IndexedDB -> backend `POST /api/v1/fonts/{font_id}/glyphs`.
 */
export async function ensureGlyphs(
  fontId: string | null | undefined,
  text: string,
  fontVersion = DEFAULT_FONT_VERSION,
): Promise<string[]> {
  const fid = resolveAvailableFontId(fontId)
  if (!prewarmedAsciiFonts.has(fid)) {
    if (![...text].some(needsStrokeGlyph)) return []
    prewarmedAsciiFonts.add(fid)
    text = text + PREWARM_CHARS
  }
  if (!text) return []

  const entry = fontCache.get(fid)
  let inflight = inflightChars.get(fid)
  const now = Date.now()
  const missing: string[] = []
  const seen = new Set<string>()

  for (const ch of text) {
    if (!needsStrokeGlyph(ch)) continue
    if (seen.has(ch)) continue
    seen.add(ch)
    if (entry?.glyphs.has(ch)) continue
    if (inflight?.has(ch)) continue
    const backoff = failedUntil.get(`${fid}:${ch}`)
    if (backoff && backoff > now) continue
    missing.push(ch)
  }

  if (missing.length === 0) return []

  if (!inflight) {
    inflight = new Set<string>()
    inflightChars.set(fid, inflight)
  }
  for (const ch of missing) inflight.add(ch)

  const confirmedMissing: string[] = []
  let updated = false
  try {
    // 1. Check IndexedDB first
    const target = getOrCreateFont(fid, fontVersion)
    const idbHits = await idbGetMany(fid, target.version, missing)
    const toFetch: string[] = []
    for (const ch of missing) {
      const rec = idbHits.get(ch)
      if (rec) {
        if (rec.refSize > 0) target.refSize = rec.refSize
        const hydrated = hydrateStoredGlyph(rec)
        target.glyphs.set(ch, hydrated)
        if (hydrated === null) confirmedMissing.push(ch)
        updated = true
      } else {
        toFetch.push(ch)
      }
    }

    // Bump immediately if IndexedDB satisfied any glyphs while remaining chars fetch
    if (updated && toFetch.length > 0) {
      useGlyphCache.getState().bump()
      updated = false
    }

    // 2. Fetch remaining chars from backend
    const CHUNK = 1500
    for (let start = 0; start < toFetch.length; start += CHUNK) {
      const chunk = toFetch.slice(start, start + CHUNK)
      const res = await api.post<GlyphApiResponse>(`/fonts/${encodeURIComponent(fid)}/glyphs`, {
        text: chunk.join(''),
      })
      if (res && typeof res.ref_size === 'number' && res.ref_size > 0) {
        target.refSize = res.ref_size
      }
      if (res && typeof res.version === 'string' && res.version) {
        target.version = res.version
      }
      const received = new Map<string, GlyphData | null>()
      const toStore = new Map<string, StoredGlyphRecord>()
      if (res && Array.isArray(res.glyphs)) {
        for (const item of res.glyphs) {
          const ch = item.char ?? (typeof item.cp === 'number' ? String.fromCodePoint(item.cp) : '')
          if (!ch) continue
          const { glyph, stored } = parseApiGlyph(item, target.refSize)
          received.set(ch, glyph)
          toStore.set(ch, stored)
        }
      }
      for (const ch of chunk) {
        const g = received.get(ch) ?? null
        target.glyphs.set(ch, g)
        failedUntil.delete(`${fid}:${ch}`)
        if (g === null) {
          confirmedMissing.push(ch)
          toStore.set(ch, {
            missing: true,
            refSize: target.refSize,
            advance: 0,
            x0: 0,
            x1: 0,
            y0: 0,
            y1: 0,
            hasAdvance: false,
            polylines: [],
          })
        }
      }
      void idbPutMany(fid, target.version, toStore)
      updated = true
    }
  } catch (err) {
    if (isApiError(err) && err.status === 404 && fid !== 'builtin') {
      // Font is not installed on this server: mark permanently unavailable to prevent 404 spam,
      // and immediately fetch the missing chars from the fallback font (`defaultFontId` / `builtin`).
      missingFonts.add(fid)
      updated = true
      const fb = fallbackFontId()
      if (fb !== fid) {
        void ensureGlyphs(fb, missing.join(''))
      }
    } else {
      // Transient HTTP/network failure: do NOT poison `glyphs` as null.
      // Record short backoff so we retry once network/server recovers.
      const retryAt = Date.now() + RETRY_BACKOFF_MS
      for (const ch of missing) {
        if (!fontCache.get(fid)?.glyphs.has(ch)) {
          failedUntil.set(`${fid}:${ch}`, retryAt)
        }
      }
    }
  } finally {
    const set = inflightChars.get(fid)
    if (set) {
      for (const ch of missing) set.delete(ch)
    }
    if (updated) {
      useGlyphCache.getState().bump()
    }
  }
  return confirmedMissing
}

// ------------------------------------------------------------------ font_roles / font_mix resolution (mirrors penplot/font_resolver.py)

export function fallbackIds(value: FontRoles['fallback']): string[] {
  return Array.isArray(value) ? value : value ? [value] : []
}

export function symbolBase(ch: string): string | undefined {
  const code = ch.codePointAt(0)!
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCodePoint(code - 0xfee0)
  if ('−‐‑‒–—﹣'.includes(ch)) return '-'
  if ('‘’'.includes(ch)) return "'"
  if ('“”'.includes(ch)) return '"'
}

function resolvePrimaryFontId(
  primaryFontId: string | null | undefined,
  fontMix?: FontMixEntry[] | null,
): string {
  const firstMix = fontMix?.find((m) => m.font_id && (m.weight ?? 1) > 0 && !isFontUnavailable(m.font_id))?.font_id
  return resolveAvailableFontId(firstMix || primaryFontId)
}

export type CharCategory = 'en' | 'zh' | 'symbol' | 'other'

function isCjk(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0x2e80 && code <= 0x2eff)
    || (code >= 0x3100 && code <= 0x312f)
    || (code >= 0x31a0 && code <= 0x31bf)
    || (code >= 0x20000 && code <= 0x2ebef)
    || (code >= 0x30000 && code <= 0x323af)
  )
}

export function charCategory(ch: string): CharCategory {
  if (!ch) return 'other'
  const code = ch.codePointAt(0) ?? 0
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)) {
    return 'en'
  }
  if (isCjk(code)) return 'zh'
  if (
    (code >= 0x3000 && code <= 0x303f)
    || (code >= 0xff00 && code <= 0xffef)
    || (code >= 0x2000 && code <= 0x27bf)
  ) {
    return 'symbol'
  }
  if (/^[\p{P}\p{S}]$/u.test(ch)) return 'symbol'
  return 'other'
}

function hasCachedGlyph(fontId: string, ch: string): boolean {
  const g = fontCache.get(fontId)?.glyphs.get(ch)
  return g != null && (g.polylines.length > 0 || g.advance > 0)
}

/**
 * Role-aware incremental glyph prefetcher:
 * Routes each unique character only to the font(s) responsible for its category (`en`/`zh`/`symbol`),
 * falling through to primary and then `fallback[]` ONLY for characters confirmed missing.
 */
export function ensureCharsForRoles(
  text: string,
  primaryFontId: string | null | undefined,
  fontRoles?: FontRoles | null,
  fontMix?: FontMixEntry[] | null,
): void {
  const effectivePrimary = resolvePrimaryFontId(primaryFontId, fontMix)
  const fallbacks = fallbackIds(fontRoles?.fallback).filter((id) => !isFontUnavailable(id))
  const mixIds = (fontMix ?? [])
    .filter((m) => m.font_id && (m.weight ?? 1) > 0 && !isFontUnavailable(m.font_id))
    .map((m) => m.font_id)

  // Schedule CJK idle prewarm on the CJK-owning font
  const cjkOwner = fontRoles?.zh || effectivePrimary
  if (cjkOwner && cjkOwner !== 'builtin') {
    prewarmFont(cjkOwner, true)
  }
  if (!text) return

  const byFont = new Map<string, string[]>()
  const addFor = (fid: string, ch: string) => {
    let list = byFont.get(fid)
    if (!list) {
      list = []
      byFont.set(fid, list)
    }
    list.push(ch)
  }

  const seen = new Set<string>()
  const roleMissesToPrimary: string[] = []
  const primaryMissesToFallback: string[] = []

  for (const ch of text) {
    if (!needsStrokeGlyph(ch) || seen.has(ch)) continue
    seen.add(ch)

    const cat = charCategory(ch)
    const roleFid = fontRoles && (cat === 'en' || cat === 'zh' || cat === 'symbol') ? fontRoles[cat] : undefined
    if (roleFid && !isFontUnavailable(roleFid)) {
      const info = getCachedGlyph(roleFid, ch)
      if (info.glyph === undefined) {
        addFor(roleFid, ch)
        continue
      }
      if (info.glyph !== null && (info.glyph.polylines.length > 0 || info.glyph.advance > 0)) {
        continue
      }
      // Confirmed missing in role font -> fall through to primary/mix
      roleMissesToPrimary.push(ch)
    }

    if (mixIds.length > 0) {
      for (const mfid of mixIds) {
        if (!fontCache.get(mfid)?.glyphs.has(ch)) addFor(mfid, ch)
      }
      if (mixIds.some((mfid) => hasCachedGlyph(mfid, ch))) continue
    }

    const primInfo = getCachedGlyph(effectivePrimary, ch)
    if (primInfo.glyph === undefined) {
      addFor(effectivePrimary, ch)
      continue
    }
    if (primInfo.glyph !== null && (primInfo.glyph.polylines.length > 0 || primInfo.glyph.advance > 0)) {
      continue
    }
    primaryMissesToFallback.push(ch)
  }

  // Cascade fallback queries only for confirmed-missing chars
  const cascadeFallbacks = (chars: string[], fbIndex = 0) => {
    if (!chars.length || fbIndex >= fallbacks.length) return
    const fbFid = fallbacks[fbIndex]
    const needFetch: string[] = []
    const alreadyMissing: string[] = []
    for (const ch of chars) {
      const info = getCachedGlyph(fbFid, ch)
      if (info.glyph === undefined) needFetch.push(ch)
      else if (info.glyph === null) alreadyMissing.push(ch)
    }
    if (alreadyMissing.length) cascadeFallbacks(alreadyMissing, fbIndex + 1)
    if (needFetch.length) {
      void ensureGlyphs(fbFid, needFetch.join('')).then((stillMissing) => {
        if (stillMissing.length) cascadeFallbacks(stillMissing, fbIndex + 1)
      })
    }
  }

  if (primaryMissesToFallback.length) {
    cascadeFallbacks(primaryMissesToFallback, 0)
  }

  for (const [fid, chars] of byFont) {
    const isRoleOnly = fid !== effectivePrimary && !mixIds.includes(fid)
    void ensureGlyphs(fid, chars.join('')).then((stillMissing) => {
      if (!stillMissing.length) return
      if (isRoleOnly) {
        void ensureGlyphs(effectivePrimary, stillMissing.join('')).then((primMissing) => {
          if (primMissing.length) cascadeFallbacks(primMissing, 0)
        })
      } else if (fid === effectivePrimary) {
        cascadeFallbacks(stillMissing, 0)
      }
    })
  }

  if (roleMissesToPrimary.length) {
    const needPrim = roleMissesToPrimary.filter((ch) => !fontCache.get(effectivePrimary)?.glyphs.has(ch))
    if (needPrim.length) {
      void ensureGlyphs(effectivePrimary, needPrim.join('')).then((primMissing) => {
        if (primMissing.length) cascadeFallbacks(primMissing, 0)
      })
    }
  }
}

/** Backwards-compatible alias for `ensureCharsForRoles`. */
export function ensureElementGlyphs(
  text: string,
  primaryFontId: string | null | undefined,
  fontRoles?: FontRoles | null,
  fontMix?: FontMixEntry[] | null,
): void {
  ensureCharsForRoles(text, primaryFontId, fontRoles, fontMix)
}

export function pickFontForChar(
  ch: string,
  primaryFontId: string | null | undefined,
  fontRoles?: FontRoles | null,
  fontMix?: FontMixEntry[] | null,
  rng?: () => number,
): { fontId: string; glyph: GlyphData | null | undefined; refSize: number; pending: boolean } {
  const primary = resolvePrimaryFontId(primaryFontId, fontMix)
  const cat = charCategory(ch)

  if (fontRoles && (cat === 'en' || cat === 'zh' || cat === 'symbol')) {
    const roleFid = fontRoles[cat]
    if (roleFid && !isFontUnavailable(roleFid)) {
      const info = getCachedGlyph(roleFid, ch)
      if (info.glyph != null && (info.glyph.polylines.length > 0 || info.glyph.advance > 0)) {
        return { fontId: roleFid, ...info }
      }
      if (info.glyph === undefined) {
        return { fontId: roleFid, ...info, pending: true }
      }
    }
  }

  if (fontMix && fontMix.length > 0) {
    const valid = fontMix.filter((m) => m.font_id && (m.weight ?? 1) > 0 && !isFontUnavailable(m.font_id))
    const candidates = valid.filter((m) => hasCachedGlyph(m.font_id, ch))
    if (candidates.length === 1) {
      const fid = candidates[0].font_id
      return { fontId: fid, ...getCachedGlyph(fid, ch) }
    }
    if (candidates.length > 1) {
      const cumWeights: number[] = new Array(candidates.length)
      let totalW = 0
      for (let i = 0; i < candidates.length; i++) {
        totalW += Number(candidates[i].weight ?? 1)
        cumWeights[i] = totalW
      }
      const target = (rng ? rng() : Math.random()) * totalW
      let lo = 0
      let hi = candidates.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (target < cumWeights[mid]) hi = mid
        else lo = mid + 1
      }
      const picked = candidates[lo].font_id
      return { fontId: picked, ...getCachedGlyph(picked, ch) }
    }
    if (valid.some((m) => !fontCache.get(m.font_id)?.glyphs.has(ch))) {
      return { fontId: primary, ...getCachedGlyph(primary, ch), pending: true }
    }
  }

  const primInfo = getCachedGlyph(primary, ch)
  if (primInfo.glyph != null && (primInfo.glyph.polylines.length > 0 || primInfo.glyph.advance > 0)) {
    return { fontId: primary, ...primInfo }
  }
  if (primInfo.glyph === undefined) {
    return { fontId: primary, ...primInfo, pending: true }
  }

  for (const fid of fallbackIds(fontRoles?.fallback)) {
    if (isFontUnavailable(fid)) continue
    const fbInfo = getCachedGlyph(fid, ch)
    if (fbInfo.glyph != null && (fbInfo.glyph.polylines.length > 0 || fbInfo.glyph.advance > 0)) {
      return { fontId: fid, ...fbInfo }
    }
    if (fbInfo.glyph === undefined) {
      return { fontId: fid, ...fbInfo, pending: true }
    }
  }

  return { fontId: primary, ...primInfo }
}
