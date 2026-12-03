/**
 * True WYSIWYG Canvas2D direct-on-stroke text editing layer.
 *
 * Replaces the legacy `opacity: 0` `contentEditable` / `WysiwygSurface` overlay completely:
 * - Zero `contentEditable`, zero `DOMParser`, zero Markdown/HTML round-tripping.
 * - Uses `<ImeBridge>` (single hidden `1px x 1px` `<textarea>` tracking the exact stroke caret
 *   so OS Chinese/Japanese/Korean IME candidate windows appear directly under the caret).
 * - Runs pure immutable `FlowDocumentV2` transactions (`insertText`, `splitBlock`,
 *   `deleteBackward`, `toggleList`, `toggleMark`, `tableNavigateTab`, clipboard, etc.).
 * - Mounts the unified Word-style `<FormatBar />` (with `<FormulaPopover />`, `<ChartPopover />`,
 *   and `<TableBorderPopoverV2 />`) directly above/below the focused `flow_text` element.
 * - Publishes live caret, selection highlight rects, and transient IME composition state to
 *   `useTextOverlayStore` so `<InkCanvas>` paints everything in one unified Canvas2D pass.
 */
import { GripVertical } from 'lucide-react'
import * as React from 'react'
import { create } from 'zustand'
import { errorMessage } from '@/api/client'
import { importFile, type Element, type FlowTextElement, type PaperBase, type TextElement } from '@/api/studio'
import { cn } from '@/lib/cn'
import { toast } from '@/lib/toast'
import {
  clampSelection,
  collapsedSelection,
  deleteBackward,
  deleteForward,
  deleteSelection,
  docEndSelection,
  docStartSelection,
  getBlockById,
  indentList,
  inlineNodeAtOffset,
  insertDocumentFragment,
  insertLineBreak,
  insertText,
  isCollapsed,
  isFlowDocumentV2,
  legacyToDocV2,
  parseClipboardData,
  plainToDocV2,
  selectAllSelection,
  splitBlock,
  stepPointBackward,
  stepPointForward,
  tableNavigateTab,
  toggleList,
  toggleMark,
  writeClipboardData,
  type DocSelection,
  type FlowDocumentV2,
  type TxResult,
} from '../doc'
import {
  computeSelectionGeometry,
  hitTestStrokeLayout,
  layoutFlowDocV2,
  layoutFreeTextStrokes,
  locateCaret,
  moveCaretLineEdge,
  moveCaretPage,
  moveCaretVertical,
  resolveFlowDocV2,
  useFragmentCache,
  type CaretRect,
  type CompositionOverlay,
  type SelectionRect,
} from '../engine'
import { useGlyphCache } from '../glyph-cache'
import { effectiveLayoutBoxes, variableValues } from '../model'
import { useStudio } from '../store'
import { FormatBar } from './format-bar'
import type { FormulaEditTarget } from './formula-popover'
import { ImeBridge, type CompositionState, type ImeBridgeHandle, type ImeCommand } from './ime-bridge'
import { sx, sy, type Viewport } from './overlays'

// ------------------------------------------------------------------ Shared Canvas2D Overlay Store

export interface ActiveTextOverlay {
  elementId: string
  composition: CompositionOverlay | null
  selectionRects: SelectionRect[]
  caret: CaretRect | null
  focused: boolean
}

interface TextOverlayStore {
  overlay: ActiveTextOverlay | null
  setOverlay: (next: ActiveTextOverlay | null) => void
  clearIfMatch: (elementId: string) => void
}

export const useTextOverlayStore = create<TextOverlayStore>((set) => ({
  overlay: null,
  setOverlay: (overlay) => set({ overlay }),
  clearIfMatch: (elementId) =>
    set((s) => (s.overlay?.elementId === elementId ? { overlay: null } : s)),
}))

// ------------------------------------------------------------------ Store Commit Helpers

function commitFlowDocument(
  elId: string,
  nextDoc: FlowDocumentV2,
  nextSel: DocSelection,
  coalesce?: string,
) {
  useStudio.getState().editFlowDocument(elId, nextDoc, nextSel, coalesce)
}

function commitFreeText(elId: string, nextText: string, coalesce?: string) {
  useStudio.getState().edit(
    (projectDoc) => ({
      ...projectDoc,
      pages: projectDoc.pages.map((p) => ({
        ...p,
        elements: p.elements.map((item) =>
          item.id === elId && item.type === 'text'
            ? ({ ...item, props: { ...item.props, text: nextText } } as Element)
            : item,
        ),
      })),
    }),
    { coalesce: coalesce ? `${elId}.${coalesce}` : undefined, clone: false },
  )
}

// ------------------------------------------------------------------ Layer Root

