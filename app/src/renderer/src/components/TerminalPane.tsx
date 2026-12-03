import { useEffect, useMemo, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { TerminalTab } from '@/types/api'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { TerminalLayoutRect } from '@/lib/terminalLayout'
import {
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  transparentColorHex
} from '@/lib/terminalAppearance'
import { cn } from '@/lib/utils'
import '@xterm/xterm/css/xterm.css'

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
  const rawTerminalAppearance = useAppStore(
    (state) => state.config?.settings.terminalAppearance
  )
  const appearance = useMemo(
    () => normalizeTerminalAppearance(rawTerminalAppearance),
    [rawTerminalAppearance]
  )
  const resolvedTheme = useMemo(
    () => resolveTerminalTheme(appearance, theme),
    [appearance, theme]
  )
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
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const visibleRef = useRef(visible && active)
  const openedRef = useRef(false)
  const pendingOutputRef = useRef<string[]>([])
  const desiredOptionsRef = useRef({
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight,
    theme: xtermTheme
  })
  const appliedOptionsRef = useRef(desiredOptionsRef.current)
  const lastPtySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const resizeTimerRef = useRef<number>(0)
  const ensureOpenedRef = useRef<(() => void) | null>(null)
  const errorShownRef = useRef(false)

  desiredOptionsRef.current = {
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight,
    theme: xtermTheme
  }

  useEffect(() => {
    visibleRef.current = visible && active
  }, [active, visible])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const initial = desiredOptionsRef.current
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: initial.fontFamily,
      fontSize: initial.fontSize,
      lineHeight: initial.lineHeight,
      scrollback: 8000,
      rightClickSelectsWord: true,
      allowTransparency: true,
      // ConPTY needs xterm's Windows PTY workarounds; without these, resizing
      // and redraws can leave stale rows or lose scrollback data.
      windowsPty: { backend: 'conpty' },
      theme: initial.theme
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    terminalRef.current = term
    fitRef.current = fit
    openedRef.current = false
    appliedOptionsRef.current = initial
    lastPtySizeRef.current = null

    const schedulePtyResize = (cols: number, rows: number, immediate = false) => {
      const prev = lastPtySizeRef.current
      if (prev && prev.cols === cols && prev.rows === rows) return
      window.clearTimeout(resizeTimerRef.current)
      const send = () => {
        const latest = lastPtySizeRef.current
        if (latest && latest.cols === cols && latest.rows === rows) return
        lastPtySizeRef.current = { cols, rows }
        void window.api.terminal.resize(tab.id, cols, rows).catch(() => {})
      }
      if (immediate) {
        send()
      } else {
        resizeTimerRef.current = window.setTimeout(send, 60)
      }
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

    const fitNow = (immediatePty = false) => {
      if (!openedRef.current || !isContainerRenderable()) return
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
      try {
        if (prev.fontFamily !== next.fontFamily) term.options.fontFamily = next.fontFamily
        if (prev.fontSize !== next.fontSize) term.options.fontSize = next.fontSize
        if (prev.lineHeight !== next.lineHeight) term.options.lineHeight = next.lineHeight
        if (prev.theme !== next.theme) term.options.theme = next.theme
        appliedOptionsRef.current = next
      } catch {
        // Ignore malformed runtime font options; keep previous stable metrics.
      }
      fitNow()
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
      fitNow(true)
      term.focus()
    }
    ensureOpenedRef.current = ensureOpened

    const dataDisposable = term.onData((data) => {
      void window.api.terminal.write(tab.id, data).catch(() => {
        if (errorShownRef.current) return
        errorShownRef.current = true
        toast('error', t('terminalStreamError'))
      })
    })
    const cancelStream = window.api.terminal.stream(tab.id, {
      onData: (chunk) => {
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
      },
      onError: (error) => {
        if (errorShownRef.current) return
        errorShownRef.current = true
        toast('error', t('terminalStreamError'), error.message)
        markTerminalExited(tab.id)
      }
    })

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyC') {
        const selection = term.getSelection()
        if (selection) {
          void navigator.clipboard.writeText(selection).catch(() => {})
          return false
        }
      }
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyV') {
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (text) void window.api.terminal.write(tab.id, text)
          })
          .catch(() => {})
        return false
      }
      return true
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
    window.addEventListener('focus', refreshOnFocus)
    document.addEventListener('visibilitychange', refreshWhenVisible)

    return () => {
      window.clearTimeout(resizeTimerRef.current)
      window.removeEventListener('focus', refreshOnFocus)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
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
        className="h-full w-full overflow-hidden px-2 py-1.5"
        onMouseDown={() => {
          onActivate?.()
          terminalRef.current?.focus()
        }}
      >
        <div ref={containerRef} className="h-full w-full overflow-hidden" />
      </div>
    </div>
  )
}
