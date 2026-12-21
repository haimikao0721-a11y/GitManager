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
  colorWithAlpha,
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  transparentColorHex
} from '@/lib/terminalAppearance'
import { createTerminalAgentRuntime } from '@/lib/terminalAgentRuntime'
import {
  buildAgentDebugPrompt,
  createTerminalBlockTracker,
  extractBlockCopyText,
  extractBlockOutput,
  TERMINAL_BLOCK_ACTION_EVENT,
  type TerminalBlockActionDetail,
  type TerminalCommandBlock
} from '@/lib/terminalBlocks'
import {
  createTerminalEvidencePack,
  loadEvidencePacks,
  TERMINAL_EVIDENCE_ACTION_EVENT,
  type TerminalEvidenceActionDetail,
  type TerminalEvidencePack
} from '@/lib/terminalEvidence'
import { readTerminalScreenReaderMode, TERMINAL_A11Y_EVENT } from '@/lib/terminalA11y'
import { syncTerminalBlocksToCore } from '@/lib/terminalActivitySync'
import { writeClipboardText } from '@/lib/clipboard'
import { cn } from '@/lib/utils'
import '@xterm/xterm/css/xterm.css'

export const TERMINAL_RECOVER_EVENT = 'gitmgr:terminal-recover'
export const TERMINAL_CLIPBOARD_EVENT = 'gitmgr:terminal-clipboard'
export const TERMINAL_COMMAND_EVENT = 'gitmgr:terminal-command'
export const TERMINAL_SHELL_COMMAND_EVENT = 'gitmgr:terminal-shell-command'

export interface TerminalCommandDetail {
  repoPath?: string
  tabId?: string
  command: string
}

const MAX_PENDING_OUTPUT = 2 * 1024 * 1024
const OUTPUT_FLUSH_MS = 8
const OUTPUT_FLUSH_THRESHOLD = 64 * 1024
const WRITE_CHUNK_MAX = 64 * 1024
const WRITE_HIGH_WATERMARK = 128 * 1024
const MAX_OUTPUT_QUEUE = 2 * 1024 * 1024

