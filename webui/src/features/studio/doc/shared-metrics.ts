/**
 * Shared layout metrics, character classification, and deterministic cross-language PRNG.
 *
 * Kept 1:1 bit-identical with backend `penplot/doc_metrics.py`, `penplot/text_spacing.py`,
 * `penplot/font_resolver.py`, `penplot/layout.py`, and `penplot/rich_layout.py`.
 */

// ------------------------------------------------------------------ Spacing & Typography Constants

export const SPACE_WIDTH_EM: ReadonlyMap<string, number> = new Map<string, number>([
  [' ', 0.3],
  ['\t', 0.6],
  ['\u00a0', 0.3],
  ['\u1680', 0.5],
  ['\u2000', 0.5],
  ['\u2001', 1.0],
  ['\u2002', 0.5],
  ['\u2003', 1.0],
  ['\u2004', 1 / 3],
  ['\u2005', 0.25],
  ['\u2006', 1 / 6],
  ['\u2007', 0.55],
  ['\u2008', 0.25],
  ['\u2009', 0.18],
  ['\u200a', 0.1],
  ['\u202f', 0.18],
  ['\u205f', 2 / 9],
  ['\u3000', 1.0],
  ...Array.from('\u00ad\u200b\u200c\u200d\u2060\ufeff', (ch): [string, number] => [ch, 0.0]),
])

export function spacingWidthEm(ch: string): number | undefined {
  return SPACE_WIDTH_EM.get(ch)
}

export function needsStrokeGlyph(ch: string): boolean {
  return !/\s/u.test(ch) && !SPACE_WIDTH_EM.has(ch)
}

/** Characters forbidden at the start of a wrapped line (kinsoku / CJK punctuation). */
export const NO_LINE_START: ReadonlySet<string> = new Set<string>([
  ',', '，', ';', '；', '.', '。', '!', '！', '?', '？', '>', '》',
  '}', ']', '】', ')', '）', '、', '…', '"', '°', '%', '：', ':', '\n',
])

export const SCRIPT_SCALE = 0.68
export const SUBSCRIPT_OFFSET = 0.16
export const ITALIC_SHEAR = 0.22
export const BASELINE_RATIO = 0.75

export const SUBSCRIPT_DIGITS: Readonly<Record<string, string>> = {
  '₀': '0',
  '₁': '1',
  '₂': '2',
  '₃': '3',
  '₄': '4',
  '₅': '5',
  '₆': '6',
  '₇': '7',
  '₈': '8',
  '₉': '9',
}

const SYMBOL_BASE_MAP: Readonly<Record<string, string>> = {
  '−': '-',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '﹣': '-',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
}

export function symbolBase(ch: string): string | undefined {
  if (!ch) return undefined
  const code = ch.charCodeAt(0)
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0)
  }
  return SYMBOL_BASE_MAP[ch]
}

// ------------------------------------------------------------------ Character Classification

export type CharCategory = 'en' | 'zh' | 'symbol' | 'other'

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0x2e80 && code <= 0x2eff) || // CJK Radicals Supplement
    (code >= 0x3100 && code <= 0x312f) || // Bopomofo
    (code >= 0x31a0 && code <= 0x31bf) || // Bopomofo Extended
    (code >= 0x20000 && code <= 0x2ebef) || // CJK Extensions B-F
    (code >= 0x30000 && code <= 0x323af) // CJK Extensions G-H
  )
}

/** Exact mirror of `penplot/font_resolver.py:char_category`. */
export function charCategory(ch: string): CharCategory {
  if (!ch) return 'other'
  const code = ch.codePointAt(0)
  if (code === undefined) return 'other'
  if (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39)
  ) {
    return 'en'
  }
  if (isCjkCodePoint(code)) return 'zh'
  if (
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x2000 && code <= 0x27bf)
  ) {
    return 'symbol'
  }
  if (/[\p{P}\p{S}]/u.test(ch)) return 'symbol'
  return 'other'
}

// ------------------------------------------------------------------ Cross-language Deterministic PRNG

