import type { MutableRefObject } from 'react'
import type { Terminal } from '@xterm/xterm'
import type {
  AgentAttachment,
  AgentConfigOption,
  AgentCoordinatorRun,
  AgentTask,
  TerminalTab,
  ToastItem
} from '@/types/api'
import type { MessageKey } from '@/lib/i18n'
import { useAppStore } from '@/store/app'
import { createTerminalAtRouter } from '@/lib/terminalAgentDispatch'
import { createTerminalAgentCommands } from '@/lib/terminalAgentCommands'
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
import { findConfigOption, flattenOptionValues, formatModelLabel } from '@/lib/agentConfig'
import { readClipboardText } from '@/lib/clipboard'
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
  flushPendingPtyResize: () => void
  agentModeRef: MutableRefObject<boolean>
  activeRef: MutableRefObject<boolean>
  isDisposed: () => boolean
  setStagedMedia: (items: AgentAttachment[]) => void
  setMediaTarget: (target: 'agent' | 'shell') => void
  addRendererCleanup: (cleanup: () => void) => void
}

export function createTerminalAgentRuntime(deps: TerminalAgentRuntimeDeps) {
  const {
    tab,
    term,
    t,
    toast,
    writeLocal,
    writePty,
    flushPendingPtyResize,
    agentModeRef,
    activeRef,
    isDisposed,
    setStagedMedia,
    setMediaTarget,
    addRendererCleanup
  } = deps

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
    agentModeRef.current = true
    activeTask = null
    pendingAlias = alias
    fusionLevel = null
    fusionRunId = null
    followUpReady = true
    atRouter?.reset()
    if (withHint) {
      writeLocal(`\r\n\x1b[2m${t('terminalAgentNeedPromptShort', { alias })}\x1b[0m\r\n`)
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
      if (isDisposed()) return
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
      if (!isDisposed()) printFusionPrompt(level, run.id)
    })
    void request.then((id) => {
      if (!id && !isDisposed()) {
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
          /model/.test(`${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase())
        )
      )
    }
    return options.find((option) =>
      /think|reason/.test(`${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase())
    )
  }

  const configValueLabel = (value: { value: string; name: string }): string => {
    const formatted = formatModelLabel(value.value) || value.value
    return value.name && value.name !== value.value ? `${value.name} (${formatted})` : formatted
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

  const handleConfigCommand = async (kind: 'model' | 'effort', argText: string) => {
    const kindLabel =
      kind === 'model' ? t('terminalConfigKindModel') : t('terminalConfigKindEffort')
    const usage = kind === 'model' ? t('terminalConfigModelUsage') : t('terminalConfigEffortUsage')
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
    agentModeRef.current = true
    activeTask = task
    followUpReady = false
    pendingAlias = null
    addRendererCleanup(
      attachTerminalAgentStream(task, writeLocal, {
        onFinished: (finishedTask) => {
          if (isDisposed()) return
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
        if (parent) printFollowUpPrompt(parent)
        else if (pendingAlias) printAliasPrompt(pendingAlias, false)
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
    writeLocal(`\r\n\x1b[2m[${t('terminalAgentFollowUpExit')}]\x1b[0m\r\n`)
    // Ask the shell for a fresh prompt after the agent's screen output.
    writePty('\r')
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
    exitFollowUp,
    findPendingPermissionTask,
    runFusion,
    handleFusionCommand,
    handleSessionCommand,
    handleCompactCommand,
    handleConfigCommand,
    handleAttachCommand,
    printTerminalDocs,
    printPendingAttachments,
    writeThought: (task) => writeTerminalThought(task, writeLocal)
  })

  const router = createTerminalAtRouter({
    getEnabledAliases: () =>
      (useAppStore.getState().config?.agentExtensions ?? [])
        .filter((ext) => ext.enabled)
        .map((ext) => ext.alias),
    writePty,
    echoLocal: writeLocal,
    getCursorPosition: () => ({
      x: term.buffer.active.cursorX,
      y: term.buffer.active.cursorY
    }),
    isFollowUpReady: () => followUpReady,
    onFollowUp: agentCommands.handleFollowUpLine,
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
    isSlashCommand: agentCommands.isSlashCommand,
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

  const dispose = () => {
    fusionCleanup?.()
    fusionCleanup = null
  }

  return {
    router,
    addAttachmentPaths,
    mediaActions,
    pasteFromClipboard,
    isPasteBusy: () => pasteBusy,
    dispose
  }
}
