/**
 * Hidden `<textarea>` IME & keyboard bridge for the Canvas2D stroke editor.
 *
 * Replaces `contentEditable` completely:
 * - Positions a `1px x 1px` transparent `<textarea>` at the exact screen `(x, y + h)` of the
 *   active stroke caret so OS Chinese/Japanese/Korean IME candidate windows track the caret.
 * - Captures `compositionstart` / `compositionupdate` / `compositionend` for live inline
 *   pre-edit stroke preview on Canvas2D without corrupting undo history.
 * - Captures `beforeinput` / `input` for direct text insertion, `keydown` for Word-like
 *   navigation/editing/formatting commands, and native `copy` / `cut` / `paste` events.
 */
import * as React from 'react'
import { isMac } from '@/lib/platform'

export interface CompositionState {
  text: string
  selectionStart: number
  selectionEnd: number
}

export type MoveDirection =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'home'
  | 'end'
  | 'pageUp'
  | 'pageDown'
  | 'docStart'
  | 'docEnd'

export type ImeCommand =
  | { type: 'enter' }
  | { type: 'shiftEnter' }
  | { type: 'backspace'; word?: boolean }
  | { type: 'delete'; word?: boolean }
  | { type: 'move'; dir: MoveDirection; extend: boolean; word?: boolean }
  | { type: 'tab' }
  | { type: 'shiftTab' }
  | { type: 'escape' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'selectAll' }
  | { type: 'toggleMark'; mark: 'bold' | 'italic' | 'underline' | 'strike' }
  | { type: 'toggleList'; kind: 'bullet' | 'ordered' }

export interface ImeBridgeHandle {
  focus: () => void
  blur: () => void
  isFocused: () => boolean
  getElement: () => HTMLTextAreaElement | null
}

export interface ImeBridgeProps {
  /** Caret position in container-local screen px (top-left of caret + height). */
  caretScreen: { x: number; y: number; h: number } | null
  /** True when the document has a non-collapsed selection (enables native Copy/Cut events). */
  hasSelection: boolean
  /** Accessible label for screen readers. */
  ariaLabel?: string
  disabled?: boolean
  onInsertText: (text: string) => void
  onCompositionStart?: () => void
  onCompositionUpdate?: (state: CompositionState | null) => void
  onCompositionEnd?: (committedText: string) => void
  onCommand: (cmd: ImeCommand) => void
  onCopy?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  onCut?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  onFocus?: () => void
  onBlur?: (e: React.FocusEvent<HTMLTextAreaElement>) => void
}

const SELECTION_SENTINEL = ' '

