/**
 * High-DPI Canvas2D ink & selection renderer for WYSIWYG handwritten stroke-path editing.
 *
 * Replaces monolithic SVG `<path d={...}>` for `flow_text` and `text` elements:
 * - Draws pre-built per-line `Path2D`s with viewport culling in 1–3ms (60–120fps).
 * - Renders selection highlight rects behind ink and live IME composition strokes +
 *   dotted underline in the exact same coordinate space (zero split rendering, zero drift).
 * - Uses a separate lightweight top canvas for the blinking caret so idle caret blinking
 *   never redraws page strokes.
 */
import * as React from 'react'
import type { Transform } from '@/api/studio'
import { scaleOf } from '../geometry'
import type { SelectionRect } from '../engine/hit-test'
import type { StrokeLayoutPage } from '../engine/stroke-layout'
import type { Viewport } from './overlays'

export interface InkCanvasItem {
  id: string
  transform: Transform
  opacity: number
  page: StrokeLayoutPage | undefined
  selectionRects?: SelectionRect[]
  caret?: { x: number; y: number; h: number } | null
  showCaret?: boolean
}

export interface InkCanvasProps {
  v: Viewport
  items: InkCanvasItem[]
  hidden?: boolean
}

function readThemeColor(varName: string, fallback: string, alpha?: number): string {
  if (typeof document === 'undefined') return fallback
  const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim()
  if (!raw) return fallback
  const rgb = raw.split(/\s+/).join(', ')
  return alpha !== undefined ? `rgba(${rgb}, ${alpha})` : `rgb(${rgb})`
}

function drawPolylinesFallback(ctx: CanvasRenderingContext2D, polylines: Float32Array[]): void {
  ctx.beginPath()
  for (let s = 0; s < polylines.length; s++) {
    const seg = polylines[s]
    if (seg.length < 4) continue
    ctx.moveTo(seg[0], seg[1])
    for (let i = 2; i < seg.length; i += 2) {
      ctx.lineTo(seg[i], seg[i + 1])
    }
  }
  ctx.stroke()
}

