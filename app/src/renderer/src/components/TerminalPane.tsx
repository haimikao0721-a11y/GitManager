import { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { TerminalSearchBar } from '@/components/TerminalSearchBar'
import { TerminalMediaBar } from '@/components/TerminalMediaBar'
import { attachTerminalClipboard, attachTerminalFileDrop } from '@/lib/terminalInput'
import type { AgentAttachment, TerminalTab } from '@/types/api'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { TerminalLayoutRect } from '@/lib/terminalLayout'
import {
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  transparentColorHex
} from '@/lib/terminalAppearance'
import { createTerminalAgentRuntime } from '@/lib/terminalAgentRuntime'
import { readTerminalScreenReaderMode, TERMINAL_A11Y_EVENT } from '@/lib/terminalA11y'
import { writeClipboardText } from '@/lib/clipboard'
import { cn } from '@/lib/utils'
import '@xterm/xterm/css/xterm.css'

export const TERMINAL_RECOVER_EVENT = 'gitmgr:terminal-recover'
export const TERMINAL_CLIPBOARD_EVENT = 'gitmgr:terminal-clipboard'

export interface TerminalRecoverDetail {
  repoPath?: string
  tabId?: string
  action: 'refresh' | 'reset'
}

export interface TerminalClipboardDetail {
  repoPath?: string
  tabId?: string
  action: 'copy' | 'paste'
  notify?: boolean
}

interface AppliedTerminalOptions {
  fontFamily: string
  fontSize: number
  lineHeight: number
  letterSpacing: number
  scrollback: number
  theme: ReturnType<typeof resolveTerminalTheme> & { background: string }
}

function forceRecalculateMetrics(term: Terminal, opts: AppliedTerminalOptions) {
  try {
    const tempSpacing = opts.letterSpacing === 0 ? 1 : 0
    term.options.fontFamily = opts.fontFamily
    term.options.fontSize = opts.fontSize
    term.options.lineHeight = opts.lineHeight
    term.options.letterSpacing = tempSpacing
    term.options.letterSpacing = opts.letterSpacing
    term.options.theme = opts.theme
    term.clearTextureAtlas()
  } catch {
    // Keep previous metrics if runtime font option update fails.
  }
}

export function TerminalPane({
  tab,
  visible,
  active,
  rect,
  onActivate
}: {
  tab: TerminalTab
  visible: boolean
  active: boolean
  rect?: TerminalLayoutRect
  onActivate?: () => void
}) {
  const theme = useAppStore((state) => state.config?.settings.theme ?? 'dark')
  const rawTerminalAppearance = useAppStore((state) => state.config?.settings.terminalAppearance)
  const appearance = useMemo(
    () => normalizeTerminalAppearance(rawTerminalAppearance),
    [rawTerminalAppearance]
  )
  const resolvedTheme = useMemo(() => resolveTerminalTheme(appearance, theme), [appearance, theme])
  const xtermTheme = useMemo(
    () => ({
      ...resolvedTheme,
      background: transparentColorHex(resolvedTheme.background || '#0f1013')
    }),
    [resolvedTheme]
  )
  const markTerminalExited = useAppStore((state) => state.markTerminalExited)
  const toast = useAppStore((state) => state.toast)
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const [mediaDragOver, setMediaDragOver] = useState(false)
  const [stagedMedia, setStagedMedia] = useState<AgentAttachment[]>([])
  const [mediaTarget, setMediaTarget] = useState<'agent' | 'shell'>('shell')
  const mediaActionsRef = useRef<{ remove: (path: string) => void } | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const visibleRef = useRef(visible && active)
  const activeRef = useRef(active)
  const runningRef = useRef(tab.running)
  const openedRef = useRef(false)
  const pendingOutputRef = useRef<string[]>([])
  const desiredOptionsRef = useRef<AppliedTerminalOptions>({
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight,
    letterSpacing: appearance.letterSpacing,
    scrollback: appearance.scrollback,
    theme: xtermTheme
  })
  const appliedOptionsRef = useRef(desiredOptionsRef.current)
  const lastPtySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const resizeTimerRef = useRef<number>(0)
  const fontEpochRef = useRef<number>(0)
  const ensureOpenedRef = useRef<(() => void) | null>(null)
  const errorShownRef = useRef(false)
  const agentModeRef = useRef(false)
  const pendingPtySizeRef = useRef<{ cols: number; rows: number } | null>(null)

  desiredOptionsRef.current = {
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight,
    letterSpacing: appearance.letterSpacing,
    scrollback: appearance.scrollback,
    theme: xtermTheme
  }
  activeRef.current = active
  runningRef.current = tab.running

  useEffect(() => {
    visibleRef.current = visible && active
  }, [active, visible])

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ enabled?: boolean }>).detail
      if (terminalRef.current && detail) {
        terminalRef.current.options.screenReaderMode = detail.enabled === true
      }
    }
    window.addEventListener(TERMINAL_A11Y_EVENT, handler)
    return () => window.removeEventListener(TERMINAL_A11Y_EVENT, handler)
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const initial = desiredOptionsRef.current
    const osBuild = useAppStore.getState().system?.osBuild ?? 0
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: initial.fontFamily,
      fontSize: initial.fontSize,
      lineHeight: initial.lineHeight,
      letterSpacing: initial.letterSpacing,
      scrollback: initial.scrollback,
      // Off by default: xterm's screen-reader mode routes input through the
      // accessibility tree and breaks IME composition in WebView2/Chromium.
      // Users who need it can enable it in Settings.
      screenReaderMode: readTerminalScreenReaderMode(),
      rightClickSelectsWord: true,
      allowTransparency: true,
      // ConPTY needs xterm's Windows PTY workarounds; without these, resizing
      // and redraws can leave stale rows or lose scrollback data.
      windowsPty:
        osBuild >= 21376
          ? { backend: 'conpty', buildNumber: osBuild }
          : { backend: 'conpty' },
      theme: initial.theme
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    const search = new SearchAddon()
    term.loadAddon(search)
    searchRef.current = search
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        void window.api.openExternal(uri).catch(() => undefined)
      })
    )
    // xterm's WebGL renderer can leave stale glyphs when the terminal is
    // transparent over a background image (notably on WebView2/ConPTY).
    // Keep the canvas renderer for translucent/background-image terminals.
    const useWebgl = !appearance.backgroundImage && appearance.opacity >= 100
    if (useWebgl) {
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => webgl.dispose())
        term.loadAddon(webgl)
      } catch {
        // Software rendering / restricted WebGL: xterm's canvas renderer remains.
      }
    }
    terminalRef.current = term
    fitRef.current = fit
    openedRef.current = false
    appliedOptionsRef.current = initial
    lastPtySizeRef.current = null

    let lastPtyOutputAt = 0
    const schedulePtyResize = (cols: number, rows: number, immediate = false) => {
      const prev = lastPtySizeRef.current
      if (prev && prev.cols === cols && prev.rows === rows) return
      window.clearTimeout(resizeTimerRef.current)
      const send = () => {
        if (agentModeRef.current || Date.now() - lastPtyOutputAt < 800) {
          // PowerShell reprints its whole viewport on any ConPTY resize and
          // covers the live screen with its old buffer. Hold a real size
          // change until the agent releases the screen and the shell is quiet.
          pendingPtySizeRef.current = { cols, rows }
          if (!agentModeRef.current) {
            resizeTimerRef.current = window.setTimeout(() => {
              const pending = pendingPtySizeRef.current
              if (!pending) return
              schedulePtyResize(pending.cols, pending.rows, true)
            }, 800)
          }
          return
        }
        const latest = lastPtySizeRef.current
        if (latest && latest.cols === cols && latest.rows === rows) return
        pendingPtySizeRef.current = null
        lastPtySizeRef.current = { cols, rows }
        void window.api.terminal.resize(tab.id, cols, rows).catch(() => {})
      }
      if (immediate) {
        send()
      } else {
        resizeTimerRef.current = window.setTimeout(send, 60)
      }
    }

    const flushPendingPtyResize = () => {
      const pending = pendingPtySizeRef.current
      pendingPtySizeRef.current = null
      if (!pending || agentModeRef.current) return
      schedulePtyResize(pending.cols, pending.rows, true)
    }

    // Register resize forwarding before the first fit. Otherwise the PTY keeps
    // the placeholder 100x30 size while xterm is already fitted, and full-screen
    // TUIs render into the wrong viewport.
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      schedulePtyResize(cols, rows)
    })

    const isContainerRenderable = () => {
      if (!visibleRef.current) return false
      if (container.offsetParent === null) return false
      const box = container.getBoundingClientRect()
      return box.width > 16 && box.height > 16
    }

    let lastFitBox: { width: number; height: number } | null = null

    const fitNow = (immediatePty = false, force = false) => {
      if (!openedRef.current || !isContainerRenderable()) return
      const box = container.getBoundingClientRect()
      if (!force && lastFitBox) {
        const dw = Math.abs(lastFitBox.width - box.width)
        const dh = Math.abs(lastFitBox.height - box.height)
        if (dw < 0.5 && dh < 0.5) {
          term.refresh(0, Math.max(0, term.rows - 1))
          return
        }
        const cellH = Math.max(8, container.clientHeight / Math.max(1, term.rows))
        const cellW = Math.max(4, container.clientWidth / Math.max(1, term.cols))
        // Compare against the last size we actually applied, so a slow drag
        // still accumulates. A single one-row or scrollbar jump does not.
        if (dh < cellH * 2 && dw < cellW * 3) return
      }
      lastFitBox = { width: box.width, height: box.height }
      try {
        const buffer = term.buffer.active
        const wasAtBottom = buffer.viewportY >= buffer.baseY
        fit.fit()
        if (wasAtBottom) term.scrollToBottom()
        term.refresh(0, Math.max(0, term.rows - 1))
        schedulePtyResize(term.cols, term.rows, immediatePty)
      } catch {
        // The element can be between layout passes while a tab is switching.
      }
    }

    const syncOptionsAndFit = () => {
      if (!openedRef.current || !isContainerRenderable()) return
      const next = desiredOptionsRef.current
      const prev = appliedOptionsRef.current
      const fontFamilyChanged = prev.fontFamily !== next.fontFamily
      const metricsChanged =
        fontFamilyChanged ||
        prev.fontSize !== next.fontSize ||
        prev.lineHeight !== next.lineHeight ||
        prev.letterSpacing !== next.letterSpacing
      try {
        if (fontFamilyChanged) {
          forceRecalculateMetrics(term, next)
        } else {
          if (prev.fontSize !== next.fontSize) term.options.fontSize = next.fontSize
          if (prev.lineHeight !== next.lineHeight) term.options.lineHeight = next.lineHeight
          if (prev.letterSpacing !== next.letterSpacing) {
            term.options.letterSpacing = next.letterSpacing
          }
          if (prev.scrollback !== next.scrollback) {
            term.options.scrollback = next.scrollback
          }
          if (prev.theme !== next.theme) term.options.theme = next.theme
          if (metricsChanged) term.clearTextureAtlas()
        }
        appliedOptionsRef.current = next
      } catch {
        // Ignore malformed runtime font options; keep previous stable metrics.
      }
      fitNow(metricsChanged, metricsChanged)
      if (fontFamilyChanged && document.fonts?.ready) {
        const epoch = ++fontEpochRef.current
        void document.fonts.ready.then(() => {
          if (fontEpochRef.current !== epoch || !openedRef.current || !isContainerRenderable()) {
            return
          }
          forceRecalculateMetrics(term, desiredOptionsRef.current)
          fitNow(true, true)
        })
      }
    }

    const ensureOpened = () => {
      if (openedRef.current) {
        syncOptionsAndFit()
        return
      }
      if (!isContainerRenderable()) return
      const next = desiredOptionsRef.current
      try {
        term.options.fontFamily = next.fontFamily
        term.options.fontSize = next.fontSize
        term.options.lineHeight = next.lineHeight
        term.options.letterSpacing = next.letterSpacing
        term.options.scrollback = next.scrollback
        term.options.theme = next.theme
        appliedOptionsRef.current = next
      } catch {
        // Keep defaults if a font option failed.
      }
      term.open(container)
      openedRef.current = true
      if (pendingOutputRef.current.length > 0) {
        const buffered = pendingOutputRef.current.join('')
        pendingOutputRef.current = []
        if (buffered) term.write(buffered)
      }
      fitNow(true, true)
      term.focus()
    }
    ensureOpenedRef.current = ensureOpened

    const recoverTerminal = (action: 'refresh' | 'reset') => {
      if (!isContainerRenderable()) return
      if (!openedRef.current) {
        ensureOpened()
        return
      }
      if (action === 'reset') {
        term.reset()
      }
      const next = desiredOptionsRef.current
      forceRecalculateMetrics(term, next)
      appliedOptionsRef.current = next
      // Repaint from xterm's own buffer. A ConPTY size pulse would make
      // PowerShell reprint its old screen over the current output.
      fitNow(true, true)
      term.refresh(0, Math.max(0, term.rows - 1))
      if (activeRef.current) term.focus()
    }

    let ptyQueue = ''
    let ptyFlushScheduled = false
    const flushPtyQueue = () => {
      ptyFlushScheduled = false
      const data = ptyQueue
      ptyQueue = ''
      if (!data) return
      void window.api.terminal.write(tab.id, data).catch(() => {
        if (errorShownRef.current) return
        errorShownRef.current = true
        toast('error', t('terminalStreamError'))
      })
    }

    const writePty = (data: string) => {
      if (!data) return
      ptyQueue += data
      if (ptyFlushScheduled) return
      ptyFlushScheduled = true
      // Batch all characters produced in this JS task (paste, fast typing,
      // escape sequences) into one ordered PTY write. Per-character async
      // writes can arrive out of order and corrupt commands such as `echo`.
      queueMicrotask(flushPtyQueue)
    }

    const writeLocal = (data: string) => {
      if (openedRef.current) {
        term.write(data)
        term.scrollToBottom()
      } else {
        pendingOutputRef.current.push(data)
      }
    }

    const rendererCleanups: Array<() => void> = []
    let disposed = false
    const agentRuntime = createTerminalAgentRuntime({
      tab,
      term,
      t,
      toast,
      writeLocal,
      writePty,
      flushPendingPtyResize,
      agentModeRef,
      activeRef,
      isDisposed: () => disposed,
      setStagedMedia,
      setMediaTarget,
      addRendererCleanup: (cleanup) => rendererCleanups.push(cleanup)
    })
    mediaActionsRef.current = agentRuntime.mediaActions
    const dataDisposable = term.onData((data) => {
      // Focus reporting (DECSET 1004) makes xterm emit ESC[I / ESC[O.
      // Those are terminal control events, not user input; forwarding them
      // leaves a literal "[I" at the PowerShell prompt on every focus.
      // eslint-disable-next-line no-control-regex -- ESC[I/ESC[O are focus reports
      const input = data.replace(/\x1b\[[IO]/g, '')
      if (input) {
        term.scrollToBottom()
        agentRuntime.router.handleChunk(input)
      }
    })
    const cancelStream = window.api.terminal.stream(tab.id, {
      onData: (chunk) => {
        lastPtyOutputAt = Date.now()
        if (agentModeRef.current) {
          // The shell is idle while an agent owns the screen. Bytes that
          // arrive here are a delayed ConPTY repaint, not command output.
          return
        }
        if (!openedRef.current) {
          pendingOutputRef.current.push(chunk)
          if (pendingOutputRef.current.length > 512) {
            pendingOutputRef.current = [pendingOutputRef.current.join('').slice(-1024 * 1024)]
          }
          return
        }
        term.write(chunk)
      },
      onEnd: () => {
        const ended = `\r\n\x1b[2m[${t('terminalExited')}]\x1b[0m\r\n`
        if (!openedRef.current) pendingOutputRef.current.push(ended)
        else term.write(ended)
        markTerminalExited(tab.id)
        agentRuntime.router.reset()
      },
      onError: (error) => {
        if (errorShownRef.current) return
        errorShownRef.current = true
        toast('error', t('terminalStreamError'), error.message)
        markTerminalExited(tab.id)
      }
    })

    const copySelection = async (notify = false) => {
      const selection = term.getSelection()
      if (!selection) {
        if (notify) toast('info', t('terminalCopyNoSelection'))
        return false
      }
      try {
        await writeClipboardText(selection)
        if (notify) toast('success', t('terminalCopied'))
        return true
      } catch {
        toast('error', t('terminalCopyFailed'))
        return false
      } finally {
        term.focus()
      }
    }

    const detachClipboard = attachTerminalClipboard({
      term,
      container,
      isPasteBusy: agentRuntime.isPasteBusy,
      atRouter: agentRuntime.router,
      addAttachmentPaths: agentRuntime.addAttachmentPaths,
      copySelection,
      pasteFromClipboard: agentRuntime.pasteFromClipboard,
      setSearchOpen,
      toast,
      t
    })

    const dropTarget = container.parentElement ?? container
    const detachFileDrop = attachTerminalFileDrop({
      term,
      dropTarget,
      addAttachmentPaths: agentRuntime.addAttachmentPaths,
      setMediaDragOver,
      toast,
      t
    })

    const observer = new ResizeObserver(() => {
      ensureOpened()
    })
    observer.observe(container)
    const frame = window.requestAnimationFrame(() => {
      ensureOpened()
    })
    const refreshOnFocus = () => {
      if (openedRef.current && isContainerRenderable()) {
        term.refresh(0, Math.max(0, term.rows - 1))
      }
    }
    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'visible') return
      ensureOpened()
      refreshOnFocus()
    }
    const handleWindowResize = () => {
      if (openedRef.current && isContainerRenderable()) {
        fitNow()
      }
    }
    const handleRecoverEvent = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRecoverDetail>).detail
      if (!detail) return
      if (detail.tabId && detail.tabId !== tab.id) return
      if (detail.repoPath && detail.repoPath !== tab.repoPath) return
      recoverTerminal(detail.action)
    }
    const handleClipboardEvent = (event: Event) => {
      const detail = (event as CustomEvent<TerminalClipboardDetail>).detail
      if (!detail) return
      if (detail.tabId && detail.tabId !== tab.id) return
      if (detail.repoPath && detail.repoPath !== tab.repoPath) return
      if (detail.action === 'copy') void copySelection(detail.notify ?? true)
      else void agentRuntime.pasteFromClipboard()
    }
    window.addEventListener('focus', refreshOnFocus)
    window.addEventListener('resize', handleWindowResize)
    window.addEventListener(TERMINAL_RECOVER_EVENT, handleRecoverEvent)
    window.addEventListener(TERMINAL_CLIPBOARD_EVENT, handleClipboardEvent)
    document.addEventListener('visibilitychange', refreshWhenVisible)

    return () => {
      fontEpochRef.current += 1
      window.clearTimeout(resizeTimerRef.current)
      window.removeEventListener('focus', refreshOnFocus)
      window.removeEventListener('resize', handleWindowResize)
      window.removeEventListener(TERMINAL_RECOVER_EVENT, handleRecoverEvent)
      window.removeEventListener(TERMINAL_CLIPBOARD_EVENT, handleClipboardEvent)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      detachClipboard()
      detachFileDrop()
      mediaActionsRef.current = null
      setStagedMedia([])
      setMediaTarget('shell')
      disposed = true
      agentRuntime.dispose()
      rendererCleanups.forEach((cleanup) => cleanup())
      window.cancelAnimationFrame(frame)
      cancelStream()
      observer.disconnect()
      dataDisposable.dispose()
      resizeDisposable.dispose()
      term.dispose()
      ensureOpenedRef.current = null
      openedRef.current = false
      terminalRef.current = null
      fitRef.current = null
    }
    // The terminal instance belongs to one session id for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      ensureOpenedRef.current?.()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [appearance, xtermTheme])

  useEffect(() => {
    visibleRef.current = visible && active
    if (!visible || !active) return
    const frame = window.requestAnimationFrame(() => {
      ensureOpenedRef.current?.()
      if (openedRef.current) {
        const term = terminalRef.current
        if (term) {
          term.refresh(0, Math.max(0, term.rows - 1))
          term.focus()
        }
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [active, visible])

  return (
    <div
      data-terminal-pane-id={tab.id}
      className={cn(
        'terminal-transparent absolute overflow-hidden',
        rect ? undefined : 'inset-0',
        visible && active ? 'z-10' : 'pointer-events-none hidden'
      )}
      style={
        rect
          ? {
              left: `${rect.left}%`,
              top: `${rect.top}%`,
              width: `${rect.width}%`,
              height: `${rect.height}%`
            }
          : undefined
      }
    >
      <div
        className="relative flex h-full w-full flex-col overflow-hidden px-2 py-1.5"
        onMouseDown={() => {
          onActivate?.()
          terminalRef.current?.focus()
        }}
      >
        <div ref={containerRef} className="min-h-0 w-full flex-1 overflow-hidden" />
        <TerminalSearchBar
          addon={searchRef.current}
          open={searchOpen}
          onClose={() => {
            setSearchOpen(false)
            terminalRef.current?.focus()
          }}
        />
        <TerminalMediaBar
          items={stagedMedia}
          target={mediaTarget}
          dragOver={mediaDragOver}
          onRemove={(path) => mediaActionsRef.current?.remove(path)}
        />
      </div>
    </div>
  )
}