function takeSafeChunk(text: string, maxLen: number): [string, string] {
  if (text.length <= maxLen) return [text, '']
  let cut = maxLen
  // Avoid splitting a UTF-16 surrogate pair at the chunk boundary.
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1
  }
  return [text.slice(0, cut), text.slice(cut)]
}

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
  focused,
  rect,
  onActivate
}: {
  tab: TerminalTab
  visible: boolean
  active: boolean
  focused: boolean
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
      background: transparentColorHex(resolvedTheme.background || '#0f1013'),
      selectionBackground: colorWithAlpha(
        resolvedTheme.selectionBackground || '#3e424d',
        0.42
      ),
      selectionInactiveBackground: colorWithAlpha(
        resolvedTheme.selectionBackground || '#3e424d',
        0.24
      )
    }),
    [resolvedTheme]
  )
  const markTerminalExited = useAppStore((state) => state.markTerminalExited)
  const setTerminalBlocks = useAppStore((state) => state.setTerminalBlocks)
  const toast = useAppStore((state) => state.toast)
  const { language, t } = useI18n()
  const languageRef = useRef(language)
  languageRef.current = language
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
  const activeRef = useRef(active && visible && focused)
  const openedRef = useRef(false)
  const pendingOutputRef = useRef<string[]>([])
  const foregroundBusyRef = useRef(false)
  const passthroughRef = useRef(false)
  const [passthroughProcess, setPassthroughProcess] = useState('')
  const foregroundPollRef = useRef<(() => void) | null>(null)
  const desiredOptionsRef = useRef<AppliedTerminalOptions>({
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight,
    letterSpacing: appearance.letterSpacing,
    scrollback: appearance.scrollback,
    theme: xtermTheme
  })
  const appliedOptionsRef = useRef(desiredOptionsRef.current)
  const fontEpochRef = useRef<number>(0)
  const ensureOpenedRef = useRef<((forceFit?: boolean) => void) | null>(null)
  const repaintRef = useRef<(() => void) | null>(null)
  const errorShownRef = useRef(false)
  const agentModeRef = useRef(false)

  desiredOptionsRef.current = {
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight,
    letterSpacing: appearance.letterSpacing,
    scrollback: appearance.scrollback,
    theme: xtermTheme
  }
  visibleRef.current = visible && active
  activeRef.current = active && visible && focused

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

  // Track whether the shell has a foreground child process. This disables
  // local @alias / slash interception while a nested CLI or TUI owns input.
  useEffect(() => {
    if (!visible || !active) return
    let cancelled = false
    let timer = 0
    let inFlight = false
    let queued = false
    let lastPollAt = 0
    const poll = async () => {
      if (cancelled) return
      if (inFlight) {
        queued = true
        return
      }
      inFlight = true
      lastPollAt = Date.now()
      try {
        const list = await window.api.terminal.list()
        if (!cancelled) {
          const info = list.find((item) => item.id === tab.id)
          const alive = info?.running !== false
          foregroundBusyRef.current = Boolean(info?.busy) && alive
          const nextPassthrough = Boolean(info?.passthrough) && alive
          passthroughRef.current = nextPassthrough
          const nextProc = nextPassthrough ? (info?.foregroundProcess ?? '') : ''
          setPassthroughProcess((prev) => (prev === nextProc ? prev : nextProc))
        }
      } catch {
        // Keep the last known state; core may be restarting.
      } finally {
        inFlight = false
        if (!cancelled) {
          const delay = queued ? 0 : 450
          queued = false
          timer = window.setTimeout(() => void poll(), delay)
        }
      }
    }
    const trigger = () => {
      if (cancelled) return
      if (inFlight) {
        queued = true
        return
      }
      const wait = Math.max(0, 150 - (Date.now() - lastPollAt))
      if (wait === 0) {
        void poll()
      } else {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => void poll(), wait)
      }
    }
    foregroundPollRef.current = trigger
    void poll()
    return () => {
      cancelled = true
      foregroundPollRef.current = null
      window.clearTimeout(timer)
    }
  }, [active, tab.id, visible])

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
      windowsPty: { backend: 'conpty' },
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
    pendingOutputRef.current = []

    let disposed = false
    let lastPtyOutputAt = 0
    let lastSentPtySize: { cols: number; rows: number } | null = null
    let desiredPtySize: { cols: number; rows: number } | null = null
    let pendingResizeSince = 0
    let resizeTimer = 0
    let repaintBusy = false
    let repaintRaf = 0
    const repaintTimers = new Set<number>()

    const sendPtyResizeNow = (force: boolean): Promise<void> => {
      resizeTimer = 0
      const desired = desiredPtySize
      if (!desired) return Promise.resolve()
      if (
        lastSentPtySize &&
        lastSentPtySize.cols === desired.cols &&
        lastSentPtySize.rows === desired.rows
      ) {
        desiredPtySize = null
        pendingResizeSince = 0
        return Promise.resolve()
      }
      // While an agent owns the screen, PTY output is discarded when it
      // arrives, so keeping the shell's ConPTY size in sync is safe and
      // avoids a deferred resize replaying stale shell rows over the
      // transcript after /exit. The handoff to the shell also clears the
      // screen after any pending resize completes.
      const now = Date.now()
      const modes = term.modes
      const fullscreenApp =
        passthroughRef.current ||
        term.buffer.active.type === 'alternate' ||
        (modes && modes.mouseTrackingMode && modes.mouseTrackingMode !== 'none')
      const deferForOutput =
        !force &&
        !fullscreenApp &&
        now - lastPtyOutputAt < 800 &&
        now - pendingResizeSince < 2000
      if (deferForOutput) {
        resizeTimer = window.setTimeout(() => {
          void sendPtyResizeNow(false)
        }, 200)
        return Promise.resolve()
      }
      const target = desired
      desiredPtySize = null
      pendingResizeSince = 0
      lastSentPtySize = { cols: target.cols, rows: target.rows }
      return window.api.terminal.resize(tab.id, target.cols, target.rows).catch(() => {})
    }

    const schedulePtyResize = (cols: number, rows: number, immediate = false) => {
      if (
        lastSentPtySize &&
        lastSentPtySize.cols === cols &&
        lastSentPtySize.rows === rows &&
        !desiredPtySize
      ) {
        return
      }
      if (!desiredPtySize || desiredPtySize.cols !== cols || desiredPtySize.rows !== rows) {
        desiredPtySize = { cols, rows }
        pendingResizeSince = Date.now()
      }
      if (resizeTimer) {
        window.clearTimeout(resizeTimer)
        resizeTimer = 0
      }
      if (immediate) {
        void sendPtyResizeNow(true)
      } else {
        resizeTimer = window.setTimeout(() => {
          void sendPtyResizeNow(false)
        }, 60)
      }
    }

    const flushPendingPtyResize = (): Promise<void> => {
      if (resizeTimer) {
        window.clearTimeout(resizeTimer)
        resizeTimer = 0
      }
      if (!desiredPtySize) return Promise.resolve()
      return sendPtyResizeNow(true)
    }

    const forcePtyRepaint = async () => {
      if (agentModeRef.current || repaintBusy || !openedRef.current) return
      const cols = term.cols
      const rows = term.rows
      if (cols < 2 || rows < 1) return
      // In SSH/TUI passthrough mode, avoid the rows-1 -> rows ConPTY jitter hack
      // because remote + local PTYs both replay frames and cause redraw artifacts.
      if (passthroughRef.current) {
        term.refresh(0, Math.max(0, rows - 1))
        return
      }
      repaintBusy = true
      if (resizeTimer) {
        window.clearTimeout(resizeTimer)
        resizeTimer = 0
      }
      const tempRows = rows > 2 ? rows - 1 : rows + 1
      try {
        desiredPtySize = null
        pendingResizeSince = 0
        lastSentPtySize = { cols, rows: tempRows }
        await window.api.terminal.resize(tab.id, cols, tempRows).catch(() => {})
        lastSentPtySize = { cols, rows }
        await window.api.terminal.resize(tab.id, cols, rows).catch(() => {})
      } finally {
        repaintBusy = false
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
      }
      try {
        const buffer = term.buffer.active
        const wasAtBottom = buffer.viewportY >= buffer.baseY
        fit.fit()
        if (wasAtBottom) term.scrollToBottom()
        lastFitBox = { width: box.width, height: box.height }
        term.refresh(0, Math.max(0, term.rows - 1))
        schedulePtyResize(term.cols, term.rows, immediatePty)
      } catch {
        // The element can be between layout passes while a tab is switching.
      }
    }

    const scheduleHardRepaint = () => {
      if (disposed || !openedRef.current) return
      const paint = () => {
        if (disposed || !openedRef.current || !isContainerRenderable()) return
        try {
          term.clearTextureAtlas()
          term.refresh(0, Math.max(0, term.rows - 1))
        } catch {
          // The pane may be between layout passes during tab switches.
        }
      }
      // Rebuild the visible rows immediately, then again on the next frame
      // and after the compositor settles. xterm batches refresh() via rAF and
      // WebView2 can otherwise keep a stale paint tile when a pane switches
      // from display:none or its background/opacity changes.
      paint()
      if (repaintRaf) window.cancelAnimationFrame(repaintRaf)
      repaintRaf = window.requestAnimationFrame(() => {
        repaintRaf = 0
        paint()
        const timer = window.setTimeout(() => {
          repaintTimers.delete(timer)
          paint()
        }, 80)
        repaintTimers.add(timer)
      })
    }
    repaintRef.current = scheduleHardRepaint

    const syncOptionsAndFit = (forceFit = false) => {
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
      fitNow(metricsChanged || forceFit, metricsChanged || forceFit)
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

    let pendingOutputBytes = 0
    const bufferPendingOutput = (data: string) => {
      if (!data) return
      pendingOutputRef.current.push(data)
      pendingOutputBytes += data.length
      if (pendingOutputBytes > MAX_PENDING_OUTPUT) {
        const joined = pendingOutputRef.current.join('').slice(-MAX_PENDING_OUTPUT)
        pendingOutputRef.current = [joined]
        pendingOutputBytes = joined.length
      }
    }

    let outputQueue = ''
    let outputTimer = 0
    let inFlightWriteBytes = 0

    const scheduleOutputFlush = (delayMs = OUTPUT_FLUSH_MS) => {
      if (disposed || outputTimer) return
      outputTimer = window.setTimeout(flushOutputQueue, delayMs)
    }

    const flushPendingOutput = () => {
      if (pendingOutputRef.current.length === 0) return
      const buffered = pendingOutputRef.current.join('')
      pendingOutputRef.current = []
      pendingOutputBytes = 0
      if (!buffered) return
      // Prepend pending hidden/pre-open output ahead of any freshly arrived outputQueue
      // and drain through the flow-controlled writer so huge hidden bursts stay smooth.
      outputQueue = buffered + outputQueue
      if (outputQueue.length > MAX_OUTPUT_QUEUE) {
        outputQueue = outputQueue.slice(-MAX_OUTPUT_QUEUE)
      }
      flushOutputQueue()
    }

    const flushOutputQueue = () => {
      if (outputTimer) {
        window.clearTimeout(outputTimer)
        outputTimer = 0
      }
      if (!outputQueue || disposed) return
      if (agentModeRef.current) {
        outputQueue = ''
        return
      }
      // Do not feed xterm while unmounted or hidden (display:none); WebView2 can
      // throttle paint/write callbacks on hidden canvases and drop rendered tiles.
      if (!openedRef.current || !visibleRef.current) {
        const data = outputQueue
        outputQueue = ''
        bufferPendingOutput(data)
        return
      }
      // Backpressure: pause feeding xterm while unacknowledged bytes exceed high watermark.
      if (inFlightWriteBytes >= WRITE_HIGH_WATERMARK) {
        return
      }
      const [chunk, rest] = takeSafeChunk(outputQueue, WRITE_CHUNK_MAX)
      outputQueue = rest
      if (!chunk) return
      inFlightWriteBytes += chunk.length
      term.write(chunk, () => {
        inFlightWriteBytes = Math.max(0, inFlightWriteBytes - chunk.length)
        if (!disposed && outputQueue && visibleRef.current && inFlightWriteBytes < WRITE_HIGH_WATERMARK) {
          scheduleOutputFlush(0)
        }
      })
      if (outputQueue && inFlightWriteBytes < WRITE_HIGH_WATERMARK) {
        scheduleOutputFlush(0)
      }
    }

    const enqueueOutput = (data: string) => {
      if (!data || disposed) return
      if (!openedRef.current || !visibleRef.current) {
        bufferPendingOutput(data)
        return
      }
      outputQueue += data
      if (outputQueue.length > MAX_OUTPUT_QUEUE) {
        outputQueue = outputQueue.slice(-MAX_OUTPUT_QUEUE)
      }
      if (outputQueue.length >= OUTPUT_FLUSH_THRESHOLD && inFlightWriteBytes < WRITE_HIGH_WATERMARK) {
        flushOutputQueue()
        return
      }
      scheduleOutputFlush(OUTPUT_FLUSH_MS)
    }

    const ensureOpened = (forceFit = false) => {
      if (openedRef.current) {
        if (!isContainerRenderable()) return
        syncOptionsAndFit(forceFit)
        if (pendingOutputRef.current.length > 0) {
          flushPendingOutput()
        } else if (outputQueue) {
          flushOutputQueue()
        }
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
      // Fit to the real fullscreen/split viewport BEFORE flushing buffered initial output
      // so ConPTY resize does not wipe or wrap the initial prompt at placeholder 100x30.
      fitNow(true, true)
      flushPendingOutput()
      flushOutputQueue()
      scheduleHardRepaint()
      if (activeRef.current) term.focus()
    }
    ensureOpenedRef.current = ensureOpened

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
      if (!data || disposed) return
      // Flush queued PTY output first so locally echoed text never jumps
      // ahead of earlier shell output (unless the agent owns the screen, in
      // which case queued PTY bytes are stale repaint noise and get dropped).
      if (outputQueue) flushOutputQueue()
      if (openedRef.current && visibleRef.current) {
        if (pendingOutputRef.current.length > 0) flushPendingOutput()
        term.write(data)
        term.scrollToBottom()
      } else {
        bufferPendingOutput(data)
      }
    }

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
      isPassthrough: () => {
        if (passthroughRef.current) return true
        if (term.buffer.active.type === 'alternate') return true
        const modes = term.modes
        if (modes && modes.mouseTrackingMode && modes.mouseTrackingMode !== 'none') return true
        return foregroundBusyRef.current
      },
      isForegroundBusy: () => foregroundBusyRef.current,
      getLastPtyOutputAt: () => lastPtyOutputAt,
      pollForeground: () => foregroundPollRef.current?.(),
      setStagedMedia,
      setMediaTarget
    })
    mediaActionsRef.current = agentRuntime.mediaActions

    const blockTracker = createTerminalBlockTracker({
      tabId: tab.id,
      term,
      isIgnored: () =>
        disposed ||
        agentModeRef.current ||
        passthroughRef.current ||
        term.buffer.active.type === 'alternate',
      onChange: (blocks) => {
        if (disposed) return
        setTerminalBlocks(tab.id, blocks)
        syncTerminalBlocksToCore(tab.repoPath, tab.id, blocks)
      },
      onBlockFinished: (block) => {
        if (!disposed) agentRuntime.handleBlockFinished(block)
      }
    })

    const recoverTerminal = (action: 'refresh' | 'reset') => {
      if (!isContainerRenderable()) return
      if (!openedRef.current) {
        ensureOpened()
        return
      }
      if (action === 'reset') {
        term.reset()
        blockTracker.clear()
        agentRuntime.recoverDisplay('reset')
      }
      const next = desiredOptionsRef.current
      forceRecalculateMetrics(term, next)
      appliedOptionsRef.current = next
      lastFitBox = null
      // Repaint from xterm's own buffer first.
      fitNow(true, true)
      scheduleHardRepaint()
      // Ask the PTY / nested program to redraw as a real resize pulse. In
      // agent mode that would overwrite the transcript, so skip it there and
      // let the local prompt be reprinted instead.
      if (!agentModeRef.current) {
        void forcePtyRepaint().then(() => scheduleHardRepaint())
      } else if (action === 'refresh') {
        agentRuntime.recoverDisplay('refresh')
      }
      if (activeRef.current) term.focus()
    }

    const dataDisposable = term.onData((data) => {
      if (disposed) return
      // Focus reporting (DECSET 1004) makes xterm emit ESC[I / ESC[O.
      // Those are terminal control events, not user input; forwarding them
      // leaves a literal "[I" at the PowerShell prompt on every focus.
      // eslint-disable-next-line no-control-regex -- ESC[I/ESC[O are focus reports
      const input = data.replace(/\x1b\[[IO]/g, '')
      if (input) {
        term.scrollToBottom()
        if (input.includes('\x03')) agentRuntime.handleUserInterrupt()
        agentRuntime.router.handleChunk(input)
      }
    })

    let streamEnded = false
    const finishStream = (error?: Error) => {
      if (streamEnded || disposed) return
      streamEnded = true
      if (outputTimer) {
        window.clearTimeout(outputTimer)
        outputTimer = 0
      }
      if (error) {
        if (!errorShownRef.current) {
          errorShownRef.current = true
          toast('error', t('terminalStreamError'), error.message)
        }
      } else {
        flushOutputQueue()
        const ended = `\r\n\x1b[2m[${t('terminalExited')}]\x1b[0m\r\n`
        if (!openedRef.current) bufferPendingOutput(ended)
        else term.write(ended)
      }
      markTerminalExited(tab.id)
      agentRuntime.router.reset()
    }

    const cancelStream = window.api.terminal.stream(tab.id, {
      onData: (chunk) => {
        if (disposed) return
        lastPtyOutputAt = Date.now()
        // A foreground child exiting emits the shell prompt; refresh busy
        // state right away so the next fast @alias / slash line is not sent
        // to the shell during the polling interval.
        if (foregroundBusyRef.current) foregroundPollRef.current?.()
        if (agentModeRef.current) {
          // The shell is idle while an agent owns the screen. Bytes that
          // arrive here are a delayed ConPTY repaint, not command output.
          outputQueue = ''
          return
        }
        enqueueOutput(chunk)
      },
      onEnd: () => finishStream(),
      onError: (error) => finishStream(error)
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
        scheduleHardRepaint()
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
        scheduleHardRepaint()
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
    const handleCommandEvent = (event: Event) => {
      const detail = (event as CustomEvent<TerminalCommandDetail>).detail
      if (!detail?.command) return
      if (detail.tabId && detail.tabId !== tab.id) return
      if (detail.repoPath && detail.repoPath !== tab.repoPath) return
      agentRuntime.runCommand(detail.command)
      if (activeRef.current) term.focus()
    }
    const handleShellCommandEvent = (event: Event) => {
      const detail = (event as CustomEvent<TerminalCommandDetail>).detail
      if (!detail?.command) return
      if (detail.tabId && detail.tabId !== tab.id) return
      if (detail.repoPath && detail.repoPath !== tab.repoPath) return
      agentRuntime.runShellCommand(detail.command)
      if (activeRef.current) term.focus()
    }
    const createEvidenceForBlock = async (
      block: TerminalCommandBlock,
      source: 'failure' | 'manual'
    ): Promise<TerminalEvidencePack | null> => {
      try {
        const output = extractBlockOutput(term, block)
        const state = useAppStore.getState()
        const repo = state.repos.find((item) => item.path === tab.repoPath)
        return await createTerminalEvidencePack({
          block,
          output,
          repoPath: tab.repoPath || '',
          branch: repo?.branch || '',
          cwd: tab.cwd || tab.repoPath || '',
          shell: tab.shell || '',
          source
        })
      } catch (error) {
        if (!disposed) {
          toast(
            'error',
            t('terminalEvidencePackFailed'),
            error instanceof Error ? error.message : String(error)
          )
        }
        return null
      }
    }
    const handleBlockActionEvent = (event: Event) => {
      const detail = (event as CustomEvent<TerminalBlockActionDetail>).detail
      if (!detail || detail.tabId !== tab.id) return
      const block = blockTracker.findBlock(detail.blockId)
      if (!block) return
      if (detail.action === 'scroll') {
        term.scrollToLine(Math.max(0, block.promptLine))
        if (activeRef.current) term.focus()
        return
      }
      if (detail.action === 'copy') {
        const text = extractBlockCopyText(term, block)
        if (!text) {
          toast('info', t('terminalBlocksCopyEmpty'))
          return
        }
        void writeClipboardText(text)
          .then(() => toast('success', t('terminalBlocksCopied')))
          .catch(() => toast('error', t('terminalCopyFailed')))
        return
      }
      if (detail.action === 'pack') {
        void (async () => {
          const pack = await createEvidenceForBlock(block, 'manual')
          if (disposed || !pack) return
          agentRuntime.stageAttachment(pack.path)
          toast(
            'success',
            t('terminalEvidencePackCreated'),
            t('terminalEvidencePackStagedDesc', { name: pack.name })
          )
        })()
        return
      }
      if (detail.action === 'ask-agent') {
        void (async () => {
          const outputTail = extractBlockOutput(term, block)
          const pack = await createEvidenceForBlock(block, 'failure')
          if (disposed) return
          let evidenceName: string | undefined
          if (pack) {
            agentRuntime.stageAttachment(pack.path)
            evidenceName = pack.name
            toast('success', t('terminalEvidencePackCreated'), pack.name)
          }
          const prompt = buildAgentDebugPrompt(
            block,
            evidenceName ? '' : outputTail,
            languageRef.current,
            evidenceName
          )
          const summary = block.command
            ? t('terminalBlocksDebugSummary', {
                command: block.command,
                code: block.exitCode ?? 1
              })
            : undefined
          agentRuntime.askAgent(prompt, summary)
        })()
      }
    }
    const handleEvidenceActionEvent = (event: Event) => {
      const detail = (event as CustomEvent<TerminalEvidenceActionDetail>).detail
      if (!detail || (detail.tabId && detail.tabId !== tab.id)) return
      const pack = loadEvidencePacks().find((item) => item.id === detail.packId)
      if (!pack) {
        toast('error', t('terminalEvidenceMissing'))
        return
      }
      if (detail.action === 'stage') {
        const added = agentRuntime.stageAttachment(pack.path)
        toast(
          added ? 'success' : 'info',
          t(added ? 'terminalEvidenceStaged' : 'terminalEvidenceAlreadyStaged'),
          pack.name
        )
        if (added && activeRef.current) term.focus()
        return
      }
      if (detail.action === 'copy') {
        void writeClipboardText(pack.markdown)
          .then(() => toast('success', t('terminalEvidenceCopied'), pack.name))
          .catch(() => toast('error', t('terminalCopyFailed')))
      }
    }
    window.addEventListener('focus', refreshOnFocus)
    window.addEventListener('resize', handleWindowResize)
    window.addEventListener(TERMINAL_RECOVER_EVENT, handleRecoverEvent)
    window.addEventListener(TERMINAL_CLIPBOARD_EVENT, handleClipboardEvent)
    window.addEventListener(TERMINAL_COMMAND_EVENT, handleCommandEvent)
    window.addEventListener(TERMINAL_SHELL_COMMAND_EVENT, handleShellCommandEvent)
    window.addEventListener(TERMINAL_BLOCK_ACTION_EVENT, handleBlockActionEvent)
    window.addEventListener(TERMINAL_EVIDENCE_ACTION_EVENT, handleEvidenceActionEvent)
    document.addEventListener('visibilitychange', refreshWhenVisible)

    return () => {
      disposed = true
      fontEpochRef.current += 1
      if (resizeTimer) window.clearTimeout(resizeTimer)
      if (outputTimer) window.clearTimeout(outputTimer)
      if (repaintRaf) window.cancelAnimationFrame(repaintRaf)
      for (const timer of repaintTimers) window.clearTimeout(timer)
      repaintTimers.clear()
      repaintRef.current = null
      outputQueue = ''
      window.removeEventListener('focus', refreshOnFocus)
      window.removeEventListener('resize', handleWindowResize)
      window.removeEventListener(TERMINAL_RECOVER_EVENT, handleRecoverEvent)
      window.removeEventListener(TERMINAL_CLIPBOARD_EVENT, handleClipboardEvent)
      window.removeEventListener(TERMINAL_COMMAND_EVENT, handleCommandEvent)
      window.removeEventListener(TERMINAL_SHELL_COMMAND_EVENT, handleShellCommandEvent)
      window.removeEventListener(TERMINAL_BLOCK_ACTION_EVENT, handleBlockActionEvent)
      window.removeEventListener(TERMINAL_EVIDENCE_ACTION_EVENT, handleEvidenceActionEvent)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      blockTracker.dispose()
      setTerminalBlocks(tab.id, [])
      detachClipboard()
      detachFileDrop()
      mediaActionsRef.current = null
      setStagedMedia([])
      setMediaTarget('shell')
      agentRuntime.dispose()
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
      pendingOutputRef.current = []
    }
    // The terminal instance belongs to one session id for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      ensureOpenedRef.current?.()
      repaintRef.current?.()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [appearance, xtermTheme])

  useEffect(() => {
    if (!visible || !active) return
    const frame = window.requestAnimationFrame(() => {
      ensureOpenedRef.current?.(true)
      repaintRef.current?.()
      if (!focused) return
      terminalRef.current?.focus()
    })
    const settleTimer = window.setTimeout(() => {
      ensureOpenedRef.current?.(false)
      repaintRef.current?.()
    }, 90)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(settleTimer)
    }
  }, [active, focused, visible, rect?.left, rect?.top, rect?.width, rect?.height])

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
        {passthroughProcess ? (
          <div
            title={t('terminalPassthroughTooltip', { process: passthroughProcess })}
            className="pointer-events-none absolute right-3 top-2 z-20 inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--panel-solid)]/90 px-2 py-0.5 text-[10px] font-medium text-[var(--accent)] shadow-sm backdrop-blur-sm"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
            <span>{t('terminalPassthroughBadge')}</span>
            <span className="code-font text-[var(--muted)]">· {passthroughProcess}</span>
          </div>
        ) : null}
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