export const ImeBridge = React.forwardRef<ImeBridgeHandle, ImeBridgeProps>(function ImeBridge(
  {
    caretScreen,
    hasSelection,
    ariaLabel = '手写路径文本编辑器',
    disabled = false,
    onInsertText,
    onCompositionStart,
    onCompositionUpdate,
    onCompositionEnd,
    onCommand,
    onCopy,
    onCut,
    onPaste,
    onFocus,
    onBlur,
  },
  ref,
) {
  const taRef = React.useRef<HTMLTextAreaElement>(null)
  const composingRef = React.useRef(false)
  const justEndedCompositionRef = React.useRef(false)
  const sentinelActiveRef = React.useRef(false)
  const handledBeforeInputRef = React.useRef(false)

  const clearTextarea = React.useCallback(() => {
    const ta = taRef.current
    if (!ta) return
    sentinelActiveRef.current = false
    if (ta.value !== '') ta.value = ''
  }, [])

  const syncSelectionSentinel = React.useCallback(() => {
    const ta = taRef.current
    if (!ta || composingRef.current || document.activeElement !== ta) return
    if (hasSelection) {
      sentinelActiveRef.current = true
      if (ta.value !== SELECTION_SENTINEL) ta.value = SELECTION_SENTINEL
      try {
        ta.setSelectionRange(0, SELECTION_SENTINEL.length)
      } catch {
        /* ignore */
      }
    } else if (sentinelActiveRef.current) {
      clearTextarea()
    }
  }, [hasSelection, clearTextarea])

  React.useEffect(() => {
    syncSelectionSentinel()
  }, [syncSelectionSentinel])

  React.useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        const ta = taRef.current
        if (!ta) return
        ta.focus({ preventScroll: true })
        syncSelectionSentinel()
      },
      blur: () => {
        taRef.current?.blur()
      },
      isFocused: () => {
        const ta = taRef.current
        return !!ta && document.activeElement === ta
      },
      getElement: () => taRef.current,
    }),
    [syncSelectionSentinel],
  )

  // Native `beforeinput` listener (React synthetic onBeforeInput does not expose `inputType` consistently)
  React.useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    const handleBeforeInput = (e: InputEvent) => {
      if (disabled) {
        e.preventDefault()
        return
      }
      if (composingRef.current || e.isComposing) return
      const inputType = e.inputType
      if (inputType === 'insertCompositionText' || inputType === 'deleteCompositionText') {
        return
      }
      if (inputType === 'insertText' && typeof e.data === 'string' && e.data.length > 0) {
        e.preventDefault()
        handledBeforeInputRef.current = true
        clearTextarea()
        onInsertText(e.data)
        queueMicrotask(() => {
          handledBeforeInputRef.current = false
        })
        return
      }
      if (inputType === 'insertLineBreak') {
        e.preventDefault()
        clearTextarea()
        onCommand({ type: 'shiftEnter' })
        return
      }
      if (inputType === 'insertParagraph') {
        e.preventDefault()
        clearTextarea()
        onCommand({ type: 'enter' })
        return
      }
      if (inputType === 'deleteContentBackward' || inputType === 'deleteWordBackward') {
        e.preventDefault()
        clearTextarea()
        onCommand({ type: 'backspace', word: inputType === 'deleteWordBackward' })
        return
      }
      if (inputType === 'deleteContentForward' || inputType === 'deleteWordForward') {
        e.preventDefault()
        clearTextarea()
        onCommand({ type: 'delete', word: inputType === 'deleteWordForward' })
      }
    }
    ta.addEventListener('beforeinput', handleBeforeInput)
    return () => ta.removeEventListener('beforeinput', handleBeforeInput)
  }, [disabled, clearTextarea, onInsertText, onCommand])

  const handleCompositionStart = () => {
    composingRef.current = true
    justEndedCompositionRef.current = false
    clearTextarea()
    onCompositionStart?.()
    onCompositionUpdate?.({ text: '', selectionStart: 0, selectionEnd: 0 })
  }

  const handleCompositionUpdate = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    const ta = e.currentTarget
    const text = typeof e.data === 'string' ? e.data : ta.value
    onCompositionUpdate?.({
      text,
      selectionStart: ta.selectionStart ?? text.length,
      selectionEnd: ta.selectionEnd ?? text.length,
    })
  }

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false
    justEndedCompositionRef.current = true
    const committed = typeof e.data === 'string' && e.data.length > 0 ? e.data : e.currentTarget.value
    clearTextarea()
    onCompositionUpdate?.(null)
    if (onCompositionEnd) {
      onCompositionEnd(committed)
    } else if (committed) {
      onInsertText(committed)
    }
    queueMicrotask(() => {
      justEndedCompositionRef.current = false
      syncSelectionSentinel()
    })
  }

  const handleInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    if (disabled) {
      clearTextarea()
      return
    }
    if (composingRef.current || justEndedCompositionRef.current || handledBeforeInputRef.current) {
      return
    }
    const ta = e.currentTarget
    let val = ta.value
    if (sentinelActiveRef.current) {
      sentinelActiveRef.current = false
      if (val === SELECTION_SENTINEL) {
        clearTextarea()
        return
      }
      if (val.startsWith(SELECTION_SENTINEL) && val.length > 1) {
        val = val.slice(SELECTION_SENTINEL.length)
      }
    }
    clearTextarea()
    if (val.length > 0) {
      onInsertText(val)
    }
    syncSelectionSentinel()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return

    const mod = isMac ? e.metaKey : e.ctrlKey
    const alt = e.altKey
    const shift = e.shiftKey
    const key = e.key
    const lower = key.toLowerCase()

    // Let native copy / cut / paste flow to clipboard handlers
    if (mod && !alt && (lower === 'c' || lower === 'x' || lower === 'v')) {
      return
    }

    if (mod && !alt) {
      if (lower === 'z') {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: shift ? 'redo' : 'undo' })
        return
      }
      if (lower === 'y' && !shift) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'redo' })
        return
      }
      if (lower === 'a' && !shift) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'selectAll' })
        return
      }
      if (lower === 'b' && !shift) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'toggleMark', mark: 'bold' })
        return
      }
      if (lower === 'i' && !shift) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'toggleMark', mark: 'italic' })
        return
      }
      if (lower === 'u' && !shift) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'toggleMark', mark: 'underline' })
        return
      }
      if (lower === 'x' && shift) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'toggleMark', mark: 'strike' })
        return
      }
      if (shift && (key === '7' || key === '&')) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'toggleList', kind: 'ordered' })
        return
      }
      if (shift && (key === '8' || key === '*')) {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'toggleList', kind: 'bullet' })
        return
      }
      if (key === 'Home') {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'move', dir: 'docStart', extend: shift })
        return
      }
      if (key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        onCommand({ type: 'move', dir: 'docEnd', extend: shift })
        return
      }
    }

    if (key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: shift ? 'shiftEnter' : 'enter' })
      return
    }
    if (key === 'Backspace') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'backspace', word: isMac ? alt : mod })
      return
    }
    if (key === 'Delete') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'delete', word: isMac ? alt : mod })
      return
    }
    if (key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: shift ? 'shiftTab' : 'tab' })
      return
    }
    if (key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'escape' })
      return
    }

    const wordMod = isMac ? alt : mod
    if (key === 'ArrowLeft') {
      e.preventDefault()
      e.stopPropagation()
      if (isMac && e.metaKey) onCommand({ type: 'move', dir: 'home', extend: shift })
      else onCommand({ type: 'move', dir: 'left', extend: shift, word: wordMod })
      return
    }
    if (key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      if (isMac && e.metaKey) onCommand({ type: 'move', dir: 'end', extend: shift })
      else onCommand({ type: 'move', dir: 'right', extend: shift, word: wordMod })
      return
    }
    if (key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      if (isMac && e.metaKey) onCommand({ type: 'move', dir: 'docStart', extend: shift })
      else onCommand({ type: 'move', dir: 'up', extend: shift })
      return
    }
    if (key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      if (isMac && e.metaKey) onCommand({ type: 'move', dir: 'docEnd', extend: shift })
      else onCommand({ type: 'move', dir: 'down', extend: shift })
      return
    }
    if (key === 'Home') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'move', dir: 'home', extend: shift })
      return
    }
    if (key === 'End') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'move', dir: 'end', extend: shift })
      return
    }
    if (key === 'PageUp') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'move', dir: 'pageUp', extend: shift })
      return
    }
    if (key === 'PageDown') {
      e.preventDefault()
      e.stopPropagation()
      onCommand({ type: 'move', dir: 'pageDown', extend: shift })
    }
  }

  const left = caretScreen ? Math.round(caretScreen.x) : 0
  const top = caretScreen ? Math.round(caretScreen.y + caretScreen.h) : 0

  return React.createElement('textarea', {
    ref: taRef,
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': ariaLabel,
    'data-ime-bridge': 'true',
    'data-ink-ime': 'true',
    tabIndex: -1,
    autoCapitalize: 'off',
    autoCorrect: 'off',
    autoComplete: 'off',
    spellCheck: false,
    disabled,
    onCompositionStart: handleCompositionStart,
    onCompositionUpdate: handleCompositionUpdate,
    onCompositionEnd: handleCompositionEnd,
    onInput: handleInput,
    onKeyDown: handleKeyDown,
    onCopy: (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      onCopy?.(e)
    },
    onCut: (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      onCut?.(e)
    },
    onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      onPaste?.(e)
      queueMicrotask(clearTextarea)
    },
    onFocus: () => {
      syncSelectionSentinel()
      onFocus?.()
    },
    onBlur: (e: React.FocusEvent<HTMLTextAreaElement>) => {
      if (composingRef.current) {
        composingRef.current = false
        onCompositionUpdate?.(null)
      }
      clearTextarea()
      onBlur?.(e)
    },
    style: {
      position: 'absolute',
      left,
      top,
      width: 1,
      height: 1,
      opacity: 0,
      pointerEvents: 'none',
      resize: 'none',
      overflow: 'hidden',
      border: 0,
      padding: 0,
      margin: 0,
      outline: 'none',
      background: 'transparent',
      color: 'transparent',
      caretColor: 'transparent',
      fontSize: 16,
      lineHeight: 1,
      zIndex: 40,
    } as React.CSSProperties,
  })
})