export function CanvasTextLayer({
  paper,
  v,
  els,
  sub,
  focusedTextId,
  readOnly,
  onStartMove,
}: {
  paper: PaperBase
  v: Viewport
  els: Element[]
  sub: number
  focusedTextId: string | null
  readOnly: boolean
  onStartMove: (el: Element, e: React.PointerEvent) => void
}) {
  const editTextOf = useStudio((s) => s.editTextOf)

  React.useEffect(() => {
    if (!editTextOf) return
    const st = useStudio.getState()
    st.setFocusedTextId(editTextOf)
    st.setEditText(null)
    requestAnimationFrame(() => {
      const ta = document.querySelector(
        `[data-inline-editor="${editTextOf}"] textarea[data-ime-bridge="true"]`,
      ) as HTMLElement | null
      ta?.focus({ preventScroll: true })
    })
  }, [editTextOf])

  if (readOnly) return null

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      {els.map((el) => {
        if (el.hidden || el.locked) return null
        if (el.type === 'flow_text') {
          return (
            <FlowDirectEditor
              key={el.id}
              el={el}
              paper={paper}
              v={v}
              sub={sub}
              focused={focusedTextId === el.id}
              onStartMove={onStartMove}
            />
          )
        }
        if (el.type === 'text') {
          return (
            <TextDirectEditor
              key={el.id}
              el={el}
              v={v}
              focused={focusedTextId === el.id}
              onStartMove={onStartMove}
            />
          )
        }
        return null
      })}
    </div>
  )
}

function MoveHandle({
  el,
  left,
  top,
  width,
  maxRight,
  onStartMove,
}: {
  el: Element
  left: number
  top: number
  width: number
  maxRight?: number
  onStartMove: (el: Element, e: React.PointerEvent) => void
}) {
  const label = `移动${el.type === 'flow_text' ? '文本框' : '自由文本框'}`
  const rawLeft = left + Math.max(0, width - 54)
  const clampedLeft = maxRight !== undefined ? Math.max(2, Math.min(rawLeft, maxRight - 58)) : Math.max(2, rawLeft)
  return (
    <button
      type="button"
      data-move-handle={el.id}
      aria-label={label}
      title={label}
      onPointerDown={(e) => onStartMove(el, e)}
      onClick={(e) => e.stopPropagation()}
      className="pointer-events-auto absolute z-30 flex h-5 items-center gap-0.5 rounded-t border border-b-0 border-separator/70 bg-bg-elevated/92 px-1.5 text-[11px] font-medium text-secondary-label shadow-sm backdrop-blur-sm transition-colors hover:border-accent hover:text-label active:cursor-grabbing"
      style={{
        left: clampedLeft,
        top: Math.max(2, top - 22),
        cursor: 'grab',
      }}
    >
      <GripVertical className="size-3" />
      <span>移动</span>
    </button>
  )
}

// ------------------------------------------------------------------ FlowDirectEditor (Canvas2D + ImeBridge + FlowDocumentV2 + FormatBar)

