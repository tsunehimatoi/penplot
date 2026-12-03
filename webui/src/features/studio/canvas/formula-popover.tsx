/**
 * Clean Word-like Formula & Chart Popovers operating directly on FlowDocumentV2.
 *
 * Preserves operand-level formula editing (`formula-fields.ts`) + LaTeX source toggle
 * + optional outer box border (`border: 'box' | null`), plus chart preset/spec editing.
 */
import * as React from 'react'
import {
  Button,
  Input,
  NumberField,
  Popover,
  PopoverAnchor,
  PopoverContent,
  Segmented,
  Textarea,
} from '@/components/ui'
import { formulaParts, type FormulaPart } from '../formula-fields'

export interface FormulaPreset {
  label: string
  latex: string
  block: boolean
}

export const FORMULA_PRESETS: FormulaPreset[] = [
  { label: '行内公式 E = mc²', latex: 'E = mc^2', block: false },
  { label: '二次求根公式', latex: 'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', block: true },
  { label: '定积分', latex: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}', block: true },
  { label: '求和级数', latex: '\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}', block: true },
  { label: '矩阵', latex: 'A = \\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', block: true },
]

export interface ChartPreset {
  label: string
  spec: Record<string, unknown>
}

export const CHART_PRESETS: ChartPreset[] = [
  {
    label: '柱状图 (Bar)',
    spec: {
      type: 'bar',
      title: '季度对比',
      x: ['Q1', 'Q2', 'Q3', 'Q4'],
      series: [
        { name: '系列A', data: [12, 19, 15, 24] },
        { name: '系列B', data: [8, 14, 18, 20] },
      ],
    },
  },
  {
    label: '折线图 (Line)',
    spec: {
      type: 'line',
      title: '趋势曲线',
      x: ['1月', '2月', '3月', '4月', '5月'],
      series: [{ name: '数值', data: [10, 22, 18, 30, 27] }],
    },
  },
  {
    label: '饼图 (Pie)',
    spec: {
      type: 'pie',
      title: '占比分布',
      x: ['A', 'B', 'C'],
      series: [{ data: [45, 35, 20] }],
    },
  },
  {
    label: '函数曲线 (Function)',
    spec: { type: 'function', title: 'y = sin(x)', expr: 'sin(x)', xmin: -6.28, xmax: 6.28 },
  },
]

// ------------------------------------------------------------------ Formula Popover

export interface FormulaEditTarget {
  /** 'insert' creates a new formula; 'inline' updates InlineMathNode; 'block' updates MathBlock. */
  kind: 'insert' | 'inline' | 'block'
  /** ID of the existing InlineMathNode or MathBlock when editing. */
  targetId?: string
  latex: string
  block: boolean
  border: 'box' | null
  /** Fixed viewport coordinates for floating canvas anchor (optional). */
  anchor?: { x: number; y: number }
}

export interface FormulaPopoverProps {
  target: FormulaEditTarget | null
  onClose: () => void
  onSubmit: (value: {
    kind: FormulaEditTarget['kind']
    targetId?: string
    latex: string
    block: boolean
    border: 'box' | null
  }) => void
}

