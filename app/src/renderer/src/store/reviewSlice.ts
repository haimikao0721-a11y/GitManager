import type { Language } from '@/types/api'
import {
  aggregateReviewFindings,
  buildReviewPrompt,
  collectReviewContext,
  parseReviewFindings,
  truncateReviewRaw,
  type ReviewAgentRun,
  type ReviewFindingDraft,
  type ReviewScope,
  type ReviewSession
} from '@/lib/agentReview'
import { isAbortError, runOneShotAcpTask } from '@/lib/agentGitHelpers'
import {
  aggregateRedTeamAttacks,
  buildBlueTeamPrompt,
  buildRedTeamPrompt,
  computeMergeGate,
  parseBlueTeamResponses,
  parseRedTeamAttacks,
  type RedAttackDraft,
  type RedTeamState
} from '@/lib/redTeam'
import { tStatic } from '@/lib/i18n'
import {
  MAX_REVIEW_SESSIONS,
  loadReviewSessions,
  persistReviewSessions
} from '@/store/reviewStorage'

export interface PendingReviewDiffJump {
  nonce: number
  repoPath: string
  file: string
  line: number | null
  mode: 'staged' | 'unstaged'
}

export interface StartReviewParams {
  repoPath: string
  branch?: string
  scope?: ReviewScope
  aliases?: string[]
  language?: Language
}

export interface StartRedTeamParams {
  repoPath: string
  branch?: string
  scope?: ReviewScope
  redAliases?: string[]
  blueAlias?: string
  language?: Language
}

export interface ReviewSlice {
  reviewSessions: ReviewSession[]
  activeReviewId: string
  reviewPanelOpen: boolean
  pendingReviewDiffJump: PendingReviewDiffJump | null
  setReviewPanelOpen: (open: boolean) => void
  openReviewPanel: (sessionId?: string) => void
  setActiveReviewSession: (sessionId: string) => void
  removeReviewSession: (id: string) => void
  clearReviewSessions: () => void
  requestReviewDiffJump: (jump: Omit<PendingReviewDiffJump, 'nonce'>) => void
  clearPendingReviewDiffJump: (nonce?: number) => void
  startReviewRun: (params: StartReviewParams) => Promise<ReviewSession>
  startRedTeamRun: (params: StartRedTeamParams) => Promise<ReviewSession>
  cancelReviewRun: (sessionId?: string) => void
}

export interface ReviewSliceDeps {
  set: (partial: any) => void
  get: () => any
}

const activeReviewControllers = new Map<string, AbortController>()
const MAX_REVIEW_AGENTS = 3
const REVIEW_TASK_TIMEOUT_MS = 180_000
let jumpNonce = 0

function reviewScopeKey(scope: ReviewScope): 'reviewScopeAll' | 'reviewScopeStaged' | 'reviewScopeUnstaged' {
  if (scope === 'staged') return 'reviewScopeStaged'
  if (scope === 'unstaged') return 'reviewScopeUnstaged'
  return 'reviewScopeAll'
}