const FNV_OFFSET_32 = 2166136261
const FNV_PRIME_32 = 16777619

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

function encodeUtf8(str: string): Uint8Array {
  if (utf8Encoder) return utf8Encoder.encode(str)
  const out: number[] = []
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i)
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1)
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00)
        i++
      }
    }
    if (cp < 0x80) out.push(cp)
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
  }
  return new Uint8Array(out)
}

/**
 * FNV-1a 32-bit UTF-8 hash of `${Math.trunc(docSeed)}:${blockId}` -> unsigned uint32.
 * Bit-identical to `penplot/doc_metrics.py:hash_block_seed`.
 */
export function hashBlockSeed(docSeed: number, blockId: string): number {
  const bytes = encodeUtf8(`${Math.trunc(docSeed)}:${blockId}`)
  let h = FNV_OFFSET_32
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]
    h = Math.imul(h, FNV_PRIME_32) >>> 0
  }
  return h >>> 0
}

/**
 * Deterministic uint32 Mulberry32 PRNG returning floats in `[0, 1)`.
 * Bit-identical to `penplot/doc_metrics.py:mulberry32`.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a) >>> 0
    t = ((((t + (Math.imul(t ^ (t >>> 7), 61 | t) >>> 0)) >>> 0) ^ t) >>> 0)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function randPair(
  pair: readonly [number, number] | number[] | undefined,
  rng: () => number,
  def = 1,
): number {
  if (!pair || pair.length < 2) return def
  const lo = pair[0]
  const hi = pair[1]
  return lo === hi ? lo : lo + rng() * (hi - lo)
}

// ------------------------------------------------------------------ Shared Layout & Advance Helpers

export function headingLevelScale(level: number, headingScale = 1.35): number {
  const lvl = Math.max(1, Math.min(6, Math.trunc(level)))
  return Math.max(1.0, (headingScale || 1.35) - (lvl - 1) * 0.12)
}

export function styleToHeadingLevel(style: string): number {
  if (style.length === 2 && style[0] === 'h') {
    const n = Number(style[1])
    if (n >= 1 && n <= 6) return n
  }
  return 0
}

export interface GlyphAdvanceInput {
  ch: string
  /** Scaled/rotated glyph bounding-box min X in mm (before shift). */
  minX: number
  /** Scaled/rotated glyph bounding-box max X in mm (before shift). */
  maxX: number
  /** Post-italic max X in mm (after shift & italic shear), if italic. */
  italicMaxX?: number
  /** Raw glyph advance in font units (from font metrics), if any. */
  glyphAdvance?: number
  hasAdvance?: boolean
  refSize: number
  lineHMm: number
  effSize: number
  italic?: boolean
  syntheticSubscript?: boolean
  applyJitter?: boolean
  specialChars?: string | null
  widthAdd?: number
}

/**
 * Exact glyph horizontal shift + advance calculation matching `penplot/rich_layout.py:184-200`.
 */
export function computeGlyphAdvance(inp: GlyphAdvanceInput): { shift: number; adv: number } {
  let shift = inp.minX < 0 ? -inp.minX : 0
  let adv =
    inp.hasAdvance && inp.glyphAdvance && inp.glyphAdvance > 0
      ? inp.glyphAdvance * (inp.lineHMm / inp.refSize) * inp.effSize
      : (inp.maxX - inp.minX) + Math.max(0, inp.minX)

  if (inp.applyJitter && inp.specialChars && inp.specialChars.includes(inp.ch)) {
    shift += inp.widthAdd ?? 0
    adv += shift
  }

  const isAsciiAlnum = inp.ch.length === 1 && /^[A-Za-z0-9]$/.test(inp.ch)
  if (inp.syntheticSubscript || isAsciiAlnum) {
    const rightEdge = inp.italic && inp.italicMaxX !== undefined ? inp.italicMaxX : inp.maxX + shift
    adv = Math.max(adv, rightEdge)
  }

  return { shift, adv }
}