export const InkCanvas = React.memo(function InkCanvas({ v, items, hidden = false }: InkCanvasProps) {
  const inkRef = React.useRef<HTMLCanvasElement>(null)
  const caretRef = React.useRef<HTMLCanvasElement>(null)
  const [blinkOff, setBlinkOff] = React.useState(false)

  // Find active caret signature to reset blink phase immediately on movement/typing
  const activeCaretItem = items.find((it) => it.showCaret && it.caret)
  const caretSig = activeCaretItem?.caret
    ? `${activeCaretItem.id}:${activeCaretItem.caret.x.toFixed(2)}:${activeCaretItem.caret.y.toFixed(2)}:${activeCaretItem.caret.h.toFixed(2)}`
    : ''
  const [lastCaretSig, setLastCaretSig] = React.useState(caretSig)
  if (caretSig !== lastCaretSig) {
    setLastCaretSig(caretSig)
    if (blinkOff) setBlinkOff(false)
  }

  React.useEffect(() => {
    if (!caretSig || hidden) return
    const timer = window.setInterval(() => {
      setBlinkOff((prev) => !prev)
    }, 530)
    return () => window.clearInterval(timer)
  }, [caretSig, hidden])

  const caretVisible = !!caretSig && !hidden && !blinkOff

  // Draw ink + selection + IME composition
  React.useLayoutEffect(() => {
    const canvas = inkRef.current
    if (!canvas) return
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    const W = Math.max(1, Math.round(v.width * dpr))
    const H = Math.max(1, Math.round(v.height * dpr))
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W
      canvas.height = H
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, W, H)
    if (hidden || items.length === 0) return

    const inkColor = readThemeColor('--ink', 'rgb(28, 28, 30)')
    const accentColor = readThemeColor('--accent', 'rgb(0, 122, 255)')
    const selFill = readThemeColor('--accent', 'rgba(0, 122, 255, 0.22)', 0.22)

    const visMinY = -v.panY / v.zoom - 20
    const visMaxY = (v.height - v.panY) / v.zoom + 20

    for (const item of items) {
      const { sx: sxScale, sy: syScale } = scaleOf(item.transform)
      const rotDeg = item.transform.rotation || 0
      const avgScale = Math.max(0.01, Math.sqrt(Math.abs(sxScale * syScale)))
      const strokeW = Math.max(0.9, 0.3 * v.zoom) / (v.zoom * avgScale)

      ctx.save()
      ctx.globalAlpha = item.opacity
      ctx.setTransform(dpr * v.zoom, 0, 0, dpr * v.zoom, dpr * v.panX, dpr * v.panY)
      ctx.translate(item.transform.x, item.transform.y)
      if (rotDeg) ctx.rotate((rotDeg * Math.PI) / 180)
      if (sxScale !== 1 || syScale !== 1) ctx.scale(sxScale, syScale)

      // 1. Selection highlight rects (drawn beneath strokes)
      if (item.selectionRects && item.selectionRects.length > 0) {
        ctx.fillStyle = selFill
        for (const r of item.selectionRects) {
          ctx.fillRect(r.x, r.y, r.w, r.h)
        }
      }

      // 2. Per-line Path2D strokes + IME composition overlay
      const lines = item.page?.lines
      if (lines && lines.length > 0) {
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.lineWidth = strokeW

        const canCullY = rotDeg === 0 && syScale > 0

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          if (canCullY) {
            const worldTop = item.transform.y + line.yMm * syScale
            const worldBot = worldTop + line.hMm * syScale
            if (worldBot < visMinY || worldTop > visMaxY) continue
          }

          ctx.save()
          ctx.translate(line.xMm, line.yMm)

          if (line.path2d) {
            ctx.strokeStyle = inkColor
            ctx.stroke(line.path2d)
          } else if (line.polylines.length > 0) {
            ctx.strokeStyle = inkColor
            drawPolylinesFallback(ctx, line.polylines)
          }

          if (line.dashedPath2d) {
            ctx.strokeStyle = inkColor
            ctx.setLineDash([2.2, 1.6])
            ctx.stroke(line.dashedPath2d)
            ctx.setLineDash([])
          }

          if (line.compositionPath2d) {
            ctx.strokeStyle = accentColor
            ctx.stroke(line.compositionPath2d)
          }

          if (line.compositionUnderlines && line.compositionUnderlines.length > 0) {
            ctx.strokeStyle = accentColor
            ctx.lineWidth = Math.max(1.1, 0.35 * v.zoom) / (v.zoom * avgScale)
            ctx.setLineDash([1.1, 0.85])
            ctx.beginPath()
            for (const [x1, y1, x2, y2] of line.compositionUnderlines) {
              ctx.moveTo(x1, y1)
              ctx.lineTo(x2, y2)
            }
            ctx.stroke()
            ctx.setLineDash([])
            ctx.lineWidth = strokeW
          }

          ctx.restore()
        }
      }

      ctx.restore()
    }
  }, [v.zoom, v.panX, v.panY, v.width, v.height, items, hidden])

  // Draw blinking caret on its own lightweight canvas
  React.useLayoutEffect(() => {
    const canvas = caretRef.current
    if (!canvas) return
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    const W = Math.max(1, Math.round(v.width * dpr))
    const H = Math.max(1, Math.round(v.height * dpr))
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W
      canvas.height = H
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, W, H)

    if (hidden || !caretVisible || !activeCaretItem?.caret) return

    const c = activeCaretItem.caret
    const t = activeCaretItem.transform
    const { sx: sxScale, sy: syScale } = scaleOf(t)
    const rotDeg = t.rotation || 0
    const accentColor = readThemeColor('--accent', 'rgb(0, 122, 255)')

    ctx.save()
    ctx.setTransform(dpr * v.zoom, 0, 0, dpr * v.zoom, dpr * v.panX, dpr * v.panY)
    ctx.translate(t.x, t.y)
    if (rotDeg) ctx.rotate((rotDeg * Math.PI) / 180)
    if (sxScale !== 1 || syScale !== 1) ctx.scale(sxScale, syScale)

    const caretW = Math.max(1.5, 1.5 * dpr) / (dpr * v.zoom * Math.max(0.01, Math.abs(sxScale)))
    ctx.fillStyle = accentColor
    ctx.fillRect(c.x - caretW * 0.5, c.y + c.h * 0.08, caretW, c.h * 0.84)
    ctx.restore()
  }, [v.zoom, v.panX, v.panY, v.width, v.height, activeCaretItem, caretVisible, hidden])

  return (
    <>
      <canvas
        ref={inkRef}
        aria-hidden
        data-ink-canvas="true"
        className="pointer-events-none absolute inset-0 block"
        style={{ width: v.width, height: v.height }}
      />
      <canvas
        ref={caretRef}
        aria-hidden
        data-caret-canvas="true"
        className="pointer-events-none absolute inset-0 z-20 block"
        style={{ width: v.width, height: v.height }}
      />
    </>
  )
})
