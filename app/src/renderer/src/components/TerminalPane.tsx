import { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import type { AgentAttachment, AgentCoordinatorRun, AgentTask, TerminalTab } from '@/types/api'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { TerminalLayoutRect } from '@/lib/terminalLayout'
import {
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  transparentColorHex
} from '@/lib/terminalAppearance'
import { createTerminalAtRouter } from '@/lib/terminalAgentDispatch'
import { attachTerminalAgentStream, writeTerminalThought } from '@/lib/terminalAgentStream'
import { attachTerminalFusionStream } from '@/lib/terminalFusionStream'
import {
  estimateFusionLevel,
  fusionAssignmentLabel,
  normalizeFusionLevel,
  planFusion,
  type FusionLevel
} from '@/lib/agentFusion'
import { sanitizeTerminalText } from '@/lib/terminalMarkdown'
import {
  buildHandoffContext as buildThreadHandoffContext,
  clearThreadSnapshot,
  collectThreadTasks,
  compactThread,
  consumeCompactionEvent,
  estimateTokens,
  formatCompactionNotice,
  getThreadSnapshot,
  MANUAL_KEEP_TURNS,
  threadIdOf
} from '@/lib/agentContext'
import { attachmentFromPath, mergeAttachments } from '@/lib/agentAttachments'
import {
  findConfigOption,
  flattenOptionValues,
  formatModelLabel
} from '@/lib/agentConfig'
import type { AgentConfigOption } from '@/types/api'
import { readClipboardText, writeClipboardText } from '@/lib/clipboard'
import {
  clipboardEventFiles,
  nativeFilePath,
  readBrowserClipboardFiles,
  readClipboardMediaPaths,
  saveAttachmentFile
} from '@/lib/terminalMedia'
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
  const [mediaDragOver, setMediaDragOver] = useState(false)
  const [stagedMedia, setStagedMedia] = useState<AgentAttachment[]>([])
  const [mediaTarget, setMediaTarget] = useState<'agent' | 'shell'>('shell')
  const mediaActionsRef = useRef<{ remove: (path: string) => void } | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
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
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => webgl.dispose())
      term.loadAddon(webgl)
    } catch {
      // Software rendering / restricted WebGL: xterm's canvas renderer remains.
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
      if (openedRef.current) term.write(data)
      else pendingOutputRef.current.push(data)
    }

    const rendererCleanups: Array<() => void> = []
    let disposed = false
    let followUpReady = false
    let followUpTask: AgentTask | null = null
    let activeTask: AgentTask | null = null
    let pendingAlias: string | null = null
    let handoffContext = ''
    let pendingAttachments: AgentAttachment[] = []
    let fusionLevel: FusionLevel | null = null
    let fusionRunId: string | null = null
    let fusionCleanup: (() => void) | null = null
    let followUpHintShown = false
    let atRouter: ReturnType<typeof createTerminalAtRouter> | null = null

    const publishMedia = () => {
      if (disposed) return
      setStagedMedia(pendingAttachments.slice())
      setMediaTarget(pendingAlias || followUpTask || fusionLevel ? 'agent' : 'shell')
    }
    const assignPending = (next: AgentAttachment[]) => {
      pendingAttachments = next
      publishMedia()
    }
    const pendingPromptMark = () => {
      if (pendingAttachments.length === 0) return ''
      return `\x1b[32m${pendingAttachments
        .map((item) => `[${item.name || 'file'}]`)
        .join(' ')}\x1b[0m `
    }
    const mediaOnlyPrompt = () =>
      t('terminalMediaOnlyPrompt', {
        files: pendingAttachments.map((item) => item.name || item.path).join(', ')
      })

    const printAliasPrompt = (alias: string, withHint = true) => {
      agentModeRef.current = true
      activeTask = null
      pendingAlias = alias
      fusionLevel = null
      fusionRunId = null
      followUpReady = true
      atRouter?.reset()
      if (withHint) {
        writeLocal(
          `\r\n\x1b[2m${t('terminalAgentNeedPromptShort', { alias })}\x1b[0m\r\n`
        )
      }
      writeLocal(`\x1b[36m@${alias} ›\x1b[0m ${pendingPromptMark()}`)
      publishMedia()
      if (activeRef.current) term.focus()
    }

    const printFollowUpPrompt = (task: AgentTask, withHint = true) => {
      agentModeRef.current = true
      activeTask = task
      followUpTask = task
      pendingAlias = null
      handoffContext = ''
      fusionLevel = null
      fusionRunId = null
      followUpReady = true
      atRouter?.reset()
      if (withHint && !followUpHintShown) {
        followUpHintShown = true
        writeLocal(`\r\n\x1b[2m${t('terminalAgentFollowUpHint')}\x1b[0m\r\n`)
      }
      writeLocal(`\x1b[36m@${task.alias} ›\x1b[0m ${pendingPromptMark()}`)
      publishMedia()
      if (activeRef.current) term.focus()
    }

    interface TerminalSession {
      threadId: string
      alias: string
      tasks: AgentTask[]
      latest: AgentTask
    }

    type TerminalSessionItem =
      | { kind: 'thread'; timestamp: number; session: TerminalSession }
      | { kind: 'fusion'; timestamp: number; run: AgentCoordinatorRun }

    let cachedSessionItems: TerminalSessionItem[] = []

    const sessionStatusLabel = (status: string): string => {
      if (status === 'completed') return t('terminalAgentStatusCompleted')
      if (status === 'failed') return t('terminalAgentStatusFailed')
      if (status === 'cancelled') return t('terminalAgentStatusCancelled')
      if (status === 'waiting_permission') return t('terminalAgentStatusWaiting')
      return t('terminalAgentStatusRunning')
    }

    const collectFusionTaskIds = (): Set<string> => {
      const ids = new Set<string>()
      for (const run of useAppStore.getState().agentFusionHistory) {
        for (const round of run.rounds ?? []) {
          if (round.brainTaskId) ids.add(round.brainTaskId)
          for (const task of round.tasks ?? []) {
            if (task.taskId) ids.add(task.taskId)
          }
        }
      }
      return ids
    }

    const collectSessions = (aliasFilter?: string): TerminalSession[] => {
      const wanted = aliasFilter?.replace(/^@/, '').toLowerCase()
      const state = useAppStore.getState()
      const repoPath = tab.repoPath || state.selectedRepoPath
      const enabledAliases = new Set(
        (state.config?.agentExtensions ?? [])
          .filter((ext) => ext.enabled)
          .map((ext) => ext.alias.toLowerCase())
      )
      const fusionTaskIds = collectFusionTaskIds()
      const map = new Map<string, AgentTask[]>()
      for (const task of state.agentTasks) {
        if (repoPath && task.repoPath !== repoPath) continue
        if (!enabledAliases.has(task.alias.toLowerCase())) continue
        if (wanted && task.alias.toLowerCase() !== wanted) continue
        if (fusionTaskIds.has(task.id)) continue
        const key = task.threadId || task.id
        const current = map.get(key) ?? []
        current.push(task)
        map.set(key, current)
      }
      return Array.from(map.entries())
        .map(([threadId, tasks]) => {
          const sorted = [...tasks].sort(
            (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
          )
          return {
            threadId,
            alias: sorted[0]?.alias ?? '',
            tasks: sorted,
            latest: sorted[0]
          }
        })
        .filter((session) => Boolean(session.latest))
        .sort(
          (a, b) =>
            (Date.parse(b.latest.updatedAt) || 0) -
            (Date.parse(a.latest.updatedAt) || 0)
        )
    }

    const collectSessionItems = (aliasFilter?: string): TerminalSessionItem[] => {
      const wanted = aliasFilter?.replace(/^@/, '').toLowerCase()
      const state = useAppStore.getState()
      const repoPath = tab.repoPath || state.selectedRepoPath
      const fusionRuns = state.agentFusionHistory
        .filter((run) => !repoPath || run.repoPath === repoPath)
        .filter(
          (run) =>
            !wanted ||
            run.brainAlias.toLowerCase() === wanted ||
            run.workerAliases.some((alias) => alias.toLowerCase() === wanted)
        )
        .map<TerminalSessionItem>((run) => ({
          kind: 'fusion',
          timestamp: run.createdAt || 0,
          run
        }))
      const threads = collectSessions(aliasFilter).map<TerminalSessionItem>(
        (session) => ({
          kind: 'thread',
          timestamp: Date.parse(session.latest.updatedAt) || 0,
          session
        })
      )
      return [...fusionRuns, ...threads]
        .sort((a, b) => b.timestamp - a.timestamp)
    }

    const reprintAgentPrompt = () => {
      if (pendingAlias) printAliasPrompt(pendingAlias, false)
      else if (followUpTask) printFollowUpPrompt(followUpTask, false)
      else if (fusionLevel) printFusionPrompt(fusionLevel, fusionRunId)
    }

    const renderSessions = (aliasFilter?: string) => {
      const items = collectSessionItems(aliasFilter).slice(0, 9)
      cachedSessionItems = items
      writeLocal(`\r\n\x1b[36m── ${t('terminalAgentSessionTitle')} ──\x1b[0m\r\n`)
      if (items.length === 0) {
        writeLocal(`\x1b[2m${t('terminalAgentSessionEmpty')}\x1b[0m\r\n`)
      } else {
        const currentKey = followUpTask
          ? followUpTask.threadId || followUpTask.id
          : ''
        items.forEach((item, index) => {
          if (item.kind === 'fusion') {
            const run = item.run
            const rounds = run.rounds ?? []
            const current = fusionRunId === run.id
            const level = run.fusion?.level ?? 'standard'
            const time = new Date(run.createdAt)
            const timeLabel = Number.isNaN(time.getTime())
              ? '--:--'
              : time.toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit'
                })
            const goal = sanitizeTerminalText(run.goal)
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 80)
            const brainModel = run.fusion?.brainModel
              ? formatModelLabel(run.fusion.brainModel)
              : ''
            const workers = run.workerAliases
              .map((alias) => {
                const model = run.fusion?.workerModels?.[alias]
                return `@${alias}${model ? ` (${formatModelLabel(model)})` : ''}`
              })
              .join(' · ')
            writeLocal(
              `${current ? '\x1b[35m' : '\x1b[2m'}${index + 1}. ${
                current ? '●' : '○'
              } ⚡ fusion:${level} · ${rounds.length}/${run.maxRounds} · ${sessionStatusLabel(
                run.status
              )} · ${timeLabel}\x1b[0m\r\n`
            )
            writeLocal(`\x1b[2m   ${goal}\x1b[0m\r\n`)
            writeLocal(
              `\x1b[2m   brain @${run.brainAlias}${
                brainModel ? ` (${brainModel})` : ''
              } · workers ${workers || '—'}\x1b[0m\r\n`
            )
            return
          }
          const session = item.session
          const current = session.threadId === currentKey
          const time = new Date(session.latest.updatedAt)
          const timeLabel = Number.isNaN(time.getTime())
            ? '--:--'
            : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          const preview = sanitizeTerminalText(session.latest.prompt)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80)
          const model = session.latest.configValues?.model
            ? formatModelLabel(session.latest.configValues.model)
            : ''
          writeLocal(
            `${current ? '\x1b[32m' : '\x1b[2m'}${index + 1}. ${
              current ? '●' : '○'
            } @${session.alias} #${session.threadId
              .replace(/^task_/i, '')
              .slice(-6)} · ${t('terminalAgentSessionTurns', {
              turns: String(session.tasks.length)
            })} · ${sessionStatusLabel(session.latest.status)}${
              model ? ` · ${model}` : ''
            } · ${timeLabel}\x1b[0m\r\n`
          )
          writeLocal(`\x1b[2m   ${preview}\x1b[0m\r\n`)
        })
      }
      writeLocal(`\x1b[2m${t('terminalAgentSessionHint')}\x1b[0m\r\n`)
      reprintAgentPrompt()
    }

    const buildHandoffContext = (session: TerminalSession, targetAlias: string): string => {
      return buildThreadHandoffContext(session.tasks, targetAlias)
    }

    const printHandoffPrompt = (alias: string) => {
      agentModeRef.current = true
      pendingAlias = alias
      followUpReady = true
      atRouter?.reset()
      writeLocal(`\x1b[36m@${alias} ›\x1b[0m ${pendingPromptMark()}`)
      publishMedia()
      if (activeRef.current) term.focus()
    }

    let fusionHintShown = false
    const printFusionPrompt = (level: FusionLevel, runId: string | null = null) => {
      agentModeRef.current = true
      activeTask = null
      fusionLevel = level
      fusionRunId = runId
      pendingAlias = null
      followUpTask = null
      handoffContext = ''
      followUpReady = true
      atRouter?.reset()
      if (!fusionHintShown) {
        fusionHintShown = true
        writeLocal(`\r\n\x1b[2m${t('terminalFusionPromptHint')}\x1b[0m\r\n`)
      }
      writeLocal(`\x1b[35m⚡ fusion:${level} ›\x1b[0m ${pendingPromptMark()}`)
      publishMedia()
      if (activeRef.current) term.focus()
    }

    const runFusion = async (level: FusionLevel, goal: string) => {
      const text = goal.trim()
      if (!text) {
        printFusionPrompt(level)
        return
      }
      const staged = pendingAttachments.slice()
      assignPending([])
      const restoreStaged = () => {
        if (staged.length === 0) return
        assignPending(mergeAttachments(pendingAttachments, staged.map((item) => item.path)))
      }
      const goalText =
        staged.length === 0
          ? text
          : `${text}\n\n${staged
              .map((item) => `[${item.kind || 'file'}] ${item.name || item.path}`)
              .join('\n')}`
      agentModeRef.current = true
      activeTask = null
      fusionLevel = level
      fusionRunId = null
      followUpReady = false
      pendingAlias = null
      followUpTask = null
      handoffContext = ''
      atRouter?.reset()
      fusionCleanup?.()
      fusionCleanup = null

      let state = useAppStore.getState()
      const enabled = (state.config?.agentExtensions ?? []).filter((ext) => ext.enabled)
      if (enabled.length < 2) {
        restoreStaged()
        writeLocal(`\r\n\x1b[31m[${t('terminalFusionNeedsTwo')}]\x1b[0m\r\n`)
        printFusionPrompt(level)
        return
      }
      const missing = enabled.filter((ext) => !state.extensionModels[ext.id])
      if (missing.length > 0) {
        writeLocal(`\r\n\x1b[2m[${t('terminalFusionPreparing')}]\x1b[0m\r\n`)
        await Promise.allSettled(
          missing.map((ext) => state.loadExtensionModels(ext.id, true))
        )
        if (disposed) return
        state = useAppStore.getState()
      }

      const planned = planFusion({
        level,
        extensions: state.config?.agentExtensions ?? [],
        models: state.extensionModels
      })
      if ('error' in planned) {
        restoreStaged()
        writeLocal(`\r\n\x1b[31m[${t('terminalFusionNeedsTwo')}]\x1b[0m\r\n`)
        printFusionPrompt(level)
        return
      }
      const plan = planned.plan
      const workerConfigValues: Record<string, Record<string, string>> = {}
      for (const worker of plan.workers) {
        workerConfigValues[worker.alias.toLowerCase()] = worker.configValues
      }
      const goalPreview = sanitizeTerminalText(goalText)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220)
      writeLocal(
        `\r\n\x1b[35m⚡ FUSION ${level.toUpperCase()} · ${plan.maxRounds} ${
          level === 'light' ? 'round' : 'rounds'
        }\x1b[0m\r\n`
      )
      writeLocal(
        `\x1b[2m  brain: ${fusionAssignmentLabel(plan.brain)}\x1b[0m\r\n`
      )
      writeLocal(
        `\x1b[2m  workers: ${plan.workers
          .map((worker) => fusionAssignmentLabel(worker))
          .join(' · ')}\x1b[0m\r\n`
      )
      writeLocal(`\x1b[2m  goal: ${goalPreview}\x1b[0m\r\n`)

      const request = state.runAgentCoordinator({
        brainAlias: plan.brain.alias,
        workerAliases: plan.workers.map((worker) => worker.alias),
        goal: goalText,
        repoPath: tab.repoPath || state.selectedRepoPath,
        maxRounds: plan.maxRounds,
        useMcp: false,
        difficulty: level,
        brainConfigValues: plan.brain.configValues,
        workerConfigValues,
        attachments: staged
      })
      const runId = useAppStore.getState().agentCoordinator?.id
      if (!runId) {
        restoreStaged()
        writeLocal(`\r\n\x1b[31m[${t('terminalFusionFailed')}]\x1b[0m\r\n`)
        printFusionPrompt(level)
        return
      }
      fusionRunId = runId
      fusionCleanup = attachTerminalFusionStream(runId, writeLocal, (run) => {
        fusionCleanup = null
        if (!disposed) printFusionPrompt(level, run.id)
      })
      void request.then((id) => {
        if (!id && !disposed) {
          restoreStaged()
          writeLocal(`\r\n\x1b[31m[${t('terminalFusionFailed')}]\x1b[0m\r\n`)
          printFusionPrompt(level)
        }
      })
    }

    const handleFusionCommand = (argText: string) => {
      const raw = argText.trim()
      if (!raw) {
        writeLocal(`\r\n\x1b[2m${t('terminalFusionUsage')}\x1b[0m\r\n`)
        reprintAgentPrompt()
        return
      }
      const parts = raw.split(/\s+/)
      const flag = (parts[0] ?? '').toLowerCase()
      if (flag === '-model' || flag === '--model' || flag === 'model') {
        void handleConfigCommand('model', parts.slice(1).join(' ').trim())
        return
      }
      const explicit = normalizeFusionLevel(parts[0] ?? '')
      const goal = (explicit ? parts.slice(1).join(' ') : raw).trim()
      if (!goal) {
        if (explicit) {
          printFusionPrompt(explicit)
        } else {
          writeLocal(`\r\n\x1b[2m${t('terminalFusionUsage')}\x1b[0m\r\n`)
          reprintAgentPrompt()
        }
        return
      }
      const level = explicit ?? estimateFusionLevel(goal)
      void runFusion(level, goal)
    }

    const currentSessionAlias = (): string | null => {
      const alias = pendingAlias ?? followUpTask?.alias ?? null
      return alias ? alias.replace(/^@/, '').toLowerCase() : null
    }

    const restoreTerminalPrompt = () => {
      if (pendingAlias || followUpTask || fusionLevel) reprintAgentPrompt()
      else writePty('\r')
    }

    const findOptionByKind = (
      options: AgentConfigOption[] | undefined,
      kind: 'model' | 'effort'
    ): AgentConfigOption | undefined => {
      if (!options) return undefined
      if (kind === 'model') {
        return (
          findConfigOption(options, 'model') ??
          options.find((option) =>
            /model/.test(
              `${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase()
            )
          )
        )
      }
      return options.find((option) =>
        /think|reason/.test(
          `${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase()
        )
      )
    }

    const configValueLabel = (value: { value: string; name: string }): string => {
      const formatted = formatModelLabel(value.value) || value.value
      return value.name && value.name !== value.value
        ? `${value.name} (${formatted})`
        : formatted
    }

    const displayCurrentConfig = (
      ext: { id: string; configValues?: Record<string, string> },
      kind: 'model' | 'effort'
    ): string => {
      const options = useAppStore.getState().extensionModels[ext.id]
      const option = findOptionByKind(options, kind)
      const raw =
        (option && (ext.configValues?.[option.id] || option.currentValue)) ||
        (kind === 'model' ? ext.configValues?.model : '') ||
        ''
      if (!raw) return ''
      return kind === 'model' ? formatModelLabel(raw) : raw
    }

    const ensureExtOptions = async (ext: {
      id: string
      alias: string
    }): Promise<AgentConfigOption[] | undefined> => {
      let state = useAppStore.getState()
      if (state.extensionModels[ext.id]) return state.extensionModels[ext.id]
      writeLocal(
        `\r\n\x1b[2m[${t('terminalConfigLoading', { alias: ext.alias })}]\x1b[0m\r\n`
      )
      await state.loadExtensionModels(ext.id, true)
      if (disposed) return undefined
      state = useAppStore.getState()
      return state.extensionModels[ext.id]
    }

    const printTerminalDocs = () => {
      writeLocal(
        `\r\n\x1b[36m── ${t('terminalAgentHelpTitle')} ──\x1b[0m\r\n`
      )
      for (const line of t('terminalAgentHelpBody').split('\n')) {
        writeLocal(`\x1b[2m${line}\x1b[0m\r\n`)
      }
    }

    const handleConfigCommand = async (
      kind: 'model' | 'effort',
      argText: string
    ) => {
      const kindLabel =
        kind === 'model'
          ? t('terminalConfigKindModel')
          : t('terminalConfigKindEffort')
      const usage =
        kind === 'model'
          ? t('terminalConfigModelUsage')
          : t('terminalConfigEffortUsage')
      let text = argText.trim()
      let alias = currentSessionAlias()
      if (text.startsWith('@')) {
        const parsed = text.match(/^@([a-zA-Z0-9_-]+)\s*([\s\S]*)$/)
        if (parsed) {
          alias = parsed[1].toLowerCase()
          text = parsed[2].trim()
        }
      }
      const enabled = (useAppStore.getState().config?.agentExtensions ?? []).filter(
        (ext) => ext.enabled
      )
      if (!alias) {
        writeLocal(
          `\r\n\x1b[36m── ${t('terminalConfigAllTitle')} ──\x1b[0m\r\n`
        )
        if (enabled.length === 0) {
          writeLocal(`\x1b[2m${t('terminalConfigNoAgent')}\x1b[0m\r\n`)
        } else {
          for (const ext of enabled) {
            const current = displayCurrentConfig(ext, kind) || '—'
            writeLocal(`\x1b[2m  @${ext.alias} · ${current}\x1b[0m\r\n`)
          }
        }
        writeLocal(
          `\x1b[2m${t('terminalConfigUsage', { usage })}\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      const ext = enabled.find((item) => item.alias.toLowerCase() === alias)
      if (!ext) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalConfigUnknownAgent', {
            alias
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      const options = await ensureExtOptions(ext)
      if (disposed) return
      const option = findOptionByKind(options, kind)
      const values = option ? flattenOptionValues(option.options) : []
      if (!option || values.length === 0) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalConfigNoOption', {
            alias: ext.alias,
            kind: kindLabel
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      const current = ext.configValues?.[option.id] || option.currentValue || ''
      if (!text) {
        writeLocal(
          `\r\n\x1b[36m── ${t('terminalConfigTitle', {
            kind: kindLabel,
            alias: ext.alias
          })} ──\x1b[0m\r\n`
        )
        values.forEach((value, index) => {
          const marker = value.value === current ? '\x1b[32m●\x1b[0m' : ' '
          writeLocal(
            `\x1b[2m  ${index + 1}. ${marker} ${configValueLabel(value)}\x1b[0m\r\n`
          )
        })
        writeLocal(
          `\x1b[2m${t('terminalConfigUsage', { usage })}\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      let chosen: (typeof values)[number] | undefined
      if (/^\d+$/.test(text)) {
        chosen = values[Number(text) - 1]
      }
      if (!chosen) {
        const needle = text.toLowerCase()
        chosen =
          values.find(
            (value) =>
              value.value.toLowerCase() === needle ||
              value.name.toLowerCase() === needle
          ) ??
          values.find((value) =>
            `${value.value} ${value.name}`.toLowerCase().includes(needle)
          )
      }
      if (!chosen) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalConfigInvalid', {
            kind: kindLabel,
            value: text
          })}]\x1b[0m\r\n`
        )
        writeLocal(
          `\x1b[2m${t('terminalConfigUsage', { usage })}\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      await useAppStore.getState().saveExtension(
        {
          ...ext,
          configValues: { ...(ext.configValues ?? {}), [option.id]: chosen.value }
        },
        true
      )
      if (disposed) return
      writeLocal(
        `\r\n\x1b[32m[${t('terminalConfigSet', {
          alias: ext.alias,
          kind: kindLabel,
          value: configValueLabel(chosen)
        })}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
    }

    const selectSession = (target: string, handoffAlias?: string) => {
      const items = cachedSessionItems.length
        ? cachedSessionItems
        : collectSessionItems()
      const numeric = /^\d+$/.test(target) ? Number(target) : 0
      const clean = target.replace(/^task_/i, '')
      const item =
        numeric > 0
          ? items[numeric - 1]
          : items.find((entry) => {
              if (entry.kind === 'fusion') {
                return entry.run.id.replace(/^coord_/i, '').startsWith(clean)
              }
              return entry.session.threadId
                .replace(/^task_/i, '')
                .startsWith(clean)
            })
      if (!item) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalAgentSessionNotFound', {
            target
          })}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }

      if (item.kind === 'fusion') {
        if (handoffAlias) {
          writeLocal(
            `\r\n\x1b[33m[${t('terminalFusionCannotHandoff')}]\x1b[0m\r\n`
          )
          reprintAgentPrompt()
          return
        }
        const run = item.run
        const level = run.fusion?.level ?? 'standard'
        const rounds = run.rounds ?? []
        agentModeRef.current = true
        activeTask = null
        fusionLevel = level
        fusionRunId = run.id
        followUpTask = null
        pendingAlias = null
        handoffContext = ''
        followUpReady = true
        atRouter?.reset()
        writeLocal(
          `\r\n\x1b[35m[⚡ fusion:${level} · ${sessionStatusLabel(
            run.status
          )} · ${rounds.length}/${run.maxRounds}]\x1b[0m\r\n`
        )
        writeLocal(
          `\x1b[2m  ${sanitizeTerminalText(run.goal)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180)}\x1b[0m\r\n`
        )
        if (run.summary) {
          const summary = sanitizeTerminalText(run.summary).trim().slice(-600)
          writeLocal(
            `\x1b[2m${summary.replace(/\r?\n/g, '\r\n  ')}\x1b[0m\r\n`
          )
        }
        printFusionPrompt(level, run.id)
        return
      }

      const session = item.session
      if (handoffAlias) {
        const wanted = handoffAlias.replace(/^@/, '').toLowerCase()
        const enabled = (useAppStore.getState().config?.agentExtensions ?? []).filter(
          (ext) => ext.enabled
        )
        if (!enabled.some((ext) => ext.alias.toLowerCase() === wanted)) {
          writeLocal(
            `\r\n\x1b[33m[${t('terminalAgentSessionInvalidAlias', {
              alias: wanted
            })}]\x1b[0m\r\n`
          )
          reprintAgentPrompt()
          return
        }
        handoffContext = buildHandoffContext(session, wanted)
        activeTask = session.latest
        followUpTask = session.latest
        pendingAlias = null
        fusionLevel = null
        fusionRunId = null
        followUpReady = true
        atRouter?.reset()
        writeLocal(
          `\r\n\x1b[32m[${t('terminalAgentSessionHandoff', {
            from: session.alias,
            to: wanted,
            chars: String(handoffContext.length)
          })}]\x1b[0m\r\n`
        )
        writeLocal(
          `\x1b[2m${t('terminalAgentSessionHandoffHint', {
            alias: wanted
          })}\x1b[0m\r\n`
        )
        printHandoffPrompt(wanted)
        return
      }
      followUpTask = session.latest
      pendingAlias = null
      handoffContext = ''
      fusionLevel = null
      fusionRunId = null
      followUpReady = true
      atRouter?.reset()
      writeLocal(
        `\r\n\x1b[32m[${t('terminalAgentSessionSelected', {
          alias: session.alias,
          turns: String(session.tasks.length),
          status: sessionStatusLabel(session.latest.status)
        })}]\x1b[0m\r\n`
      )
      const tail = sanitizeTerminalText(session.latest.outputText ?? '')
        .trim()
        .slice(-360)
      if (tail) {
        writeLocal(
          `\x1b[2m${tail.replace(/\r?\n/g, '\r\n  ')}\x1b[0m\r\n`
        )
      }
      printFollowUpPrompt(session.latest, false)
    }

    const startNewSession = (aliasArg?: string) => {
      const state = useAppStore.getState()
      const enabled = (state.config?.agentExtensions ?? []).filter((ext) => ext.enabled)
      const requested = (aliasArg || pendingAlias || followUpTask?.alias || '')
        .replace(/^@/, '')
        .toLowerCase()
      const alias = requested || enabled[0]?.alias || ''
      if (!alias || !enabled.some((ext) => ext.alias.toLowerCase() === alias)) {
        if (!alias) {
          writeLocal(
            `\r\n\x1b[33m[${t('agentNoEnabledExt')}]\x1b[0m\r\n`
          )
        } else {
          writeLocal(
            `\r\n\x1b[33m[${t('terminalAgentSessionInvalidAlias', {
              alias
            })}]\x1b[0m\r\n`
          )
        }
        reprintAgentPrompt()
        return
      }
      followUpTask = null
      handoffContext = ''
      fusionLevel = null
      printAliasPrompt(alias, false)
    }

    const clearSessions = async (all: boolean) => {
      const state = useAppStore.getState()
      const repoPath = all ? undefined : tab.repoPath || state.selectedRepoPath
      const removed = await state.clearAgentSessionHistory(repoPath)
      cachedSessionItems = []
      agentModeRef.current = false
      followUpReady = false
      activeTask = null
      followUpTask = null
      pendingAlias = null
      fusionLevel = null
      assignPending([])
      handoffContext = ''
      fusionRunId = null
      fusionCleanup?.()
      fusionCleanup = null
      atRouter?.reset()
      flushPendingPtyResize()
      writeLocal(
        `\r\n\x1b[32m[${t('terminalAgentSessionCleared', {
          count: String(removed)
        })}]\x1b[0m\r\n`
      )
      writeLocal(`\x1b[2m[${t('terminalAgentFollowUpExit')}]\x1b[0m\r\n`)
      writePty('\r')
    }

    const handleSessionCommand = (argText: string) => {
      const text = argText.trim()
      if (!text || text.toLowerCase() === 'list' || text.toLowerCase() === 'all') {
        renderSessions()
        return
      }
      const parts = text.split(/\s+/)
      const sub = parts[0].toLowerCase()
      if (sub === 'clear' || sub === 'reset') {
        void clearSessions((parts[1] ?? '').toLowerCase() === 'all')
        return
      }
      if (sub === 'new') {
        startNewSession(parts.slice(1).join(' '))
        return
      }
      if (sub === 'list' || sub === 'all') {
        renderSessions(parts.slice(1).join(' ').trim() || undefined)
        return
      }
      const handoff = text.match(/^(\S+)\s+@([a-zA-Z0-9_-]+)$/)
      if (handoff) {
        selectSession(handoff[1], handoff[2])
        return
      }
      if (text.startsWith('@')) {
        renderSessions(text)
        return
      }
      selectSession(text)
    }

    const attachmentSummary = () =>
      pendingAttachments.map((item) => item.name || item.path).join(', ')

    const printPendingAttachments = () => {
      if (pendingAttachments.length === 0) {
        writeLocal(
          `\r\n\x1b[2m[${t('terminalAgentAttachEmpty')}]\x1b[0m\r\n`
        )
        return
      }
      writeLocal(
        `\r\n\x1b[36m[${t('terminalAgentAttachList', {
          count: String(pendingAttachments.length),
          files: attachmentSummary()
        })}]\x1b[0m\r\n`
      )
    }

    const parseAttachPaths = (text: string): string[] => {
      const paths: string[] = []
      const pattern = /"([^"]+)"|'([^']+)'|([^\s]+)/g
      let match: RegExpExecArray | null
      while ((match = pattern.exec(text)) !== null) {
        paths.push(match[1] || match[2] || match[3] || '')
      }
      return paths.filter(Boolean)
    }

    const handleAttachCommand = async (argText: string) => {
      const text = argText.trim()
      if (/^(clear|reset|detach)$/i.test(text)) {
        assignPending([])
        writeLocal(
          `\r\n\x1b[32m[${t('terminalAgentAttachCleared')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      let paths: string[] = []
      if (!text) {
        try {
          paths = await window.api.pickFiles()
        } catch {
          paths = []
        }
        if (disposed) return
      } else {
        const state = useAppStore.getState()
        const base = tab.repoPath || state.selectedRepoPath || state.system?.cwd || ''
        paths = parseAttachPaths(text).map((item) => {
          if (/^[a-zA-Z]:[\\/]/.test(item) || item.startsWith('\\\\') || item.startsWith('/')) {
            return item
          }
          return base ? `${base}\\${item}` : item
        })
      }
      if (paths.length === 0) {
        writeLocal(
          `\r\n\x1b[2m[${t('terminalAgentAttachNone')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      assignPending(mergeAttachments(pendingAttachments, paths))
      writeLocal(
        `\r\n\x1b[32m[${t('terminalAgentAttachAdded', {
          count: String(paths.length),
          files: paths.map((item) => attachmentFromPath(item).name || item).join(', ')
        })}]\x1b[0m\r\n`
      )
      reprintAgentPrompt()
    }

    const handleCompactCommand = (argText: string) => {
      const text = argText.trim().toLowerCase()
      const target = followUpTask
      const threadId = threadIdOf(target)
      if (!threadId) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalAgentCompactNoSession')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      if (text === 'clear' || text === 'reset') {
        clearThreadSnapshot(threadId)
        writeLocal(
          `\r\n\x1b[32m[${t('terminalAgentCompactCleared')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      const state = useAppStore.getState()
      const tasks = collectThreadTasks(state.agentTasks, threadId)
      if (tasks.length === 0) {
        writeLocal(`\r\n\x1b[2m[${t('terminalAgentCompactEmpty')}]\x1b[0m\r\n`)
        reprintAgentPrompt()
        return
      }
      const before = getThreadSnapshot(threadId)
      let snapshot
      try {
        snapshot = compactThread(tasks, {
          keep: MANUAL_KEEP_TURNS,
          repoPath: target?.repoPath,
          manual: true
        })
      } catch {
        writeLocal(`\r\n\x1b[2m[${t('terminalAgentCompactEmpty')}]\x1b[0m\r\n`)
        reprintAgentPrompt()
        return
      }
      const foldedNow = snapshot.turns - (before?.turns ?? 0)
      const event = consumeCompactionEvent(threadId)
      if (foldedNow <= 0) {
        writeLocal(
          `\r\n\x1b[2m[${t('terminalAgentCompactNothing')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      const notice = event
        ? formatCompactionNotice(event)
        : t('terminalAgentCompactManual', {
            folded: String(foldedNow),
            total: String(snapshot.turns),
            tokens: String(estimateTokens(snapshot.digest))
          })
      writeLocal(`\r\n\x1b[32m[${notice}]\x1b[0m\r\n`)
      reprintAgentPrompt()
    }

    const attachTaskStream = (task: AgentTask) => {
      agentModeRef.current = true
      activeTask = task
      followUpReady = false
      pendingAlias = null
      rendererCleanups.push(
        attachTerminalAgentStream(task, writeLocal, {
          onFinished: (finishedTask) => {
            if (disposed) return
            printFollowUpPrompt(finishedTask)
          }
        })
      )
    }

    const startTask = (
      alias: string,
      prompt: string,
      fromFollowUp = false,
      displayPrompt?: string
    ) => {
      const state = useAppStore.getState()
      agentModeRef.current = true
      followUpReady = false
      const parent = followUpTask
      const extraAttachments = pendingAttachments.slice()
      assignPending([])
      const request =
        fromFollowUp && parent
          ? state.followUpAgentTask(parent.id, prompt, extraAttachments)
          : state.startAgentTask({
              aliasOrId: alias,
              prompt,
              repoPath: tab.repoPath || state.selectedRepoPath,
              attachments: extraAttachments,
              displayPrompt
            })
      const attachedNames = extraAttachments
        .map((item) => item.name || item.path)
        .filter(Boolean)
        .join(', ')
      writeLocal(
        `\r\n\x1b[2m[${t('terminalAgentDispatching', { alias })}${
          attachedNames ? ` · ${attachedNames}` : ''
        }]\x1b[0m\r\n`
      )
      void request.then((task) => {
        if (!task) {
          assignPending(mergeAttachments(pendingAttachments, extraAttachments.map((item) => item.path)))
          writeLocal(
            `\r\n\x1b[31m[${t(
              fromFollowUp
                ? 'terminalAgentFollowUpFailed'
                : 'terminalAgentDispatchFailed'
            )}]\x1b[0m\r\n`
          )
          if (parent) printFollowUpPrompt(parent)
          else if (pendingAlias) printAliasPrompt(pendingAlias, false)
          return
        }
        attachTaskStream(task)
        if (fromFollowUp && parent) {
          const event = consumeCompactionEvent(threadIdOf(parent))
          if (event) {
            writeLocal(
              `\r\n\x1b[2m[${formatCompactionNotice(event)}]\x1b[0m\r\n`
            )
          }
        }
      })
    }

    const exitFollowUp = () => {
      agentModeRef.current = false
      followUpReady = false
      activeTask = null
      followUpTask = null
      pendingAlias = null
      handoffContext = ''
      fusionLevel = null
      fusionRunId = null
      fusionCleanup?.()
      fusionCleanup = null
      atRouter?.reset()
      flushPendingPtyResize()
      publishMedia()
      writeLocal(
        `\r\n\x1b[2m[${t('terminalAgentFollowUpExit')}]\x1b[0m\r\n`
      )
      // Ask the shell for a fresh prompt after the agent's screen output.
      writePty('\r')
    }

    const findPendingPermissionTask = (): AgentTask | null => {
      const state = useAppStore.getState()
      for (const candidate of [activeTask, followUpTask]) {
        if (!candidate) continue
        const latest =
          state.agentTasks.find((task) => task.id === candidate.id) ?? candidate
        if (latest.status === 'waiting_permission' && latest.pendingPermission) {
          return latest
        }
      }
      return null
    }

    const isPermissionCommand = (line: string) =>
      /^\/(?:approve|allow|yes|auto|takeover|deny|reject|no)(?:\s|$)/i.test(line)

    const handleFollowUpLine = (line: string) => {
      const text = line.trim()
      if (!text) {
        if (
          pendingAttachments.length > 0 &&
          !findPendingPermissionTask() &&
          (pendingAlias || followUpTask || fusionLevel)
        ) {
          const prompt = mediaOnlyPrompt()
          if (fusionLevel) {
            void runFusion(fusionLevel, prompt)
            return
          }
          if (pendingAlias) {
            const alias = pendingAlias
            const context = handoffContext
            pendingAlias = null
            handoffContext = ''
            followUpReady = false
            const full = context ? `${context}\n\nNew user request:\n${prompt}` : prompt
            writeLocal(`\r\n\x1b[38;2;120;180;120m→ @${alias}\x1b[0m ${prompt}\r\n`)
            startTask(alias, full, false, prompt)
            return
          }
          if (followUpTask) {
            const parent = followUpTask
            writeLocal(
              `\r\n\x1b[38;2;120;180;120m→ @${parent.alias}\x1b[0m ${prompt}\r\n`
            )
            startTask(parent.alias, prompt, true)
            return
          }
        }
        if (pendingAlias) printAliasPrompt(pendingAlias, false)
        else if (followUpTask) printFollowUpPrompt(followUpTask, false)
        else if (fusionLevel) printFusionPrompt(fusionLevel)
        return
      }
      if (text === '/exit' || text === '/shell') {
        exitFollowUp()
        return
      }
      const pendingTask = findPendingPermissionTask()
      if (pendingTask) {
        const options = pendingTask.pendingPermission?.options ?? []
        const approveMatch = text.match(/^\/(?:approve|allow|yes)(?:\s+(\d+))?$/i)
        if (approveMatch || /^\d+$/.test(text)) {
          const raw = approveMatch?.[1] ?? (/^\d+$/.test(text) ? text : '')
          const index = raw ? Number(raw) - 1 : -1
          const chosen =
            index >= 0
              ? options[index]
              : options.find((opt) => opt.kind.startsWith('allow')) ?? options[0]
          if (!chosen) {
            writeLocal(
              `\r\n\x1b[33m[${t('terminalAgentPermissionBadOption', {
                index: raw || '1'
              })}]\x1b[0m\r\n`
            )
            reprintAgentPrompt()
            return
          }
          void useAppStore
            .getState()
            .respondAgentPermission(pendingTask.id, 'selected', chosen.optionId)
          writeLocal(
            `\r\n\x1b[32m[${t('terminalAgentPermissionApproved', {
              option: chosen.name || chosen.optionId
            })}]\x1b[0m\r\n`
          )
          reprintAgentPrompt()
          return
        }
        if (/^\/(?:auto|takeover)$/i.test(text)) {
          void useAppStore.getState().respondAgentPermission(pendingTask.id, 'auto')
          writeLocal(
            `\r\n\x1b[32m[${t('terminalAgentPermissionAuto')}]\x1b[0m\r\n`
          )
          reprintAgentPrompt()
          return
        }
        if (/^\/(?:deny|reject|no)$/i.test(text)) {
          void useAppStore.getState().respondAgentPermission(pendingTask.id, 'cancelled')
          writeLocal(
            `\r\n\x1b[33m[${t('terminalAgentPermissionDenied')}]\x1b[0m\r\n`
          )
          reprintAgentPrompt()
          return
        }
      } else if (
        /^\/(?:approve|allow|yes|auto|takeover|deny|reject|no)(?:\s|$)/i.test(text)
      ) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalAgentPermissionNotFound')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      const fusionMatch = text.match(/^\/fusion(?:\s+(.*))?$/i)
      if (fusionMatch) {
        handleFusionCommand(fusionMatch[1] ?? '')
        return
      }
      const sessionMatch = text.match(/^\/sessions?(?:\s+(.*))?$/i)
      if (sessionMatch) {
        handleSessionCommand(sessionMatch[1] ?? '')
        return
      }
      const compactMatch = text.match(/^\/compact(?:\s+(.*))?$/i)
      if (compactMatch) {
        handleCompactCommand(compactMatch[1] ?? '')
        return
      }
      const modelsMatch = text.match(/^\/models(?:\s+(.*))?$/i)
      if (modelsMatch) {
        void handleConfigCommand('model', modelsMatch[1] ?? '')
        return
      }
      const effortMatch = text.match(/^\/effort(?:\s+(.*))?$/i)
      if (effortMatch) {
        void handleConfigCommand('effort', effortMatch[1] ?? '')
        return
      }
      if (/^\/(?:docs|help)(?:\s|$)/i.test(text)) {
        printTerminalDocs()
        reprintAgentPrompt()
        return
      }
      const attachMatch = text.match(/^\/attach(?:\s+(.*))?$/i)
      if (attachMatch) {
        void handleAttachCommand(attachMatch[1] ?? '')
        return
      }
      if (/^\/attachments?(?:\s|$)/i.test(text)) {
        printPendingAttachments()
        reprintAgentPrompt()
        return
      }
      if (/^\/detach(?:\s|$)/i.test(text)) {
        assignPending([])
        writeLocal(
          `\r\n\x1b[32m[${t('terminalAgentAttachCleared')}]\x1b[0m\r\n`
        )
        reprintAgentPrompt()
        return
      }
      if (pendingAlias) {
        if (text === '/think' && followUpTask) {
          writeTerminalThought(followUpTask, writeLocal)
          reprintAgentPrompt()
          return
        }
        if (text.startsWith('/')) {
          // Unknown terminal command: let the ACP agent handle its own
          // slash commands (for example /compact) as a new prompt.
          const alias = pendingAlias
          pendingAlias = null
          followUpReady = false
          startTask(alias, text, false)
          return
        }
        const alias = pendingAlias
        const context = handoffContext
        pendingAlias = null
        handoffContext = ''
        followUpReady = false
        const prompt = context
          ? `${context}\n\nNew user request:\n${text}`
          : text
        startTask(alias, prompt, false, text)
        return
      }
      if (text === '/think') {
        writeTerminalThought(followUpTask, writeLocal)
        reprintAgentPrompt()
        return
      }
      if (fusionLevel) {
        void runFusion(fusionLevel, text)
        return
      }
      if (text.startsWith('/')) {
        // Pass unknown slash commands through to the agent; this preserves
        // agent-native commands such as /compact or /model.
        if (!followUpTask) {
          writeLocal(
            `\r\n\x1b[31m[${t('terminalAgentFollowUpFailed')}]\x1b[0m\r\n`
          )
          return
        }
        const parent = followUpTask
        writeLocal(
          `\r\n\x1b[38;2;120;180;120m→ @${parent.alias}\x1b[0m ${text}\r\n`
        )
        startTask(parent.alias, text, true)
        return
      }

      const nextTask = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/)
      if (nextTask) {
        startTask(nextTask[1].toLowerCase(), nextTask[2].trim(), false)
        return
      }

      if (!followUpTask) {
        writeLocal(
          `\r\n\x1b[31m[${t('terminalAgentFollowUpFailed')}]\x1b[0m\r\n`
        )
        return
      }
      const parent = followUpTask
      writeLocal(
        `\r\n\x1b[38;2;120;180;120m→ @${parent.alias}\x1b[0m ${text}\r\n`
      )
      startTask(parent.alias, text, true)
    }

    const handleShellSlashCommand = (line: string) => {
      if (isPermissionCommand(line)) {
        handleFollowUpLine(line)
        if (!pendingAlias && !followUpTask && !fusionLevel) writePty('\r')
        return
      }
      const isManaged =
        /^\/fusion(?:\s|$)/i.test(line) ||
        /^\/sessions?(?:\s|$)/i.test(line) ||
        /^\/compact(?:\s|$)/i.test(line) ||
        /^\/models(?:\s|$)/i.test(line) ||
        /^\/effort(?:\s|$)/i.test(line) ||
        /^\/attach(?:\s|$)/i.test(line) ||
        /^\/attachments?(?:\s|$)/i.test(line) ||
        /^\/detach(?:\s|$)/i.test(line) ||
        /^\/(?:docs|help)(?:\s|$)/i.test(line)
      if (findPendingPermissionTask() && !isManaged) {
        writeLocal(`\r\n\x1b[33m[${t('terminalAgentPermissionHint')}]\x1b[0m\r\n`)
        reprintAgentPrompt()
        return
      }
      const isClear = /^\/sessions?\s+(clear|reset)\b/i.test(line)
      const fusion = line.match(/^\/fusion(?:\s+(.*))?$/i)
      const session = line.match(/^\/sessions?(?:\s+(.*))?$/i)
      const compact = line.match(/^\/compact(?:\s+(.*))?$/i)
      const models = line.match(/^\/models(?:\s+(.*))?$/i)
      const effort = line.match(/^\/effort(?:\s+(.*))?$/i)
      const attach = line.match(/^\/attach(?:\s+(.*))?$/i)
      let asyncHandled = false
      if (fusion) {
        handleFusionCommand(fusion[1] ?? '')
      } else if (session) {
        handleSessionCommand(session[1] ?? '')
      } else if (compact) {
        handleCompactCommand(compact[1] ?? '')
      } else if (models) {
        asyncHandled = true
        void handleConfigCommand('model', models[1] ?? '')
      } else if (effort) {
        asyncHandled = true
        void handleConfigCommand('effort', effort[1] ?? '')
      } else if (attach) {
        asyncHandled = true
        void handleAttachCommand(attach[1] ?? '')
      } else if (/^\/attachments?(?:\s|$)/i.test(line)) {
        printPendingAttachments()
      } else if (/^\/detach(?:\s|$)/i.test(line)) {
        assignPending([])
        writeLocal(
          `\r\n\x1b[32m[${t('terminalAgentAttachCleared')}]\x1b[0m\r\n`
        )
      } else if (/^\/(?:docs|help)(?:\s|$)/i.test(line)) {
        printTerminalDocs()
      } else {
        return
      }
      if (!asyncHandled && !isClear && !pendingAlias && !followUpTask && !fusionLevel) {
        // The command printed plain output at the shell prompt; ask the shell
        // for a fresh prompt so the cursor is usable again.
        writePty('\r')
      }
    }

    const isSlashCommand = (line: string) => {
      if (!line.startsWith('/')) return false
      if (line === '/' && findPendingPermissionTask()) return true
      if (isPermissionCommand(line)) return true
      if (findPendingPermissionTask()) return true
      const lower = line.toLowerCase()
      return (
        /^\/fusion(?:\s|$)/i.test(line) ||
        /^\/sessions?(?:\s|$)/i.test(line) ||
        /^\/compact(?:\s|$)/i.test(line) ||
        /^\/models(?:\s|$)/i.test(line) ||
        /^\/effort(?:\s|$)/i.test(line) ||
        /^\/attach(?:\s|$)/i.test(line) ||
        /^\/attachments?(?:\s|$)/i.test(line) ||
        /^\/detach(?:\s|$)/i.test(line) ||
        /^\/(?:docs|help)(?:\s|$)/i.test(line) ||
        ['/fusion', '/session', '/sessions', '/compact', '/models', '/effort', '/attach', '/attachments', '/detach', '/docs', '/help'].some(
          (command) => command.startsWith(lower)
        )
      )
    }

    const router = createTerminalAtRouter({
      getEnabledAliases: () =>
        (useAppStore.getState().config?.agentExtensions ?? [])
          .filter((ext) => ext.enabled)
          .map((ext) => ext.alias),
      writePty,
      echoLocal: writeLocal,
      isFollowUpReady: () => followUpReady,
      onFollowUp: handleFollowUpLine,
      onFollowUpCancel: () => {
        if (pendingAlias) {
          handoffContext = ''
          printAliasPrompt(pendingAlias, false)
        } else if (followUpTask) {
          printFollowUpPrompt(followUpTask, false)
        } else if (fusionLevel) {
          printFusionPrompt(fusionLevel)
        }
      },
      isSlashCommand,
      onSlashCommand: handleShellSlashCommand,
      onDispatch: (alias, prompt) => {
        startTask(alias, prompt, false)
      },
      onEmptyAlias: (alias) => {
        handoffContext = ''
        printAliasPrompt(alias)
      },
      onDisabledAlias: (alias) => {
        const note = `\x1b[33m[${t('terminalAgentDisabled', { alias })}]\x1b[0m\r\n`
        writeLocal(note)
        toast('info', t('terminalAgentDisabled', { alias }))
        // Restore a clean shell prompt instead of leaving the cursor after
        // the notice, which made following keystrokes look corrupted.
        writePty('\r')
        const state = useAppStore.getState()
        state.setAgentHubTab('setup')
        state.setActivePage('agent')
      },
      onUnknownHint: (line) => {
        const note = `\x1b[33m[${t('terminalAgentUnknown')}]\x1b[0m\r\n`
        writeLocal(note)
        toast('info', t('terminalAgentUnknown'), line.slice(0, 80))
        writePty('\r')
      }
    })
    atRouter = router

    const dataDisposable = term.onData((data) => {
      // Focus reporting (DECSET 1004) makes xterm emit ESC[I / ESC[O.
      // Those are terminal control events, not user input; forwarding them
      // leaves a literal "[I" at the PowerShell prompt on every focus.
      const input = data.replace(/\x1b\[[IO]/g, '')
      if (input) atRouter?.handleChunk(input)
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
        atRouter.reset()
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

    const addAttachmentPaths = (paths: string[]) => {
      const clean = paths.map((item) => item.trim()).filter(Boolean)
      if (clean.length === 0) return
      const seen = new Set(pendingAttachments.map((item) => item.path.toLowerCase()))
      const fresh = clean.filter((item) => !seen.has(item.toLowerCase()))
      if (fresh.length === 0) {
        toast(
          'info',
          t('terminalAgentAttachList', {
            count: String(pendingAttachments.length),
            files: attachmentSummary()
          })
        )
        return
      }
      assignPending(mergeAttachments(pendingAttachments, fresh))
      const message = t('terminalAgentAttachAdded', {
        count: String(fresh.length),
        files: fresh.map((item) => attachmentFromPath(item).name || item).join(', ')
      })
      const idle = atRouter?.isLineIdle() ?? true
      const inAgent = Boolean(pendingAlias || followUpTask || fusionLevel)
      if (inAgent && idle) {
        writeLocal(`\r\n\x1b[32m[${message}]\x1b[0m\r\n`)
        writeLocal(`\x1b[2m[${t('terminalMediaReady')}]\x1b[0m\r\n`)
        reprintAgentPrompt()
      } else if (inAgent) {
        toast('success', message, t('terminalMediaReady'))
      } else {
        toast('success', message, t('terminalMediaQueued'))
      }
    }
    mediaActionsRef.current = {
      remove: (path: string) => {
        const next = pendingAttachments.filter((item) => item.path !== path)
        if (next.length === pendingAttachments.length) return
        assignPending(next)
        if ((pendingAlias || followUpTask || fusionLevel) && (atRouter?.isLineIdle() ?? true)) {
          reprintAgentPrompt()
        }
      }
    }
    let pasteBusy = false
    const pasteFromClipboard = async () => {
      if (pasteBusy) return
      pasteBusy = true
      try {
        try {
          const mediaPaths = await readClipboardMediaPaths()
          if (mediaPaths.length > 0) {
            addAttachmentPaths(mediaPaths)
            term.focus()
            return
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : ''
          if (message && !/剪切板|clipboard|未知方法|Unknown method/i.test(message)) {
            toast('error', t('terminalMediaSaveFailed'), message)
            return
          }
        }
        try {
          const browserFiles = await readBrowserClipboardFiles()
          if (browserFiles.length > 0) {
            const saved: string[] = []
            for (const file of browserFiles) {
              saved.push(await saveAttachmentFile(file))
            }
            addAttachmentPaths(saved)
            term.focus()
            return
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : ''
          toast(
            'error',
            message === 'too-large' ? t('terminalMediaTooLarge') : t('terminalMediaSaveFailed'),
            message === 'too-large' || message === 'save-failed' ? undefined : message
          )
          return
        }
        try {
          const text = await readClipboardText()
          if (text) {
            atRouter.handlePaste(text)
            term.focus()
          }
        } catch {
          toast('error', t('terminalPasteFailed'))
        }
      } finally {
        pasteBusy = false
      }
    }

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
        window.setTimeout(() => searchInputRef.current?.focus(), 0)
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
      if (pasteBusy) {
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

    const dropTarget = container.parentElement ?? container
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
      else void pasteFromClipboard()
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
      container.removeEventListener('copy', handleCopyEvent, true)
      container.removeEventListener('paste', handlePasteEvent, true)
      dropTarget.removeEventListener('dragenter', handleMediaDragEnter, true)
      dropTarget.removeEventListener('dragover', handleMediaDragOver, true)
      dropTarget.removeEventListener('dragleave', handleMediaDragLeave, true)
      dropTarget.removeEventListener('drop', handleMediaDrop, true)
      setMediaDragOver(false)
      mediaActionsRef.current = null
      setStagedMedia([])
      setMediaTarget('shell')
      disposed = true
      fusionCleanup?.()
      fusionCleanup = null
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
        {searchOpen ? (
          <div
            className="absolute right-2 top-2 z-30 flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-elevated)] p-1 shadow-lg"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <input
              ref={searchInputRef}
              value={searchText}
              onChange={(event) => {
                const value = event.target.value
                setSearchText(value)
                if (value) {
                  searchRef.current?.findNext(value, { incremental: true })
                } else {
                  searchRef.current?.clearDecorations()
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setSearchOpen(false)
                  terminalRef.current?.focus()
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  if (event.shiftKey) searchRef.current?.findPrevious(searchText)
                  else searchRef.current?.findNext(searchText)
                }
              }}
              placeholder={t('terminalSearchPlaceholder')}
              aria-label={t('terminalSearchPlaceholder')}
              className="h-7 w-[180px] rounded border border-[var(--border)] bg-[var(--panel)] px-2 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              className="h-7 rounded px-1.5 text-[11px] text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
              title={t('terminalSearchPrev')}
              onClick={() => searchRef.current?.findPrevious(searchText)}
            >
              ↑
            </button>
            <button
              type="button"
              className="h-7 rounded px-1.5 text-[11px] text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
              title={t('terminalSearchNext')}
              onClick={() => searchRef.current?.findNext(searchText)}
            >
              ↓
            </button>
            <button
              type="button"
              className="h-7 rounded px-1.5 text-[11px] text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
              title={t('terminalSearchClose')}
              onClick={() => {
                setSearchOpen(false)
                terminalRef.current?.focus()
              }}
            >
              ×
            </button>
          </div>
        ) : null}
        <div className="mt-1 flex h-7 shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden">
          {stagedMedia.map((item) => (
            <span
              key={item.path}
              className="inline-flex max-w-[240px] shrink-0 items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[11px] text-[var(--text)]"
            >
              <span className="truncate">{item.name || item.path}</span>
              <button
                type="button"
                className="text-[var(--muted)] hover:text-[var(--text)]"
                aria-label={t('terminalMediaRemove', { name: item.name || item.path })}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => mediaActionsRef.current?.remove(item.path)}
              >
                ×
              </button>
            </span>
          ))}
          {stagedMedia.length > 0 ? (
            <span className="shrink-0 text-[11px] text-[var(--muted)]">
              {mediaTarget === 'agent' ? t('terminalMediaReady') : t('terminalMediaQueued')}
            </span>
          ) : null}
        </div>
        {mediaDragOver ? (
          <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-md border border-dashed border-[var(--accent)] bg-[var(--panel-soft)] px-4 text-center text-[12px] text-[var(--text)]">
            {t('terminalMediaDropHint')}
          </div>
        ) : null}
      </div>
    </div>
  )
}
