import type {
  AppConfig,
  Branch,
  HistoryResult,
  RepoInfo,
  RepoLockStatus,
  RepoStatus,
  StashesResult,
  WorktreeInfo
} from '@/types/api'
import type { AppState } from '@/store/app'
import type { RpcMethod } from '@/types/rpc-methods.generated'
import { tStatic } from '@/lib/i18n'
import { isTabsClosedPreference, persistOpenRepos, persistRepos } from '@/store/repoStorage'
import { mergeRefreshHistory, mergeRefreshScope } from '@/store/repoTypes'
import type {
  RepoRefreshHistory,
  RepoRefreshOptions,
  RepoRefreshScope,
  RepoWorkspaceSnapshot,
  SplitChunkDraft
} from '@/store/repoTypes'

type SetFn = (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void
type GetFn = () => AppState

export interface RepoSliceDeps {
  set: SetFn
  get: GetFn
  setLoading: (key: 'mutation' | 'repo' | 'history' | 'scan', value: boolean) => void
  fail: (error: unknown, title?: string) => void
  persistOpenRepos: typeof persistOpenRepos
  isTabsClosedPreference: typeof isTabsClosedPreference
  persistRepos: typeof persistRepos
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function createRepoSlice(deps: RepoSliceDeps) {
  const { set, get, setLoading, fail, persistOpenRepos, isTabsClosedPreference, persistRepos } =
    deps
  const call = <T = any>(method: RpcMethod, params: Record<string, unknown> = {}): Promise<T> =>
    window.api.invoke<T>(method, params)

  const replaceRepo = (repo: RepoInfo): void => {
    set((state) => ({
      repos: state.repos.map((item) => (item.path === repo.path ? repo : item))
    }))
  }

  const requireRepo = (): string | null => {
    const path = get().selectedRepoPath
    if (!path) {
      get().toast('info', tStatic('selectRepoFirst'))
      return null
    }
    return path
  }

  const refreshSelectedInfo = async (): Promise<void> => {
    const path = get().selectedRepoPath
    if (!path) return
    try {
      const info = await call<RepoInfo>('repo.info', { path, includeStatus: true })
      replaceRepo(info)
    } catch {
      // A missing repo should not break the rest of the UI.
    }
  }

  const runRepoMutation = async (
    method: RpcMethod,
    params: Record<string, unknown>,
    successTitle: string,
    options: { history?: boolean; refreshInfo?: boolean; scope?: RepoRefreshScope } = {}
  ): Promise<boolean> => {
    const path = requireRepo()
    if (!path) return false
    if (get().loading.mutation) {
      get().toast('info', tStatic('gitOpBusy'))
      return false
    }
    setLoading('mutation', true)
    try {
      await call(method, { path, ...params })
      if (get().selectedRepoPath !== path) return false
      get().toast('success', successTitle)
      await get().refreshRepo({ history: options.history, scope: options.scope })
      if (options.refreshInfo !== false) await refreshSelectedInfo()
      return true
    } catch (error) {
      const message = errorMessage(error)
      if (message.toLowerCase().includes('index.lock')) {
        try {
          const lock = await call<RepoLockStatus>('repo.lockStatus', { path })
          if (lock.exists || !lock.writable) {
            set({
              lockIssue: lock,
              pendingMutation: { method, params, successTitle, options, path }
            })
          }
        } catch {
          // Keep the original Git error if lock diagnostics fail.
        }
      }
      fail(error, tStatic('opFailedSuffix', { title: successTitle }))
      return false
    } finally {
      setLoading('mutation', false)
    }
  }

  const runConflictAwareOp = async (
    method: RpcMethod,
    params: Record<string, unknown>,
    successTitle: string,
    conflictTitle: string
  ): Promise<'ok' | 'conflicted' | 'failed'> => {
    const path = requireRepo()
    if (!path) return 'failed'
    if (get().loading.mutation) {
      get().toast('info', tStatic('gitOpBusy'))
      return 'failed'
    }
    setLoading('mutation', true)
    try {
      const res = await call<{ ok?: boolean; conflicted?: boolean }>(method, { path, ...params })
      if (get().selectedRepoPath !== path) return 'failed'
      await get().refreshRepo({ history: true })
      await refreshSelectedInfo()
      if (res.conflicted) {
        get().toast('info', conflictTitle, tStatic('conflictCompareOpenedDesc'))
        return 'conflicted'
      }
      get().toast('success', successTitle)
      return 'ok'
    } catch (error) {
      fail(error, tStatic('opFailedSuffix', { title: successTitle }))
      return 'failed'
    } finally {
      setLoading('mutation', false)
    }
  }

  const snapshotCurrentRepo = (): Record<string, RepoWorkspaceSnapshot> => {
    const state = get()
    if (!state.selectedRepoPath) return state.repoSnapshots
    return {
      ...state.repoSnapshots,
      [state.selectedRepoPath]: {
        historyFilter: state.historyFilter,
        inspectorFocus: state.inspectorFocus,
        inspectorTab: state.inspectorTab,
        selectedCommitHash: state.selectedCommitHash,
        selectedCommitFile: state.selectedCommitFile,
        selectedWorkFile: state.selectedWorkFile,
        status: state.status,
        branches: state.branches,
        history: state.history,
        stashes: state.stashes,
        worktrees: state.worktrees
      }
    }
  }

  return {
    scanRepos: async (roots?: string[], options?: { silent?: boolean }) => {
      const silent = Boolean(options?.silent)
      if (!silent) setLoading('scan', true)
      try {
        const result = await call<{ repos: RepoInfo[]; count: number; roots: string[] }>(
          'repos.scan',
          roots ? { roots } : {}
        )
        persistRepos(result.repos)
        set((state) => {
          const keepClosed = isTabsClosedPreference() && state.openRepoPaths.length === 0
          const validPaths = new Set(result.repos.map((repo) => repo.path))
          const current = state.selectedRepoPath
          const nextSelected = keepClosed
            ? ''
            : validPaths.has(current)
              ? current
              : (result.repos[0]?.path ?? '')
          let nextTabs = state.openRepoPaths.filter((item) => validPaths.has(item))
          if (nextSelected && !nextTabs.includes(nextSelected)) {
            nextTabs = [...nextTabs, nextSelected]
          }
          persistOpenRepos(nextTabs, nextSelected, keepClosed)
          return {
            repos: result.repos,
            openRepoPaths: nextTabs,
            selectedRepoPath: nextSelected,
            ...(keepClosed ? { activePage: 'repos' as const } : {})
          }
        })
        if (!silent) {
          get().toast('success', tStatic('scanDone', { count: result.count }))
        }
      } catch (error) {
        if (!silent) fail(error, tStatic('scanFailed'))
      } finally {
        if (!silent) setLoading('scan', false)
      }
    },

    selectRepo: async (path: string) => {
      const state = get()
      const nextTabs = state.openRepoPaths.includes(path)
        ? state.openRepoPaths
        : [...state.openRepoPaths, path]

      if (state.selectedRepoPath === path && state.status) {
        if (nextTabs !== state.openRepoPaths) {
          persistOpenRepos(nextTabs, path)
          set({ openRepoPaths: nextTabs })
        }
        return
      }

      const snapshots = snapshotCurrentRepo()
      const cached = snapshots[path]
      persistOpenRepos(nextTabs, path)

      if (cached) {
        set({
          repoSnapshots: snapshots,
          openRepoPaths: nextTabs,
          selectedRepoPath: path,
          historyFilter: cached.historyFilter,
          inspectorFocus: cached.inspectorFocus,
          inspectorTab: cached.inspectorTab,
          selectedCommitHash: cached.selectedCommitHash,
          selectedCommitFile: cached.selectedCommitFile,
          selectedWorkFile: cached.selectedWorkFile,
          status: cached.status,
          branches: cached.branches,
          stashes: cached.stashes,
          worktrees: cached.worktrees ?? [],
          history: cached.history,
          lockIssue: null,
          pendingMutation: null
        })
        void get().refreshRepo({
          history: get().activePage === 'workspace'
        })
        return
      }

      set({
        repoSnapshots: snapshots,
        openRepoPaths: nextTabs,
        selectedRepoPath: path,
        historyFilter: 'all',
        selectedCommitHash: '',
        selectedCommitFile: '',
        selectedWorkFile: null,
        status: null,
        branches: [],
        stashes: [],
        worktrees: [],
        history: null,
        lockIssue: null,
        pendingMutation: null
      })
      await get().refreshRepo({
        history: get().activePage === 'workspace'
      })
    },

    closeRepoTab: async (path: string) => {
      const state = get()
      const index = state.openRepoPaths.indexOf(path)
      if (index === -1) return
      const nextTabs = state.openRepoPaths.filter((item) => item !== path)
      const nextSnapshots = { ...state.repoSnapshots }
      delete nextSnapshots[path]

      if (nextTabs.length === 0) {
        persistOpenRepos([], '', true)
        set({
          openRepoPaths: [],
          repoSnapshots: nextSnapshots,
          selectedRepoPath: '',
          activePage: 'repos',
          status: null,
          branches: [],
          history: null,
          selectedCommitHash: ''
        })
        return
      }

      if (state.selectedRepoPath !== path) {
        persistOpenRepos(nextTabs, state.selectedRepoPath, false)
        set({ openRepoPaths: nextTabs, repoSnapshots: nextSnapshots })
        return
      }

      const fallbackPath = nextTabs[Math.min(index, nextTabs.length - 1)] ?? ''
      set({ openRepoPaths: nextTabs, repoSnapshots: nextSnapshots, selectedRepoPath: '' })
      if (fallbackPath) {
        await get().selectRepo(fallbackPath)
      } else {
        persistOpenRepos(nextTabs, '', false)
      }
    },

    switchRepoTabByOffset: async (delta: -1 | 1) => {
      const state = get()
      if (state.openRepoPaths.length <= 1) return
      const currentIndex = state.openRepoPaths.indexOf(state.selectedRepoPath)
      const baseIndex = currentIndex === -1 ? 0 : currentIndex
      const nextIndex =
        (baseIndex + delta + state.openRepoPaths.length) % state.openRepoPaths.length
      const target = state.openRepoPaths[nextIndex]
      if (target) {
        if (state.activePage !== 'workspace') set({ activePage: 'workspace' })
        await get().selectRepo(target)
      }
    },

    refreshRepo: (() => {
      let inFlightPath = ''
      let inFlightPromise: Promise<void> | null = null
      let fetchStarted = false
      let pendingHistory: RepoRefreshHistory = false
      let pendingScope: RepoRefreshScope = 'bundle'
      let rerun: { history: RepoRefreshHistory; scope: RepoRefreshScope } | null = null

      return async (options: RepoRefreshOptions = {}) => {
        const path = get().selectedRepoPath
        if (!path) return

        const reqHistory = options.history ?? false
        const reqScope: RepoRefreshScope = options.scope ?? 'bundle'
        if (inFlightPromise && inFlightPath === path && !options.force) {
          if (!fetchStarted) {
            pendingHistory = mergeRefreshHistory(pendingHistory, reqHistory)
            pendingScope = mergeRefreshScope(pendingScope, reqScope)
          } else {
            rerun = {
              history: mergeRefreshHistory(rerun?.history ?? false, reqHistory),
              scope: mergeRefreshScope(rerun?.scope ?? 'status', reqScope)
            }
          }
          return inFlightPromise
        }

        let finish: () => void = () => {}
        const run = new Promise<void>((resolve) => {
          finish = resolve
        })
        inFlightPath = path
        pendingHistory = reqHistory
        pendingScope = reqScope
        fetchStarted = false
        rerun = null
        inFlightPromise = run

        void (async () => {
          const scope = pendingScope
          const historyOpt = pendingHistory
          const quiet = scope === 'status'
          fetchStarted = true
          if (!quiet) setLoading('repo', true)
          try {
            const prevState = get()
            const sameRepo = prevState.selectedRepoPath === path
            const prevHeadOid = sameRepo ? (prevState.status?.headOid ?? '') : ''
            const prevBranch = sameRepo ? (prevState.status?.branch ?? '') : ''
            const hasHistory = sameRepo && prevState.history !== null

            let status: RepoStatus
            if (scope === 'status') {
              status = await call<RepoStatus>('repo.status', { path })
              if (get().selectedRepoPath !== path) return
              set((state) => ({
                status,
                conflictUndoStack: status.operation ? state.conflictUndoStack : []
              }))
            } else {
              const bundle = await call<{
                status: RepoStatus
                branches: { branches: Branch[] }
                stashes: StashesResult
                worktrees?: WorktreeInfo[]
              }>('repo.workspaceBundle', { path })
              if (get().selectedRepoPath !== path) return
              status = bundle.status
              set((state) => ({
                status,
                branches: bundle.branches.branches,
                stashes: bundle.stashes.stashes,
                worktrees: bundle.worktrees ?? [],
                conflictUndoStack: status.operation ? state.conflictUndoStack : []
              }))
            }

            const needHistory =
              historyOpt === true ||
              (historyOpt === 'ifHeadChanged' &&
                (!hasHistory ||
                  (status.headOid ?? '') !== prevHeadOid ||
                  status.branch !== prevBranch))
            if (needHistory) await get().refreshHistory()
          } catch (error) {
            if (get().selectedRepoPath === path) fail(error, tStatic('readRepoStatusFailed'))
          } finally {
            if (!quiet && get().selectedRepoPath === path) setLoading('repo', false)
            const next = rerun as { history: RepoRefreshHistory; scope: RepoRefreshScope } | null
            rerun = null
            if (inFlightPath === path) {
              inFlightPromise = null
              inFlightPath = ''
              fetchStarted = false
              pendingHistory = false
              pendingScope = 'bundle'
            }
            finish()
            if (next && get().selectedRepoPath === path) {
              void get().refreshRepo({ history: next.history, scope: next.scope })
            }
          }
        })()

        return run
      }
    })(),

    refreshHistory: (() => {
      const INITIAL_HISTORY_BATCH = 150
      let inFlightKey = ''
      let inFlightPromise: Promise<void> | null = null
      let backfillTimer: number | null = null

      return async (filter?: string, options?: { full?: boolean }) => {
        const path = get().selectedRepoPath
        if (!path) return
        const nextFilter = filter ?? get().historyFilter
        const full = Boolean(options?.full)
        const prevState = get()
        const isColdLoad = prevState.history === null || prevState.historyFilter !== nextFilter
        const configLimit = prevState.config?.settings.historyLimit ?? 2000
        const useInitialSlice = !full && isColdLoad && configLimit > INITIAL_HISTORY_BATCH
        const limit = useInitialSlice ? INITIAL_HISTORY_BATCH : configLimit

        const key = `${path}|${nextFilter}|${limit}`
        if (inFlightPromise && inFlightKey === key) {
          return inFlightPromise
        }
        if (backfillTimer !== null) {
          window.clearTimeout(backfillTimer)
          backfillTimer = null
        }

        set({ historyFilter: nextFilter })
        inFlightKey = key
        const run = (async () => {
          const backgroundUpgrade =
            full && prevState.history !== null && prevState.historyFilter === nextFilter
          if (!backgroundUpgrade) setLoading('history', true)
          try {
            const history = await call<HistoryResult>('repo.history', {
              path,
              filter: nextFilter,
              limit
            })
            if (get().selectedRepoPath !== path) return
            const resolvedFilter = nextFilter === 'current' && !history.current ? 'all' : nextFilter
            set({
              history,
              historyFilter: resolvedFilter
            })
            if (useInitialSlice && history.count > history.shown) {
              const win = window as Window & {
                requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
              }
              backfillTimer = window.setTimeout(() => {
                backfillTimer = null
                const runFull = () => {
                  const s = get()
                  if (
                    s.selectedRepoPath === path &&
                    s.historyFilter === resolvedFilter &&
                    s.history &&
                    s.history.shown < Math.min(s.history.count, configLimit)
                  ) {
                    void s.refreshHistory(resolvedFilter, { full: true })
                  }
                }
                if (typeof win.requestIdleCallback === 'function') {
                  win.requestIdleCallback(runFull, { timeout: 1000 })
                } else {
                  runFull()
                }
              }, 850)
            }
          } catch (error) {
            if (get().selectedRepoPath === path && !backgroundUpgrade) {
              fail(error, tStatic('readHistoryFailed'))
            }
          } finally {
            if (get().selectedRepoPath === path && !backgroundUpgrade) setLoading('history', false)
            if (inFlightKey === key) {
              inFlightPromise = null
              inFlightKey = ''
            }
          }
        })()

        inFlightPromise = run
        return run
      }
    })(),

    refreshReposLight: async () => {
      await refreshSelectedInfo()
    },

    clearLockAndRetry: async () => {
      const pending = get().pendingMutation
      if (!pending) return
      setLoading('mutation', true)
      try {
        await call('repo.clearLock', { path: pending.path, force: true })
        set({ lockIssue: null, pendingMutation: null })
        await call(pending.method, { path: pending.path, ...pending.params })
        get().toast('success', pending.successTitle)
        await get().refreshRepo({ history: pending.options.history, scope: pending.options.scope })
        if (pending.options.refreshInfo !== false) await refreshSelectedInfo()
      } catch (error) {
        fail(error, tStatic('clearLockRetryFailed'))
        try {
          const lock = await call<RepoLockStatus>('repo.lockStatus', { path: pending.path })
          if (lock.exists || !lock.writable) {
            set({ lockIssue: lock, pendingMutation: pending })
          }
        } catch {
          // Keep the retry error.
        }
      } finally {
        setLoading('mutation', false)
      }
    },

    dismissLock: () => set({ lockIssue: null, pendingMutation: null }),

    switchAccount: async (accountId: string, protocol: 'https' | 'ssh') => {
      const path = requireRepo()
      if (!path) return false
      setLoading('mutation', true)
      try {
        const res = await call<{ config?: AppConfig }>('repo.switchAccount', {
          path,
          accountId,
          protocol
        })
        if (res?.config) {
          set({ config: res.config })
        }
        get().toast('success', tStatic('accountSwitched'))
        await refreshSelectedInfo()
        await get().refreshRepo()
        return true
      } catch (error) {
        fail(error, tStatic('switchAccountFailed'))
        return false
      } finally {
        setLoading('mutation', false)
      }
    },

    switchAccounts: async (paths: string[], accountId: string, protocol: 'https' | 'ssh') => {
      if (paths.length === 0) {
        get().toast('info', tStatic('selectReposToSwitch'))
        return { success: 0, failed: 0 }
      }
      setLoading('mutation', true)
      let success = 0
      const failures: string[] = []
      for (const path of paths) {
        try {
          await call('repo.switchAccount', { path, accountId, protocol })
          success++
        } catch (error) {
          const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path
          failures.push(`${name}: ${errorMessage(error)}`)
        }
      }
      if (success > 0) {
        get().toast('success', tStatic('batchSwitchSuccess', { count: success }))
      }
      if (failures.length > 0) {
        get().toast(
          'error',
          tStatic('batchSwitchFailed', { count: failures.length }),
          failures.join('\n')
        )
      }
      if (paths.includes(get().selectedRepoPath)) {
        await refreshSelectedInfo()
        await get().refreshRepo()
      }
      setLoading('mutation', false)
      return { success, failed: failures.length }
    },

    fetchRepo: async () => {
      const path = requireRepo()
      if (!path) return
      setLoading('mutation', true)
      try {
        await call('repo.fetch', { path })
        get().toast('success', tStatic('fetchDone'))
        await get().refreshRepo()
        if (get().activePage === 'workspace') {
          await get().refreshHistory()
        }
      } catch (error) {
        fail(error, tStatic('fetchFailed'))
      } finally {
        setLoading('mutation', false)
      }
    },

    pullRepo: async () => {
      await runRepoMutation('repo.pull', {}, tStatic('pullDone'), { history: true })
    },

    pushRepo: async () => {
      await runRepoMutation('repo.push', {}, tStatic('pushDone'), {
        history: get().activePage === 'workspace'
      })
    },

    stageFiles: async (paths?: string[]) => {
      await runRepoMutation('repo.stage', { paths: paths ?? [] }, tStatic('stageDone'))
    },

    unstageFiles: async (paths?: string[]) => {
      await runRepoMutation('repo.unstage', { paths: paths ?? [] }, tStatic('unstageDone'))
    },

    discardFiles: async (files: Array<{ path: string; untracked: boolean }>) => {
      await runRepoMutation('repo.discard', { files }, tStatic('discardDone'))
    },

    commit: async (message: string, amend = false) => {
      return runRepoMutation('repo.commit', { message, amend }, tStatic('commitDone'), {
        history: get().activePage === 'workspace'
      })
    },

    stashPush: async (message: string, includeUntracked: boolean) => {
      await runRepoMutation(
        'repo.stash.push',
        { message, includeUntracked },
        tStatic('stashPushDone')
      )
    },

    stashAction: async (action: 'apply' | 'pop' | 'drop', index: number) => {
      const actionKey =
        action === 'apply' ? 'stashApplyDone' : action === 'pop' ? 'stashPopDone' : 'stashDropDone'
      await runRepoMutation(`repo.stash.${action}`, { index }, tStatic(actionKey))
    },

    createBranch: async (name: string, base: string, switchTo: boolean) => {
      return runRepoMutation(
        'repo.branch.create',
        { name, base, switch: switchTo },
        tStatic('branchCreated'),
        { history: get().activePage === 'workspace' }
      )
    },

    switchBranch: async (name: string) => {
      return runRepoMutation('repo.branch.switch', { name }, tStatic('branchSwitched'), {
        history: get().activePage === 'workspace'
      })
    },

    deleteBranch: async (name: string, force: boolean) => {
      return runRepoMutation('repo.branch.delete', { name, force }, tStatic('branchDeleted'), {
        history: get().activePage === 'workspace'
      })
    },

    checkoutTarget: async (target: string) => {
      return runRepoMutation('repo.checkout', { target }, tStatic('checkedOutTarget', { target }), {
        history: get().activePage === 'workspace'
      })
    },

    setSplitChunkDraft: (draft: SplitChunkDraft | null) => set({ splitChunkDraft: draft }),
    setWorktreeDialogOpen: (open: boolean) => set({ worktreeDialogOpen: open }),

    openWorktreeWorkspace: async (targetPath: string) => {
      if (!targetPath) return
      const exists = get().repos.some(
        (item) => item.path.toLowerCase() === targetPath.toLowerCase()
      )
      if (!exists) {
        try {
          const info = await call<RepoInfo>('repo.info', { path: targetPath, includeStatus: false })
          set((state) => ({
            repos: [
              ...state.repos.filter((r) => r.path.toLowerCase() !== info.path.toLowerCase()),
              info
            ]
          }))
        } catch {
          await get().refreshReposLight()
        }
      }
      await get().selectRepo(targetPath)
      set({ activePage: 'workspace' })
    },

    openWorktreeTerminal: async (targetPath: string) => {
      if (!targetPath) return
      await get().openWorktreeWorkspace(targetPath)
      set({ activePage: 'terminal' })
    },

    addWorktree: async (params: {
      branch: string
      baseRef?: string
      targetPath?: string
      createBranch?: boolean
      accountId?: string
      openAfter?: boolean
    }) => {
      const path = requireRepo()
      if (!path) return null
      setLoading('mutation', true)
      try {
        const res = await call<{
          path: string
          branch: string
          worktrees?: WorktreeInfo[]
          config?: AppConfig
        }>('repo.worktreeAdd', { path, ...params })
        if (res.config) set({ config: res.config })
        if (res.worktrees) set({ worktrees: res.worktrees })
        get().toast(
          'success',
          tStatic('worktreeCreatedSuccess', { branch: res.branch || params.branch })
        )
        await get().refreshRepo({ history: false })
        if (params.openAfter && res.path) {
          await get().openWorktreeWorkspace(res.path)
        }
        return res.path || null
      } catch (error) {
        fail(error, tStatic('opFailedSuffix', { title: tStatic('newWorktreeBtn') }))
        return null
      } finally {
        setLoading('mutation', false)
      }
    },

    removeWorktree: async (
      targetPath: string,
      opts?: { force?: boolean; deleteBranch?: boolean; branchName?: string }
    ) => {
      const path = requireRepo()
      if (!path) return false
      setLoading('mutation', true)
      try {
        const res = await call<{
          removedPath?: string
          worktrees?: WorktreeInfo[]
          config?: AppConfig
          branchWarning?: string
        }>('repo.worktreeRemove', {
          path,
          targetPath,
          force: opts?.force ?? false,
          deleteBranch: opts?.deleteBranch ?? false,
          branchName: opts?.branchName ?? ''
        })
        if (res.config) set({ config: res.config })
        if (res.worktrees) set({ worktrees: res.worktrees })
        if (get().openRepoPaths.some((p) => p.toLowerCase() === targetPath.toLowerCase())) {
          await get().closeRepoTab(targetPath)
        }
        set((state) => ({
          repos: state.repos.filter((r) => r.path.toLowerCase() !== targetPath.toLowerCase())
        }))
        get().toast('success', tStatic('worktreeRemovedSuccess'), res.branchWarning || undefined)
        await get().refreshRepo({ history: false })
        return true
      } catch (error) {
        fail(error, tStatic('opFailedSuffix', { title: tStatic('worktreeRemoveBtn') }))
        return false
      } finally {
        setLoading('mutation', false)
      }
    },

    pruneWorktrees: async () => {
      const path = requireRepo()
      if (!path) return
      setLoading('mutation', true)
      try {
        const res = await call<{ worktrees?: WorktreeInfo[] }>('repo.worktreePrune', { path })
        if (res.worktrees) set({ worktrees: res.worktrees })
        get().toast('success', tStatic('worktreePruned'))
        await get().refreshRepo({ history: false })
      } catch (error) {
        fail(error, tStatic('opFailedSuffix', { title: tStatic('worktreePruneBtn') }))
      } finally {
        setLoading('mutation', false)
      }
    },

    splitPatchToWorktree: async (params: {
      patch: string
      sourceStaged?: boolean
      removeFromSource?: boolean
      branch: string
      baseRef?: string
      targetPath?: string
      createBranch?: boolean
      accountId?: string
      openAfter?: boolean
    }) => {
      const path = requireRepo()
      if (!path) return null
      setLoading('mutation', true)
      try {
        const res = await call<{
          path: string
          branch: string
          worktrees?: WorktreeInfo[]
          config?: AppConfig
          sourceWarning?: string
        }>('repo.splitPatchToWorktree', { path, ...params })
        if (res.config) set({ config: res.config })
        if (res.worktrees) set({ worktrees: res.worktrees })
        set({ splitChunkDraft: null })
        if (res.sourceWarning) {
          get().toast('info', tStatic('splitHunkSourceWarn', { msg: res.sourceWarning }))
        } else {
          get().toast(
            'success',
            tStatic('splitHunkSuccess', { branch: res.branch || params.branch })
          )
        }
        await get().refreshRepo({ history: false })
        if (params.openAfter && res.path) {
          await get().openWorktreeWorkspace(res.path)
        }
        return res.path || null
      } catch (error) {
        fail(error, tStatic('opFailedSuffix', { title: tStatic('newWorktreeBtn') }))
        return null
      } finally {
        setLoading('mutation', false)
      }
    },

    mergeBranch: async (target: string, noFf = false) => {
      return runConflictAwareOp(
        'repo.merge',
        { target, noFf },
        tStatic('branchMerged', { target }),
        tStatic('branchMergeConflict', { target })
      )
    },

    abortOperation: async (op: 'merge' | 'cherry-pick') => {
      const method = op === 'cherry-pick' ? 'repo.cherryPick.abort' : 'repo.merge.abort'
      const label = tStatic(op === 'cherry-pick' ? 'cherryPickAborted' : 'mergeAborted')
      const ok = await runRepoMutation(method, {}, label, { history: true })
      if (ok) set({ conflictUndoStack: [] })
      return ok
    },

    continueOperation: async (op: 'merge' | 'cherry-pick') => {
      const method = op === 'cherry-pick' ? 'repo.cherryPick.continue' : 'repo.merge.continue'
      const label = tStatic(op === 'cherry-pick' ? 'cherryPickCommitted' : 'mergeCommitted')
      const ok = await runRepoMutation(method, {}, label, { history: true })
      if (ok) set({ conflictUndoStack: [] })
      return ok
    },

    cherryPick: async (hash: string) => {
      return runConflictAwareOp(
        'repo.cherryPick',
        { hash },
        tStatic('cherryPickDone', { hash }),
        tStatic('cherryPickConflict', { hash })
      )
    },

    resolveConflict: async (file: string, side: 'ours' | 'theirs') => {
      const path = get().selectedRepoPath
      const ok = await runRepoMutation(
        'repo.conflict.resolve',
        { file, side },
        tStatic('conflictResolved')
      )
      if (ok && path) {
        set((state) => ({
          conflictUndoStack: [...state.conflictUndoStack, { path, file }]
        }))
      }
      return ok
    },

    saveConflictResolution: async (file: string, content: string) => {
      const path = get().selectedRepoPath
      const ok = await runRepoMutation(
        'repo.conflict.save',
        { file, content },
        tStatic('conflictResolved')
      )
      if (ok && path) {
        set((state) => ({
          conflictUndoStack: [...state.conflictUndoStack, { path, file }]
        }))
      }
      return ok
    },

    undoConflictResolution: async (file?: string) => {
      const stack = get().conflictUndoStack
      const repoPath = get().selectedRepoPath
      let index = -1
      for (let cursor = stack.length - 1; cursor >= 0; cursor -= 1) {
        const item = stack[cursor]
        if (item.path === repoPath && (!file || item.file === file)) {
          index = cursor
          break
        }
      }
      if (index < 0) return false
      const entry = stack[index]
      if (get().loading.mutation) {
        get().toast('info', tStatic('gitOpBusy'))
        return false
      }
      setLoading('mutation', true)
      try {
        await call('repo.conflict.undo', { path: entry.path, file: entry.file })
        set((state) => ({
          conflictUndoStack: state.conflictUndoStack.filter((_, cursor) => cursor !== index)
        }))
        get().toast('success', tStatic('conflictUndoSuccess'))
        if (get().selectedRepoPath === entry.path) {
          await get().refreshRepo({ history: false })
        }
        return true
      } catch (error) {
        fail(error, tStatic('conflictUndoFailed'))
        return false
      } finally {
        setLoading('mutation', false)
      }
    },

    initRepo: async (path: string, remoteUrl: string) => {
      setLoading('mutation', true)
      try {
        const repo = await call<RepoInfo>('repo.init', { path, remoteUrl })
        get().toast('success', tStatic('repoInited'))
        await get().scanRepos()
        await get().selectRepo(repo.path)
        return true
      } catch (error) {
        fail(error, tStatic('repoInitFailed'))
        return false
      } finally {
        setLoading('mutation', false)
      }
    }
  }
}