function FlowDirectEditor({
  el,
  paper,
  v,
  sub,
  focused,
  onStartMove,
}: {
  el: FlowTextElement
  paper: PaperBase
  v: Viewport
  sub: number
  focused: boolean
  onStartMove: (el: Element, e: React.PointerEvent) => void
}) {
  const imeRef = React.useRef<ImeBridgeHandle>(null)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)
  const formatBarOverlayOpenRef = React.useRef(false)
  const externalFormulaOpenRef = React.useRef(false)
  const blurRafRef = React.useRef<number>(0)
  const glyphVersion = useGlyphCache((s) => s.version)
  const fragmentVersion = useFragmentCache((s) => s.version)
  const doc = useStudio((s) => s.doc)
  const vars = React.useMemo(() => (doc ? variableValues(doc) : {}), [doc])

  const flowDoc = React.useMemo(() => resolveFlowDocV2(el), [el])
  const [rawSel, setRawSel] = React.useState<DocSelection>(() => docEndSelection(flowDoc))
  const [comp, setComp] = React.useState<CompositionState | null>(null)
  const [externalFormulaTarget, setExternalFormulaTarget] = React.useState<FormulaEditTarget | null>(null)
  React.useEffect(() => {
    externalFormulaOpenRef.current = !!externalFormulaTarget
  }, [externalFormulaTarget])
  React.useEffect(() => () => {
    if (blurRafRef.current) cancelAnimationFrame(blurRafRef.current)
  }, [])

  // Restore selection after undo/redo via store's `pendingCaretRestore`
  const pendingCaretRestore = useStudio((s) => s.pendingCaretRestore)
  const [lastRestoreToken, setLastRestoreToken] = React.useState<number | null>(null)
  if (
    pendingCaretRestore &&
    pendingCaretRestore.elId === el.id &&
    pendingCaretRestore.token !== lastRestoreToken
  ) {
    setLastRestoreToken(pendingCaretRestore.token)
    setRawSel(clampSelection(flowDoc, pendingCaretRestore.selection))
  }
  React.useEffect(() => {
    if (pendingCaretRestore && pendingCaretRestore.elId === el.id) {
      useStudio.getState().clearPendingCaretRestore()
    }
  }, [pendingCaretRestore, el.id])

  const sel = React.useMemo(() => clampSelection(flowDoc, rawSel), [flowDoc, rawSel])

  React.useEffect(() => {
    if (focused) {
      useStudio.getState().setTextSelection(el.id, sel)
    }
  }, [focused, el.id, sel])

  const blockOrder = React.useMemo(() => {
    const m = new Map<string, number>()
    flowDoc.blocks.forEach((b, i) => m.set(b.id, i))
    return m
  }, [flowDoc])

  const compOverlay: CompositionOverlay | null = React.useMemo(() => {
    if (!focused || !comp || !comp.text) return null
    return {
      blockId: sel.focus.blockId,
      offset: sel.focus.offset,
      cell: sel.focus.cell,
      text: comp.text,
      selectionEnd: comp.selectionEnd,
    }
  }, [focused, comp, sel.focus.blockId, sel.focus.offset, sel.focus.cell])

  const layout = React.useMemo(() => {
    void glyphVersion
    void fragmentVersion
    return layoutFlowDocV2(el, flowDoc, paper, vars, compOverlay)
  }, [el, flowDoc, paper, vars, compOverlay, glyphVersion, fragmentVersion])

  const selGeom = React.useMemo(() => {
    if (!focused) return { caret: null, rects: [] as SelectionRect[] }
    return computeSelectionGeometry(layout, sub, sel.anchor, sel.focus, blockOrder)
  }, [focused, layout, sub, sel.anchor, sel.focus, blockOrder])

  const anyPageCaret = React.useMemo(() => {
    if (!focused || !isCollapsed(sel)) return null
    if (layout.compositionCaret) return layout.compositionCaret
    return locateCaret(layout, sel.focus)?.caret ?? null
  }, [focused, sel, layout])

  // Auto-follow caret across pages when Enter / ArrowDown / typing overflows onto next page
  React.useLayoutEffect(() => {
    if (!focused || !anyPageCaret) return
    const st = useStudio.getState()
    if (anyPageCaret.page !== sub && st.focusedTextId === el.id) {
      st.setView({ ...st.view, sub: anyPageCaret.page }, true)
    }
  }, [focused, anyPageCaret, sub, el.id])

  // Publish active overlay to Canvas2D `<InkCanvas>`
  React.useLayoutEffect(() => {
    if (!focused) {
      useTextOverlayStore.getState().clearIfMatch(el.id)
      return
    }
    useTextOverlayStore.getState().setOverlay({
      elementId: el.id,
      composition: compOverlay,
      selectionRects: selGeom.rects,
      caret: selGeom.caret,
      focused: true,
    })
  }, [focused, el.id, compOverlay, selGeom.rects, selGeom.caret])

  React.useEffect(() => {
    return () => useTextOverlayStore.getState().clearIfMatch(el.id)
  }, [el.id])

  React.useEffect(() => {
    if (
      focused &&
      !externalFormulaTarget &&
      !formatBarOverlayOpenRef.current &&
      !document.querySelector('[data-radix-popper-content-wrapper]') &&
      !imeRef.current?.isFocused()
    ) {
      imeRef.current?.focus()
    }
  }, [focused, externalFormulaTarget])

  const layoutBoxes = effectiveLayoutBoxes(paper)
  const ox = el.transform.x
  const oy = el.transform.y
  const boxLeft = Math.min(...layoutBoxes.map((box) => box.x_mm))
  const boxTop = Math.min(...layoutBoxes.map((box) => box.y_mm))
  const left = sx(v, boxLeft + ox)
  const top = sy(v, boxTop + oy)
  const width = (Math.max(...layoutBoxes.map((box) => box.x_mm + box.w_mm)) - boxLeft) * v.zoom
  const height = (Math.max(...layoutBoxes.map((box) => box.y_mm + box.h_mm)) - boxTop) * v.zoom

  const caretScreen = React.useMemo(() => {
    if (!focused || !selGeom.caret) return null
    return {
      x: sx(v, selGeom.caret.x + ox) - left,
      y: sy(v, selGeom.caret.y + oy) - top,
      h: selGeom.caret.h * v.zoom,
    }
  }, [focused, selGeom.caret, v, ox, oy, left, top])

  const curBlock = React.useMemo(() => getBlockById(flowDoc, sel.focus.blockId), [flowDoc, sel.focus.blockId])
  const inTable = curBlock?.type === 'table' && !!sel.focus.cell

  const applyTx = React.useCallback(
    (res: TxResult, coalesce?: string) => {
      setRawSel(res.selection)
      if (res.doc !== flowDoc) {
        commitFlowDocument(el.id, res.doc, res.selection, coalesce)
      }
    },
    [el.id, flowDoc],
  )

  const refocusIme = React.useCallback(() => {
    requestAnimationFrame(() => imeRef.current?.focus())
  }, [])

  const toLocalMm = (clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    const canvasX = clientX - rect.left + left
    const canvasY = clientY - rect.top + top
    return {
      x: (canvasX - v.panX) / v.zoom - ox,
      y: (canvasY - v.panY) / v.zoom - oy,
    }
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if ((e.target as HTMLElement).closest('button, input, textarea, [data-word-toolbar], [data-format-bar]')) return
    const st = useStudio.getState()
    if (st.selection.length !== 1 || st.selection[0] !== el.id) st.select([el.id])
    if (st.focusedTextId !== el.id) st.setFocusedTextId(el.id)
    if (e.button !== 0) return

    e.preventDefault()
    imeRef.current?.focus()

    const pt = toLocalMm(e.clientX, e.clientY)
    const hit = hitTestStrokeLayout(layout, sub, pt.x, pt.y)
    if (!hit.anchor) return

    const hitPoint = {
      blockId: hit.point.blockId,
      offset: hit.point.offset,
      ...(hit.point.cell ? { cell: hit.point.cell } : {}),
    }

    // Double-click: open FormulaPopover on math atom/block, else select whole visual line
    if (e.detail >= 2) {
      if (hit.atom && hit.atom.atomicKind === 'math') {
        const blk = getBlockById(flowDoc, hit.atom.blockId)
        const targetRuns =
          blk?.type === 'paragraph'
            ? blk.runs
            : blk?.type === 'table' && hit.atom.cell
              ? blk.rows[hit.atom.cell.row]?.cells[hit.atom.cell.col]?.runs
              : undefined
        const found = targetRuns ? inlineNodeAtOffset(targetRuns, hit.atom.offset) : null
        if (found?.node.type === 'math') {
          setExternalFormulaTarget({
            kind: 'inline',
            targetId: found.node.id,
            latex: found.node.latex,
            block: false,
            border: found.node.border ?? null,
            anchor: { x: e.clientX, y: e.clientY },
          })
          return
        }
      }
      if (hit.atom && hit.atom.atomicKind === 'block') {
        const blk = getBlockById(flowDoc, hit.atom.blockId)
        if (blk?.type === 'math') {
          setExternalFormulaTarget({
            kind: 'block',
            targetId: blk.id,
            latex: blk.latex,
            block: true,
            border: blk.border ?? null,
            anchor: { x: e.clientX, y: e.clientY },
          })
          return
        }
      }
      setRawSel({
        anchor: { blockId: hit.anchor.blockId, offset: hit.anchor.startOffset, cell: hit.anchor.cell },
        focus: { blockId: hit.anchor.blockId, offset: hit.anchor.endOffset, cell: hit.anchor.cell },
      })
      return
    }

    const anchorPt = e.shiftKey ? sel.anchor : hitPoint
    setRawSel({ anchor: anchorPt, focus: hitPoint })

    const onMove = (me: PointerEvent) => {
      const mPt = toLocalMm(me.clientX, me.clientY)
      const mHit = hitTestStrokeLayout(layout, sub, mPt.x, mPt.y)
      if (!mHit.anchor) return
      setRawSel({
        anchor: anchorPt,
        focus: {
          blockId: mHit.point.blockId,
          offset: mHit.point.offset,
          ...(mHit.point.cell ? { cell: mHit.point.cell } : {}),
        },
      })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const handleCommand = React.useCallback(
    (cmd: ImeCommand) => {
      switch (cmd.type) {
        case 'enter':
          applyTx(splitBlock(flowDoc, sel))
          return
        case 'shiftEnter':
          applyTx(insertLineBreak(flowDoc, sel))
          return
        case 'backspace':
          applyTx(deleteBackward(flowDoc, sel), 'delete')
          return
        case 'delete':
          applyTx(deleteForward(flowDoc, sel), 'delete')
          return
        case 'tab':
        case 'shiftTab': {
          const isShift = cmd.type === 'shiftTab'
          if (inTable) {
            applyTx(tableNavigateTab(flowDoc, sel, isShift))
          } else if (curBlock?.type === 'paragraph' && curBlock.list) {
            applyTx(indentList(flowDoc, sel, isShift ? -1 : 1))
          } else if (!isShift) {
            applyTx(insertText(flowDoc, sel, '\t'), 'text')
          }
          return
        }
        case 'escape':
          imeRef.current?.blur()
          useStudio.getState().setFocusedTextId(null)
          useStudio.getState().setTextSelection(null, null)
          ;(document.querySelector('[data-studio-canvas]') as HTMLElement | null)?.focus({ preventScroll: true })
          return
        case 'undo':
          useStudio.getState().undo()
          return
        case 'redo':
          useStudio.getState().redo()
          return
        case 'selectAll':
          setRawSel(selectAllSelection(flowDoc))
          return
        case 'toggleMark':
          applyTx(toggleMark(flowDoc, sel, cmd.mark))
          return
        case 'toggleList':
          applyTx(toggleList(flowDoc, sel, cmd.kind))
          return
        case 'move': {
          const { dir, extend } = cmd
          if (dir === 'docStart') {
            const target = docStartSelection(flowDoc).focus
            setRawSel(extend ? { anchor: sel.anchor, focus: target } : collapsedSelection(target.blockId, target.offset, target.cell))
            return
          }
          if (dir === 'docEnd') {
            const target = docEndSelection(flowDoc).focus
            setRawSel(extend ? { anchor: sel.anchor, focus: target } : collapsedSelection(target.blockId, target.offset, target.cell))
            return
          }
          if (dir === 'left' || dir === 'right') {
            if (!extend && !isCollapsed(sel)) {
              const ord = (blockOrder.get(sel.anchor.blockId) ?? 0) - (blockOrder.get(sel.focus.blockId) ?? 0)
              const anchorFirst = ord < 0 || (ord === 0 && sel.anchor.offset <= sel.focus.offset)
              const target = dir === 'left' ? (anchorFirst ? sel.anchor : sel.focus) : (anchorFirst ? sel.focus : sel.anchor)
              setRawSel(collapsedSelection(target.blockId, target.offset, target.cell))
              return
            }
            const nextPt = dir === 'left' ? stepPointBackward(flowDoc, sel.focus) : stepPointForward(flowDoc, sel.focus)
            setRawSel(extend ? { anchor: sel.anchor, focus: nextPt } : collapsedSelection(nextPt.blockId, nextPt.offset, nextPt.cell))
            return
          }
          if (dir === 'up' || dir === 'down') {
            const res = moveCaretVertical(layout, sel.focus, dir, sel.stickyX)
            if (!res) return
            const nextPt = { blockId: res.point.blockId, offset: res.point.offset, ...(res.point.cell ? { cell: res.point.cell } : {}) }
            setRawSel(
              extend
                ? { anchor: sel.anchor, focus: nextPt, stickyX: res.stickyX }
                : { anchor: nextPt, focus: nextPt, stickyX: res.stickyX },
            )
            return
          }
          if (dir === 'home' || dir === 'end') {
            const res = moveCaretLineEdge(layout, sel.focus, dir)
            if (!res) return
            const nextPt = { blockId: res.point.blockId, offset: res.point.offset, ...(res.point.cell ? { cell: res.point.cell } : {}) }
            setRawSel(extend ? { anchor: sel.anchor, focus: nextPt } : collapsedSelection(nextPt.blockId, nextPt.offset, nextPt.cell))
            return
          }
          if (dir === 'pageUp' || dir === 'pageDown') {
            const res = moveCaretPage(layout, sel.focus, dir, sel.stickyX)
            if (!res) return
            const nextPt = { blockId: res.point.blockId, offset: res.point.offset, ...(res.point.cell ? { cell: res.point.cell } : {}) }
            setRawSel(
              extend
                ? { anchor: sel.anchor, focus: nextPt, stickyX: res.stickyX }
                : { anchor: nextPt, focus: nextPt, stickyX: res.stickyX },
            )
          }
        }
      }
    },
    [applyTx, blockOrder, curBlock, flowDoc, inTable, layout, sel],
  )

  const handleImportFiles = async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    try {
      const r = await importFile(file)
      if (r.kind === 'document') {
        const data = r.data as typeof r.data & { document?: FlowDocumentV2 | null }
        const importedDoc = isFlowDocumentV2(data.document)
          ? data.document
          : legacyToDocV2(data.content, data.format as 'plain' | 'markdown' | 'html')
        const nextSel = docEndSelection(importedDoc)
        setRawSel(nextSel)
        commitFlowDocument(el.id, importedDoc, nextSel)
        if (r.data.warnings?.length) toast.warning(file.name, { description: r.data.warnings.join('；') })
        else toast.success(`已导入 ${file.name}`)
      } else if (r.kind === 'text') {
        const importedDoc = plainToDocV2(r.data.text)
        const nextSel = docEndSelection(importedDoc)
        setRawSel(nextSel)
        commitFlowDocument(el.id, importedDoc, nextSel)
        toast.success(`已导入 ${file.name}`)
      } else {
        toast.error('请选择 .docx / .md / .html / .txt 文件')
      }
    } catch (err) {
      toast.error(`导入失败：${file.name}`, { description: errorMessage(err) })
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const maxToolbarW = Math.max(240, v.width - 24)
  const toolbarW = Math.min(maxToolbarW, Math.max(width, 540))
  const toolbarLeft = Math.max(12 - left, Math.min(0, v.width - 12 - left - toolbarW))
  const toolbarBelow = top < 76

  return (
    <>
      <MoveHandle el={el} left={left} top={top} width={width} maxRight={v.width} onStartMove={onStartMove} />
      <div
        ref={containerRef}
        data-inline-editor={el.id}
        data-page-sub={sub}
        className={cn(
          'pointer-events-auto absolute cursor-text select-none',
          focused ? 'z-20 ring-1 ring-accent/55' : 'z-10',
        )}
        style={{ left, top, width, height }}
        onPointerDown={handlePointerDown}
      >
        <input
          ref={fileRef}
          type="file"
          accept=".docx,.md,.markdown,.html,.htm,.txt"
          className="hidden"
          onChange={(e) => void handleImportFiles(e.currentTarget.files)}
        />

        {/* Hidden IME Bridge positioned at active stroke caret */}
        <ImeBridge
          ref={imeRef}
          caretScreen={caretScreen}
          hasSelection={!isCollapsed(sel)}
          ariaLabel="正文手写路径编辑器"
          onInsertText={(text) => applyTx(insertText(flowDoc, sel, text), 'text')}
          onCompositionUpdate={setComp}
          onCompositionEnd={(committed) => {
            setComp(null)
            if (committed) applyTx(insertText(flowDoc, sel, committed), 'text')
          }}
          onCommand={handleCommand}
          onCopy={(e) => {
            if (isCollapsed(sel)) return
            e.preventDefault()
            writeClipboardData(e.clipboardData, flowDoc, sel)
          }}
          onCut={(e) => {
            if (isCollapsed(sel)) return
            e.preventDefault()
            writeClipboardData(e.clipboardData, flowDoc, sel)
            applyTx(deleteSelection(flowDoc, sel))
          }}
          onPaste={(e) => {
            e.preventDefault()
            const blocks = parseClipboardData(e.clipboardData)
            if (blocks.length) applyTx(insertDocumentFragment(flowDoc, sel, blocks))
          }}
          onFocus={() => {
            if (blurRafRef.current) {
              cancelAnimationFrame(blurRafRef.current)
              blurRafRef.current = 0
            }
            const st = useStudio.getState()
            if (st.selection.length !== 1 || st.selection[0] !== el.id) st.select([el.id])
            if (st.focusedTextId !== el.id) st.setFocusedTextId(el.id)
          }}
          onBlur={(e) => {
            const nextTarget = e.relatedTarget as HTMLElement | null
            if (
              containerRef.current?.contains(nextTarget) ||
              nextTarget?.closest('[data-radix-popper-content-wrapper], [role="menu"], [role="dialog"], [data-format-bar-overlay]') ||
              formatBarOverlayOpenRef.current ||
              externalFormulaOpenRef.current
            ) {
              return
            }
            if (blurRafRef.current) cancelAnimationFrame(blurRafRef.current)
            // Defer blur across Radix DropdownMenu -> Popover focus transitions (where relatedTarget is briefly null)
            blurRafRef.current = requestAnimationFrame(() => {
              blurRafRef.current = 0
              const active = document.activeElement as HTMLElement | null
              const insideContainer = !!active && !!containerRef.current?.contains(active)
              const insideOverlay =
                !!active?.closest('[data-radix-popper-content-wrapper], [role="menu"], [role="dialog"], [data-format-bar-overlay]') ||
                !!document.querySelector('[data-radix-popper-content-wrapper], [data-format-bar-overlay]')
              if (insideContainer || insideOverlay || formatBarOverlayOpenRef.current || externalFormulaOpenRef.current) {
                return
              }
              setComp(null)
              if (useStudio.getState().focusedTextId === el.id) {
                useStudio.getState().setFocusedTextId(null)
              }
            })
          }}
        />

        {/* Unified Word-style FormatBar (with FormulaPopover, ChartPopover & TableBorderPopoverV2) */}
        {focused ? (
          <FormatBar
            elId={el.id}
            doc={flowDoc}
            selection={sel}
            tableGrid={!!el.props.rich_style?.table_hlines}
            compact
            onApply={applyTx}
            onImportClick={() => fileRef.current?.click()}
            onRefocus={refocusIme}
            onPointerDown={(e) => e.stopPropagation()}
            externalFormulaTarget={externalFormulaTarget}
            onClearExternalFormulaTarget={() => setExternalFormulaTarget(null)}
            onOverlayOpenChange={(open) => {
              formatBarOverlayOpenRef.current = open
              if (open && blurRafRef.current) {
                cancelAnimationFrame(blurRafRef.current)
                blurRafRef.current = 0
              }
            }}
            className="mat-thin absolute z-30 border border-separator/80 bg-bg-elevated/95 shadow-lg backdrop-blur-md"
            style={{
              ...(toolbarBelow ? { top: '100%', marginTop: 6 } : { bottom: '100%', marginBottom: 6 }),
              left: toolbarLeft,
              width: toolbarW,
              maxWidth: maxToolbarW,
            }}
          />
        ) : null}
      </div>
    </>
  )
}

// ------------------------------------------------------------------ TextDirectEditor (Free TextElement via Canvas2D + ImeBridge)

function TextDirectEditor({
  el,
  v,
  focused,
  onStartMove,
}: {
  el: TextElement
  v: Viewport
  focused: boolean
  onStartMove: (el: Element, e: React.PointerEvent) => void
}) {
  const imeRef = React.useRef<ImeBridgeHandle>(null)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const glyphVersion = useGlyphCache((s) => s.version)
  const doc = useStudio((s) => s.doc)
  const vars = React.useMemo(() => (doc ? variableValues(doc) : {}), [doc])
  const text = el.props.text ?? ''

  const [selPos, setSelPos] = React.useState<{ anchor: number; focus: number; stickyX?: number }>({
    anchor: text.length,
    focus: text.length,
  })
  const [comp, setComp] = React.useState<CompositionState | null>(null)

  const clampedAnchor = Math.max(0, Math.min(selPos.anchor, text.length))
  const clampedFocus = Math.max(0, Math.min(selPos.focus, text.length))
  const blockOrder = React.useMemo(() => new Map([[el.id, 0]]), [el.id])

  const compOverlay: CompositionOverlay | null = React.useMemo(() => {
    if (!focused || !comp || !comp.text) return null
    return {
      blockId: el.id,
      offset: clampedFocus,
      text: comp.text,
      selectionEnd: comp.selectionEnd,
    }
  }, [focused, comp, el.id, clampedFocus])

  const layout = React.useMemo(() => {
    void glyphVersion
    return layoutFreeTextStrokes(el, vars, compOverlay)
  }, [el, vars, compOverlay, glyphVersion])

  const selGeom = React.useMemo(() => {
    if (!focused) return { caret: null, rects: [] as SelectionRect[] }
    return computeSelectionGeometry(
      layout,
      0,
      { blockId: el.id, offset: clampedAnchor },
      { blockId: el.id, offset: clampedFocus },
      blockOrder,
    )
  }, [focused, layout, el.id, clampedAnchor, clampedFocus, blockOrder])

  React.useLayoutEffect(() => {
    if (!focused) {
      useTextOverlayStore.getState().clearIfMatch(el.id)
      return
    }
    useTextOverlayStore.getState().setOverlay({
      elementId: el.id,
      composition: compOverlay,
      selectionRects: selGeom.rects,
      caret: selGeom.caret,
      focused: true,
    })
  }, [focused, el.id, compOverlay, selGeom.rects, selGeom.caret])

  React.useEffect(() => {
    return () => useTextOverlayStore.getState().clearIfMatch(el.id)
  }, [el.id])

  React.useEffect(() => {
    if (focused && !imeRef.current?.isFocused()) {
      imeRef.current?.focus()
    }
  }, [focused])

  const ox = el.transform.x
  const oy = el.transform.y
  const left = sx(v, ox)
  const top = sy(v, oy)
  const width = Math.max(80, (el.props.box?.w ?? 80) * v.zoom)
  const height = Math.max(
    28,
    (el.props.box?.h ?? el.props.size_mm * el.props.line_height * Math.max(1, text.split('\n').length)) * v.zoom,
  )

  const caretScreen = React.useMemo(() => {
    if (!focused || !selGeom.caret) return null
    return {
      x: selGeom.caret.x * v.zoom,
      y: selGeom.caret.y * v.zoom,
      h: selGeom.caret.h * v.zoom,
    }
  }, [focused, selGeom.caret, v.zoom])

  const replaceRange = React.useCallback(
    (insert: string, coalesce?: string) => {
      const lo = Math.min(clampedAnchor, clampedFocus)
      const hi = Math.max(clampedAnchor, clampedFocus)
      const next = text.slice(0, lo) + insert + text.slice(hi)
      const nextPos = lo + insert.length
      setSelPos({ anchor: nextPos, focus: nextPos })
      commitFreeText(el.id, next, coalesce)
    },
    [clampedAnchor, clampedFocus, el.id, text],
  )

  const toLocalMm = (clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return {
      x: (clientX - rect.left) / v.zoom,
      y: (clientY - rect.top) / v.zoom,
    }
  }

  return (
    <>
      <MoveHandle el={el} left={left} top={top} width={width} maxRight={v.width} onStartMove={onStartMove} />
      <div
        ref={containerRef}
        data-inline-editor={el.id}
        className={cn(
          'pointer-events-auto absolute cursor-text select-none',
          focused ? 'z-20 ring-1 ring-accent/55' : 'z-10',
        )}
        style={{ left, top, width, height }}
        onPointerDown={(e) => {
          e.stopPropagation()
          const st = useStudio.getState()
          if (st.selection.length !== 1 || st.selection[0] !== el.id) st.select([el.id])
          if (st.focusedTextId !== el.id) st.setFocusedTextId(el.id)
          if (e.button !== 0) return
          e.preventDefault()
          imeRef.current?.focus()
          const pt = toLocalMm(e.clientX, e.clientY)
          const hit = hitTestStrokeLayout(layout, 0, pt.x, pt.y)
          if (e.detail >= 2 && hit.anchor) {
            setSelPos({ anchor: hit.anchor.startOffset, focus: hit.anchor.endOffset })
            return
          }
          const anchor = e.shiftKey ? clampedAnchor : hit.point.offset
          setSelPos({ anchor, focus: hit.point.offset })
          const onMove = (me: PointerEvent) => {
            const mPt = toLocalMm(me.clientX, me.clientY)
            const mHit = hitTestStrokeLayout(layout, 0, mPt.x, mPt.y)
            setSelPos({ anchor, focus: mHit.point.offset })
          }
          const onUp = () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
          }
          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <ImeBridge
          ref={imeRef}
          caretScreen={caretScreen}
          hasSelection={clampedAnchor !== clampedFocus}
          ariaLabel="文本框内容"
          onInsertText={(inserted) => replaceRange(inserted, 'text')}
          onCompositionUpdate={setComp}
          onCompositionEnd={(committed) => {
            setComp(null)
            if (committed) replaceRange(committed, 'text')
          }}
          onCopy={(e) => {
            if (clampedAnchor === clampedFocus) return
            e.preventDefault()
            const lo = Math.min(clampedAnchor, clampedFocus)
            const hi = Math.max(clampedAnchor, clampedFocus)
            e.clipboardData.setData('text/plain', text.slice(lo, hi))
          }}
          onCut={(e) => {
            if (clampedAnchor === clampedFocus) return
            e.preventDefault()
            const lo = Math.min(clampedAnchor, clampedFocus)
            const hi = Math.max(clampedAnchor, clampedFocus)
            e.clipboardData.setData('text/plain', text.slice(lo, hi))
            replaceRange('')
          }}
          onPaste={(e) => {
            e.preventDefault()
            const pasted = e.clipboardData.getData('text/plain')
            if (pasted) replaceRange(pasted.replace(/\r\n?/g, '\n'))
          }}
          onCommand={(cmd) => {
            if (cmd.type === 'enter' || cmd.type === 'shiftEnter') {
              replaceRange('\n')
              return
            }
            if (cmd.type === 'tab') {
              replaceRange('\t', 'text')
              return
            }
            if (cmd.type === 'backspace') {
              if (clampedAnchor !== clampedFocus) {
                replaceRange('', 'delete')
              } else if (clampedFocus > 0) {
                const next = text.slice(0, clampedFocus - 1) + text.slice(clampedFocus)
                setSelPos({ anchor: clampedFocus - 1, focus: clampedFocus - 1 })
                commitFreeText(el.id, next, 'delete')
              }
              return
            }
            if (cmd.type === 'delete') {
              if (clampedAnchor !== clampedFocus) {
                replaceRange('', 'delete')
              } else if (clampedFocus < text.length) {
                const next = text.slice(0, clampedFocus) + text.slice(clampedFocus + 1)
                commitFreeText(el.id, next, 'delete')
              }
              return
            }
            if (cmd.type === 'selectAll') {
              setSelPos({ anchor: 0, focus: text.length })
              return
            }
            if (cmd.type === 'undo') {
              useStudio.getState().undo()
              return
            }
            if (cmd.type === 'redo') {
              useStudio.getState().redo()
              return
            }
            if (cmd.type === 'escape') {
              imeRef.current?.blur()
              useStudio.getState().setFocusedTextId(null)
              ;(document.querySelector('[data-studio-canvas]') as HTMLElement | null)?.focus({ preventScroll: true })
              return
            }
            if (cmd.type === 'move') {
              const { dir, extend } = cmd
              if (dir === 'left') {
                const next = Math.max(0, clampedFocus - 1)
                setSelPos({ anchor: extend ? clampedAnchor : next, focus: next })
              } else if (dir === 'right') {
                const next = Math.min(text.length, clampedFocus + 1)
                setSelPos({ anchor: extend ? clampedAnchor : next, focus: next })
              } else if (dir === 'up' || dir === 'down') {
                const res = moveCaretVertical(layout, { blockId: el.id, offset: clampedFocus }, dir, selPos.stickyX)
                if (res) {
                  setSelPos({
                    anchor: extend ? clampedAnchor : res.point.offset,
                    focus: res.point.offset,
                    stickyX: res.stickyX,
                  })
                }
              } else if (dir === 'home' || dir === 'end') {
                const res = moveCaretLineEdge(layout, { blockId: el.id, offset: clampedFocus }, dir)
                if (res) {
                  setSelPos({ anchor: extend ? clampedAnchor : res.point.offset, focus: res.point.offset })
                }
              } else if (dir === 'docStart') {
                setSelPos({ anchor: extend ? clampedAnchor : 0, focus: 0 })
              } else if (dir === 'docEnd') {
                setSelPos({ anchor: extend ? clampedAnchor : text.length, focus: text.length })
              }
            }
          }}
          onFocus={() => {
            const st = useStudio.getState()
            if (st.selection.length !== 1 || st.selection[0] !== el.id) st.select([el.id])
            if (st.focusedTextId !== el.id) st.setFocusedTextId(el.id)
          }}
          onBlur={() => {
            setComp(null)
            if (useStudio.getState().focusedTextId === el.id) {
              useStudio.getState().setFocusedTextId(null)
            }
          }}
        />
      </div>
    </>
  )
}