export function createReviewSlice(deps: ReviewSliceDeps): ReviewSlice {
  const { set, get } = deps

  const updateSessions = (sessions: ReviewSession[], extra: Record<string, unknown> = {}) => {
    set({ reviewSessions: sessions, ...extra })
    persistReviewSessions(sessions)
  }

  return {
    reviewSessions: loadReviewSessions(),
    activeReviewId: '',
    reviewPanelOpen: false,
    pendingReviewDiffJump: null,

    setReviewPanelOpen: (open) => {
      set({ reviewPanelOpen: open })
    },

    openReviewPanel: (sessionId) => {
      const state = get()
      const sessions: ReviewSession[] = state.reviewSessions ?? []
      const target =
        sessionId && sessions.some((item) => item.id === sessionId)
          ? sessionId
          : sessions.some((item) => item.id === state.activeReviewId)
            ? state.activeReviewId
            : sessions[0]?.id ?? ''
      set({ reviewPanelOpen: true, activeReviewId: target })
    },

    setActiveReviewSession: (sessionId) => {
      set({ activeReviewId: sessionId })
    },

    removeReviewSession: (id) => {
      const state = get()
      const next: ReviewSession[] = (state.reviewSessions ?? []).filter(
        (item: ReviewSession) => item.id !== id
      )
      const activeReviewId =
        state.activeReviewId === id ? next[0]?.id ?? '' : state.activeReviewId
      updateSessions(next, { activeReviewId })
    },

    clearReviewSessions: () => {
      updateSessions([], { activeReviewId: '' })
    },

    requestReviewDiffJump: (jump) => {
      jumpNonce += 1
      set({ pendingReviewDiffJump: { ...jump, nonce: jumpNonce } })
    },

    clearPendingReviewDiffJump: (nonce) => {
      const current: PendingReviewDiffJump | null = get().pendingReviewDiffJump ?? null
      if (!current) return
      if (nonce !== undefined && current.nonce !== nonce) return
      set({ pendingReviewDiffJump: null })
    },

    cancelReviewRun: (sessionId) => {
      const state = get()
      const sessions: ReviewSession[] = state.reviewSessions ?? []
      const targetId =
        sessionId || sessions.find((session) => session.status === 'running')?.id || ''
      if (!targetId) return
      const controller = activeReviewControllers.get(targetId)
      if (controller) {
        controller.abort()
        return
      }
      // No live controller (for example after a reload): settle stale sessions.
      const next = sessions.map((session) =>
        session.id === targetId && session.status === 'running'
          ? {
              ...session,
              status: 'cancelled' as const,
              finishedAt: Date.now(),
              agents: session.agents.map((agent) =>
                agent.status === 'pending' || agent.status === 'running'
                  ? { ...agent, status: 'cancelled' as const }
                  : agent
              ),
              ...(session.redTeam
                ? {
                    redTeam: {
                      ...session.redTeam,
                      phase: 'done' as const,
                      blue: {
                        ...session.redTeam.blue,
                        status:
                          session.redTeam.blue.status === 'pending' ||
                          session.redTeam.blue.status === 'running'
                            ? ('cancelled' as const)
                            : session.redTeam.blue.status
                      }
                    }
                  }
                : {})
            }
          : session
      )
      updateSessions(next)
    },

    startReviewRun: async (params) => {
      const state = get()
      const config = state.config
      const allExtensions = (config?.agentExtensions ?? []) as Array<{
        id: string
        alias: string
        name: string
        enabled: boolean
        acpConfigured: boolean
        configValues?: Record<string, string>
      }>
      const enabled = allExtensions.filter((ext) => ext.enabled)
      const requested = (params.aliases ?? [])
        .map((alias) => alias.trim().replace(/^@/, ''))
        .filter(Boolean)
      let chosen: typeof enabled = []
      if (requested.length > 0) {
        const unique: string[] = []
        for (const alias of requested) {
          if (!unique.some((entry) => entry.toLowerCase() === alias.toLowerCase())) unique.push(alias)
        }
        for (const alias of unique) {
          const match = enabled.find((ext) => ext.alias.toLowerCase() === alias.toLowerCase())
          if (!match) {
            const known = allExtensions.some(
              (ext) => ext.alias.toLowerCase() === alias.toLowerCase()
            )
            throw new Error(
              tStatic(known ? 'reviewAgentDisabled' : 'reviewAgentUnknown', { alias })
            )
          }
          chosen.push(match)
        }
      } else {
        const configured = enabled.filter((ext) => ext.acpConfigured)
        chosen = (configured.length > 0 ? configured : enabled).slice(0, MAX_REVIEW_AGENTS)
      }
      if (chosen.length === 0) {
        throw new Error(tStatic('reviewNoAgentEnabled'))
      }
      if (
        ((get().reviewSessions ?? []) as ReviewSession[]).some(
          (session) => session.status === 'running'
        )
      ) {
        throw new Error(tStatic('reviewAlreadyRunning'))
      }
      const repoPath = params.repoPath.trim()
      if (!repoPath) throw new Error(tStatic('reviewNoRepo'))
      const repo = ((state.repos ?? []) as Array<{ path: string; name: string; branch: string }>).find(
        (item) => item.path === repoPath
      )
      const branch = params.branch ?? repo?.branch ?? ''
      const scope: ReviewScope = params.scope ?? 'all'
      const status = state.selectedRepoPath === repoPath ? state.status : null
      const context = await collectReviewContext(repoPath, status, scope)
      if (
        ((get().reviewSessions ?? []) as ReviewSession[]).some(
          (session) => session.status === 'running'
        )
      ) {
        throw new Error(tStatic('reviewAlreadyRunning'))
      }
      if (!context.diff.trim()) {
        const key =
          scope === 'staged'
            ? 'reviewNoStagedChanges'
            : scope === 'unstaged'
              ? 'reviewNoUnstagedChanges'
              : 'reviewNoChanges'
        throw new Error(tStatic(key))
      }

      const sessionId = `rev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      const createdAt = Date.now()
      const session: ReviewSession = {
        id: sessionId,
        kind: 'review',
        repoPath,
        repoName: repo?.name || repoPath.split(/[\\/]/).pop() || repoPath,
        branch,
        scope,
        createdAt,
        finishedAt: 0,
        status: 'running',
        agents: chosen.map((ext) => ({
          alias: ext.alias,
          name: ext.name,
          extensionId: ext.id,
          status: 'pending',
          findings: [],
          error: '',
          rawOutput: '',
          durationMs: 0
        })),
        findings: [],
        diffTruncated: context.truncated,
        changedFiles: context.files,
        diffChars: context.diff.length
      }
      const language: Language = params.language ?? config?.settings?.language ?? 'zh-CN'
      const prompt = buildReviewPrompt({
        repoPath,
        branch,
        scope,
        files: context.files,
        diff: context.diff,
        truncated: context.truncated,
        language
      })
      const controller = new AbortController()
      activeReviewControllers.set(sessionId, controller)

      const existing: ReviewSession[] = get().reviewSessions ?? []
      const initialSessions = [
        session,
        ...existing.filter((item) => item.id !== sessionId)
      ].slice(0, MAX_REVIEW_SESSIONS)
      set({
        reviewSessions: initialSessions,
        activeReviewId: sessionId,
        reviewPanelOpen: true
      })
      persistReviewSessions(initialSessions)

      const patchSession = (
        mutator: (current: ReviewSession) => ReviewSession,
        persist = true
      ) => {
        const next: ReviewSession[] = ((get().reviewSessions ?? []) as ReviewSession[]).map(
          (item) => (item.id === sessionId ? mutator(item) : item)
        )
        set({ reviewSessions: next })
        if (persist) persistReviewSessions(next)
      }
      const patchAgent = (
        alias: string,
        patch: Partial<ReviewAgentRun>,
        persist = false
      ) => {
        patchSession(
          (current) => ({
            ...current,
            agents: current.agents.map((agent) =>
              agent.alias === alias ? { ...agent, ...patch } : agent
            )
          }),
          persist
        )
      }

      const startedAt = Date.now()
      const perAgent = chosen.map(async (ext) => {
        patchAgent(ext.alias, { status: 'running' })
        try {
          const task = await runOneShotAcpTask({
            alias: ext.alias,
            prompt,
            repoPath,
            displayPrompt: tStatic('reviewTaskDisplayPrompt', {
              scope: tStatic(reviewScopeKey(scope))
            }),
            configValues: ext.configValues,
            timeoutMs: REVIEW_TASK_TIMEOUT_MS,
            signal: controller.signal,
            autoApprove: true,
            onTaskStarted: (taskId) => patchAgent(ext.alias, { taskId })
          })
          const durationMs = Date.now() - startedAt
          if (task.status === 'completed') {
            const parsed = parseReviewFindings(task.outputText || '')
            patchAgent(
              ext.alias,
              {
                status: 'completed',
                findings: parsed.findings,
                rawOutput: truncateReviewRaw(task.outputText || ''),
                error: parsed.parseError || '',
                durationMs,
                taskId: task.id
              },
              true
            )
            return { alias: ext.alias, findings: parsed.findings }
          }
          const statusValue = task.status === 'cancelled' ? 'cancelled' : 'failed'
          patchAgent(
            ext.alias,
            {
              status: statusValue,
              error:
                task.error ||
                (task.status === 'cancelled' ? tStatic('reviewRunCancelled') : task.status),
              rawOutput: truncateReviewRaw(task.outputText || ''),
              durationMs,
              taskId: task.id
            },
            true
          )
          return { alias: ext.alias, findings: [] as ReviewFindingDraft[] }
        } catch (error) {
          const durationMs = Date.now() - startedAt
          if (isAbortError(error) || controller.signal.aborted) {
            patchAgent(
              ext.alias,
              { status: 'cancelled', error: tStatic('reviewRunCancelled'), durationMs },
              true
            )
          } else {
            patchAgent(
              ext.alias,
              {
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
                durationMs
              },
              true
            )
          }
          return { alias: ext.alias, findings: [] as ReviewFindingDraft[] }
        }
      })

      const results = await Promise.all(perAgent)
      if (activeReviewControllers.get(sessionId) === controller) {
        activeReviewControllers.delete(sessionId)
      }
      const aggregated = aggregateReviewFindings(results)
      const currentSession = ((get().reviewSessions ?? []) as ReviewSession[]).find(
        (item) => item.id === sessionId
      )
      const agents = currentSession?.agents ?? []
      const allCancelled =
        controller.signal.aborted ||
        (agents.length > 0 && agents.every((agent) => agent.status === 'cancelled'))
      const anyCompleted = agents.some((agent) => agent.status === 'completed')
      const finalStatus: ReviewSession['status'] = allCancelled
        ? 'cancelled'
        : anyCompleted
          ? 'completed'
          : 'failed'
      const finishedAt = Date.now()
      patchSession(
        (item) => ({
          ...item,
          status: finalStatus,
          finishedAt,
          findings: aggregated,
          agents
        }),
        true
      )
      const finalSession = (
        ((get().reviewSessions ?? []) as ReviewSession[]).find(
          (item) => item.id === sessionId
        ) as ReviewSession
      ) ?? { ...session, status: finalStatus, finishedAt, findings: aggregated, agents }

      const notify = get().toast
      if (typeof notify === 'function') {
        if (finalStatus === 'completed') {
          const failedCount = agents.filter((agent) => agent.status === 'failed').length
          notify(
            'success',
            tStatic('reviewCompletedToast', {
              count: String(aggregated.length),
              repo: session.repoName
            }),
            failedCount > 0
              ? tStatic('reviewPartialFailedToast', { count: String(failedCount) })
              : undefined
          )
        } else if (finalStatus === 'cancelled') {
          notify('info', tStatic('reviewCancelledToast', { repo: session.repoName }))
        } else {
          notify(
            'error',
            tStatic('reviewFailedToast', { repo: session.repoName }),
            agents.find((agent) => agent.status === 'failed')?.error || undefined
          )
        }
      }
      return finalSession
    },

    startRedTeamRun: async (params) => {
      const state = get()
      const config = state.config
      const allExtensions = (config?.agentExtensions ?? []) as Array<{
        id: string
        alias: string
        name: string
        enabled: boolean
        acpConfigured: boolean
        configValues?: Record<string, string>
      }>
      const enabled = allExtensions.filter((ext) => ext.enabled)
      if (enabled.length === 0) throw new Error(tStatic('redTeamNoAgentEnabled'))
      const resolveAlias = (rawAlias: string) => {
        const alias = rawAlias.trim().replace(/^@/, '')
        const match = enabled.find((ext) => ext.alias.toLowerCase() === alias.toLowerCase())
        if (match) return match
        const known = allExtensions.some((ext) => ext.alias.toLowerCase() === alias.toLowerCase())
        throw new Error(tStatic(known ? 'reviewAgentDisabled' : 'reviewAgentUnknown', { alias }))
      }
      const acpEnabled = enabled.filter((ext) => ext.acpConfigured)
      const pool = acpEnabled.length > 0 ? acpEnabled : enabled
      const requestedReds = (params.redAliases ?? [])
        .map((alias) => alias.trim().replace(/^@/, ''))
        .filter(Boolean)
      let reds: typeof enabled = []
      for (const alias of requestedReds) {
        const match = resolveAlias(alias)
        if (!reds.some((red) => red.id === match.id)) reds.push(match)
      }
      if (reds.length > 3) reds = reds.slice(0, 3)
      if (reds.length === 0) reds = [pool[0]]
      let resolvedBlue: (typeof enabled)[number] | undefined
      if (params.blueAlias && params.blueAlias.trim()) {
        resolvedBlue = resolveAlias(params.blueAlias)
      } else {
        resolvedBlue =
          pool.find(
            (ext) => !reds.some((red) => red.alias.toLowerCase() === ext.alias.toLowerCase())
          ) ??
          enabled.find(
            (ext) => !reds.some((red) => red.alias.toLowerCase() === ext.alias.toLowerCase())
          ) ??
          reds[0]
      }
      if (!resolvedBlue) throw new Error(tStatic('redTeamNoAgentEnabled'))
      const blueAgent = resolvedBlue
      if (
        ((get().reviewSessions ?? []) as ReviewSession[]).some(
          (session) => session.status === 'running'
        )
      ) {
        throw new Error(tStatic('reviewAlreadyRunning'))
      }
      const repoPath = params.repoPath.trim()
      if (!repoPath) throw new Error(tStatic('reviewNoRepo'))
      const repo = ((state.repos ?? []) as Array<{ path: string; name: string; branch: string }>).find(
        (item) => item.path === repoPath
      )
      const branch = params.branch ?? repo?.branch ?? ''
      const scope: ReviewScope = params.scope ?? 'all'
      const status = state.selectedRepoPath === repoPath ? state.status : null
      const context = await collectReviewContext(repoPath, status, scope)
      const latestExisting = (get().reviewSessions ?? []) as ReviewSession[]
      if (latestExisting.some((session) => session.status === 'running')) {
        throw new Error(tStatic('reviewAlreadyRunning'))
      }
      if (!context.diff.trim()) {
        const key =
          scope === 'staged'
            ? 'reviewNoStagedChanges'
            : scope === 'unstaged'
              ? 'reviewNoUnstagedChanges'
              : 'reviewNoChanges'
        throw new Error(tStatic(key))
      }

      const language: Language = params.language ?? config?.settings?.language ?? 'zh-CN'
      const sessionId = `duel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      const createdAt = Date.now()
      const session: ReviewSession = {
        id: sessionId,
        kind: 'redteam',
        repoPath,
        repoName: repo?.name || repoPath.split(/[\\/]/).pop() || repoPath,
        branch,
        scope,
        createdAt,
        finishedAt: 0,
        status: 'running',
        agents: reds.map((ext) => ({
          alias: ext.alias,
          name: ext.name,
          extensionId: ext.id,
          status: 'pending',
          findings: [],
          error: '',
          rawOutput: '',
          durationMs: 0
        })),
        findings: [],
        diffTruncated: context.truncated,
        changedFiles: context.files,
        diffChars: context.diff.length,
        redTeam: {
          blue: {
            alias: blueAgent.alias,
            name: blueAgent.name,
            extensionId: blueAgent.id,
            status: 'pending',
            error: '',
            rawOutput: '',
            durationMs: 0
          },
          attacks: [],
          responses: {},
          gate: 'blocked',
          phase: 'red'
        }
      }
      const controller = new AbortController()
      activeReviewControllers.set(sessionId, controller)
      const initialSessions = [
        session,
        ...latestExisting.filter((item) => item.id !== sessionId)
      ].slice(0, MAX_REVIEW_SESSIONS)
      set({
        reviewSessions: initialSessions,
        activeReviewId: sessionId,
        reviewPanelOpen: true
      })
      persistReviewSessions(initialSessions)

      const patchSession = (
        mutator: (current: ReviewSession) => ReviewSession,
        persist = true
      ) => {
        const next: ReviewSession[] = ((get().reviewSessions ?? []) as ReviewSession[]).map(
          (item) => (item.id === sessionId ? mutator(item) : item)
        )
        set({ reviewSessions: next })
        if (persist) persistReviewSessions(next)
      }
      const patchAgent = (
        alias: string,
        patch: Partial<ReviewAgentRun>,
        persist = false
      ) => {
        patchSession(
          (current) => ({
            ...current,
            agents: current.agents.map((agent) =>
              agent.alias === alias ? { ...agent, ...patch } : agent
            )
          }),
          persist
        )
      }
      const patchRedTeam = (
        mutator: (current: RedTeamState) => RedTeamState,
        persist = false
      ) => {
        patchSession(
          (current) => ({
            ...current,
            redTeam: current.redTeam ? mutator(current.redTeam) : current.redTeam
          }),
          persist
        )
      }
      const readSession = (): ReviewSession =>
        (((get().reviewSessions ?? []) as ReviewSession[]).find(
          (item) => item.id === sessionId
        ) as ReviewSession | undefined) ?? session

      const finishCancelled = (): ReviewSession => {
        activeReviewControllers.delete(sessionId)
        const latest = readSession()
        const attacks = latest.redTeam?.attacks ?? []
        const responses = latest.redTeam?.responses ?? {}
        const gate = computeMergeGate(attacks, responses).gate
        const finishedAt = Date.now()
        patchSession(
          (current) => ({
            ...current,
            status: 'cancelled',
            finishedAt,
            redTeam: current.redTeam
              ? {
                  ...current.redTeam,
                  phase: 'done',
                  gate,
                  blue: {
                    ...current.redTeam.blue,
                    status:
                      current.redTeam.blue.status === 'pending' ||
                      current.redTeam.blue.status === 'running'
                        ? 'cancelled'
                        : current.redTeam.blue.status
                  }
                }
              : current.redTeam
          }),
          true
        )
        const notify = get().toast
        if (typeof notify === 'function') {
          notify('info', tStatic('reviewCancelledToast', { repo: session.repoName }))
        }
        return readSession()
      }

      const redPrompt = buildRedTeamPrompt({
        repoPath,
        branch,
        scope,
        files: context.files,
        diff: context.diff,
        truncated: context.truncated,
        language
      })
      const redStartedAt = Date.now()
      const redRuns = reds.map(async (ext) => {
        patchAgent(ext.alias, { status: 'running' })
        try {
          const task = await runOneShotAcpTask({
            alias: ext.alias,
            prompt: redPrompt,
            repoPath,
            displayPrompt: tStatic('redTeamRedDisplayPrompt'),
            configValues: ext.configValues,
            timeoutMs: REVIEW_TASK_TIMEOUT_MS,
            signal: controller.signal,
            autoApprove: true,
            onTaskStarted: (taskId) => patchAgent(ext.alias, { taskId })
          })
          const durationMs = Date.now() - redStartedAt
          if (task.status === 'completed') {
            const parsed = parseRedTeamAttacks(task.outputText || '')
            patchAgent(
              ext.alias,
              {
                status: 'completed',
                rawOutput: truncateReviewRaw(task.outputText || ''),
                error: parsed.parseError || '',
                durationMs,
                taskId: task.id
              },
              true
            )
            return { alias: ext.alias, attacks: parsed.attacks as RedAttackDraft[] }
          }
          const statusValue = task.status === 'cancelled' ? 'cancelled' : 'failed'
          patchAgent(
            ext.alias,
            {
              status: statusValue,
              error:
                task.error ||
                (task.status === 'cancelled' ? tStatic('reviewRunCancelled') : task.status),
              rawOutput: truncateReviewRaw(task.outputText || ''),
              durationMs,
              taskId: task.id
            },
            true
          )
          return { alias: ext.alias, attacks: [] as RedAttackDraft[] }
        } catch (error) {
          const durationMs = Date.now() - redStartedAt
          if (isAbortError(error) || controller.signal.aborted) {
            patchAgent(
              ext.alias,
              { status: 'cancelled', error: tStatic('reviewRunCancelled'), durationMs },
              true
            )
          } else {
            patchAgent(
              ext.alias,
              {
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
                durationMs
              },
              true
            )
          }
          return { alias: ext.alias, attacks: [] as RedAttackDraft[] }
        }
      })

      const redResults = await Promise.all(redRuns)
      if (controller.signal.aborted) return finishCancelled()

      const redAgents = readSession().agents
      if (!redAgents.some((agent) => agent.status === 'completed')) {
        const finishedAt = Date.now()
        patchSession(
          (current) => ({
            ...current,
            status: 'failed',
            finishedAt,
            redTeam: current.redTeam
              ? {
                  ...current.redTeam,
                  phase: 'done',
                  blue: { ...current.redTeam.blue, status: 'skipped' }
                }
              : current.redTeam
          }),
          true
        )
        const notify = get().toast
        if (typeof notify === 'function') {
          notify(
            'error',
            tStatic('reviewFailedToast', { repo: session.repoName }),
            redAgents.find((agent) => agent.status === 'failed')?.error || undefined
          )
        }
        activeReviewControllers.delete(sessionId)
        return readSession()
      }

      const attacks = aggregateRedTeamAttacks(redResults)
      if (attacks.length === 0) {
        const gate = computeMergeGate(attacks, {}).gate
        const finishedAt = Date.now()
        patchSession(
          (current) => ({
            ...current,
            status: 'completed',
            finishedAt,
            redTeam: current.redTeam
              ? {
                  ...current.redTeam,
                  attacks: [],
                  responses: {},
                  gate,
                  phase: 'done',
                  blue: { ...current.redTeam.blue, status: 'skipped' }
                }
              : current.redTeam
          }),
          true
        )
        const notify = get().toast
        if (typeof notify === 'function') {
          notify(
            'success',
            tStatic('redTeamGatePassedToast', { repo: session.repoName }),
            tStatic('redTeamNoAttacksDesc')
          )
        }
        activeReviewControllers.delete(sessionId)
        return readSession()
      }

      patchRedTeam(
        (current) => ({
          ...current,
          attacks,
          phase: 'blue',
          blue: { ...current.blue, status: 'running' }
        }),
        true
      )

      const bluePrompt = buildBlueTeamPrompt({
        repoPath,
        branch,
        scope,
        files: context.files,
        diff: context.diff,
        truncated: context.truncated,
        language,
        attacks
      })
      const blueStartedAt = Date.now()
      try {
        const task = await runOneShotAcpTask({
          alias: blueAgent.alias,
          prompt: bluePrompt,
          repoPath,
          displayPrompt: tStatic('redTeamBlueDisplayPrompt'),
          configValues: blueAgent.configValues,
          timeoutMs: REVIEW_TASK_TIMEOUT_MS,
          signal: controller.signal,
          autoApprove: true,
          onTaskStarted: (taskId) =>
            patchRedTeam((current) => ({ ...current, blue: { ...current.blue, taskId } }))
        })
        const durationMs = Date.now() - blueStartedAt
        if (task.status === 'completed') {
          const parsed = parseBlueTeamResponses(task.outputText || '', attacks)
          patchRedTeam(
            (current) => ({
              ...current,
              phase: 'done',
              responses: parsed.responses,
              blue: {
                ...current.blue,
                status: 'completed',
                rawOutput: truncateReviewRaw(task.outputText || ''),
                error: parsed.parseError || '',
                durationMs,
                taskId: task.id
              }
            }),
            true
          )
        } else {
          patchRedTeam(
            (current) => ({
              ...current,
              phase: 'done',
              blue: {
                ...current.blue,
                status: task.status === 'cancelled' ? 'cancelled' : 'failed',
                error:
                  task.error ||
                  (task.status === 'cancelled' ? tStatic('reviewRunCancelled') : task.status),
                rawOutput: truncateReviewRaw(task.outputText || ''),
                durationMs,
                taskId: task.id
              }
            }),
            true
          )
        }
      } catch (error) {
        const durationMs = Date.now() - blueStartedAt
        const aborted = isAbortError(error) || controller.signal.aborted
        patchRedTeam(
          (current) => ({
            ...current,
            phase: 'done',
            blue: {
              ...current.blue,
              status: aborted ? 'cancelled' : 'failed',
              error: aborted
                ? tStatic('reviewRunCancelled')
                : error instanceof Error
                  ? error.message
                  : String(error),
              durationMs
            }
          }),
          true
        )
      }

      if (activeReviewControllers.get(sessionId) === controller) {
        activeReviewControllers.delete(sessionId)
      }
      if (controller.signal.aborted) return finishCancelled()

      const latest = readSession()
      const latestRedTeam = latest.redTeam as RedTeamState
      const gateSummary = computeMergeGate(attacks, latestRedTeam.responses)
      const finishedAt = Date.now()
      patchSession(
        (current) => ({
          ...current,
          status: 'completed',
          finishedAt,
          redTeam: { ...latestRedTeam, attacks, gate: gateSummary.gate, phase: 'done' }
        }),
        true
      )
      const finalSession = readSession()
      const notify = get().toast
      if (typeof notify === 'function') {
        if (gateSummary.gate === 'passed') {
          notify(
            'success',
            tStatic('redTeamGatePassedToast', { repo: session.repoName }),
            tStatic('redTeamGatePassedDesc', { dismissed: String(gateSummary.dismissedTotal) })
          )
        } else if (gateSummary.gate === 'conditional') {
          notify(
            'info',
            tStatic('redTeamGateConditionalToast', { repo: session.repoName }),
            tStatic('redTeamGateConditionalDesc', {
              count: String(gateSummary.unresolvedTotal)
            })
          )
        } else {
          notify(
            'error',
            tStatic('redTeamGateBlockedToast', { repo: session.repoName }),
            tStatic('redTeamGateBlockedDesc', { count: String(gateSummary.unresolvedTotal) })
          )
        }
      }
      return finalSession
    }
  }
}
