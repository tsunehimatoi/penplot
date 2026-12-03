import * as React from 'react'
import { Button, Popover, PopoverContent, PopoverTrigger } from '@/components/ui'
import type { TableBlock, TableBorderEdge, TableBorderPreset } from '../doc/schema'
import { TABLE_BORDER_EDGES, type BorderEdge } from '../table-border-edges'

const ALL_EDGES = TABLE_BORDER_EDGES.map(([edge]) => edge)
const OUTER_EDGES: BorderEdge[] = ['top', 'right', 'bottom', 'left']

export function readTableBlockBorderEdges(table: TableBlock, documentGrid: boolean): TableBorderEdge[] {
  if (table.borderEdges) {
    const set = new Set<string>(table.borderEdges)
    return TABLE_BORDER_EDGES.map(([edge]) => edge).filter((edge) => set.has(edge))
  }
  const preset = table.border
  if (preset === 'none') return []
  if (preset === 'grid' || (preset !== 'vertical' && documentGrid)) {
    return TABLE_BORDER_EDGES.map(([edge]) => edge)
  }
  return ['right', 'left', 'vertical']
}

/** Word-like V2 table border popover operating directly on a `TableBlock`. */
export function TableBorderPopoverV2({
  table,
  documentGrid,
  onApply,
  onPointerDown,
  onOpenChange,
  compact = false,
}: {
  table: TableBlock
  documentGrid: boolean
  onApply: (border: TableBorderPreset | null, borderEdges?: TableBorderEdge[] | null) => void
  onPointerDown?: (e: React.PointerEvent) => void
  onOpenChange?: (open: boolean) => void
  compact?: boolean
}) {
  const [edges, setEdges] = React.useState<TableBorderEdge[]>(() => readTableBlockBorderEdges(table, documentGrid))
  const [open, setOpen] = React.useState(false)

  const handleOpenChange = (next: boolean) => {
    if (next) setEdges(readTableBlockBorderEdges(table, documentGrid))
    setOpen(next)
    onOpenChange?.(next)
  }

  const applyCustom = (value: TableBorderEdge[]) => {
    onApply(null, ALL_EDGES.filter((edge) => value.includes(edge)))
    handleOpenChange(false)
  }

  const applyFollowDoc = () => {
    onApply('default', null)
    handleOpenChange(false)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={compact ? 'h-6 px-1.5 text-footnote' : 'h-7 px-2 text-footnote'}
          onMouseDown={(event) => event.preventDefault()}
        >
          表格边框
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="表格边框"
        className="w-72 space-y-3"
        onPointerDown={(event) => {
          event.stopPropagation()
          onPointerDown?.(event)
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <div className="flex items-start gap-3">
          <div
            className="m-1 grid size-14 shrink-0 grid-cols-2 grid-rows-2 text-accent"
            aria-hidden
            style={{
              borderWidth: 1,
              borderColor: ['top', 'right', 'bottom', 'left']
                .map((edge) => (edges.includes(edge as TableBorderEdge) ? 'currentColor' : 'transparent'))
                .join(' '),
              background: 'rgb(var(--accent) / 0.08)',
            }}
          >
            <div
              style={{
                borderRight: edges.includes('vertical') ? '1px solid' : undefined,
                borderBottom: edges.includes('horizontal') ? '1px solid' : undefined,
              }}
            />
            <div style={{ borderBottom: edges.includes('horizontal') ? '1px solid' : undefined }} />
            <div style={{ borderRight: edges.includes('vertical') ? '1px solid' : undefined }} />
            <div />
          </div>
          <div className="grid flex-1 grid-cols-2 gap-1">
            {TABLE_BORDER_EDGES.map(([edge, label]) => (
              <Button
                key={edge}
                type="button"
                size="sm"
                variant={edges.includes(edge) ? 'tinted' : 'gray'}
                aria-pressed={edges.includes(edge)}
                onClick={() =>
                  setEdges((prev) => (prev.includes(edge) ? prev.filter((it) => it !== edge) : [...prev, edge]))
                }
              >
                {label}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          <Button type="button" size="sm" variant="plain" onClick={() => setEdges([...ALL_EDGES])}>
            全部
          </Button>
          <Button type="button" size="sm" variant="plain" onClick={() => setEdges([...OUTER_EDGES])}>
            仅外框
          </Button>
          <Button type="button" size="sm" variant="plain" onClick={() => setEdges([])}>
            无边框
          </Button>
          <Button type="button" size="sm" variant="plain" onClick={applyFollowDoc}>
            跟随文档
          </Button>
          <Button type="button" size="sm" className="ml-auto" onClick={() => applyCustom(edges)}>
            应用边框
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
