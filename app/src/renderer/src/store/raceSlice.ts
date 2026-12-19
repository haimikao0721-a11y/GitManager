import type { DiffResult, Language, RepoStatus } from '@/types/api'
import { isAbortError, runOneShotAcpTask } from '@/lib/agentGitHelpers'
import { tStatic } from '@/lib/i18n'
import {
  MAX_RACE_PATCH_CHARS,
  MAX_RACE_PREVIEW_CHARS,
  MAX_RACE_SESSIONS,
  MAX_RACE_SUMMARY_CHARS,
  buildRacePrompt,
  parseDiffStat,
  sanitizeRaceAlias,
  truncateRaceText,
  type RaceChangedFile,
  type RaceRacerRun,
  type RaceSession
} from '@/lib/race'
import { loadRaceSessions, persistRaceSessions } from '@/store/raceStorage'

export interface StartRaceParams {
  repoPath: string
  branch?: string
  task: string
  aliases?: string[]
  language?: Language
}

export interface RaceSlice {
  raceSessions: RaceSession[]
  activeRaceId: string
  racePanelOpen: boolean
  setRacePanelOpen: (open: boolean) => void
  openRacePanel: (sessionId?: string) => void
  setActiveRaceSession: (sessionId: string) => void
  removeRaceSession: (id: string) => void
  startRaceRun: (params: StartRaceParams) => Promise<RaceSession>
  cancelRaceRun: (sessionId?: string) => void
  chooseRaceWinner: (sessionId: string, racerId: string) => void
  applyRaceWinner: (sessionId: string) => Promise<boolean>
  cleanupRaceRacer: (sessionId: string, racerId: string) => Promise<boolean>
}

export interface RaceSliceDeps {
  set: (partial: any) => void
  get: () => any
}

const activeRaceControllers = new Map<string, AbortController>()
const MAX_RACERS = 3
const RACE_TASK_TIMEOUT_MS = 300_000

