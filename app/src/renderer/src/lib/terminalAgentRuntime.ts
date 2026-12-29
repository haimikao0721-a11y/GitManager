import type { MutableRefObject } from 'react'
import type { Terminal } from '@xterm/xterm'
import type {
  AgentAttachment,
  AgentConfigOption,
  AgentCoordinatorRun,
  AgentTask,
  TerminalAgentMeta,
  TerminalTab,
  ToastItem
} from '@/types/api'
import type { MessageKey } from '@/lib/i18n'
import { useAppStore } from '@/store/app'
import { createTerminalAtRouter } from '@/lib/terminalAgentDispatch'
import { createTerminalAgentCommands } from '@/lib/terminalAgentCommands'
import {
  attachTerminalAgentStream,
  writeTerminalThought,
  writeTerminalToolChain
} from '@/lib/terminalAgentStream'
import { attachTerminalFusionStream } from '@/lib/terminalFusionStream'
import {
  estimateFusionLevel,
  extractFusionMentions,
  fusionAssignmentLabel,
  isMentionOnlyFusionGoal,
  loadFusionRouteConfig,
  mergeFusionMentions,
  normalizeFusionLevel,
  planFusion,
  resolveFusionBrainAlias,
  saveFusionRouteConfig,
  setFusionBrain,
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
import { findConfigOption, flattenOptionValues, formatModelLabel } from '@/lib/agentConfig'
import { formatAgentTag, resolveAgentModelInfo } from '@/lib/terminalMetrics'
import { readClipboardText, writeClipboardText } from '@/lib/clipboard'
import {
  reviewSeverityCounts,
  type ReviewScope,
  type ReviewSession
} from '@/lib/agentReview'
import { computeMergeGate, type BlueVerdict } from '@/lib/redTeam'
import type { RaceSession } from '@/lib/race'
import type { TerminalCommandBlock } from '@/lib/terminalBlocks'
import {
  clearEvidencePacks,
  findEvidencePack,
  loadEvidencePacks
} from '@/lib/terminalEvidence'
import {
  MAX_MACRO_COMMANDS,
  deleteTerminalMacro,
  findTerminalMacro,
  loadTerminalMacros,
  markTerminalMacroRun,
  normalizeMacroName,
  upsertTerminalMacro,
  type TerminalMacro
} from '@/lib/terminalMacros'
import {
  readBrowserClipboardFiles,
  readClipboardMediaPaths,
  saveAttachmentFile
} from '@/lib/terminalMedia'

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string

export interface TerminalAgentRuntimeDeps {
  tab: TerminalTab
  term: Terminal
  t: Translate
  toast: (kind: ToastItem['kind'], title: string, description?: string) => void
  writeLocal: (data: string) => void
  writePty: (data: string) => void
  flushPendingPtyResize: () => Promise<void>
  agentModeRef: MutableRefObject<boolean>
  activeRef: MutableRefObject<boolean>
  isDisposed: () => boolean
  isPassthrough: () => boolean
  isForegroundBusy: () => boolean
  getLastPtyOutputAt: () => number
  pollForeground: () => void
  setStagedMedia: (items: AgentAttachment[]) => void
  setMediaTarget: (target: 'agent' | 'shell') => void
}

function reviewScopeKeyFor(scope: ReviewScope) {
  if (scope === 'staged') return 'reviewScopeStaged' as const
  if (scope === 'unstaged') return 'reviewScopeUnstaged' as const
  return 'reviewScopeAll' as const
}

function reviewStatusKeyFor(status: ReviewSession['status']) {
  if (status === 'running') return 'reviewSessionRunning' as const
  if (status === 'completed') return 'reviewSessionCompleted' as const
  if (status === 'cancelled') return 'reviewSessionCancelled' as const
  return 'reviewSessionFailed' as const
}

function raceSessionStatusKeyFor(status: RaceSession['status']) {
  if (status === 'running') return 'raceSessionRunning' as const
  if (status === 'completed') return 'raceSessionCompleted' as const
  if (status === 'cancelled') return 'raceSessionCancelled' as const
  return 'raceSessionFailed' as const
}

function raceRacerStatusKeyFor(status: RaceSession['racers'][number]['status']) {
  if (status === 'pending') return 'raceRacerPending' as const
  if (status === 'running') return 'raceRacerRunning' as const
  if (status === 'completed') return 'raceRacerCompleted' as const
  if (status === 'cancelled') return 'raceRacerCancelled' as const
  return 'raceRacerFailed' as const
}

function formatRaceDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function createTerminalAgentRuntime(deps: TerminalAgentRuntimeDeps) {
  const {
    tab,
    term,
    t,
    toast,
    writeLocal: writeLocalBase,
    writePty,
    flushPendingPtyResize,
    agentModeRef,
    activeRef,
    isDisposed,
    isPassthrough,
    isForegroundBusy,
    getLastPtyOutputAt,
    pollForeground,
    setStagedMedia,
    setMediaTarget
  } = deps

  let liveLineClear: (() => void) | null = null
  const writeLocal = (data: string) => {
    liveLineClear?.()
    writeLocalBase(data)
  }

  let followUpReady = false
  let followUpTask: AgentTask | null = null
  let activeTask: AgentTask | null = null
  let pendingAlias: string | null = null
  let handoffContext = ''
  let pendingAttachments: AgentAttachment[] = []
  let fusionLevel: FusionLevel | null = null
  let fusionRunId: string | null = null
  let fusionPendingMentions: string[] = []
  let fusionCleanup: (() => void) | null = null
  let taskStreamCleanup: (() => void) | null = null
  let taskRequestSeq = 0
  let followUpHintShown = false
  let atRouter: ReturnType<typeof createTerminalAtRouter> | null = null
  let macroRecording: { name: string; commands: string[] } | null = null
  let macroPlayback: { name: string; cancelled: boolean } | null = null
  const recentFinishedBlocks: TerminalCommandBlock[] = []

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => window.setTimeout(resolve, ms))
  const formatClock = (timestamp: number) => {
    const date = new Date(timestamp)
    return Number.isNaN(date.getTime())
      ? '--:--'
      : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
  const macroPreview = (commands: string[]) =>
    `${commands.slice(0, 3).join(' ; ')}${commands.length > 3 ? ' ; …' : ''}`

  const clearLocalInput = () => {
    const hadContent = atRouter?.clearLine() ?? false
    if (hadContent) writeLocal('\r\n')
  }

  const shellClearInput = (() => {
    const shell = tab.shell.trim().toLowerCase()
    // cmd.exe echoes Ctrl+L as a literal `^L`; only PSReadLine/readline
    // shells understand Ctrl+L as clear-screen + redraw prompt.
    return /(^|[\\/])cmd(?:\.exe)?$/.test(shell) ? 'cls\r' : '\x0c'
  })()

  const handBackToShell = () => {
    // Let a pending ConPTY resize finish first. The clear-screen input is
    // queued after it, so it wipes any resize repaint along with the old
    // shell prompt and the local agent transcript, leaving one fresh prompt.
    const finish = () => {
      if (isDisposed()) return
      writePty(shellClearInput)
    }
    void Promise.resolve(flushPendingPtyResize())
      .catch(() => undefined)
      .then(finish)
  }

  const setMeta = (meta: TerminalAgentMeta | null) => {
    if (isDisposed()) return
    useAppStore.getState().setTerminalAgentMeta(tab.id, meta)
  }

  const promptAliasTag = (alias: string, task?: AgentTask | null): string => {
    const state = useAppStore.getState()
    const ext = (state.config?.agentExtensions ?? []).find(
      (item) => item.alias.toLowerCase() === alias.toLowerCase()
    )
    const extensionId = task?.extensionId || ext?.id || ''
    const options =
      (extensionId ? state.extensionModels[extensionId] : undefined) ?? []
    const info = resolveAgentModelInfo(
      ext,
      options,
      task?.configValues ?? ext?.configValues
    )
    return formatAgentTag(alias, info.modelLabel, info.effortLabel)
  }

  const publishMedia = () => {
    if (isDisposed()) return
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
    clearLocalInput()
    agentModeRef.current = true
    activeTask = null
    followUpTask = null
    handoffContext = ''
    pendingAlias = alias
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    followUpReady = true
    atRouter?.reset()
    if (withHint) {
      writeLocal(`\r\n\x1b[2m${t('terminalAgentNeedPromptShort', { alias })}\x1b[0m\r\n`)
    }
    writeLocal(`\x1b[36m${promptAliasTag(alias)} ›\x1b[0m ${pendingPromptMark()}`)
    setMeta({ alias, mode: 'prompt' })
    publishMedia()
    if (activeRef.current) term.focus()
  }

  const printFollowUpPrompt = (task: AgentTask, withHint = true) => {
    clearLocalInput()
    agentModeRef.current = true
    activeTask = task
    followUpTask = task
    pendingAlias = null
    handoffContext = ''
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    followUpReady = true
    atRouter?.reset()
    if (withHint && !followUpHintShown) {
      followUpHintShown = true
      writeLocal(`\r\n\x1b[2m${t('terminalAgentFollowUpHint')}\x1b[0m\r\n`)
    }
    writeLocal(`\x1b[36m${promptAliasTag(task.alias, task)} ›\x1b[0m ${pendingPromptMark()}`)
    setMeta({ alias: task.alias, mode: 'prompt', taskId: task.id })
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
    if (status === 'paused') return t('terminalAgentStatusPaused')
    if (status === 'waiting_permission') return t('terminalAgentStatusWaiting')
    return t('terminalAgentStatusRunning')
  }

  const collectFusionTaskIds = (): Set<string> => {
    const ids = new Set<string>()
    const state = useAppStore.getState()
    const runIds = new Set<string>()
    for (const run of state.agentFusionHistory) {
      runIds.add(run.id)
      if (run.currentTaskId) ids.add(run.currentTaskId)
      for (const round of run.rounds ?? []) {
        if (round.brainTaskId) ids.add(round.brainTaskId)
        for (const task of round.tasks ?? []) {
          if (task.taskId) ids.add(task.taskId)
        }
      }
    }
    // MCP-bridge workers (and any other task grouped under a Fusion run)
    // share the run id as their threadId.
    for (const task of state.agentTasks) {
      if (task.threadId && runIds.has(task.threadId)) ids.add(task.id)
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
      .sort((a, b) => (Date.parse(b.latest.updatedAt) || 0) - (Date.parse(a.latest.updatedAt) || 0))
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
    const threads = collectSessions(aliasFilter).map<TerminalSessionItem>((session) => ({
      kind: 'thread',
      timestamp: Date.parse(session.latest.updatedAt) || 0,
      session
    }))
    return [...fusionRuns, ...threads].sort((a, b) => b.timestamp - a.timestamp)
  }

  const reprintAgentPrompt = () => {
    if (pendingAlias) printAliasPrompt(pendingAlias, false)
    else if (followUpReady && followUpTask) printFollowUpPrompt(followUpTask, false)
    else if (followUpReady && fusionLevel) printFusionPrompt(fusionLevel, fusionRunId, true)
  }

  const renderSessions = (aliasFilter?: string) => {
    const items = collectSessionItems(aliasFilter).slice(0, 9)
    cachedSessionItems = items
    writeLocal(`\r\n\x1b[36m── ${t('terminalAgentSessionTitle')} ──\x1b[0m\r\n`)
    if (items.length === 0) {
      writeLocal(`\x1b[2m${t('terminalAgentSessionEmpty')}\x1b[0m\r\n`)
    } else {
      const currentKey = followUpTask ? followUpTask.threadId || followUpTask.id : ''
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
          const goal = sanitizeTerminalText(run.goal).replace(/\s+/g, ' ').trim().slice(0, 80)
          const brainModel = run.fusion?.brainModel ? formatModelLabel(run.fusion.brainModel) : ''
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
          } @${session.alias} #${session.threadId.replace(/^task_/i, '').slice(-6)} · ${t(
            'terminalAgentSessionTurns',
            {
              turns: String(session.tasks.length)
            }
          )} · ${sessionStatusLabel(session.latest.status)}${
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
    clearLocalInput()
    agentModeRef.current = true
    activeTask = null
    followUpTask = null
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    pendingAlias = alias
    followUpReady = true
    atRouter?.reset()
    writeLocal(`\x1b[36m${promptAliasTag(alias)} ›\x1b[0m ${pendingPromptMark()}`)
    setMeta({ alias, mode: 'prompt' })
    publishMedia()
    if (activeRef.current) term.focus()
  }

  let fusionHintShown = false
  const printFusionPrompt = (
    level: FusionLevel,
    runId: string | null = null,
    keepWorkers = false
  ) => {
    if (!keepWorkers) fusionPendingMentions = []
    clearLocalInput()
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
    const workersLabel = fusionPendingMentions.map((alias) => `@${alias}`).join(' ')
    writeLocal(
      `\x1b[35m⚡ fusion:${level}${workersLabel ? ` ${workersLabel}` : ''} ›\x1b[0m ${pendingPromptMark()}`
    )
    setMeta({
      alias: 'fusion',
      mode: 'fusion',
      fusionRunId: runId ?? undefined,
      fusionLevel: level
    })
    publishMedia()
    if (activeRef.current) term.focus()
  }

  const runFusion = async (level: FusionLevel, goal: string) => {
    const rawText = goal.trim()
    if (!rawText) {
      printFusionPrompt(level, null, true)
      return
    }
    if (isMentionOnlyFusionGoal(rawText)) {
      const mentions = extractFusionMentions(rawText)
      if (mentions.length === 0) {
        writeLocal(`\r\n\x1b[31m[${t('terminalFusionGoalRequired')}]\x1b[0m\r\n`)
        printFusionPrompt(level, null, true)
        return
      }
      fusionPendingMentions = mentions
      writeLocal(
        `\r\n\x1b[2m[${t('terminalFusionWorkersSelected', {
          workers: mentions.map((alias) => `@${alias}`).join(' ')
        })}]\x1b[0m\r\n`
      )
      printFusionPrompt(level, null, true)
      return
    }
    const text = mergeFusionMentions(fusionPendingMentions, rawText)
    fusionPendingMentions = []
    const generation = taskRequestSeq
    const staged = pendingAttachments.slice()
    assignPending([])
    const restoreStaged = () => {
      if (staged.length === 0) return
      assignPending(
        mergeAttachments(
          pendingAttachments,
          staged.map((item) => item.path)
        )
      )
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
    setMeta({ alias: 'fusion', mode: 'fusion', fusionLevel: level })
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
      await Promise.allSettled(missing.map((ext) => state.loadExtensionModels(ext.id, true)))
      if (isDisposed() || generation !== taskRequestSeq) return
      state = useAppStore.getState()
    }

    const planned = planFusion({
      level,
      extensions: state.config?.agentExtensions ?? [],
      models: state.extensionModels,
      goal: goalText
    })
    if ('error' in planned) {
      restoreStaged()
      const message =
        planned.error === 'goal_required'
          ? t('terminalFusionGoalRequired')
          : t('terminalFusionNeedsTwo')
      writeLocal(`\r\n\x1b[31m[${message}]\x1b[0m\r\n`)
      printFusionPrompt(level)
      return
    }
    const plan = planned.plan
    const workerConfigValues: Record<string, Record<string, string>> = {}
    for (const worker of plan.workers) {
      workerConfigValues[worker.alias.toLowerCase()] = worker.configValues
    }
    const goalPreview = sanitizeTerminalText(goalText).replace(/\s+/g, ' ').trim().slice(0, 220)
    writeLocal(
      `\r\n\x1b[35m⚡ FUSION ${level.toUpperCase()} · ${plan.maxRounds} ${
        level === 'light' ? 'round' : 'rounds'
      }\x1b[0m\r\n`
    )
    writeLocal(`\x1b[2m  brain: ${fusionAssignmentLabel(plan.brain)}\x1b[0m\r\n`)
    writeLocal(
      `\x1b[2m  workers: ${plan.workers
        .map((worker) => fusionAssignmentLabel(worker))
        .join(' · ')}\x1b[0m\r\n`
    )
    writeLocal(`\x1b[2m  goal: ${goalPreview}\x1b[0m\r\n`)
    const enabledWorkerCount = (state.config?.agentExtensions ?? []).filter(
      (ext) => ext.enabled && ext.alias.toLowerCase() !== plan.brain.alias.toLowerCase()
    ).length
    if (plan.workers.length < enabledWorkerCount) {
      writeLocal(`\x1b[2m  ${t('terminalFusionIntentWorkers')}\x1b[0m\r\n`)
    }
    writeLocal(`\x1b[2m  ${t('terminalFusionModeMcp')}\x1b[0m\r\n`)
    writeLocal(`\x1b[2m  ${t('terminalFusionWorkersHint')}\x1b[0m\r\n`)

    const request = state.runAgentCoordinator({
      brainAlias: plan.brain.alias,
      workerAliases: plan.workers.map((worker) => worker.alias),
      goal: goalText,
      repoPath: tab.repoPath || state.selectedRepoPath,
      maxRounds: plan.maxRounds,
      useMcp: true,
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
    setMeta({ alias: 'fusion', mode: 'fusion', fusionRunId: runId, fusionLevel: level })
    fusionCleanup = attachTerminalFusionStream(runId, writeLocal, (run) => {
      fusionCleanup = null
      if (!isDisposed()) printFusionPrompt(level, run.id)
    })
    void request.then((id) => {
      if (!id && !isDisposed() && generation === taskRequestSeq) {
        restoreStaged()
        writeLocal(`\r\n\x1b[31m[${t('terminalFusionFailed')}]\x1b[0m\r\n`)
        printFusionPrompt(level)
      }
    })
  }

  const handleFusionCommand = (argText: string) => {
    if (agentModeRef.current && !followUpReady) {
      writeLocal(`\r\n\x1b[2m[${t('agentTaskBusy')}]\x1b[0m\r\n`)
      return
    }
    const raw = argText.trim()
    if (!raw) {
      writeLocal(`\r\n\x1b[2m${t('terminalFusionUsage')}\x1b[0m\r\n`)
      reprintAgentPrompt()
      return
    }
    const parts = raw.split(/\s+/)
    const flag = (parts[0] ?? '').toLowerCase()
    if (flag === '-model' || flag === '--model' || flag === 'model') {
      void handleConfigCommand(
        'model',
        parts.slice(1).join(' ').trim(),
        currentFusionBrainAlias(fusionLevel ?? 'standard')
      )
      return
    }
    if (flag === '-brain' || flag === '--brain' || flag === 'brain') {
      handleBrainCommand(parts.slice(1).join(' ').trim())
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
    const level =
      explicit ??
      (isMentionOnlyFusionGoal(goal) ? 'standard' : estimateFusionLevel(goal))
    void runFusion(level, goal)
  }

  const handleBrainCommand = (argText: string) => {
    if (agentModeRef.current && !followUpReady) {
      writeLocal(`\r\n\x1b[2m[${t('agentTaskBusy')}]\x1b[0m\r\n`)
      return
    }
    const state = useAppStore.getState()
    const allExtensions = state.config?.agentExtensions ?? []
    const enabled = allExtensions.filter((ext) => ext.enabled)
    const leavePrompt = () => {
      if (fusionLevel) printFusionPrompt(fusionLevel, fusionRunId, true)
      else if (pendingAlias || followUpTask) restoreTerminalPrompt()
    }
    if (enabled.length === 0) {
      writeLocal(`\r\n\x1b[33m[${t('terminalConfigNoAgent')}]\x1b[0m\r\n`)
      leavePrompt()
      return
    }
    let rest = argText.trim()
    let targetLevel: FusionLevel = fusionLevel ?? 'standard'
    const first = rest.split(/\s+/)[0] ?? ''
    const explicitLevel = first ? normalizeFusionLevel(first) : null
    const firstIsAlias = enabled.some(
      (ext) => ext.alias.toLowerCase() === first.toLowerCase()
    )
    if (explicitLevel && !firstIsAlias) {
      targetLevel = explicitLevel
      rest = rest.slice(first.length).trim()
    }
    if (!rest || /^(list|status|show)$/i.test(rest)) {
      const currentAlias = resolveFusionBrainAlias({
        level: targetLevel,
        extensions: allExtensions
      })
      const route = loadFusionRouteConfig().routes[targetLevel]
      writeLocal(
        `\r\n\x1b[36m── ${t('terminalBrainTitle', { level: targetLevel })} ──\x1b[0m\r\n`
      )
      for (const ext of enabled) {
        const isBrain = ext.alias.toLowerCase() === currentAlias.toLowerCase()
        const configured =
          route.alias &&
          route.alias.toLowerCase() === ext.alias.toLowerCase()
        const model = displayCurrentConfig(ext, 'model')
        writeLocal(
          `\x1b[2m  ${isBrain ? '●' : ' '} @${ext.alias}${model ? ` · ${model}` : ''}${
            configured ? ` · ${targetLevel}` : ''
          }\x1b[0m\r\n`
        )
      }
      writeLocal(`\x1b[2m${t('terminalBrainUsage')}\x1b[0m\r\n`)
      leavePrompt()
      return
    }
    const tokens = rest.split(/\s+/)
    if (tokens.length > 1) {
      writeLocal(`\r\n\x1b[33m[${t('terminalBrainUsage')}]\x1b[0m\r\n`)
      leavePrompt()
      return
    }
    const rawAlias = tokens[0] ?? ''
    const wanted = rawAlias.replace(/^@/, '').toLowerCase()
    const ext = enabled.find((item) => item.alias.toLowerCase() === wanted)
    if (!ext) {
      writeLocal(
        `\r\n\x1b[33m[${t('terminalConfigUnknownAgent', {
          alias: rawAlias.replace(/^@/, '')
        })}]\x1b[0m\r\n`
      )
      leavePrompt()
      return
    }
    setFusionBrain(targetLevel, ext.alias)
    writeLocal(
      `\r\n\x1b[32m[${t('terminalBrainSet', {
        level: targetLevel,
        alias: ext.alias
      })}]\x1b[0m\r\n`
    )
    leavePrompt()
  }

  const currentSessionAlias = (): string | null => {
    const alias = pendingAlias ?? followUpTask?.alias ?? activeTask?.alias ?? null
    return alias ? alias.replace(/^@/, '').toLowerCase() : null
  }

  const currentFusionBrainAlias = (level: FusionLevel): string => {
    const extensions = useAppStore.getState().config?.agentExtensions ?? []
    return resolveFusionBrainAlias({ level, extensions })
  }

  const restoreTerminalPrompt = () => {
    if (
      pendingAlias ||
      (followUpReady && followUpTask) ||
      (followUpReady && fusionLevel)
    ) {
      reprintAgentPrompt()
    } else if (!followUpReady && agentModeRef.current) {
      // A task is running or waiting for permission; don't paint a follow-up
      // prompt that would accept input the task cannot process yet.
    } else {
      writePty('\r')
    }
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
          /model/.test(`${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase())
        )
      )
    }
    return options.find((option) =>
      /think|reason|effort/.test(
        `${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase()
      )
    )
  }

  const configValueLabel = (value: { value: string; name: string; tag?: string }): string => {
    const formatted = formatModelLabel(value.value) || value.value
    const base =
      value.name && value.name !== value.value ? `${value.name} (${formatted})` : formatted
    return value.tag ? `${base} [${value.tag}]` : base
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
    writeLocal(`\r\n\x1b[2m[${t('terminalConfigLoading', { alias: ext.alias })}]\x1b[0m\r\n`)
    await state.loadExtensionModels(ext.id, true)
    if (isDisposed()) return undefined
    state = useAppStore.getState()
    return state.extensionModels[ext.id]
  }

  const printTerminalDocs = () => {
    writeLocal(`\r\n\x1b[36m── ${t('terminalAgentHelpTitle')} ──\x1b[0m\r\n`)
    for (const line of t('terminalAgentHelpBody').split('\n')) {
      writeLocal(`\x1b[2m${line}\x1b[0m\r\n`)
    }
  }

  const handleConfigCommand = async (
    kind: 'model' | 'effort',
    argText: string,
    fallbackAlias = ''
  ) => {
    const kindLabel =
      kind === 'model' ? t('terminalConfigKindModel') : t('terminalConfigKindEffort')
    const usage = kind === 'model' ? t('terminalConfigModelUsage') : t('terminalConfigEffortUsage')
    let text = argText.trim()
    let alias = currentSessionAlias() || fallbackAlias || (fusionLevel ? currentFusionBrainAlias(fusionLevel) : null)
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
      writeLocal(`\r\n\x1b[36m── ${t('terminalConfigAllTitle')} ──\x1b[0m\r\n`)
      if (enabled.length === 0) {
        writeLocal(`\x1b[2m${t('terminalConfigNoAgent')}\x1b[0m\r\n`)
      } else {
        for (const ext of enabled) {
          const current = displayCurrentConfig(ext, kind) || '—'
          writeLocal(`\x1b[2m  @${ext.alias} · ${current}\x1b[0m\r\n`)
        }
      }
      writeLocal(`\x1b[2m${t('terminalConfigUsage', { usage })}\x1b[0m\r\n`)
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
    if (isDisposed()) return
    const option = findOptionByKind(options, kind)
    const values = option ? flattenOptionValues(option.options) : []
    if (!option || values.length === 0) {
      writeLocal(
        `\r\n\x1b[33m[${t('terminalConfigNoOption', {
          alias: ext.alias,
          kind: kindLabel
        })}]\x1b[0m\r\n`
      )
      if (kind === 'effort') {
        const modelOption = findOptionByKind(options, 'model')
        const modelRaw =
          (modelOption &&
            (ext.configValues?.[modelOption.id] || modelOption.currentValue)) ||
          ext.configValues?.model ||
          ''
        if (modelRaw) {
          writeLocal(
            `\x1b[2m[${t('terminalConfigCurrentModel', {
              model: formatModelLabel(modelRaw)
            })}]\x1b[0m\r\n`
          )
        }
        writeLocal(`\x1b[2m[${t('terminalConfigNoEffortHint')}]\x1b[0m\r\n`)
      }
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
      let lastGroup = ''
      values.forEach((value, index) => {
        if (value.group && value.group !== lastGroup) {
          lastGroup = value.group
          writeLocal(`\x1b[36m  ── ${value.group} ──\x1b[0m\r\n`)
        }
        const marker = value.value === current ? '\x1b[32m●\x1b[0m' : ' '
        writeLocal(`\x1b[2m  ${index + 1}. ${marker} ${configValueLabel(value)}\x1b[0m\r\n`)
      })
      writeLocal(`\x1b[2m${t('terminalConfigUsage', { usage })}\x1b[0m\r\n`)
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
          (value) => value.value.toLowerCase() === needle || value.name.toLowerCase() === needle
        ) ?? values.find((value) => `${value.value} ${value.name}`.toLowerCase().includes(needle))
    }
    if (!chosen) {
      writeLocal(
        `\r\n\x1b[33m[${t('terminalConfigInvalid', {
          kind: kindLabel,
          value: text
        })}]\x1b[0m\r\n`
      )
      writeLocal(`\x1b[2m${t('terminalConfigUsage', { usage })}\x1b[0m\r\n`)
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
    if (isDisposed()) return
    writeLocal(
      `\r\n\x1b[32m[${t('terminalConfigSet', {
        alias: ext.alias,
        kind: kindLabel,
        value: configValueLabel(chosen)
      })}]\x1b[0m\r\n`
    )
    const routeTargetLevel: FusionLevel | null = fusionLevel ?? (fallbackAlias ? 'standard' : null)
    if (kind === 'model' && routeTargetLevel) {
      const brainAlias = currentFusionBrainAlias(routeTargetLevel).toLowerCase()
      if (alias === brainAlias) {
        const routeConfig = loadFusionRouteConfig()
        const route = routeConfig.routes[routeTargetLevel]
        if (route.custom || route.model) {
          routeConfig.routes[routeTargetLevel] = {
            ...route,
            alias: ext.alias,
            model: '',
            custom: false
          }
          saveFusionRouteConfig(routeConfig)
        }
      }
    }
    if (kind === 'model') {
      // Reasoning-effort options are model-dependent in OpenCode and several
      // other ACP adapters. Re-probe after switching models so /effort shows
      // the real low/high/max list immediately.
      await useAppStore.getState().loadExtensionModels(ext.id, true)
      if (isDisposed()) return
    }
    restoreTerminalPrompt()
  }

  const selectSession = (target: string, handoffAlias?: string) => {
    const items = cachedSessionItems.length ? cachedSessionItems : collectSessionItems()
    const numeric = /^\d+$/.test(target) ? Number(target) : 0
    const clean = target.replace(/^task_/i, '')
    const item =
      numeric > 0
        ? items[numeric - 1]
        : items.find((entry) => {
            if (entry.kind === 'fusion') {
              return entry.run.id.replace(/^coord_/i, '').startsWith(clean)
            }
            return entry.session.threadId.replace(/^task_/i, '').startsWith(clean)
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
        writeLocal(`\r\n\x1b[33m[${t('terminalFusionCannotHandoff')}]\x1b[0m\r\n`)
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
        writeLocal(`\x1b[2m${summary.replace(/\r?\n/g, '\r\n  ')}\x1b[0m\r\n`)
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
      fusionPendingMentions = []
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
    fusionPendingMentions = []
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
      writeLocal(`\x1b[2m${tail.replace(/\r?\n/g, '\r\n  ')}\x1b[0m\r\n`)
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
        writeLocal(`\r\n\x1b[33m[${t('agentNoEnabledExt')}]\x1b[0m\r\n`)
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
    fusionPendingMentions = []
    printAliasPrompt(alias, false)
  }

  const clearSessions = async (all: boolean) => {
    const generation = ++taskRequestSeq
    const state = useAppStore.getState()
    const repoPath = all ? undefined : tab.repoPath || state.selectedRepoPath
    const removed = await state.clearAgentSessionHistory(repoPath)
    if (isDisposed() || generation !== taskRequestSeq) return
    cachedSessionItems = []
    taskStreamCleanup?.()
    taskStreamCleanup = null
    agentModeRef.current = false
    followUpReady = false
    activeTask = null
    followUpTask = null
    pendingAlias = null
    fusionLevel = null
    fusionPendingMentions = []
    assignPending([])
    handoffContext = ''
    fusionRunId = null
    fusionCleanup?.()
    fusionCleanup = null
    atRouter?.reset()
    setMeta(null)
    writeLocal(
      `\r\n\x1b[32m[${t('terminalAgentSessionCleared', {
        count: String(removed)
      })}]\x1b[0m\r\n`
    )
    writeLocal(`\x1b[2m[${t('terminalAgentFollowUpExit')}]\x1b[0m\r\n`)
    handBackToShell()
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
      writeLocal(`\r\n\x1b[2m[${t('terminalAgentAttachEmpty')}]\x1b[0m\r\n`)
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
      writeLocal(`\r\n\x1b[32m[${t('terminalAgentAttachCleared')}]\x1b[0m\r\n`)
      reprintAgentPrompt()
      return
    }
    let paths: string[]
    if (!text) {
      try {
        paths = await window.api.pickFiles()
      } catch {
        paths = []
      }
      if (isDisposed()) return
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
      writeLocal(`\r\n\x1b[2m[${t('terminalAgentAttachNone')}]\x1b[0m\r\n`)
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
      writeLocal(`\r\n\x1b[33m[${t('terminalAgentCompactNoSession')}]\x1b[0m\r\n`)
      reprintAgentPrompt()
      return
    }
    if (text === 'clear' || text === 'reset') {
      clearThreadSnapshot(threadId)
      writeLocal(`\r\n\x1b[32m[${t('terminalAgentCompactCleared')}]\x1b[0m\r\n`)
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
      writeLocal(`\r\n\x1b[2m[${t('terminalAgentCompactNothing')}]\x1b[0m\r\n`)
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
    taskStreamCleanup?.()
    taskStreamCleanup = null
    agentModeRef.current = true
    activeTask = task
    followUpReady = false
    pendingAlias = null
    setMeta({ alias: task.alias, mode: 'running', taskId: task.id })
    let finishedSync = false
    let detach: (() => void) | null = null
    detach = attachTerminalAgentStream(task, writeLocalBase, {
      isLineIdle: () => atRouter?.isLineIdle() ?? true,
      registerLiveLineClear: (handler) => {
        liveLineClear = handler
        return () => {
          if (liveLineClear === handler) liveLineClear = null
        }
      },
      onFinished: (finishedTask) => {
        finishedSync = true
        if (taskStreamCleanup === detach) taskStreamCleanup = null
        if (isDisposed()) return
        printFollowUpPrompt(finishedTask)
      }
    })
    if (finishedSync) detach?.()
    else taskStreamCleanup = detach
  }

  const startTask = (
    alias: string,
    prompt: string,
    fromFollowUp = false,
    displayPrompt?: string
  ) => {
    const state = useAppStore.getState()
    const generation = ++taskRequestSeq
    agentModeRef.current = true
    followUpReady = false
    setMeta({ alias, mode: 'running' })
    const parent = fromFollowUp ? followUpTask : null
    if (!fromFollowUp) followUpTask = null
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
      if (isDisposed() || generation !== taskRequestSeq) return
      if (!task) {
        assignPending(
          mergeAttachments(
            pendingAttachments,
            extraAttachments.map((item) => item.path)
          )
        )
        writeLocal(
          `\r\n\x1b[31m[${t(
            fromFollowUp ? 'terminalAgentFollowUpFailed' : 'terminalAgentDispatchFailed'
          )}]\x1b[0m\r\n`
        )
        if (fromFollowUp && parent) printFollowUpPrompt(parent, false)
        else printAliasPrompt(alias, false)
        return
      }
      attachTaskStream(task)
      if (fromFollowUp && parent) {
        const event = consumeCompactionEvent(threadIdOf(parent))
        if (event) {
          writeLocal(`\r\n\x1b[2m[${formatCompactionNotice(event)}]\x1b[0m\r\n`)
        }
      }
    })
  }

  const exitFollowUp = () => {
    taskRequestSeq += 1
    taskStreamCleanup?.()
    taskStreamCleanup = null
    agentModeRef.current = false
    followUpReady = false
    activeTask = null
    followUpTask = null
    pendingAlias = null
    handoffContext = ''
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    fusionCleanup?.()
    fusionCleanup = null
    atRouter?.reset()
    setMeta(null)
    publishMedia()
    writeLocal(`\r\n\x1b[2m[${t('terminalAgentFollowUpExit')}]\x1b[0m\r\n`)
    handBackToShell()
  }

  const findPendingPermissionTask = (): AgentTask | null => {
    const state = useAppStore.getState()
    for (const candidate of [activeTask, followUpTask]) {
      if (!candidate) continue
      const latest = state.agentTasks.find((task) => task.id === candidate.id) ?? candidate
      if (latest.status === 'waiting_permission' && latest.pendingPermission) {
        return latest
      }
    }
    return null
  }

  const isActiveTaskStatus = (status: AgentTask['status']): boolean =>
    status === 'queued' ||
    status === 'starting' ||
    status === 'running' ||
    status === 'waiting_permission'

  const latestTaskRecord = (candidate: AgentTask | null | undefined): AgentTask | null => {
    if (!candidate) return null
    const state = useAppStore.getState()
    return state.agentTasks.find((task) => task.id === candidate.id) ?? candidate
  }

  const currentRunningTask = (): AgentTask | null => {
    for (const candidate of [activeTask, followUpTask]) {
      const latest = latestTaskRecord(candidate)
      if (latest && isActiveTaskStatus(latest.status)) return latest
    }
    return null
  }

  const currentPausedTask = (): AgentTask | null => {
    for (const candidate of [followUpTask, activeTask]) {
      const latest = latestTaskRecord(candidate)
      if (latest && latest.status === 'paused') return latest
    }
    return null
  }

  const startTaskAt = (alias: string, prompt: string) => {
    taskStreamCleanup?.()
    taskStreamCleanup = null
    fusionCleanup?.()
    fusionCleanup = null
    pendingAlias = null
    followUpTask = null
    activeTask = null
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    handoffContext = ''
    followUpReady = false
    atRouter?.reset()
    writeLocal(
      `\r\n\x1b[38;2;120;180;120m→ @${alias}\x1b[0m ${prompt}\r\n`
    )
    startTask(alias, prompt, false)
  }

  const openAliasPrompt = (alias: string) => {
    taskRequestSeq += 1
    taskStreamCleanup?.()
    taskStreamCleanup = null
    fusionCleanup?.()
    fusionCleanup = null
    activeTask = null
    followUpTask = null
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    pendingAlias = alias
    handoffContext = ''
    followUpReady = true
    atRouter?.reset()
    printAliasPrompt(alias, true)
  }

  const pauseActiveTask = (): boolean => {
    const running = currentRunningTask()
    if (!running) return false
    void useAppStore.getState().pauseAgentTask(running.id)
    return true
  }

  const cancelActiveTask = (): boolean => {
    const running = currentRunningTask()
    if (running) {
      void useAppStore.getState().cancelAgentTask(running.id)
      return true
    }
    const state = useAppStore.getState()
    const coordinator = state.agentCoordinator
    if (
      fusionLevel &&
      fusionRunId &&
      coordinator?.id === fusionRunId &&
      coordinator.status === 'running'
    ) {
      state.cancelAgentCoordinator()
      return true
    }
    return false
  }

  const resumePausedTask = (): boolean => {
    const paused = currentPausedTask()
    if (!paused) return false
    followUpTask = paused
    activeTask = paused
    pendingAlias = null
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    handoffContext = ''
    followUpReady = true
    agentModeRef.current = true
    writeLocal(
      `\r\n\x1b[38;2;120;180;120m→ @${paused.alias}\x1b[0m ${t('terminalAgentResuming')}\r\n`
    )
    startTask(paused.alias, t('terminalAgentResumePrompt'), true)
    return true
  }

  const rollbackActiveTask = async (steps: number) => {
    const generation = ++taskRequestSeq
    const candidate = latestTaskRecord(activeTask) ?? latestTaskRecord(followUpTask)
    if (!candidate) {
      writeLocal(`\r\n\x1b[2m[${t('terminalAgentRollbackNoSession')}]\x1b[0m\r\n`)
      reprintAgentPrompt()
      return
    }
    const state = useAppStore.getState()
    let fresh = state.agentTasks.find((task) => task.id === candidate.id) ?? candidate
    if (isActiveTaskStatus(fresh.status)) {
      await state.pauseAgentTask(fresh.id)
      for (let i = 0; i < 60; i += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 100))
        if (isDisposed() || generation !== taskRequestSeq) return
        const updated = await useAppStore.getState().getAgentTask(fresh.id)
        if (updated) fresh = updated
        if (!isActiveTaskStatus(fresh.status)) break
      }
      if (isActiveTaskStatus(fresh.status)) {
        writeLocal(`\r\n\x1b[33m[${t('terminalAgentRollbackBusy')}]\x1b[0m\r\n`)
        reprintAgentPrompt()
        return
      }
    }
    const target = await useAppStore.getState().rollbackAgentTask(fresh.id, steps)
    if (isDisposed() || generation !== taskRequestSeq) return
    if (!target) {
      writeLocal(`\r\n\x1b[31m[${t('terminalAgentRollbackFailed')}]\x1b[0m\r\n`)
      reprintAgentPrompt()
      return
    }
    taskStreamCleanup?.()
    taskStreamCleanup = null
    fusionCleanup?.()
    fusionCleanup = null
    pendingAlias = null
    fusionLevel = null
    fusionPendingMentions = []
    fusionRunId = null
    handoffContext = ''
    activeTask = target
    followUpTask = target
    followUpReady = true
    agentModeRef.current = true
    atRouter?.reset()
    writeLocal(
      `\r\n\x1b[32m[${t('terminalAgentRolledBack', { turns: String(steps) })}]\x1b[0m\r\n`
    )
    printFollowUpPrompt(target, false)
  }

  const handleBlockFinished = (block: TerminalCommandBlock) => {
    recentFinishedBlocks.push(block)
    if (recentFinishedBlocks.length > 60) {
      recentFinishedBlocks.splice(0, recentFinishedBlocks.length - 60)
    }
    if (macroPlayback || !macroRecording) return
    const command = block.command.replace(/\s+/g, ' ').trim()
    if (!command || /^\/macro(?:\s|$)/i.test(command)) return
    if (macroRecording.commands.length >= MAX_MACRO_COMMANDS) return
    macroRecording.commands.push(command)
    if (macroRecording.commands.length === 1) {
      toast('info', t('terminalMacroFirstCaptured'), `${macroRecording.name} · ${command}`)
    }
    if (macroRecording.commands.length >= MAX_MACRO_COMMANDS) {
      const finished = macroRecording
      macroRecording = null
      const saved = upsertTerminalMacro({ name: finished.name, commands: finished.commands })
      if (saved) {
        toast(
          'success',
          t('terminalMacroSaved', {
            name: saved.name,
            count: String(saved.commands.length),
            preview: macroPreview(saved.commands)
          }),
          t('terminalMacroMaxCommands', { max: String(MAX_MACRO_COMMANDS) })
        )
      }
    }
  }

  interface MacroStepOutcome {
    exitCode: number | null
    timedOut: boolean
    cancelled: boolean
  }

  const runMacroStep = async (
    command: string,
    playback: { name: string; cancelled: boolean }
  ): Promise<MacroStepOutcome> => {
    const finishedStart = recentFinishedBlocks.length
    const sentAt = Date.now()
    writePty(`${command}\r`)
    pollForeground()
    let sawBusy = false
    let idleTicks = 0
    let tick = 0
    const startedAt = Date.now()
    while (!isDisposed() && !playback.cancelled) {
      await sleep(120)
      if (isDisposed()) break
      tick += 1
      const finished = recentFinishedBlocks
        .slice(finishedStart)
        .find((block) => block.finishedAt !== null && block.finishedAt >= sentAt)
      if (finished) {
        return { exitCode: finished.exitCode, timedOut: false, cancelled: playback.cancelled }
      }
      if (tick % 2 === 0) pollForeground()
      const busy = isForegroundBusy()
      if (busy) {
        sawBusy = true
        idleTicks = 0
      } else if (sawBusy) {
        idleTicks += 1
      }
      const now = Date.now()
      const quietFor = now - getLastPtyOutputAt()
      if (sawBusy && !busy && idleTicks >= 3 && quietFor > 200) {
        return { exitCode: null, timedOut: false, cancelled: false }
      }
      if (!sawBusy && now - startedAt > 520 && quietFor > 620) {
        return { exitCode: null, timedOut: false, cancelled: false }
      }
      if (now - startedAt > 10 * 60 * 1000) {
        return { exitCode: null, timedOut: true, cancelled: false }
      }
    }
    return { exitCode: null, timedOut: false, cancelled: true }
  }

  const runMacro = async (macro: TerminalMacro, keepGoing: boolean) => {
    if (macroPlayback || macroRecording) return
    const playback = { name: macro.name, cancelled: false }
    macroPlayback = playback
    const total = macro.commands.length
    writeLocal(
      `\r\n\x1b[36m▶ ${t('terminalMacroRunStart', {
        name: macro.name,
        count: String(total)
      })}\x1b[0m\r\n`
    )
    writePty('\r')
    await sleep(280)
    if (isDisposed()) {
      macroPlayback = null
      return
    }
    let failedStep = -1
    let failedCommand = ''
    let failedCode: number | null = null
    let timedOut = false
    for (let index = 0; index < total; index += 1) {
      if (isDisposed() || playback.cancelled) break
      const command = macro.commands[index]
      const outcome = await runMacroStep(command, playback)
      if (isDisposed()) {
        macroPlayback = null
        return
      }
      if (playback.cancelled || outcome.cancelled) break
      if (outcome.timedOut) {
        failedStep = index
        failedCommand = command
        timedOut = true
        break
      }
      if (outcome.exitCode !== null && outcome.exitCode !== 0 && !keepGoing) {
        failedStep = index
        failedCommand = command
        failedCode = outcome.exitCode
        break
      }
    }
    const cancelled = playback.cancelled
    macroPlayback = null
    if (cancelled) {
      writeLocal(
        `\r\n\x1b[33m[${t('terminalMacroRunCancelled', { name: macro.name })}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
      return
    }
    if (failedStep >= 0) {
      const message = timedOut
        ? t('terminalMacroRunTimeout', {
            name: macro.name,
            step: String(failedStep + 1),
            total: String(total),
            command: failedCommand
          })
        : t('terminalMacroRunFailed', {
            name: macro.name,
            step: String(failedStep + 1),
            total: String(total),
            command: failedCommand,
            code: String(failedCode ?? '?')
          })
      writeLocal(`\r\n\x1b[31m[${message}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }
    markTerminalMacroRun(macro.id)
    writeLocal(
      `\r\n\x1b[32m[${t('terminalMacroRunDone', {
        name: macro.name,
        count: String(total)
      })}]\x1b[0m\r\n`
    )
    restoreTerminalPrompt()
  }

  const writeMacroUsage = () => {
    writeLocal(`\r\n\x1b[2m${t('terminalMacroUsage')}\x1b[0m\r\n`)
  }

  const handleMacroCommand = (argText: string) => {
    const text = argText.trim()
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text)
    const sub = (match?.[1] ?? 'list').toLowerCase()
    const rest = (match?.[2] ?? '').trim()

    if (sub === '' || sub === 'list' || sub === 'ls') {
      const macros = loadTerminalMacros()
      writeLocal(
        `\r\n\x1b[36m── ${t('terminalMacroListTitle', {
          count: String(macros.length)
        })} ──\x1b[0m\r\n`
      )
      if (macros.length === 0) {
        writeLocal(`\x1b[2m${t('terminalMacroListEmpty')}\x1b[0m\r\n`)
      } else {
        macros.forEach((macro, index) => {
          writeLocal(
            `\x1b[36m  ${index + 1}.\x1b[0m ${sanitizeTerminalText(macro.name)} \x1b[2m· ${t(
              'terminalMacroSteps',
              { count: String(macro.commands.length) }
            )} · ${t('terminalMacroRuns', {
              count: String(macro.runCount)
            })} · ${sanitizeTerminalText(macroPreview(macro.commands))}\x1b[0m\r\n`
          )
        })
      }
      if (macroRecording) {
        writeLocal(
          `\x1b[33m● ${t('terminalMacroRecordingStatus', {
            name: macroRecording.name,
            count: String(macroRecording.commands.length)
          })}\x1b[0m\r\n`
        )
      }
      if (macroPlayback) {
        writeLocal(
          `\x1b[36m▶ ${t('terminalMacroPlaybackStatus', {
            name: macroPlayback.name
          })}\x1b[0m\r\n`
        )
      }
      writeLocal(`\x1b[2m${t('terminalMacroUsage')}\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }

    if (sub === 'help' || sub === '?') {
      writeMacroUsage()
      restoreTerminalPrompt()
      return
    }

    if (sub === 'rec' || sub === 'record' || sub === 'start') {
      if (macroPlayback) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalMacroPlaybackBusy', {
            name: macroPlayback.name
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      if (macroRecording) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalMacroRecBusy', {
            name: macroRecording.name
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      const name = normalizeMacroName(rest)
      if (!name) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNameRequired')}]\x1b[0m\r\n`)
        writeMacroUsage()
        restoreTerminalPrompt()
        return
      }
      macroRecording = { name, commands: [] }
      writeLocal(`\r\n\x1b[32m[${t('terminalMacroRecStarted', { name })}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }

    if (sub === 'stop') {
      if (macroRecording) {
        const finished = macroRecording
        macroRecording = null
        if (finished.commands.length === 0) {
          writeLocal(`\r\n\x1b[33m[${t('terminalMacroRecEmpty')}]\x1b[0m\r\n`)
        } else {
          const saved = upsertTerminalMacro({
            name: finished.name,
            commands: finished.commands
          })
          if (saved) {
            writeLocal(
              `\r\n\x1b[32m[${t('terminalMacroSaved', {
                name: saved.name,
                count: String(saved.commands.length),
                preview: macroPreview(saved.commands)
              })}]\x1b[0m\r\n`
            )
          }
        }
        restoreTerminalPrompt()
        return
      }
      if (macroPlayback) {
        macroPlayback.cancelled = true
        return
      }
      writeLocal(`\r\n\x1b[2m[${t('terminalMacroNothingActive')}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }

    if (sub === 'cancel') {
      if (macroRecording) {
        const discarded = macroRecording
        macroRecording = null
        writeLocal(
          `\r\n\x1b[33m[${t('terminalMacroRecCancelled', {
            name: discarded.name,
            count: String(discarded.commands.length)
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      if (macroPlayback) {
        macroPlayback.cancelled = true
        return
      }
      writeLocal(`\r\n\x1b[2m[${t('terminalMacroNothingActive')}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }

    if (sub === 'save') {
      const [rawName = '', rawCount = ''] = rest.split(/\s+/)
      const name = normalizeMacroName(rawName)
      if (!name) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNameRequired')}]\x1b[0m\r\n`)
        writeMacroUsage()
        restoreTerminalPrompt()
        return
      }
      const parsedCount = Number.parseInt(rawCount, 10)
      const limit =
        Number.isFinite(parsedCount) && parsedCount > 0
          ? Math.min(MAX_MACRO_COMMANDS, parsedCount)
          : 1
      const blocks = useAppStore.getState().terminalBlocksByTab?.[tab.id] ?? []
      const completed = blocks
        .filter((block) => block.finishedAt !== null && block.command.trim().length > 0)
        .slice(-limit)
      if (completed.length === 0) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroSaveEmpty')}]\x1b[0m\r\n`)
        writeMacroUsage()
        restoreTerminalPrompt()
        return
      }
      const saved = upsertTerminalMacro({
        name,
        commands: completed.map((block) => block.command)
      })
      if (saved) {
        writeLocal(
          `\r\n\x1b[32m[${t('terminalMacroSaved', {
            name: saved.name,
            count: String(saved.commands.length),
            preview: macroPreview(saved.commands)
          })}]\x1b[0m\r\n`
        )
      }
      restoreTerminalPrompt()
      return
    }

    if (sub === 'run' || sub === 'play') {
      if (macroRecording) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalMacroRecBusy', {
            name: macroRecording.name
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      if (macroPlayback) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalMacroPlaybackBusy', {
            name: macroPlayback.name
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      const keepGoing = /(?:^|\s)(?:--keep-going|-k)(?=\s|$)/i.test(rest)
      const target = rest.replace(/(?:^|\s)(?:--keep-going|-k)(?=\s|$)/gi, ' ').trim()
      if (!target) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNameRequired')}]\x1b[0m\r\n`)
        writeMacroUsage()
        restoreTerminalPrompt()
        return
      }
      const macro = findTerminalMacro(target)
      if (!macro) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNotFound', { target })}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      void runMacro(macro, keepGoing)
      return
    }

    if (sub === 'copy') {
      const target = rest.trim()
      if (!target) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNameRequired')}]\x1b[0m\r\n`)
        writeMacroUsage()
        restoreTerminalPrompt()
        return
      }
      const macro = findTerminalMacro(target)
      if (!macro) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNotFound', { target })}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      void writeClipboardText(macro.commands.join('\n'))
        .then(() => {
          if (isDisposed()) return
          writeLocal(
            `\r\n\x1b[32m[${t('terminalMacroCopied', {
              name: macro.name,
              count: String(macro.commands.length)
            })}]\x1b[0m\r\n`
          )
          restoreTerminalPrompt()
        })
        .catch(() => {
          if (isDisposed()) return
          writeLocal(`\r\n\x1b[31m[${t('terminalCopyFailed')}]\x1b[0m\r\n`)
          restoreTerminalPrompt()
        })
      return
    }

    if (sub === 'del' || sub === 'rm' || sub === 'delete') {
      const target = rest.trim()
      if (!target) {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNameRequired')}]\x1b[0m\r\n`)
        writeMacroUsage()
        restoreTerminalPrompt()
        return
      }
      const removed = deleteTerminalMacro(target)
      if (removed) {
        writeLocal(
          `\r\n\x1b[32m[${t('terminalMacroDeleted', { name: removed.name })}]\x1b[0m\r\n`
        )
      } else {
        writeLocal(`\r\n\x1b[33m[${t('terminalMacroNotFound', { target })}]\x1b[0m\r\n`)
      }
      restoreTerminalPrompt()
      return
    }

    writeLocal(`\r\n\x1b[33m[${t('terminalMacroUnknownSubcommand', { sub })}]\x1b[0m\r\n`)
    writeMacroUsage()
    restoreTerminalPrompt()
  }

  const handleEvidenceCommand = async (argText: string) => {
    const text = argText.trim()
    const [rawSub = 'list', rawTarget = 'last'] = text ? text.split(/\s+/) : []
    const sub = (rawSub || 'list').toLowerCase()
    const target = rawTarget || 'last'
    const packs = loadEvidencePacks()

    if (sub === 'list' || sub === 'ls') {
      writeLocal(
        `\r\n\x1b[36m── ${t('terminalEvidenceListTitle', {
          count: String(packs.length)
        })} ──\x1b[0m\r\n`
      )
      if (packs.length === 0) {
        writeLocal(`\x1b[2m${t('terminalEvidenceListEmpty')}\x1b[0m\r\n`)
      } else {
        packs.slice(0, 10).forEach((pack, index) => {
          const code =
            pack.exitCode === null
              ? t('terminalEvidenceExitUnknown')
              : t('terminalBlocksExitCode', { code: pack.exitCode })
          writeLocal(
            `\x1b[36m  ${index + 1}.\x1b[0m \x1b[2m${formatClock(pack.capturedAt)} · ${code} ·\x1b[0m ${sanitizeTerminalText(
              pack.command || '—'
            )} \x1b[2m· ${sanitizeTerminalText(pack.name)}\x1b[0m\r\n`
          )
        })
      }
      writeLocal(`\x1b[2m${t('terminalEvidenceUsage')}\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }

    if (sub === 'clear' || sub === 'reset') {
      clearEvidencePacks()
      writeLocal(`\r\n\x1b[32m[${t('terminalEvidenceCleared')}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }

    if (sub === 'add' || sub === 'attach' || sub === 'stage' || sub === 'copy') {
      const pack = findEvidencePack(target, packs)
      if (!pack) {
        writeLocal(
          `\r\n\x1b[33m[${t('terminalEvidenceNotFound', { target })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      if (sub === 'copy') {
        try {
          await writeClipboardText(pack.markdown)
        } catch (error) {
          if (isDisposed()) return
          writeLocal(
            `\r\n\x1b[31m[${t('terminalEvidenceCopyFailed', {
              error: error instanceof Error ? error.message : String(error)
            })}]\x1b[0m\r\n`
          )
          restoreTerminalPrompt()
          return
        }
        if (isDisposed()) return
        writeLocal(
          `\r\n\x1b[32m[${t('terminalEvidenceCopiedCli', { name: pack.name })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      const before = pendingAttachments.length
      assignPending(mergeAttachments(pendingAttachments, [pack.path]))
      const added = pendingAttachments.length > before
      writeLocal(
        `\r\n\x1b[32m[${t(
          added ? 'terminalEvidenceAdded' : 'terminalEvidenceAlreadyAdded',
          { name: pack.name }
        )}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
      return
    }

    writeLocal(
      `\r\n\x1b[33m[${t('terminalEvidenceUnknownSubcommand', { sub })}]\x1b[0m\r\n\x1b[2m${t(
        'terminalEvidenceUsage'
      )}\x1b[0m\r\n`
    )
    restoreTerminalPrompt()
  }

  const handleReviewCommand = async (argText: string) => {
    const text = argText.trim()
    const tokens = text ? text.split(/\s+/) : []
    const first = (tokens[0] ?? '').toLowerCase()
    const state = useAppStore.getState()
    const sessions = (state.reviewSessions ?? []) as ReviewSession[]
    const printUsage = () => {
      writeLocal(`\r\n\x1b[36m── ${t('reviewPanelTitle')} ──\x1b[0m\r\n`)
      for (const line of t('reviewTerminalUsage').split('\n')) {
        writeLocal(`\x1b[2m${line}\x1b[0m\r\n`)
      }
    }

    if (first === 'help' || first === '?') {
      printUsage()
      restoreTerminalPrompt()
      return
    }

    if (first === 'list' || first === 'history' || first === 'ls') {
      writeLocal(
        `\r\n\x1b[36m── ${t('reviewHistoryTitle', {
          count: String(sessions.length)
        })} ──\x1b[0m\r\n`
      )
      if (sessions.length === 0) {
        writeLocal(`\x1b[2m${t('reviewHistoryEmpty')}\x1b[0m\r\n`)
      } else {
        sessions.slice(0, 8).forEach((session, index) => {
          const counts = reviewSeverityCounts(session.findings)
          writeLocal(
            `\x1b[36m  ${index + 1}.\x1b[0m ${formatClock(session.createdAt)} · ${sanitizeTerminalText(
              session.repoName
            )} · ${t(reviewScopeKeyFor(session.scope))} · ${t(
              reviewStatusKeyFor(session.status)
            )} · ${t('reviewFindingsCountShort', {
              count: String(counts.total)
            })}\x1b[2m${
              counts.total > 0
                ? ` (${counts.critical}C/${counts.major}M/${counts.minor}m/${counts.nit}n)`
                : ''
            }\x1b[0m\r\n`
          )
        })
        writeLocal(`\x1b[2m${t('reviewTerminalOpenHint')}\x1b[0m\r\n`)
      }
      restoreTerminalPrompt()
      return
    }

    if (first === 'open') {
      if (sessions.length === 0) {
        writeLocal(`\r\n\x1b[33m[${t('reviewNoSessions')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      const targetArg = tokens[1]
      let target: ReviewSession | undefined
      if (targetArg && /^\d+$/.test(targetArg)) {
        target = sessions[Number(targetArg) - 1]
      } else if (targetArg) {
        target = sessions.find((session) =>
          session.id.toLowerCase().startsWith(targetArg.toLowerCase())
        )
      } else {
        target = sessions.find((session) => session.id === state.activeReviewId) ?? sessions[0]
      }
      if (!target) {
        writeLocal(
          `\r\n\x1b[33m[${t('reviewSessionNotFound', {
            target: targetArg ?? ''
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      state.openReviewPanel(target.id)
      restoreTerminalPrompt()
      return
    }

    if (first === 'cancel' || first === 'stop') {
      const runningSession = sessions.find((session) => session.status === 'running')
      if (!runningSession) {
        writeLocal(`\r\n\x1b[2m[${t('reviewNothingRunning')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      state.cancelReviewRun(runningSession.id)
      writeLocal(
        `\r\n\x1b[33m[${t('reviewCancelRequested', {
          repo: runningSession.repoName
        })}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
      return
    }

    let scope: ReviewScope = 'all'
    const aliases: string[] = []
    for (const raw of tokens) {
      const token = raw.toLowerCase()
      if (token === '--staged' || token === 'staged') scope = 'staged'
      else if (token === '--unstaged' || token === 'unstaged') scope = 'unstaged'
      else if (token === '--all' || token === 'all') scope = 'all'
      else if (raw.startsWith('@') && raw.length > 1) aliases.push(raw.slice(1))
      else {
        writeLocal(`\r\n\x1b[33m[${t('reviewUnknownArg', { arg: raw })}]\x1b[0m\r\n`)
        printUsage()
        restoreTerminalPrompt()
        return
      }
    }
    const repoPath = tab.repoPath || state.selectedRepoPath || state.system?.cwd || ''
    if (!repoPath) {
      writeLocal(`\r\n\x1b[33m[${t('reviewNoRepo')}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }
    const repo = ((state.repos ?? []) as Array<{ path: string; branch: string }>).find(
      (item) => item.path === repoPath
    )
    try {
      const session = await useAppStore.getState().startReviewRun({
        repoPath,
        branch: repo?.branch,
        scope,
        aliases
      })
      if (isDisposed()) return
      // Never inject output / a bare CR while the user is typing mid-line or a
      // foreground process owns the shell. The panel + toast still report results.
      if (agentModeRef.current || isForegroundBusy() || !(atRouter?.isLineIdle() ?? true)) {
        return
      }
      const counts = reviewSeverityCounts(session.findings)
      const completed = session.agents.filter((agent) => agent.status === 'completed').length
      writeLocal(
        `\r\n\x1b[36m⚖ ${t('reviewTerminalDoneHeader', {
          repo: session.repoName,
          scope: t(reviewScopeKeyFor(session.scope)),
          count: String(counts.total),
          completed: String(completed),
          total: String(session.agents.length)
        })}\x1b[0m\r\n`
      )
      if (counts.total > 0) {
        writeLocal(
          `  \x1b[31m${counts.critical} ${t('reviewSeverityCritical')}\x1b[0m · \x1b[33m${
            counts.major
          } ${t('reviewSeverityMajor')}\x1b[0m · \x1b[36m${counts.minor} ${t(
            'reviewSeverityMinor'
          )}\x1b[0m · \x1b[2m${counts.nit} ${t('reviewSeverityNit')}\x1b[0m\r\n`
        )
        session.findings.slice(0, 8).forEach((finding) => {
          const color =
            finding.severity === 'critical'
              ? 31
              : finding.severity === 'major'
                ? 33
                : finding.severity === 'minor'
                  ? 36
                  : 2
          const severityLabel = t(
            finding.severity === 'critical'
              ? 'reviewSeverityCritical'
              : finding.severity === 'major'
                ? 'reviewSeverityMajor'
                : finding.severity === 'minor'
                  ? 'reviewSeverityMinor'
                  : 'reviewSeverityNit'
          )
          const votes = session.agents.length > 1 ? ` ×${finding.votes}` : ''
          writeLocal(
            `  \x1b[${color}m[${severityLabel}]\x1b[0m ${sanitizeTerminalText(finding.file)}${
              finding.line ? `:${finding.line}` : ''
            }  ${sanitizeTerminalText(finding.title)}${votes}\r\n`
          )
        })
        if (session.findings.length > 8) {
          writeLocal(`\x1b[2m  … +${session.findings.length - 8}\x1b[0m\r\n`)
        }
      }
      session.agents
        .filter(
          (agent) =>
            agent.status === 'failed' ||
            agent.status === 'cancelled' ||
            (agent.status === 'completed' && Boolean(agent.error))
        )
        .forEach((agent) => {
          writeLocal(
            `\x1b[33m  @${agent.alias}: ${sanitizeTerminalText(
              agent.error || agent.status
            )}\x1b[0m\r\n`
          )
        })
      writeLocal(`\x1b[2m${t('reviewTerminalOpenHint')}\x1b[0m\r\n`)
      restoreTerminalPrompt()
    } catch (error) {
      if (isDisposed()) return
      writeLocal(
        `\r\n\x1b[31m[${error instanceof Error ? error.message : String(error)}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
    }
  }

  const handleRedTeamCommand = async (argText: string) => {
    const text = argText.trim()
    const tokens = text ? text.split(/\s+/) : []
    const first = (tokens[0] ?? '').toLowerCase()
    const state = useAppStore.getState()
    const allSessions = (state.reviewSessions ?? []) as ReviewSession[]
    const duels = allSessions.filter((session) => session.kind === 'redteam')
    const printUsage = () => {
      writeLocal(`\r\n\x1b[36m── ${t('redTeamPanelTitle')} ──\x1b[0m\r\n`)
      for (const line of t('redTeamTerminalUsage').split('\n')) {
        writeLocal(`\x1b[2m${line}\x1b[0m\r\n`)
      }
    }
    const verdictLabel = (verdict: BlueVerdict) =>
      t(
        verdict === 'valid'
          ? 'redTeamVerdictValid'
          : verdict === 'false_positive'
            ? 'redTeamVerdictFalsePositive'
            : 'redTeamVerdictUncertain'
      )
    const gateLabelKey = (gate: 'passed' | 'conditional' | 'blocked') =>
      gate === 'passed'
        ? ('redTeamGatePassed' as const)
        : gate === 'conditional'
          ? ('redTeamGateConditional' as const)
          : ('redTeamGateBlocked' as const)

    if (first === 'help' || first === '?') {
      printUsage()
      restoreTerminalPrompt()
      return
    }

    if (first === 'list' || first === 'history' || first === 'ls') {
      writeLocal(
        `\r\n\x1b[36m── ${t('redTeamHistoryTitle', {
          count: String(duels.length)
        })} ──\x1b[0m\r\n`
      )
      if (duels.length === 0) {
        writeLocal(`\x1b[2m${t('redTeamHistoryEmpty')}\x1b[0m\r\n`)
      } else {
        duels.slice(0, 8).forEach((session, index) => {
          const red = session.redTeam
          const summary = red
            ? computeMergeGate(red.attacks, red.responses)
            : null
          const gateText =
            session.status === 'completed' && summary
              ? ` · ${t(gateLabelKey(summary.gate))}`
              : ''
          writeLocal(
            `\x1b[36m  ${index + 1}.\x1b[0m ${formatClock(session.createdAt)} · ${sanitizeTerminalText(
              session.repoName
            )} · ${t(reviewScopeKeyFor(session.scope))} · ${t(
              reviewStatusKeyFor(session.status)
            )} · ${t('redTeamAttackCountShort', {
              count: String(red?.attacks.length ?? 0)
            })}${gateText}\r\n`
          )
        })
        writeLocal(`\x1b[2m${t('redTeamTerminalOpenHint')}\x1b[0m\r\n`)
      }
      restoreTerminalPrompt()
      return
    }

    if (first === 'open') {
      if (duels.length === 0) {
        writeLocal(`\r\n\x1b[33m[${t('reviewNoSessions')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      const targetArg = tokens[1]
      let target: ReviewSession | undefined
      if (targetArg && /^\d+$/.test(targetArg)) {
        target = duels[Number(targetArg) - 1]
      } else if (targetArg) {
        target = duels.find((session) =>
          session.id.toLowerCase().startsWith(targetArg.toLowerCase())
        )
      } else {
        target = duels.find((session) => session.id === state.activeReviewId) ?? duels[0]
      }
      if (!target) {
        writeLocal(
          `\r\n\x1b[33m[${t('reviewSessionNotFound', {
            target: targetArg ?? ''
          })}]\x1b[0m\r\n`
        )
        restoreTerminalPrompt()
        return
      }
      state.openReviewPanel(target.id)
      restoreTerminalPrompt()
      return
    }

    if (first === 'cancel' || first === 'stop') {
      const runningSession = allSessions.find((session) => session.status === 'running')
      if (!runningSession) {
        writeLocal(`\r\n\x1b[2m[${t('reviewNothingRunning')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      state.cancelReviewRun(runningSession.id)
      writeLocal(
        `\r\n\x1b[33m[${t('redTeamCancelRequested', {
          repo: runningSession.repoName
        })}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
      return
    }

    let scope: ReviewScope = 'all'
    const redAliases: string[] = []
    const blueAliases: string[] = []
    let sawVs = false
    for (const raw of tokens) {
      const token = raw.toLowerCase()
      if (token === '--staged' || token === 'staged') scope = 'staged'
      else if (token === '--unstaged' || token === 'unstaged') scope = 'unstaged'
      else if (token === '--all' || token === 'all') scope = 'all'
      else if (token === 'vs' || token === 'versus') sawVs = true
      else if (raw.startsWith('@') && raw.length > 1) {
        if (sawVs) blueAliases.push(raw.slice(1))
        else redAliases.push(raw.slice(1))
      } else {
        writeLocal(`\r\n\x1b[33m[${t('redTeamUnknownArg', { arg: raw })}]\x1b[0m\r\n`)
        printUsage()
        restoreTerminalPrompt()
        return
      }
    }
    const failParse = (messageKey: 'redTeamNeedRedBeforeVs' | 'redTeamNeedBlueAfterVs' | 'redTeamOneBlueOnly') => {
      writeLocal(`\r\n\x1b[33m[${t(messageKey)}]\x1b[0m\r\n`)
      printUsage()
      restoreTerminalPrompt()
    }
    if (blueAliases.length > 1) {
      failParse('redTeamOneBlueOnly')
      return
    }
    if (sawVs && redAliases.length === 0) {
      failParse('redTeamNeedRedBeforeVs')
      return
    }
    if (sawVs && blueAliases.length === 0) {
      failParse('redTeamNeedBlueAfterVs')
      return
    }
    const repoPath = tab.repoPath || state.selectedRepoPath || state.system?.cwd || ''
    if (!repoPath) {
      writeLocal(`\r\n\x1b[33m[${t('reviewNoRepo')}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }
    const repo = ((state.repos ?? []) as Array<{ path: string; branch: string }>).find(
      (item) => item.path === repoPath
    )
    try {
      const session = await useAppStore.getState().startRedTeamRun({
        repoPath,
        branch: repo?.branch,
        scope,
        redAliases: redAliases.length > 0 ? redAliases : undefined,
        blueAlias: blueAliases[0]
      })
      if (isDisposed()) return
      if (agentModeRef.current || isForegroundBusy() || !(atRouter?.isLineIdle() ?? true)) {
        return
      }
      const red = session.redTeam
      if (!red) return
      const summary = computeMergeGate(red.attacks, red.responses)
      const gateColor = summary.gate === 'passed' ? 32 : summary.gate === 'conditional' ? 33 : 31
      writeLocal(
        `\r\n\x1b[36m⚔ ${t('redTeamTerminalDoneHeader', {
          repo: session.repoName,
          scope: t(reviewScopeKeyFor(session.scope)),
          blue: `@${red.blue.alias}`
        })}\x1b[0m\r\n`
      )
      writeLocal(
        `  \x1b[${gateColor}m${t(gateLabelKey(summary.gate))}\x1b[0m · ${t('redTeamGateStats', {
          attacks: String(summary.attacksTotal),
          unresolved: String(summary.unresolvedTotal),
          dismissed: String(summary.dismissedTotal),
          unanswered: String(summary.unansweredTotal)
        })}\r\n`
      )
      red.attacks.slice(0, 8).forEach((attack) => {
        const color =
          attack.severity === 'critical'
            ? 31
            : attack.severity === 'major'
              ? 33
              : attack.severity === 'minor'
                ? 36
                : 2
        const severityLabel = t(
          attack.severity === 'critical'
            ? 'reviewSeverityCritical'
            : attack.severity === 'major'
              ? 'reviewSeverityMajor'
              : attack.severity === 'minor'
                ? 'reviewSeverityMinor'
                : 'reviewSeverityNit'
        )
        const response = red.responses[attack.id]
        const verdictText = response
          ? verdictLabel(response.verdict)
          : t('redTeamVerdictWaiting')
        writeLocal(
          `  \x1b[${color}m[${severityLabel}]\x1b[0m ${sanitizeTerminalText(attack.file)}${
            attack.line ? `:${attack.line}` : ''
          }  ${sanitizeTerminalText(attack.title)} \x1b[2m· ${t(
            'redTeamBlueLabel'
          )}: ${verdictText}\x1b[0m\r\n`
        )
      })
      if (red.attacks.length > 8) {
        writeLocal(`\x1b[2m  … +${red.attacks.length - 8}\x1b[0m\r\n`)
      }
      const failedAgents = [
        ...session.agents
          .filter(
            (agent) =>
              agent.status === 'failed' ||
              agent.status === 'cancelled' ||
              (agent.status === 'completed' && Boolean(agent.error))
          )
          .map((agent) => ({ alias: agent.alias, error: agent.error || agent.status })),
        ...(red.blue.status === 'failed' ||
        red.blue.status === 'cancelled' ||
        (red.blue.status === 'completed' && Boolean(red.blue.error))
          ? [{ alias: red.blue.alias, error: red.blue.error || red.blue.status }]
          : [])
      ]
      failedAgents.forEach((agent) => {
        writeLocal(`\x1b[33m  @${agent.alias}: ${sanitizeTerminalText(agent.error)}\x1b[0m\r\n`)
      })
      writeLocal(`\x1b[2m${t('redTeamTerminalOpenHint')}\x1b[0m\r\n`)
      restoreTerminalPrompt()
    } catch (error) {
      if (isDisposed()) return
      writeLocal(
        `\r\n\x1b[31m[${error instanceof Error ? error.message : String(error)}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
    }
  }

  const handleRaceCommand = async (argText: string) => {
    const text = argText.trim()
    const tokens = text ? text.split(/\s+/) : []
    const first = (tokens[0] ?? '').toLowerCase()
    const state = useAppStore.getState()
    const sessions = (state.raceSessions ?? []) as RaceSession[]
    const printUsage = () => {
      writeLocal(`\r\n\x1b[36m── ${t('racePanelTitle')} ──\x1b[0m\r\n`)
      for (const line of t('raceTerminalUsage').split('\n')) {
        writeLocal(`\x1b[2m${line}\x1b[0m\r\n`)
      }
    }
    if (tokens.length === 0 || ((first === 'help' || first === '?') && tokens.length === 1)) {
      printUsage()
      restoreTerminalPrompt()
      return
    }
    if ((first === 'list' || first === 'ls' || first === 'history') && tokens.length === 1) {
      writeLocal(
        `\r\n\x1b[36m── ${t('raceHistoryTitle', {
          count: String(sessions.length)
        })} ──\x1b[0m\r\n`
      )
      if (sessions.length === 0) {
        writeLocal(`\x1b[2m${t('raceHistoryEmpty')}\x1b[0m\r\n`)
      } else {
        sessions.slice(0, 8).forEach((session, index) => {
          const preview = session.task.replace(/\s+/g, ' ').trim()
          const shortPreview = preview.length > 36 ? `${preview.slice(0, 36)}…` : preview
          writeLocal(
            `\x1b[36m  ${index + 1}.\x1b[0m ${formatClock(session.createdAt)} · ${sanitizeTerminalText(
              session.repoName
            )} · ${t(raceSessionStatusKeyFor(session.status))}${
              session.winnerAlias
                ? ` · ${t('raceWinnerBanner', { alias: `@${session.winnerAlias}` })}`
                : ''
            } · \x1b[2m${sanitizeTerminalText(shortPreview)}\x1b[0m\r\n`
          )
        })
        writeLocal(`\x1b[2m${t('raceTerminalOpenHint')}\x1b[0m\r\n`)
      }
      restoreTerminalPrompt()
      return
    }
    if (first === 'open' && (tokens.length === 1 || /^\d+$/.test(tokens[1] ?? ''))) {
      if (sessions.length === 0) {
        writeLocal(`\r\n\x1b[33m[${t('raceHistoryEmpty')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      const targetArg = tokens[1]
      let target: RaceSession | undefined
      if (targetArg && /^\d+$/.test(targetArg)) target = sessions[Number(targetArg) - 1]
      else target = sessions.find((session) => session.id === state.activeRaceId) ?? sessions[0]
      if (!target) {
        writeLocal(`\r\n\x1b[33m[${t('raceSessionMissing')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      state.openRacePanel(target.id)
      restoreTerminalPrompt()
      return
    }
    if ((first === 'cancel' || first === 'stop') && tokens.length === 1) {
      const runningSession = sessions.find((session) => session.status === 'running')
      if (!runningSession) {
        writeLocal(`\r\n\x1b[2m[${t('raceNothingRunning')}]\x1b[0m\r\n`)
        restoreTerminalPrompt()
        return
      }
      state.cancelRaceRun(runningSession.id)
      writeLocal(
        `\r\n\x1b[33m[${t('raceCancelRequested', {
          repo: runningSession.repoName
        })}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
      return
    }

    let aliasEnd = 0
    const aliases: string[] = []
    while (
      aliasEnd < tokens.length &&
      tokens[aliasEnd].startsWith('@') &&
      tokens[aliasEnd].length > 1
    ) {
      aliases.push(tokens[aliasEnd].slice(1))
      aliasEnd += 1
    }
    const task = tokens.slice(aliasEnd).join(' ').trim()
    if (!task) {
      writeLocal(`\r\n\x1b[33m[${t('raceTaskRequired')}]\x1b[0m\r\n`)
      printUsage()
      restoreTerminalPrompt()
      return
    }
    const repoPath = tab.repoPath || state.selectedRepoPath || state.system?.cwd || ''
    if (!repoPath) {
      writeLocal(`\r\n\x1b[33m[${t('reviewNoRepo')}]\x1b[0m\r\n`)
      restoreTerminalPrompt()
      return
    }
    const repo = ((state.repos ?? []) as Array<{ path: string; branch: string }>).find(
      (item) => item.path === repoPath
    )
    try {
      const session = await useAppStore.getState().startRaceRun({
        repoPath,
        branch: repo?.branch,
        task,
        aliases: aliases.length > 0 ? aliases : undefined
      })
      if (isDisposed()) return
      if (agentModeRef.current || isForegroundBusy() || !(atRouter?.isLineIdle() ?? true)) {
        return
      }
      const baseLabel = `${session.baseBranch || 'HEAD'}${
        session.baseHead ? ` @ ${session.baseHead.slice(0, 8)}` : ''
      }`
      writeLocal(
        `\r\n\x1b[36m⚑ ${t('raceTerminalDoneHeader', {
          repo: session.repoName,
          base: baseLabel
        })}\x1b[0m\r\n`
      )
      const preview = task.replace(/\s+/g, ' ').trim()
      writeLocal(
        `\x1b[2m  ${sanitizeTerminalText(preview.length > 60 ? `${preview.slice(0, 60)}…` : preview)}\x1b[0m\r\n`
      )
      session.racers.forEach((racer) => {
        if (racer.status === 'completed') {
          writeLocal(
            `  \x1b[32m✓ @${racer.alias}\x1b[0m · ${t('raceStatsFiles', {
              count: String(racer.filesChanged)
            })} \x1b[32m+${racer.additions}\x1b[0m \x1b[31m-${racer.deletions}\x1b[0m · ${formatRaceDuration(
              racer.durationMs
            )}${racer.branch ? ` \x1b[2m· ${sanitizeTerminalText(racer.branch)}\x1b[0m` : ''}\r\n`
          )
        } else {
          const color = racer.status === 'cancelled' ? 33 : 31
          writeLocal(
            `  \x1b[${color}m✗ @${racer.alias}\x1b[0m · ${t(
              raceRacerStatusKeyFor(racer.status)
            )}${racer.error ? `：${sanitizeTerminalText(racer.error)}` : ''}\r\n`
          )
        }
      })
      writeLocal(`\x1b[2m${t('raceTerminalOpenHint')}\x1b[0m\r\n`)
      restoreTerminalPrompt()
    } catch (error) {
      if (isDisposed()) return
      writeLocal(
        `\r\n\x1b[31m[${error instanceof Error ? error.message : String(error)}]\x1b[0m\r\n`
      )
      restoreTerminalPrompt()
    }
  }

  const agentCommands = createTerminalAgentCommands({
    t,
    writeLocal,
    writePty,
    getPendingAlias: () => pendingAlias,
    setPendingAlias: (value) => {
      pendingAlias = value
    },
    getFollowUpTask: () => followUpTask,
    getFusionLevel: () => fusionLevel,
    getHandoffContext: () => handoffContext,
    clearHandoffContext: () => {
      handoffContext = ''
    },
    isFollowUpReady: () => followUpReady,
    setFollowUpReady: (value) => {
      followUpReady = value
    },
    getPendingAttachments: () => pendingAttachments,
    assignPending,
    mediaOnlyPrompt,
    printAliasPrompt,
    printFollowUpPrompt,
    printFusionPrompt,
    reprintAgentPrompt,
    startTask,
    startTaskAt,
    openAliasPrompt,
    pauseActiveTask,
    resumePausedTask,
    cancelActiveTask,
    rollbackActiveTask,
    exitFollowUp,
    findPendingPermissionTask,
    runFusion,
    handleFusionCommand,
    handleBrainCommand,
    handleSessionCommand,
    handleCompactCommand,
    handleConfigCommand,
    handleAttachCommand,
    handleMacroCommand,
    handleEvidenceCommand,
    handleReviewCommand,
    handleRedTeamCommand,
    handleRaceCommand,
    printTerminalDocs,
    printPendingAttachments,
    writeThought: (task) => writeTerminalThought(task, writeLocal),
    writeToolChain: (task) => writeTerminalToolChain(task, writeLocal)
  })

  const router = createTerminalAtRouter({
    getEnabledAliases: () =>
      (useAppStore.getState().config?.agentExtensions ?? [])
        .filter((ext) => ext.enabled)
        .map((ext) => ext.alias),
    getKnownAliases: () =>
      (useAppStore.getState().config?.agentExtensions ?? []).map((ext) => ext.alias),
    writePty,
    echoLocal: writeLocal,
    getCursorPosition: () => ({
      x: term.buffer.active.cursorX,
      y: term.buffer.active.cursorY
    }),
    isFollowUpReady: () => followUpReady,
    isAgentMode: () => agentModeRef.current,
    isPassthrough,
    onFollowUp: agentCommands.handleFollowUpLine,
    onFollowUpCancel: () => {
      if (pendingAlias) {
        handoffContext = ''
        printAliasPrompt(pendingAlias, false)
      } else if (followUpReady && followUpTask) {
        printFollowUpPrompt(followUpTask, false)
      } else if (fusionLevel && followUpReady) {
        printFusionPrompt(fusionLevel, fusionRunId, true)
      }
    },
    isSlashCommand: agentCommands.isSlashCommand,
    isSlashPrefix: agentCommands.isSlashPrefix,
    onSlashCommand: agentCommands.handleShellSlashCommand,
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

  const handleUserInterrupt = () => {
    if (macroPlayback) macroPlayback.cancelled = true
  }

  const stageAttachment = (path: string): boolean => {
    const clean = path.trim()
    if (!clean) return false
    const next = mergeAttachments(pendingAttachments, [clean])
    if (next.length === pendingAttachments.length) return false
    assignPending(next)
    return true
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
    const inAgent = Boolean(pendingAlias || followUpTask || fusionLevel || agentModeRef.current)
    const canPromptNow = Boolean(
      pendingAlias || (followUpReady && (followUpTask || fusionLevel))
    )
    if (inAgent && idle && canPromptNow) {
      writeLocal(`\r\n\x1b[32m[${message}]\x1b[0m\r\n`)
      writeLocal(`\x1b[2m[${t('terminalMediaReady')}]\x1b[0m\r\n`)
      reprintAgentPrompt()
    } else if (inAgent) {
      toast('success', message, t('terminalMediaReady'))
    } else {
      toast('success', message, t('terminalMediaQueued'))
    }
  }
  const mediaActions = {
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

  const recoverDisplay = (action: 'refresh' | 'reset') => {
    if (action === 'reset') {
      atRouter?.reset()
      if (agentModeRef.current) {
        if (pendingAlias) printAliasPrompt(pendingAlias, false)
        else if (followUpReady && followUpTask) printFollowUpPrompt(followUpTask, false)
        else if (followUpReady && fusionLevel) printFusionPrompt(fusionLevel, fusionRunId, true)
      }
    }
  }

  const runCommand = (raw: string) => {
    if (isDisposed()) return
    const command = raw.trim()
    if (!command) return
    const hadContent = atRouter?.clearLine() ?? false
    if (hadContent) writeLocal('\r\n')
    atRouter?.reset()
    writeLocal(`\r\n\x1b[36m› ${command}\x1b[0m\r\n`)
    if (agentModeRef.current || followUpReady) {
      agentCommands.handleFollowUpLine(command)
    } else if (command === '/exit' || command === '/shell') {
      writeLocal(`\r\n\x1b[2m[${t('terminalAgentFollowUpExit')}]\x1b[0m\r\n`)
      writePty('\r')
    } else if (agentCommands.isSlashCommand(command)) {
      agentCommands.handleShellSlashCommand(command)
    } else {
      writeLocal(`\r\n\x1b[2m[${t('terminalQuickCommandAgentOnly')}]\x1b[0m\r\n`)
      writePty('\r')
    }
  }

  const runShellCommand = (raw: string) => {
    if (isDisposed()) return
    const command = raw.trim()
    if (!command) return
    if (
      agentModeRef.current ||
      followUpReady ||
      pendingAlias ||
      fusionLevel ||
      activeTask ||
      followUpTask
    ) {
      exitFollowUp()
    } else {
      const hadContent = atRouter?.clearLine() ?? false
      if (hadContent) writeLocal('\r\n')
      atRouter?.reset()
    }
    writeLocal(`\r\n\x1b[36m$ ${command}\x1b[0m\r\n`)
    writePty(`${command}\r`)
  }

  const askAgent = (prompt: string, displayPrompt?: string): boolean => {
    if (isDisposed()) return false
    const clean = prompt.trim()
    if (!clean) return false
    const state = useAppStore.getState()
    const enabled = (state.config?.agentExtensions ?? []).filter((item) => item.enabled)
    const preferredAlias = pendingAlias || followUpTask?.alias || activeTask?.alias || ''
    const chosen =
      (preferredAlias
        ? enabled.find((item) => item.alias.toLowerCase() === preferredAlias.toLowerCase())
        : undefined) ??
      enabled.find((item) => item.acpConfigured) ??
      enabled[0]
    if (!chosen) {
      toast('info', t('terminalBlocksNoAgentEnabled'))
      return false
    }
    const hadContent = atRouter?.clearLine() ?? false
    if (hadContent) writeLocal('\r\n')
    atRouter?.reset()
    startTask(chosen.alias, clean, false, displayPrompt)
    if (activeRef.current) term.focus()
    return true
  }

  const dispose = () => {
    taskRequestSeq += 1
    if (macroPlayback) macroPlayback.cancelled = true
    macroPlayback = null
    macroRecording = null
    taskStreamCleanup?.()
    taskStreamCleanup = null
    fusionCleanup?.()
    fusionCleanup = null
    atRouter?.reset()
  }

  return {
    router,
    addAttachmentPaths,
    stageAttachment,
    handleBlockFinished,
    handleUserInterrupt,
    mediaActions,
    pasteFromClipboard,
    isPasteBusy: () => pasteBusy,
    recoverDisplay,
    runCommand,
    runShellCommand,
    askAgent,
    dispose
  }
}
