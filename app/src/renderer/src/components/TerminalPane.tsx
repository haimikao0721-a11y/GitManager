import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { TerminalTab } from '@/types/api'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { terminalTheme } from '@/lib/terminalTheme'
import { cn } from '@/lib/utils'
import '@xterm/xterm/css/xterm.css'

export function TerminalPane({
  tab,
  visible,
  active
}: {
  tab: TerminalTab
  visible: boolean
  active: boolean
}) {
  const theme = useAppStore((state) => state.config?.settings.theme ?? 'dark')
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
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.2,
      scrollback: 8000,
      rightClickSelectsWord: true,
      theme: terminalTheme(theme)
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    terminalRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      // The pane can be hidden during initial mount; fit again when visible.
    }

    const fitNow = () => {
      if (!visibleRef.current) return
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      try {
        fit.fit()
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
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      void window.api.terminal.resize(tab.id, cols, rows).catch(() => {})
    })
    const cancelStream = window.api.terminal.stream(tab.id, {
      onData: (chunk) =>
        term.write(chunk, () => {
          term.refresh(0, Math.max(0, term.rows - 1))
        }),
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
    window.addEventListener('focus', refreshOnFocus)

    return () => {
      window.removeEventListener('focus', refreshOnFocus)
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
    if (terminalRef.current) terminalRef.current.options.theme = terminalTheme(theme)
  }, [theme])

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
      className={cn(
        'absolute inset-0 bg-[var(--panel-solid)]',
        visible && active ? 'z-10' : 'pointer-events-none hidden'
      )}
    >
      <div className="h-full w-full px-2 py-1.5" onMouseDown={() => terminalRef.current?.focus()}>
        <div ref={containerRef} className="h-full w-full" />
      </div>
    </div>
  )
}