export function createRaceSlice(deps: RaceSliceDeps): RaceSlice {
  const { set, get } = deps

  const patchSessionById = (
    sessionId: string,
    mutator: (current: RaceSession) => RaceSession,
    persist = true
  ): RaceSession | undefined => {
    const currentSessions = (get().raceSessions ?? []) as RaceSession[]
    const next = currentSessions.map((session) =>
      session.id === sessionId ? mutator(session) : session
    )
    set({ raceSessions: next })
    if (persist) persistRaceSessions(next)
    return next.find((session) => session.id === sessionId)
  }

  const readSessionById = (sessionId: string): RaceSession | undefined =>
    ((get().raceSessions ?? []) as RaceSession[]).find((session) => session.id === sessionId)

  return {
    raceSessions: loadRaceSessions(),
    activeRaceId: '',
    racePanelOpen: false,

    setRacePanelOpen: (open) => {
      set({ racePanelOpen: open })
    },

    openRacePanel: (sessionId) => {
      const state = get()
      const sessions: RaceSession[] = state.raceSessions ?? []
      const target =
        sessionId && sessions.some((item) => item.id === sessionId)
          ? sessionId
          : sessions.some((item) => item.id === state.activeRaceId)
            ? state.activeRaceId
            : sessions[0]?.id ?? ''
      set({ racePanelOpen: true, activeRaceId: target })
    },

    setActiveRaceSession: (sessionId) => {
      set({ activeRaceId: sessionId })
    },

    removeRaceSession: (id) => {
      const state = get()
      const next: RaceSession[] = (state.raceSessions ?? []).filter(
        (session: RaceSession) => session.id !== id
      )
      const activeRaceId =
        state.activeRaceId === id ? next[0]?.id ?? '' : state.activeRaceId
      set({ raceSessions: next, activeRaceId })
      persistRaceSessions(next)
    },

    cancelRaceRun: (sessionId) => {
      const state = get()
      const sessions: RaceSession[] = state.raceSessions ?? []
      const targetId =
        sessionId || sessions.find((session) => session.status === 'running')?.id || ''
      if (!targetId) return
      const controller = activeRaceControllers.get(targetId)
      if (controller) {
        controller.abort()
        return
      }
      patchSessionById(targetId, (session) =>
        session.status !== 'running'
          ? session
          : {
              ...session,
              status: 'cancelled',
              finishedAt: Date.now(),
              racers: session.racers.map((racer) =>
                racer.status === 'pending' || racer.status === 'running'
                  ? { ...racer, status: 'cancelled' }
                  : racer
              )
            }
      )
    },

    startRaceRun: async (params) => {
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
            const known = allExtensions.some((ext) => ext.alias.toLowerCase() === alias.toLowerCase())
            throw new Error(tStatic(known ? 'raceAgentDisabled' : 'raceAgentUnknown', { alias }))
          }
          chosen.push(match)
        }
        chosen = chosen.slice(0, MAX_RACERS)
      } else {
        const configured = enabled.filter((ext) => ext.acpConfigured)
        chosen = (configured.length > 0 ? configured : enabled).slice(0, 2)
      }
      if (chosen.length === 0) throw new Error(tStatic('raceNoAgentEnabled'))
      if (
        ((get().raceSessions ?? []) as RaceSession[]).some(
          (session) => session.status === 'running'
        )
      ) {
        throw new Error(tStatic('raceAlreadyRunning'))
      }
      const task = params.task.trim()
      if (!task) throw new Error(tStatic('raceTaskRequired'))
      const repoPath = params.repoPath.trim()
      if (!repoPath) throw new Error(tStatic('raceNoRepo'))
      const repo = ((state.repos ?? []) as Array<{ path: string; name: string; branch: string }>).find(
        (item) => item.path === repoPath
      )
      let baseStatus: RepoStatus
      try {
        baseStatus = await window.api.invoke<RepoStatus>('repo.status', { path: repoPath })
      } catch (error) {
        throw new Error(
          tStatic('raceBaseStatusFailed', {
            error: error instanceof Error ? error.message : String(error)
          }),
          { cause: error }
        )
      }
      if (
        ((get().raceSessions ?? []) as RaceSession[]).some(
          (session) => session.status === 'running'
        )
      ) {
        throw new Error(tStatic('raceAlreadyRunning'))
      }
      const baseBranch = (baseStatus?.branch || params.branch || repo?.branch || '').trim()
      const baseHead = (baseStatus?.headOid || '').trim()
      const language: Language = params.language ?? config?.settings?.language ?? 'zh-CN'
      const sessionId = `race-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      const stamp = Date.now().toString(36)
      const racers: RaceRacerRun[] = chosen.map((ext, index) => ({
        id: `r${index + 1}-${ext.alias.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'agent'}`,
        alias: ext.alias,
        name: ext.name,
        extensionId: ext.id,
        status: 'pending',
        branch: `race/${stamp}-${sanitizeRaceAlias(ext.alias)}-${Math.random()
          .toString(36)
          .slice(2, 5)}`,
        worktreePath: '',
        worktreeRemoved: false,
        error: '',
        summary: '',
        durationMs: 0,
        filesChanged: 0,
        additions: 0,
        deletions: 0,
        changedFiles: [],
        diff: '',
        diffTruncated: false,
        patch: '',
        patchTruncated: false
      }))
      const session: RaceSession = {
        id: sessionId,
        repoPath,
        repoName: repo?.name || repoPath.split(/[\\/]/).pop() || repoPath,
        baseBranch,
        baseHead,
        task,
        createdAt: Date.now(),
        finishedAt: 0,
        status: 'running',
        racers,
        winnerId: '',
        winnerAlias: '',
        winnerChosenAt: 0,
        appliedRacerId: '',
        appliedAt: 0,
        applyError: ''
      }
      const controller = new AbortController()
      activeRaceControllers.set(sessionId, controller)
      const existing = (get().raceSessions ?? []) as RaceSession[]
      const initialSessions = [session, ...existing.filter((item) => item.id !== sessionId)].slice(
        0,
        MAX_RACE_SESSIONS
      )
      set({
        raceSessions: initialSessions,
        activeRaceId: sessionId,
        racePanelOpen: true
      })
      persistRaceSessions(initialSessions)

      const patchSession = (
        mutator: (current: RaceSession) => RaceSession,
        persist = true
      ): RaceSession | undefined => patchSessionById(sessionId, mutator, persist)
      const patchRacer = (
        racerId: string,
        patch: Partial<RaceRacerRun>,
        persist = false
      ) => {
        patchSession(
          (current) => ({
            ...current,
            racers: current.racers.map((racer) =>
              racer.id === racerId ? { ...racer, ...patch } : racer
            )
          }),
          persist
        )
      }
      const readSession = (): RaceSession => readSessionById(sessionId) ?? session
      const finishCancelledRace = (): RaceSession => {
        activeRaceControllers.delete(sessionId)
        patchSession(
          (current) => ({
            ...current,
            status: 'cancelled',
            finishedAt: Date.now(),
            racers: current.racers.map((racer) =>
              racer.status === 'pending' || racer.status === 'running'
                ? { ...racer, status: 'cancelled', error: racer.error || tStatic('reviewRunCancelled') }
                : racer
            )
          }),
          true
        )
        const notify = get().toast
        if (typeof notify === 'function') {
          notify('info', tStatic('raceCancelledToast', { repo: session.repoName }))
        }
        return readSession()
      }

      // ---- Prepare isolated worktrees sequentially (avoids git metadata races) ----
      for (const racer of racers) {
        if (controller.signal.aborted) break
        patchRacer(racer.id, { status: 'running' })
        try {
          const res = await window.api.invoke<{ ok?: boolean; path?: string; branch?: string }>(
            'repo.worktreeAdd',
            {
              path: repoPath,
              branch: racer.branch,
              baseRef: '',
              createBranch: true,
              openAfter: false
            }
          )
          if (!res?.path) throw new Error('worktreeAdd returned no path')
          patchRacer(racer.id, { worktreePath: res.path, branch: res.branch || racer.branch }, true)
        } catch (error) {
          patchRacer(
            racer.id,
            {
              status: 'failed',
              error: tStatic('raceWorktreeFailed', {
                error: error instanceof Error ? error.message : String(error)
              })
            },
            true
          )
        }
      }
      if (controller.signal.aborted) return finishCancelledRace()

      const prepared = readSession().racers.filter((racer) => Boolean(racer.worktreePath))
      if (prepared.length === 0) {
        activeRaceControllers.delete(sessionId)
        patchSession(
          (current) => ({
            ...current,
            status: 'failed',
            finishedAt: Date.now(),
            racers: current.racers.map((racer) =>
              racer.status === 'failed' ? racer : { ...racer, status: 'failed' }
            )
          }),
          true
        )
        const notify = get().toast
        if (typeof notify === 'function') {
          notify(
            'error',
            tStatic('raceFailedToast', { repo: session.repoName }),
            readSession().racers.find((racer) => racer.error)?.error || undefined
          )
        }
        return readSession()
      }

      // ---- Run racers in parallel, each inside its own worktree ----
      const racePrompt = buildRacePrompt({ task, baseBranch, baseHead, language })
      const startedAt = Date.now()
      const runs = prepared.map(async (snapshot) => {
        const racerId = snapshot.id
        patchRacer(racerId, { status: 'running' }, true)
        const ext = chosen.find(
          (item) => item.alias.toLowerCase() === snapshot.alias.toLowerCase()
        )
        try {
          const taskResult = await runOneShotAcpTask({
            alias: snapshot.alias,
            prompt: racePrompt,
            repoPath: snapshot.worktreePath,
            displayPrompt: tStatic('raceRacerDisplayPrompt'),
            configValues: ext?.configValues,
            timeoutMs: RACE_TASK_TIMEOUT_MS,
            signal: controller.signal,
            autoApprove: true,
            autonomy: 'auto',
            onTaskStarted: (taskId) => patchRacer(racerId, { taskId })
          })
          const durationMs = Date.now() - startedAt
          if (taskResult.status === 'completed') {
            let capture: {
              changedFiles: RaceChangedFile[]
              fileCount: number
              additions: number
              deletions: number
              diff: string
              diffTruncated: boolean
              patch: string
              patchTruncated: boolean
            } = {
              changedFiles: [],
              fileCount: 0,
              additions: 0,
              deletions: 0,
              diff: '',
              diffTruncated: false,
              patch: '',
              patchTruncated: false
            }
            try {
              // Isolated worktree: stage everything so new/untracked files appear in the diff.
              await window.api
                .invoke('repo.stage', { path: snapshot.worktreePath, paths: [] })
                .catch(() => undefined)
              const staged = await window.api
                .invoke<DiffResult>('repo.diff', {
                  path: snapshot.worktreePath,
                  staged: true,
                  file: ''
                })
                .catch(() => ({ diff: '' }))
              let rawDiff = (staged?.diff ?? '').replace(/\r\n/g, '\n').trim()
              if (!rawDiff) {
                const unstaged = await window.api
                  .invoke<DiffResult>('repo.diff', {
                    path: snapshot.worktreePath,
                    staged: false,
                    file: ''
                  })
                  .catch(() => ({ diff: '' }))
                rawDiff = (unstaged?.diff ?? '').replace(/\r\n/g, '\n').trim()
              }
              const stat = parseDiffStat(rawDiff)
              const preview = truncateRaceText(rawDiff, MAX_RACE_PREVIEW_CHARS)
              const patchTruncated = rawDiff.length > MAX_RACE_PATCH_CHARS
              capture = {
                changedFiles: stat.changedFiles,
                fileCount: stat.fileCount,
                additions: stat.additions,
                deletions: stat.deletions,
                diff: preview.text,
                diffTruncated: preview.truncated,
                patch: patchTruncated ? '' : rawDiff,
                patchTruncated
              }
            } catch (error) {
              patchRacer(racerId, {
                error: tStatic('raceCaptureFailed', {
                  error: error instanceof Error ? error.message : String(error)
                })
              })
            }
            patchRacer(
              racerId,
              {
                status: 'completed',
                summary: truncateRaceText(taskResult.outputText || '', MAX_RACE_SUMMARY_CHARS).text,
                durationMs,
                taskId: taskResult.id,
                filesChanged: capture.fileCount,
                additions: capture.additions,
                deletions: capture.deletions,
                changedFiles: capture.changedFiles,
                diff: capture.diff,
                diffTruncated: capture.diffTruncated,
                patch: capture.patch,
                patchTruncated: capture.patchTruncated
              },
              true
            )
            return
          }
          patchRacer(
            racerId,
            {
              status: taskResult.status === 'cancelled' ? 'cancelled' : 'failed',
              error:
                taskResult.error ||
                (taskResult.status === 'cancelled'
                  ? tStatic('reviewRunCancelled')
                  : taskResult.status),
              summary: truncateRaceText(taskResult.outputText || '', MAX_RACE_SUMMARY_CHARS).text,
              durationMs,
              taskId: taskResult.id
            },
            true
          )
        } catch (error) {
          const durationMs = Date.now() - startedAt
          if (isAbortError(error) || controller.signal.aborted) {
            patchRacer(
              racerId,
              { status: 'cancelled', error: tStatic('reviewRunCancelled'), durationMs },
              true
            )
          } else {
            patchRacer(
              racerId,
              {
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
                durationMs
              },
              true
            )
          }
        }
      })
      await Promise.all(runs)

      if (controller.signal.aborted) return finishCancelledRace()
      if (activeRaceControllers.get(sessionId) === controller) {
        activeRaceControllers.delete(sessionId)
      }
      const latest = readSession()
      const completedCount = latest.racers.filter((racer) => racer.status === 'completed').length
      const failedCount = latest.racers.filter((racer) => racer.status === 'failed').length
      const finalStatus: RaceSession['status'] = completedCount > 0 ? 'completed' : 'failed'
      patchSession(
        (current) => ({ ...current, status: finalStatus, finishedAt: Date.now() }),
        true
      )
      const finalSession = readSession()
      const notify = get().toast
      if (typeof notify === 'function') {
        if (finalStatus === 'completed') {
          notify(
            'success',
            tStatic('raceCompletedToast', {
              repo: session.repoName,
              count: String(completedCount)
            }),
            failedCount > 0
              ? tStatic('racePartialFailedToast', { count: String(failedCount) })
              : undefined
          )
        } else {
          notify(
            'error',
            tStatic('raceFailedToast', { repo: session.repoName }),
            latest.racers.find((racer) => racer.status === 'failed')?.error || undefined
          )
        }
      }
      return finalSession
    },

    chooseRaceWinner: (sessionId, racerId) => {
      const session = readSessionById(sessionId)
      if (!session) throw new Error(tStatic('raceSessionMissing'))
      if (session.appliedAt > 0) throw new Error(tStatic('raceAlreadyApplied'))
      const racer = session.racers.find((item) => item.id === racerId)
      if (!racer || racer.status !== 'completed') throw new Error(tStatic('raceWinnerInvalid'))
      patchSessionById(sessionId, (current) => ({
        ...current,
        winnerId: racer.id,
        winnerAlias: racer.alias,
        winnerChosenAt: Date.now()
      }))
      const notify = get().toast
      if (typeof notify === 'function') {
        notify('success', tStatic('raceWinnerChosenToast', { alias: racer.alias }))
      }
    },

    applyRaceWinner: async (sessionId) => {
      const session = readSessionById(sessionId)
      if (!session) throw new Error(tStatic('raceSessionMissing'))
      if (session.appliedAt > 0) throw new Error(tStatic('raceAlreadyApplied'))
      const racer = session.racers.find((item) => item.id === session.winnerId)
      if (!racer) throw new Error(tStatic('raceWinnerRequired'))
      const patch = racer.patch || (racer.diffTruncated ? '' : racer.diff)
      if (!patch.trim()) {
        throw new Error(tStatic(racer.patchTruncated ? 'racePatchTooLarge' : 'raceNoChangesToApply'))
      }
      try {
        await window.api.invoke('repo.patch', {
          path: session.repoPath,
          patch,
          cached: false,
          reverse: false
        })
        patchSessionById(sessionId, (current) => ({
          ...current,
          appliedRacerId: racer.id,
          appliedAt: Date.now(),
          applyError: ''
        }))
        if (get().selectedRepoPath === session.repoPath) {
          try {
            await get().refreshRepo({ history: false })
          } catch {
            // Refresh failure does not undo a successful apply.
          }
        }
        const notify = get().toast
        if (typeof notify === 'function') {
          notify('success', tStatic('raceAppliedToast', { alias: racer.alias }))
        }
        return true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        patchSessionById(sessionId, (current) => ({ ...current, applyError: message }))
        throw new Error(message, { cause: error })
      }
    },

    cleanupRaceRacer: async (sessionId, racerId) => {
      const session = readSessionById(sessionId)
      if (!session) return false
      const racer = session.racers.find((item) => item.id === racerId)
      if (!racer) return false
      if (racer.worktreeRemoved || !racer.worktreePath) return true
      try {
        await window.api.invoke('repo.worktreeRemove', {
          path: session.repoPath,
          targetPath: racer.worktreePath,
          force: true,
          deleteBranch: Boolean(racer.branch),
          branchName: racer.branch
        })
        patchSessionById(sessionId, (current) => ({
          ...current,
          racers: current.racers.map((item) =>
            item.id === racerId ? { ...item, worktreeRemoved: true } : item
          )
        }))
        if (get().selectedRepoPath === session.repoPath) {
          try {
            await get().refreshRepo({ history: false })
          } catch {
            // Ignore refresh errors after cleanup.
          }
        }
        const notify = get().toast
        if (typeof notify === 'function') {
          notify('success', tStatic('raceCleanedToast', { alias: racer.alias }))
        }
        return true
      } catch (error) {
        const notify = get().toast
        if (typeof notify === 'function') {
          notify(
            'error',
            tStatic('raceCleanFailed'),
            error instanceof Error ? error.message : String(error)
          )
        }
        return false
      }
    }
  }
}