function FormulaPopoverBody({
  target,
  onClose,
  onSubmit,
}: {
  target: FormulaEditTarget
  onClose: () => void
  onSubmit: FormulaPopoverProps['onSubmit']
}) {
  const initialLatex = target.latex ?? ''
  const initialParts = React.useMemo(() => formulaParts(initialLatex), [initialLatex])
  const [latex, setLatex] = React.useState(initialLatex)
  const [block, setBlock] = React.useState(target.block)
  const [border, setBorder] = React.useState<'box' | null>(target.border)
  const [mode, setMode] = React.useState<'content' | 'source'>(() =>
    target.kind !== 'insert' && initialParts.some((p) => p.kind !== 'syntax') ? 'content' : 'source',
  )
  const [parts, setParts] = React.useState<FormulaPart[]>(initialParts)
  const panelRef = React.useRef<HTMLDivElement>(null)
  const inputRef = React.useRef<HTMLTextAreaElement>(null)

  const submit = () => {
    if (!latex.trim()) return
    onSubmit({
      kind: target.kind,
      targetId: target.targetId,
      latex: latex.trim(),
      block,
      border,
    })
    onClose()
  }

  return (
    <PopoverContent
      ref={panelRef}
      align="start"
      className="w-96 space-y-2.5"
      aria-label={target.kind === 'insert' ? '插入公式' : '就地编辑公式'}
      onOpenAutoFocus={(e) => {
        const field = inputRef.current ?? panelRef.current?.querySelector('input')
        if (!field) return
        e.preventDefault()
        field.focus({ preventScroll: true })
        if (field instanceof HTMLInputElement) field.select()
        else field.setSelectionRange(field.value.length, field.value.length)
      }}
      onCloseAutoFocus={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => {
        e.preventDefault()
        onClose()
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (
          e.key === 'Enter' &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing &&
          (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
        ) {
          e.preventDefault()
          submit()
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-footnote font-medium">
          {target.kind === 'insert' ? '插入公式' : '编辑公式'}
        </span>
        <Segmented
          value={mode}
          size="sm"
          aria-label="公式编辑模式"
          options={[
            { value: 'content', label: '内容' },
            { value: 'source', label: 'LaTeX' },
          ]}
          onValueChange={(nextMode) => {
            setMode(nextMode)
            if (nextMode === 'content') setParts(formulaParts(latex))
          }}
        />
      </div>

      {mode === 'content' ? (
        <div className="max-h-52 overflow-y-auto">
          {parts.some((part) => part.kind !== 'syntax') ? (
            <div className="grid grid-cols-2 gap-2">
              {parts.map((part, index) => {
                if (part.kind === 'syntax') return null
                const label = part.kind === 'number' ? '数字' : part.kind === 'symbol' ? '字母' : '文本'
                const order = parts.slice(0, index + 1).filter((item) => item.kind === part.kind).length
                return (
                  <label key={index} className="flex min-w-0 flex-col gap-1 text-footnote">
                    {label} {order}
                    <Input
                      value={part.value}
                      className="font-mono"
                      inputMode={part.kind === 'number' ? 'decimal' : 'text'}
                      onChange={(e) => {
                        const val = e.currentTarget.value
                        if (part.kind === 'number' && !/^[\d.]*$/.test(val)) return
                        if (part.kind === 'symbol' && !/^\p{L}*$/u.test(val)) return
                        if (part.kind === 'text' && /[{}\\]/.test(val)) return
                        setParts((prev) => {
                          const next = prev.map((it, i) => (i === index ? { ...it, value: val } : it))
                          setLatex(next.map((it) => it.value).join(''))
                          return next
                        })
                      }}
                    />
                  </label>
                )
              })}
            </div>
          ) : (
            <p className="text-footnote text-secondary-label">此公式可在 LaTeX 视图中编辑。</p>
          )}
        </div>
      ) : (
        <Textarea
          ref={inputRef}
          aria-label="LaTeX 公式"
          rows={2}
          className="min-h-0 font-mono text-footnote"
          placeholder="例如：\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}"
          value={latex}
          onChange={(e) => setLatex(e.currentTarget.value)}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-2">
          {target.kind === 'insert' && (
            <Segmented<'inline' | 'block'>
              value={block ? 'block' : 'inline'}
              size="sm"
              aria-label="公式排版方式"
              options={[
                { value: 'inline', label: '行内' },
                { value: 'block', label: '独行' },
              ]}
              onValueChange={(v) => setBlock(v === 'block')}
            />
          )}
          <Segmented<'none' | 'box'>
            value={border === 'box' ? 'box' : 'none'}
            size="sm"
            aria-label="公式外框"
            options={[
              { value: 'none', label: '无框' },
              { value: 'box', label: '外框' },
            ]}
            onValueChange={(v) => setBorder(v === 'box' ? 'box' : null)}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="plain" onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" disabled={!latex.trim()} onClick={submit}>
            {target.kind === 'insert' ? '插入' : '应用'}
          </Button>
        </div>
      </div>
    </PopoverContent>
  )
}

export function FormulaPopover({ target, onClose, onSubmit }: FormulaPopoverProps) {
  const key = target ? `${target.kind}:${target.targetId ?? ''}:${target.latex}` : 'closed'
  return (
    <Popover open={!!target} onOpenChange={(open) => { if (!open) onClose() }}>
      {target && (
        <>
          <PopoverAnchor asChild>
            <span
              aria-hidden
              className="pointer-events-none fixed"
              style={{
                left: target.anchor?.x ?? '50%',
                top: target.anchor?.y ?? '30%',
              }}
            />
          </PopoverAnchor>
          <FormulaPopoverBody key={key} target={target} onClose={onClose} onSubmit={onSubmit} />
        </>
      )}
    </Popover>
  )
}

// ------------------------------------------------------------------ Chart Popover

export interface ChartEditTarget {
  kind: 'insert' | 'edit'
  blockId?: string
  spec: Record<string, unknown>
  lines?: number | null
  anchor?: { x: number; y: number }
}

export interface ChartPopoverProps {
  target: ChartEditTarget | null
  onClose: () => void
  onSubmit: (value: {
    kind: 'insert' | 'edit'
    blockId?: string
    spec: Record<string, unknown>
    lines?: number | null
  }) => void
}

function ChartPopoverBody({
  target,
  onClose,
  onSubmit,
}: {
  target: ChartEditTarget
  onClose: () => void
  onSubmit: ChartPopoverProps['onSubmit']
}) {
  const [rawJson, setRawJson] = React.useState(() => JSON.stringify(target.spec, null, 2))
  const [lines, setLines] = React.useState<number>(target.lines ?? 8)
  const [error, setError] = React.useState<string | null>(null)

  const submit = () => {
    try {
      const parsed = JSON.parse(rawJson) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setError('图表配置必须是 JSON 对象')
        return
      }
      onSubmit({
        kind: target.kind,
        blockId: target.blockId,
        spec: parsed as Record<string, unknown>,
        lines: Math.max(3, Math.min(30, Math.round(lines || 8))),
      })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'JSON 格式无效')
    }
  }

  return (
    <PopoverContent
      align="start"
      className="w-96 space-y-2.5"
      aria-label={target.kind === 'insert' ? '插入图表' : '编辑图表'}
      onPointerDown={(e) => e.stopPropagation()}
      onCloseAutoFocus={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-footnote font-medium">
          {target.kind === 'insert' ? '插入图表' : '编辑图表'}
        </span>
        <div className="flex items-center gap-1.5 text-footnote">
          <span className="text-secondary-label">占行</span>
          <NumberField
            value={lines}
            min={3}
            max={30}
            step={1}
            className="w-16"
            aria-label="图表占行数"
            onChange={(v) => setLines(Math.round(v))}
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-1">
        {CHART_PRESETS.map((p) => (
          <Button
            key={p.label}
            type="button"
            size="sm"
            variant="gray"
            className="h-6 px-2 text-caption"
            onClick={() => {
              setRawJson(JSON.stringify(p.spec, null, 2))
              setError(null)
            }}
          >
            {p.label}
          </Button>
        ))}
      </div>

      <Textarea
        aria-label="图表 JSON 配置"
        rows={7}
        className="min-h-0 font-mono text-caption"
        value={rawJson}
        onChange={(e) => {
          setRawJson(e.currentTarget.value)
          setError(null)
        }}
      />
      {error ? <p className="text-caption text-red">{error}</p> : null}

      <div className="flex justify-end gap-1.5">
        <Button type="button" size="sm" variant="plain" onClick={onClose}>
          取消
        </Button>
        <Button type="button" size="sm" onClick={submit}>
          {target.kind === 'insert' ? '插入图表' : '应用图表'}
        </Button>
      </div>
    </PopoverContent>
  )
}

export function ChartPopover({ target, onClose, onSubmit }: ChartPopoverProps) {
  const key = target ? `${target.kind}:${target.blockId ?? ''}:${target.lines ?? ''}` : 'closed'
  return (
    <Popover open={!!target} onOpenChange={(open) => { if (!open) onClose() }}>
      {target && (
        <>
          <PopoverAnchor asChild>
            <span
              aria-hidden
              className="pointer-events-none fixed"
              style={{
                left: target.anchor?.x ?? '50%',
                top: target.anchor?.y ?? '30%',
              }}
            />
          </PopoverAnchor>
          <ChartPopoverBody key={key} target={target} onClose={onClose} onSubmit={onSubmit} />
        </>
      )}
    </Popover>
  )
}
