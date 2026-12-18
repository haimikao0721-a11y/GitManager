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
              )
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
    }
  }
}
