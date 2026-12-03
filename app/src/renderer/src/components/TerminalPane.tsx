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
  const errorShownRef = useRef(false)

  useEffect(() => {
    visibleRef.current = visible && active
  }, [active, visible])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: appearance.fontFamily,
      fontSize: appearance.fontSize,
      lineHeight: appearance.lineHeight,
      scrollback: 8000,
      rightClickSelectsWord: true,
      allowTransparency: true,
      // ConPTY needs xterm's Windows PTY workarounds; without these, resizing
      // and redraws can leave stale rows or lose scrollback data.
      windowsPty: { backend: 'conpty' },
      theme: xtermTheme
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    terminalRef.current = term
    fitRef.current = fit

    // Register resize forwarding before the first fit. Otherwise the PTY keeps
    // the placeholder 100x30 size while xterm is already fitted, and full-screen
    // TUIs render into the wrong viewport.
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      void window.api.terminal.resize(tab.id, cols, rows).catch(() => {})
    })
    try {
      fit.fit()
    } catch {
      // The pane can be hidden during initial mount; fit again when visible.
    }
    void window.api.terminal.resize(tab.id, term.cols, term.rows).catch(() => {})

    const fitNow = () => {
      if (!visibleRef.current) return
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      try {
        fit.fit()
        term.refresh(0, Math.max(0, term.rows - 1))
      } catch {
        // The element can be between layout passes while a tab is switching.
      }
    }

    const dataDisposable = term.onData((data) => {
      void window.api.terminal.write(tab.id, data).catch(() => {
        if (errorShownRef.current) return
        errorShownRef.current = true
        toast('error', t('terminalStreamError'))
      })
    })
    const cancelStream = window.api.terminal.stream(tab.id, {
      onData: (chunk) => term.write(chunk),
      onEnd: () => {
        term.write(`\r\n\x1b[2m[${t('terminalExited')}]\x1b[0m\r\n`)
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

    const observer = new ResizeObserver(fitNow)
    observer.observe(container)
    const frame = window.requestAnimationFrame(() => {
      fitNow()
      if (visibleRef.current) term.focus()
    })
    const refreshOnFocus = () => {
      term.refresh(0, Math.max(0, term.rows - 1))
    }
    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'visible') return
      fitNow()
      refreshOnFocus()
    }
    window.addEventListener('focus', refreshOnFocus)
    document.addEventListener('visibilitychange', refreshWhenVisible)

    return () => {
      window.removeEventListener('focus', refreshOnFocus)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      window.cancelAnimationFrame(frame)
      cancelStream()
      observer.disconnect()
      dataDisposable.dispose()
      resizeDisposable.dispose()
      term.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
    // The terminal instance belongs to one session id for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  useEffect(() => {
    const term = terminalRef.current
    if (!term) return
    term.options.fontFamily = appearance.fontFamily
    term.options.fontSize = appearance.fontSize
    term.options.lineHeight = appearance.lineHeight
    term.options.theme = xtermTheme
    const frame = window.requestAnimationFrame(() => {
      if (!visibleRef.current) return
      try {
        fitRef.current?.fit()
      } catch {
        // Ignore transient layout states while the pane is hidden.
      }
      term.refresh(0, Math.max(0, term.rows - 1))
    })
    return () => window.cancelAnimationFrame(frame)
  }, [appearance, xtermTheme])

  useEffect(() => {
    visibleRef.current = visible && active
    if (!visible || !active) return
    const frame = window.requestAnimationFrame(() => {
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        try {
          fitRef.current?.fit()
        } catch {
          // Ignore transient layout states.
        }
      }
      const term = terminalRef.current
      if (term) {
        term.refresh(0, Math.max(0, term.rows - 1))
        term.focus()
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [active, visible])

  return (
    <div
      data-terminal-pane-id={tab.id}
      className={cn(
        'terminal-transparent absolute',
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
        className="h-full w-full px-2 py-1.5"
        onMouseDown={() => {
          onActivate?.()
          terminalRef.current?.focus()
        }}
      >
        <div ref={containerRef} className="h-full w-full" />
      </div>
    </div>
  )
}
