/**
 * Word-style formatting bar acting directly on `(FlowDocumentV2, DocSelection)`
 * via pure `doc/transactions.ts` + `store.editFlowDocument`.
 *
 * Uses `onMouseDown={(e) => e.preventDefault()}` on all buttons so clicking controls
 * never steals keyboard/IME focus from the active stroke canvas editor.
 */
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  BarChart3,
  Bold,
  Code,
  Columns2,
  CornerDownLeft,
  FileUp,
  Heading1,
  Heading2,
  Heading3,
  IndentDecrease,
  IndentIncrease,
  Italic,
  List,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Rows2,
  SeparatorHorizontal,
  Sigma,
  Strikethrough,
  Subscript,
  Superscript,
  Table,
  Trash2,
  Underline,
} from 'lucide-react'
import * as React from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui'
import { cn } from '@/lib/cn'
import {
  createEmptyParagraph,
  getBlockById,
  indentList,
  insertBlockMath,
  insertChartBlock,
  insertCodeBlock,
  insertHr,
  insertInlineMath,
  insertPageBreak,
  insertTable,
  newBlockId,
  readActiveFormatV2,
  setBlockAlign,
  setParagraphStyle,
  tableAddCol,
  tableAddRow,
  tableDeleteCol,
  tableDeleteRow,
  tableSetBorder,
  toggleList,
  toggleMark,
  toggleQuote,
  updateInlineMath,
  updateMathBlock,
  type AlignKind,
  type DocSelection,
  type FlowDocumentV2,
  type ParagraphStyle,
  type TableBlock,
  type TxResult,
} from '../doc'
import { TableBorderPopoverV2 } from '../inspector/table-border-editor'
import { studio } from '../store'
import {
  CHART_PRESETS,
  ChartPopover,
  FORMULA_PRESETS,
  FormulaPopover,
  type ChartEditTarget,
  type FormulaEditTarget,
} from './formula-popover'

export interface FormatBarProps {
  /** Target `flow_text` element ID. */
  elId: string
  /** Current canonical `FlowDocumentV2`. */
  doc: FlowDocumentV2
  /** Current document selection. */
  selection: DocSelection
  /** Document-level table grid setting (used by `TableBorderPopoverV2`). */
  tableGrid?: boolean
  compact?: boolean
  className?: string
  style?: React.CSSProperties
  /**
   * Optional commit callback. Defaults to `studio.editFlowDocument(elId, result.doc, result.selection, coalesce)`.
   */
  onApply?: (result: TxResult, coalesce?: string) => void
  /** Optional document import trigger (.docx/.md/.html/.txt). */
  onImportClick?: () => void
  /** Called after toolbar commands so the canvas IME bridge regains focus cleanly. */
  onRefocus?: () => void
  onPointerDown?: (e: React.PointerEvent) => void
  /** Externally controlled formula popover target (e.g. double-clicking a formula on canvas). */
  externalFormulaTarget?: FormulaEditTarget | null
  onClearExternalFormulaTarget?: () => void
  /** Notifies parent whenever any FormatBar menu/popover is open so canvas blur does not unmount overlays. */
  onOverlayOpenChange?: (open: boolean) => void
}

const STYLE_BUTTONS: { style: ParagraphStyle; icon: typeof Pilcrow; title: string }[] = [
  { style: 'normal', icon: Pilcrow, title: '正文' },
  { style: 'h1', icon: Heading1, title: '一级标题' },
  { style: 'h2', icon: Heading2, title: '二级标题' },
  { style: 'h3', icon: Heading3, title: '三级标题' },
]

const ALIGN_BUTTONS: { align: AlignKind; icon: typeof AlignLeft; title: string }[] = [
  { align: 'L', icon: AlignLeft, title: '左对齐' },
  { align: 'C', icon: AlignCenter, title: '居中对齐' },
  { align: 'R', icon: AlignRight, title: '右对齐' },
  { align: 'D', icon: AlignJustify, title: '两端对齐' },
]

const GRID_ROWS = 5
const GRID_COLS = 5

