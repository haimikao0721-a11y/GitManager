import type { Terminal } from '@xterm/xterm'
import type { MessageKey } from '@/lib/i18n'
import { clipboardEventFiles, nativeFilePath, saveAttachmentFile } from '@/lib/terminalMedia'

type ToastFn = (kind: 'error', title: string, description?: string) => void
type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string

export interface TerminalClipboardDeps {
  term: Terminal
  container: HTMLElement
  isPasteBusy: () => boolean
  atRouter: { handlePaste: (text: string) => void }
  addAttachmentPaths: (paths: string[]) => void
  copySelection: (notify?: boolean) => Promise<boolean>
  pasteFromClipboard: () => Promise<void>
  setSearchOpen: (open: boolean) => void
  toast: ToastFn
  t: TranslateFn
}

/**
 * Wires terminal copy/paste: xterm key bindings (Shift+Insert, Ctrl+Insert,
 * Ctrl+F/C/V) plus DOM clipboard fallbacks for WebView2 context menus.
 */
export function attachTerminalClipboard(deps: TerminalClipboardDeps): () => void {
  const {
    term,
    container,
    isPasteBusy,
    atRouter,
    addAttachmentPaths,
    copySelection,
    pasteFromClipboard,
    setSearchOpen,
    toast,
    t
  } = deps

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    if (event.altKey) return true

    // Shift+Insert / Ctrl+Insert are classic terminal paste/copy shortcuts.
    if (event.shiftKey && event.code === 'Insert') {
      event.preventDefault()
      void pasteFromClipboard()
      return false
    }
    if (event.ctrlKey && event.code === 'Insert') {
      event.preventDefault()
      void copySelection()
      return false
    }

    const modifier = event.ctrlKey || event.metaKey
    if (!modifier) return true

    if (event.code === 'KeyF' && !event.shiftKey) {
      event.preventDefault()
      setSearchOpen(true)
      return false
    }

    if (event.code === 'KeyC') {
      // Ctrl+C with a selection copies; without a selection it stays SIGINT.
      if (term.hasSelection()) {
        event.preventDefault()
        void copySelection()
        return false
      }
      return true
    }

    if (event.code === 'KeyV') {
      event.preventDefault()
      void pasteFromClipboard()
      return false
    }

    return true
  })

  // DOM fallbacks also cover context-menu paste / browser-driven copy, where
  // navigator.clipboard may be blocked inside WebView2.
  const handleCopyEvent = (event: ClipboardEvent) => {
    const selection = term.getSelection()
    if (!selection) return
    event.clipboardData?.setData('text/plain', selection)
    event.preventDefault()
    event.stopPropagation()
  }
  const handlePasteEvent = (event: ClipboardEvent) => {
    if (isPasteBusy()) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const files = clipboardEventFiles(event.clipboardData)
    if (files.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      void (async () => {
        const saved: string[] = []
        let failed = ''
        for (const file of files) {
          try {
            saved.push(nativeFilePath(file) || (await saveAttachmentFile(file)))
          } catch (error) {
            failed = error instanceof Error ? error.message : 'save-failed'
          }
        }
        if (saved.length > 0) addAttachmentPaths(saved)
        if (failed) {
          toast(
            'error',
            failed === 'too-large' ? t('terminalMediaTooLarge') : t('terminalMediaSaveFailed'),
            failed === 'too-large' || failed === 'save-failed' ? undefined : failed
          )
        }
        term.focus()
      })()
      return
    }
    const text = event.clipboardData?.getData('text/plain')
    if (!text) return
    event.preventDefault()
    event.stopPropagation()
    atRouter.handlePaste(text)
    term.focus()
  }
  container.addEventListener('copy', handleCopyEvent, true)
  container.addEventListener('paste', handlePasteEvent, true)

  return () => {
    container.removeEventListener('copy', handleCopyEvent, true)
    container.removeEventListener('paste', handlePasteEvent, true)
  }
}

export interface TerminalFileDropDeps {
  term: Terminal
  dropTarget: HTMLElement
  addAttachmentPaths: (paths: string[]) => void
  setMediaDragOver: (over: boolean) => void
  toast: ToastFn
  t: TranslateFn
}

/**
 * Wires drag/drop of files onto the terminal. Dropped files are copied into
 * the attachment store and staged for the next agent prompt.
 */
export function attachTerminalFileDrop(deps: TerminalFileDropDeps): () => void {
  const { term, dropTarget, addAttachmentPaths, setMediaDragOver, toast, t } = deps
  const dragHasFiles = (event: DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes('Files')
  let mediaDragDepth = 0
  const handleMediaDragEnter = (event: DragEvent) => {
    if (!dragHasFiles(event)) return
    event.preventDefault()
    mediaDragDepth += 1
    setMediaDragOver(true)
  }
  const handleMediaDragOver = (event: DragEvent) => {
    if (!dragHasFiles(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }
  const handleMediaDragLeave = (event: DragEvent) => {
    if (!dragHasFiles(event)) return
    mediaDragDepth = Math.max(0, mediaDragDepth - 1)
    if (mediaDragDepth === 0) setMediaDragOver(false)
  }
  const handleMediaDrop = (event: DragEvent) => {
    if (!dragHasFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    mediaDragDepth = 0
    setMediaDragOver(false)
    const files = Array.from(event.dataTransfer?.files ?? []).slice(0, 32)
    void (async () => {
      const saved: string[] = []
      let failed = ''
      for (const file of files) {
        try {
          saved.push(nativeFilePath(file) || (await saveAttachmentFile(file)))
        } catch (error) {
          failed = error instanceof Error ? error.message : 'save-failed'
        }
      }
      if (saved.length > 0) addAttachmentPaths(saved)
      if (failed) {
        toast(
          'error',
          failed === 'too-large' ? t('terminalMediaTooLarge') : t('terminalMediaSaveFailed'),
          failed === 'too-large' || failed === 'save-failed' ? undefined : failed
        )
      }
      term.focus()
    })()
  }
  dropTarget.addEventListener('dragenter', handleMediaDragEnter, true)
  dropTarget.addEventListener('dragover', handleMediaDragOver, true)
  dropTarget.addEventListener('dragleave', handleMediaDragLeave, true)
  dropTarget.addEventListener('drop', handleMediaDrop, true)

  return () => {
    dropTarget.removeEventListener('dragenter', handleMediaDragEnter, true)
    dropTarget.removeEventListener('dragover', handleMediaDragOver, true)
    dropTarget.removeEventListener('dragleave', handleMediaDragLeave, true)
    dropTarget.removeEventListener('drop', handleMediaDrop, true)
    setMediaDragOver(false)
  }
}