export function FormatBar({
  elId,
  doc,
  selection,
  tableGrid = false,
  compact = true,
  className,
  style,
  onApply,
  onImportClick,
  onRefocus,
  onPointerDown,
  externalFormulaTarget,
  onClearExternalFormulaTarget,
  onOverlayOpenChange,
}: FormatBarProps) {
  const [formulaTarget, setFormulaTarget] = React.useState<FormulaEditTarget | null>(null)
  const [chartTarget, setChartTarget] = React.useState<ChartEditTarget | null>(null)
  const [formulaMenuOpen, setFormulaMenuOpen] = React.useState(false)
  const [chartMenuOpen, setChartMenuOpen] = React.useState(false)
  const [tablePickerOpen, setTablePickerOpen] = React.useState(false)
  const [tableBorderOpen, setTableBorderOpen] = React.useState(false)
  const [hoverCell, setHoverCell] = React.useState<{ r: number; c: number }>({ r: 2, c: 2 })

  const activeFormulaTarget = externalFormulaTarget ?? formulaTarget
  const anyOverlayOpen =
    !!activeFormulaTarget ||
    !!chartTarget ||
    formulaMenuOpen ||
    chartMenuOpen ||
    tablePickerOpen ||
    tableBorderOpen

  const overlayCbRef = React.useRef(onOverlayOpenChange)
  React.useLayoutEffect(() => {
    overlayCbRef.current = onOverlayOpenChange
    onOverlayOpenChange?.(anyOverlayOpen)
  }, [anyOverlayOpen, onOverlayOpenChange])

  React.useEffect(() => () => overlayCbRef.current?.(false), [])

  const openFormula = (next: FormulaEditTarget) => {
    onOverlayOpenChange?.(true)
    setFormulaTarget(next)
  }

  const openChart = (next: ChartEditTarget) => {
    onOverlayOpenChange?.(true)
    setChartTarget(next)
  }

  const closeFormula = () => {
    setFormulaTarget(null)
    onClearExternalFormulaTarget?.()
    requestAnimationFrame(() => onRefocus?.())
  }

  const active = React.useMemo(() => readActiveFormatV2(doc, selection), [doc, selection])
  const activeTable = React.useMemo<TableBlock | null>(() => {
    if (!active.inTable || !active.tableBlockId) return null
    const blk = getBlockById(doc, active.tableBlockId)
    return blk?.type === 'table' ? blk : null
  }, [active.inTable, active.tableBlockId, doc])

  const commit = React.useCallback(
    (result: TxResult, coalesce?: string) => {
      if (onApply) {
        onApply(result, coalesce)
      } else {
        studio.editFlowDocument(elId, result.doc, result.selection, coalesce)
      }
      onRefocus?.()
    },
    [elId, onApply, onRefocus],
  )

  const insertBlankLine = () => {
    const idx = doc.blocks.findIndex((b) => b.id === selection.focus.blockId)
    const insertAt = idx >= 0 ? idx + 1 : doc.blocks.length
    const blank = createEmptyParagraph({ id: newBlockId('p') })
    const blocks = doc.blocks.slice()
    blocks.splice(insertAt, 0, blank)
    commit({
      doc: { version: 2, blocks },
      selection: { anchor: { blockId: blank.id, offset: 0 }, focus: { blockId: blank.id, offset: 0 } },
      dirtyBlockIds: [blank.id],
    })
  }

  const keepFocus = (e: React.MouseEvent) => e.preventDefault()
  const btnCls = compact ? 'h-6 px-1.5 text-footnote' : 'h-7 px-2 text-footnote'
  const activeBtnCls = 'bg-accent/15 text-accent'

  return (
    <>
      <div
        role="toolbar"
        aria-label="文档格式工具栏"
        className={cn(
          'flex flex-wrap items-center gap-0.5 rounded-md border border-separator/70 bg-bg-elevated/95 p-1 shadow-lg backdrop-blur-md',
          className,
        )}
        style={style}
        onPointerDown={(e) => {
          e.stopPropagation()
          onPointerDown?.(e)
        }}
      >
        {/* Paragraph Style */}
        {STYLE_BUTTONS.map(({ style: st, icon: Icon, title }) => (
          <Button
            key={st}
            type="button"
            size="sm"
            variant="plain"
            className={cn(btnCls, active.style === st && activeBtnCls)}
            title={title}
            aria-label={title}
            aria-pressed={active.style === st}
            onMouseDown={keepFocus}
            onClick={() => commit(setParagraphStyle(doc, selection, st, { toggle: st !== 'normal' }))}
          >
            <Icon className="size-3.5" />
          </Button>
        ))}

        <span className="mx-0.5 h-4 w-px bg-separator/60" aria-hidden />

        {/* Inline Marks */}
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.bold && activeBtnCls)}
          title="加粗 (Ctrl+B)"
          aria-label="加粗"
          aria-pressed={!!active.marks.bold}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'bold'))}
        >
          <Bold className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.italic && activeBtnCls)}
          title="斜体 (Ctrl+I)"
          aria-label="斜体"
          aria-pressed={!!active.marks.italic}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'italic'))}
        >
          <Italic className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.underline && activeBtnCls)}
          title="下划线 (Ctrl+U)"
          aria-label="下划线"
          aria-pressed={!!active.marks.underline}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'underline'))}
        >
          <Underline className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.strike && activeBtnCls)}
          title="删除线 (Ctrl+Shift+X)"
          aria-label="删除线"
          aria-pressed={!!active.marks.strike}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'strike'))}
        >
          <Strikethrough className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.sup && activeBtnCls)}
          title="上标"
          aria-label="上标"
          aria-pressed={!!active.marks.sup}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'sup'))}
        >
          <Superscript className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.sub && activeBtnCls)}
          title="下标"
          aria-label="下标"
          aria-pressed={!!active.marks.sub}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'sub'))}
        >
          <Subscript className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.marks.code && activeBtnCls)}
          title="行内代码"
          aria-label="行内代码"
          aria-pressed={!!active.marks.code}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleMark(doc, selection, 'code'))}
        >
          <Code className="size-3.5" />
        </Button>

        <span className="mx-0.5 h-4 w-px bg-separator/60" aria-hidden />

        {/* Alignment */}
        {ALIGN_BUTTONS.map(({ align, icon: Icon, title }) => {
          const isActive = (active.align ?? 'L') === align
          return (
            <Button
              key={align}
              type="button"
              size="sm"
              variant="plain"
              className={cn(btnCls, isActive && activeBtnCls)}
              title={title}
              aria-label={title}
              aria-pressed={isActive}
              onMouseDown={keepFocus}
              onClick={() => commit(setBlockAlign(doc, selection, align))}
            >
              <Icon className="size-3.5" />
            </Button>
          )
        })}

        <span className="mx-0.5 h-4 w-px bg-separator/60" aria-hidden />

        {/* Lists & Quote */}
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.listKind === 'bullet' && activeBtnCls)}
          title="无序列表 (Ctrl+Shift+8)"
          aria-label="无序列表"
          aria-pressed={active.listKind === 'bullet'}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleList(doc, selection, 'bullet'))}
        >
          <List className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.listKind === 'ordered' && activeBtnCls)}
          title="有序列表 (Ctrl+Shift+7)"
          aria-label="有序列表"
          aria-pressed={active.listKind === 'ordered'}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleList(doc, selection, 'ordered'))}
        >
          <ListOrdered className="size-3.5" />
        </Button>
        {active.listKind && (
          <>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="减少列表缩进 (Shift+Tab)"
              aria-label="减少缩进"
              disabled={active.listLevel <= 0}
              onMouseDown={keepFocus}
              onClick={() => commit(indentList(doc, selection, -1))}
            >
              <IndentDecrease className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="增加列表缩进 (Tab)"
              aria-label="增加缩进"
              disabled={active.listLevel >= 8}
              onMouseDown={keepFocus}
              onClick={() => commit(indentList(doc, selection, 1))}
            >
              <IndentIncrease className="size-3.5" />
            </Button>
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.quoteDepth > 0 && activeBtnCls)}
          title="引用"
          aria-label="引用"
          aria-pressed={active.quoteDepth > 0}
          onMouseDown={keepFocus}
          onClick={() => commit(toggleQuote(doc, selection))}
        >
          <Quote className="size-3.5" />
        </Button>

        <span className="mx-0.5 h-4 w-px bg-separator/60" aria-hidden />

        {/* Insertions */}
        <Button
          type="button"
          size="sm"
          variant="plain"
          className={btnCls}
          title="插入空行"
          aria-label="插入空行"
          onMouseDown={keepFocus}
          onClick={insertBlankLine}
        >
          <CornerDownLeft className="size-3.5" />
        </Button>

        {/* Formula menu */}
        <DropdownMenu
          open={formulaMenuOpen}
          onOpenChange={(open) => {
            if (open) onOverlayOpenChange?.(true)
            setFormulaMenuOpen(open)
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="插入公式"
              aria-label="插入公式"
              onMouseDown={keepFocus}
            >
              <Sigma className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            onPointerDown={(e) => e.stopPropagation()}
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            <DropdownMenuItem
              onSelect={() =>
                openFormula({ kind: 'insert', latex: 'E = mc^2', block: false, border: null })
              }
            >
              自定义行内公式…
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                openFormula({ kind: 'insert', latex: '\\frac{a}{b}', block: true, border: null })
              }
            >
              自定义独行公式…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {FORMULA_PRESETS.map((p) => (
              <DropdownMenuItem
                key={p.label}
                onSelect={() =>
                  commit(
                    p.block
                      ? insertBlockMath(doc, selection, p.latex)
                      : insertInlineMath(doc, selection, p.latex),
                  )
                }
              >
                {p.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Table grid picker */}
        <Popover
          open={tablePickerOpen}
          onOpenChange={(open) => {
            if (open) onOverlayOpenChange?.(true)
            setTablePickerOpen(open)
          }}
        >
          <PopoverTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={cn(btnCls, active.inTable && activeBtnCls)}
              title="插入表格"
              aria-label="插入表格"
              onMouseDown={keepFocus}
            >
              <Table className="size-3.5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-auto space-y-2 p-2.5"
            aria-label="选择表格尺寸"
            onPointerDown={(e) => e.stopPropagation()}
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            <div className="text-caption font-medium text-secondary-label">
              插入 {hoverCell.r} × {hoverCell.c} 表格
            </div>
            <div
              className="grid gap-1"
              style={{ gridTemplateColumns: `repeat(${GRID_COLS}, 18px)` }}
            >
              {Array.from({ length: GRID_ROWS * GRID_COLS }, (_, idx) => {
                const r = Math.floor(idx / GRID_COLS) + 1
                const c = (idx % GRID_COLS) + 1
                const lit = r <= hoverCell.r && c <= hoverCell.c
                return (
                  <button
                    key={idx}
                    type="button"
                    aria-label={`${r} 行 ${c} 列`}
                    className={cn(
                      'size-[18px] rounded-[2px] border transition-colors',
                      lit
                        ? 'border-accent bg-accent/25'
                        : 'border-separator/70 bg-fill/40 hover:border-accent/60',
                    )}
                    onMouseEnter={() => setHoverCell({ r, c })}
                    onClick={() => {
                      setTablePickerOpen(false)
                      commit(insertTable(doc, selection, r, c))
                    }}
                  />
                )
              })}
            </div>
          </PopoverContent>
        </Popover>

        {/* Chart menu */}
        <DropdownMenu
          open={chartMenuOpen}
          onOpenChange={(open) => {
            if (open) onOverlayOpenChange?.(true)
            setChartMenuOpen(open)
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="插入图表"
              aria-label="插入图表"
              onMouseDown={keepFocus}
            >
              <BarChart3 className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            onPointerDown={(e) => e.stopPropagation()}
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {CHART_PRESETS.map((p) => (
              <DropdownMenuItem
                key={p.label}
                onSelect={() => commit(insertChartBlock(doc, selection, p.spec))}
              >
                {p.label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() =>
                openChart({ kind: 'insert', spec: CHART_PRESETS[0].spec, lines: 8 })
              }
            >
              自定义图表配置…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          type="button"
          size="sm"
          variant="plain"
          className={cn(btnCls, active.inCode && activeBtnCls)}
          title="插入代码块"
          aria-label="插入代码块"
          onMouseDown={keepFocus}
          onClick={() => commit(insertCodeBlock(doc, selection, ''))}
        >
          <span className="font-mono text-[10px] font-semibold">{'{ }'}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant="plain"
          className={btnCls}
          title="插入分割线"
          aria-label="插入分割线"
          onMouseDown={keepFocus}
          onClick={() => commit(insertHr(doc, selection))}
        >
          <Minus className="size-3.5" />
        </Button>

        <Button
          type="button"
          size="sm"
          variant="plain"
          className={btnCls}
          title="插入分页符"
          aria-label="插入分页符"
          onMouseDown={keepFocus}
          onClick={() => commit(insertPageBreak(doc, selection))}
        >
          <SeparatorHorizontal className="size-3.5" />
        </Button>

        {onImportClick && (
          <>
            <span className="mx-0.5 h-4 w-px bg-separator/60" aria-hidden />
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="导入 Word(.docx) / Markdown / HTML / TXT"
              aria-label="导入文档"
              onMouseDown={keepFocus}
              onClick={onImportClick}
            >
              <FileUp className="size-3.5" />
              {!compact && <span>导入</span>}
            </Button>
          </>
        )}

        {/* Contextual Table Controls */}
        {activeTable && (
          <>
            <span className="mx-0.5 h-4 w-px bg-separator/60" aria-hidden />
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="在下方插入行"
              aria-label="插入行"
              onMouseDown={keepFocus}
              onClick={() => commit(tableAddRow(doc, selection, 'below'))}
            >
              <Rows2 className="size-3.5" />
              <span>+行</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="删除当前行"
              aria-label="删除行"
              onMouseDown={keepFocus}
              onClick={() => commit(tableDeleteRow(doc, selection))}
            >
              <Trash2 className="size-3" />
              <span>行</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="在右侧插入列"
              aria-label="插入列"
              onMouseDown={keepFocus}
              onClick={() => commit(tableAddCol(doc, selection, 'right'))}
            >
              <Columns2 className="size-3.5" />
              <span>+列</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="plain"
              className={btnCls}
              title="删除当前列"
              aria-label="删除列"
              onMouseDown={keepFocus}
              onClick={() => commit(tableDeleteCol(doc, selection))}
            >
              <Trash2 className="size-3" />
              <span>列</span>
            </Button>
            <TableBorderPopoverV2
              table={activeTable}
              documentGrid={tableGrid}
              compact={compact}
              onOpenChange={(open) => {
                if (open) onOverlayOpenChange?.(true)
                setTableBorderOpen(open)
              }}
              onApply={(border, edges) => commit(tableSetBorder(doc, selection, border, edges, activeTable.id))}
            />
          </>
        )}
      </div>

      <FormulaPopover
        target={activeFormulaTarget}
        onClose={closeFormula}
        onSubmit={({ kind, targetId, latex, block, border }) => {
          if (kind === 'inline' && targetId) {
            commit(updateInlineMath(doc, selection, targetId, { latex, border }))
          } else if (kind === 'block' && targetId) {
            commit(updateMathBlock(doc, selection, targetId, { latex, border }))
          } else if (block) {
            commit(insertBlockMath(doc, selection, latex, border))
          } else {
            commit(insertInlineMath(doc, selection, latex, border))
          }
        }}
      />

      <ChartPopover
        target={chartTarget}
        onClose={() => {
          setChartTarget(null)
          requestAnimationFrame(() => onRefocus?.())
        }}
        onSubmit={({ spec, lines }) => {
          commit(insertChartBlock(doc, selection, spec, lines))
        }}
      />
    </>
  )
}
