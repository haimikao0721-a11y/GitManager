import { create } from 'zustand'
import { applyLanguage, normalizeLanguage, tStatic } from '@/lib/i18n'
import type {
  Account,
  AppConfig,
  Branch,
  Credential,
  GitHubRepo,
  GitHubUser,
  GitProxyState,
  HistoryResult,
  InspectorFocus,
  InspectorTab,
  PageId,
  RepoInfo,
  RepoStatus,
  RepoLockStatus,
  Settings,
  SshInfo,
  Stash,
  StashesResult,
  SystemInfo,
  SystemProxyState,
  Theme,
  ToastItem,
  WorkspaceTab
} from '@/types/api'

type LoadingKey =
  | 'bootstrap'
  | 'scan'
  | 'repo'
  | 'history'
  | 'mutation'
  | 'credentials'
  | 'ssh'
  | 'proxies'
  | 'github'

function call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return window.api.invoke<T>(method, params)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

const THEME_CHROME_COLORS: Record<Theme, { color: string; scheme: 'dark' | 'light' }> = {
  dark: { color: '#14161a', scheme: 'dark' },
  light: { color: '#fbfbfc', scheme: 'light' },
  sepia: { color: '#ebe4d5', scheme: 'light' }
}

function applyTheme(theme: Theme): void {
  const { color, scheme } = THEME_CHROME_COLORS[theme] ?? THEME_CHROME_COLORS.dark
  document.documentElement.classList.toggle('dark', theme === 'dark')
  document.documentElement.classList.remove('sepia')
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = scheme
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', color)
  window.api.setTheme(theme)
}

interface PendingMutation {
  method: string
  params: Record<string, unknown>
  successTitle: string
  options: { history?: boolean; refreshInfo?: boolean }
  path: string
}

interface RepoWorkspaceSnapshot {
  historyFilter: string
  inspectorFocus: InspectorFocus
  inspectorTab: InspectorTab
  selectedCommitHash: string
  selectedCommitFile: string
  selectedWorkFile: { path: string; mode: 'unstaged' | 'staged' } | null
  status: RepoStatus | null
  branches: Branch[]
  history: HistoryResult | null
  stashes: Stash[]
}

const OPEN_REPOS_STORAGE_KEY = 'gitmanager.openRepos.v1'

function loadPersistedOpenRepos(): { openRepoPaths: string[]; selectedRepoPath: string } {
  try {
    const raw = window.localStorage.getItem(OPEN_REPOS_STORAGE_KEY)
    if (!raw) return { openRepoPaths: [], selectedRepoPath: '' }
    const parsed = JSON.parse(raw) as { openRepoPaths?: unknown; selectedRepoPath?: unknown }
    const openRepoPaths = Array.isArray(parsed.openRepoPaths)
      ? parsed.openRepoPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : []
    const selectedRepoPath = typeof parsed.selectedRepoPath === 'string' ? parsed.selectedRepoPath : ''
    return { openRepoPaths: [...new Set(openRepoPaths)], selectedRepoPath }
  } catch {
    return { openRepoPaths: [], selectedRepoPath: '' }
  }
}

function persistOpenRepos(openRepoPaths: string[], selectedRepoPath: string): void {
  try {
    window.localStorage.setItem(
      OPEN_REPOS_STORAGE_KEY,
      JSON.stringify({ openRepoPaths, selectedRepoPath })
    )
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

interface AppState {
  config: AppConfig | null
  system: SystemInfo | null
  version: string
  repos: RepoInfo[]
  openRepoPaths: string[]
  repoSnapshots: Record<string, RepoWorkspaceSnapshot>
  selectedRepoPath: string
  activePage: PageId
  sidebarCollapsed: boolean
  workspaceTab: WorkspaceTab
  historyFilter: string
  inspectorOpen: boolean
  inspectorFocus: InspectorFocus
  inspectorTab: InspectorTab
  inspectorWidth: number
  selectedCommitHash: string
  selectedCommitFile: string
  selectedWorkFile: { path: string; mode: 'unstaged' | 'staged' } | null
  status: RepoStatus | null
  branches: Branch[]
  history: HistoryResult | null
  stashes: Stash[]
  lockIssue: RepoLockStatus | null
  pendingMutation: PendingMutation | null
  credentials: Credential[]
  ssh: SshInfo | null
  gitProxy: GitProxyState
  systemProxy: SystemProxyState
  loading: Partial<Record<LoadingKey, boolean>>
  toasts: ToastItem[]
  paletteOpen: boolean
  bootError: string

  bootstrap: () => Promise<void>
  setActivePage: (page: PageId) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  toggleSidebar: () => void
  setWorkspaceTab: (tab: WorkspaceTab) => void
  setInspectorOpen: (open: boolean) => void
  toggleInspector: () => void
  setInspectorFocus: (focus: InspectorFocus) => void
  setInspectorTab: (tab: InspectorTab) => void
  setInspectorWidth: (width: number) => void
  setSelectedCommitHash: (hash: string) => void
  setSelectedCommitFile: (file: string) => void
  setSelectedWorkFile: (file: { path: string; mode: 'unstaged' | 'staged' } | null) => void
  setPaletteOpen: (open: boolean) => void
  toast: (kind: ToastItem['kind'], title: string, description?: string) => void
  dismissToast: (id: number) => void

  refreshConfig: () => Promise<void>
  saveAccount: (account: Account, makeDefault: boolean) => Promise<boolean>
  deleteAccount: (id: string) => Promise<void>
  setDefaultAccount: (id: string) => Promise<void>
  updateSettings: (patch: Partial<Settings>) => Promise<void>
  updateScanRoots: (roots: string[]) => Promise<void>

  scanRepos: (roots?: string[]) => Promise<void>
  selectRepo: (path: string) => Promise<void>
  closeRepoTab: (path: string) => Promise<void>
  switchRepoTabByOffset: (delta: -1 | 1) => Promise<void>
  refreshRepo: (options?: { history?: boolean }) => Promise<void>
  refreshHistory: (filter?: string) => Promise<void>
  refreshReposLight: () => Promise<void>
  clearLockAndRetry: () => Promise<void>
  dismissLock: () => void

  switchAccount: (accountId: string, protocol: 'https' | 'ssh') => Promise<boolean>
  switchAccounts: (
    paths: string[],
    accountId: string,
    protocol: 'https' | 'ssh'
  ) => Promise<{ success: number; failed: number }>
  fetchRepo: () => Promise<void>
  pullRepo: () => Promise<void>
  pushRepo: () => Promise<void>
  stageFiles: (paths?: string[]) => Promise<void>
  unstageFiles: (paths?: string[]) => Promise<void>
  discardFiles: (files: Array<{ path: string; untracked: boolean }>) => Promise<void>
  commit: (message: string, amend?: boolean) => Promise<boolean>
  stashPush: (message: string, includeUntracked: boolean) => Promise<void>
  stashAction: (action: 'apply' | 'pop' | 'drop', index: number) => Promise<void>
  createBranch: (name: string, base: string, switchTo: boolean) => Promise<boolean>
  switchBranch: (name: string) => Promise<boolean>
  deleteBranch: (name: string, force: boolean) => Promise<boolean>
  checkoutTarget: (target: string) => Promise<boolean>
  mergeBranch: (target: string, noFf?: boolean) => Promise<'ok' | 'conflicted' | 'failed'>
  abortOperation: (op: 'merge' | 'cherry-pick') => Promise<boolean>
  continueOperation: (op: 'merge' | 'cherry-pick') => Promise<boolean>
  cherryPick: (hash: string) => Promise<'ok' | 'conflicted' | 'failed'>
  resolveConflict: (file: string, side: 'ours' | 'theirs') => Promise<boolean>
  saveConflictResolution: (file: string, content: string) => Promise<boolean>
  initRepo: (path: string, remoteUrl: string) => Promise<boolean>

  loadCredentials: () => Promise<void>
  revealCredential: (target: string) => Promise<void>
  deleteCredential: (target: string) => Promise<void>
  clearGithubCredentials: () => Promise<void>
  clearBinding: () => Promise<void>
  storeCredential: (target: string, userName: string, secret: string) => Promise<void>

  loadProxies: () => Promise<void>
  setGitProxy: (url: string) => Promise<void>
  clearGitProxy: () => Promise<void>
  setSystemProxy: (server: string) => Promise<void>
  clearSystemProxy: () => Promise<void>

  loadSsh: () => Promise<void>
  generateSshKey: (
    keyPath: string,
    comment: string,
    overwrite: boolean
  ) => Promise<{ publicKey: string; publicPath: string } | null>
  saveSshConfig: (
    host: string,
    hostName: string,
    user: string,
    identityFile: string
  ) => Promise<boolean>
  testSsh: (host: string) => Promise<{ success: boolean; output: string } | null>

  testGithub: (token: string) => Promise<GitHubUser | null>
  listGithubRepos: (token: string) => Promise<GitHubRepo[]>
  createGithubRepo: (params: {
    token: string
    name: string
    private: boolean
    description: string
    autoInit: boolean
  }) => Promise<GitHubRepo | null>
}

let toastId = 1

export const useAppStore = create<AppState>()((set, get) => {
  const setLoading = (key: LoadingKey, value: boolean): void => {
    set((state) => ({ loading: { ...state.loading, [key]: value } }))
  }

  const fail = (error: unknown, title = tStatic('opFailed')): void => {
    get().toast('error', title, errorMessage(error))
  }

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
    method: string,
    params: Record<string, unknown>,
    successTitle: string,
    options: { history?: boolean; refreshInfo?: boolean } = {}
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
      await get().refreshRepo({ history: options.history })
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
    method: string,
    params: Record<string, unknown>,
    successTitle: string,
    conflictTitle: string
  ): Promise<'ok' | 'conflicted' | 'failed'> => {
    const path = requireRepo()
    if (!path) return 'failed'
    if (get().loading.mutation) {
      get().toast('info', '上一个 Git 操作还在进行，请稍候')
      return 'failed'
    }
    setLoading('mutation', true)
    try {
      const res = await call<{ ok?: boolean; conflicted?: boolean }>(method, { path, ...params })
      if (get().selectedRepoPath !== path) return 'failed'
      await get().refreshRepo({ history: true })
      await refreshSelectedInfo()
      if (res.conflicted) {
        get().toast('info', conflictTitle, '已开启左右对比冲突处理视窗')
        return 'conflicted'
      }
      get().toast('success', successTitle)
      return 'ok'
    } catch (error) {
      fail(error, successTitle + '失败')
      return 'failed'
    } finally {
      setLoading('mutation', false)
    }
  }

  const persistedRepos = loadPersistedOpenRepos()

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
        stashes: state.stashes
      }
    }
  }

  return {
    config: null,
    system: null,
    version: '0.0.3',
    repos: [],
    openRepoPaths: persistedRepos.openRepoPaths,
    repoSnapshots: {},
    selectedRepoPath: persistedRepos.selectedRepoPath,
    activePage: 'workspace',
    sidebarCollapsed: false,
    workspaceTab: 'changes',
    historyFilter: 'all',
    inspectorOpen: true,
    inspectorFocus: 'commit',
    inspectorTab: 'commit',
    inspectorWidth: 380,
    selectedCommitHash: '',
    selectedCommitFile: '',
    selectedWorkFile: null,
    status: null,
    branches: [],
    history: null,
    stashes: [],
    lockIssue: null,
    pendingMutation: null,
    credentials: [],
    ssh: null,
    gitProxy: { http: '', https: '' },
    systemProxy: { enabled: false, server: '', autoConfig: '', rawEnabled: 0 },
    loading: {},
    toasts: [],
    paletteOpen: false,
    bootError: '',

    toast: (kind, title, description) => {
      const id = toastId++
      set((state) => ({ toasts: [...state.toasts, { id, kind, title, description }] }))
      setTimeout(() => get().dismissToast(id), 5200)
    },

    dismissToast: (id) => {
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
    },

    bootstrap: async () => {
      setLoading('bootstrap', true)
      try {
        const [system, configPayload, version] = await Promise.all([
          call<SystemInfo>('system.info'),
          call<{ config: AppConfig }>('config.get'),
          window.api.getVersion()
        ])
        const normalizedConfig: AppConfig = {
          ...configPayload.config,
          settings: {
            ...configPayload.config.settings,
            language: normalizeLanguage(configPayload.config.settings.language)
          }
        }
        set({
          system,
          config: normalizedConfig,
          version,
          bootError: ''
        })
        applyTheme(normalizedConfig.settings.theme)
        applyLanguage(normalizedConfig.settings.language)
        const first = get().repos[0]
        if (!get().selectedRepoPath && first) set({ selectedRepoPath: first.path })
      } catch (error) {
        set({ bootError: errorMessage(error) })
        fail(error, tStatic('initFailed'))
      } finally {
        setLoading('bootstrap', false)
      }
    },

    setActivePage: (page) => set({ activePage: page }),
    setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
    toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
    setWorkspaceTab: (tab) =>
      set({
        workspaceTab: tab,
        inspectorFocus: tab === 'changes' ? 'working' : 'commit'
      }),
    setInspectorOpen: (open) => set({ inspectorOpen: open }),
    toggleInspector: () => set((state) => ({ inspectorOpen: !state.inspectorOpen })),
    setInspectorFocus: (focus) => set({ inspectorFocus: focus }),
    setInspectorTab: (tab) => set({ inspectorTab: tab }),
    setInspectorWidth: (width) =>
      set({ inspectorWidth: Math.max(300, Math.min(720, Math.round(width))) }),
    setSelectedCommitHash: (hash) => set({ selectedCommitHash: hash, selectedCommitFile: '' }),
    setSelectedCommitFile: (file) => set({ selectedCommitFile: file }),
    setSelectedWorkFile: (file) => set({ selectedWorkFile: file }),
    setPaletteOpen: (open) => set({ paletteOpen: open }),

    refreshConfig: async () => {
      try {
        const payload = await call<{ config: AppConfig }>('config.get')
        const normalizedConfig: AppConfig = {
          ...payload.config,
          settings: {
            ...payload.config.settings,
            language: normalizeLanguage(payload.config.settings.language)
          }
        }
        set({ config: normalizedConfig })
        applyTheme(normalizedConfig.settings.theme)
        applyLanguage(normalizedConfig.settings.language)
      } catch (error) {
        fail(error, tStatic('readConfigFailed'))
      }
    },

    saveAccount: async (account, makeDefault) => {
      try {
        const payload = await call<{ config: AppConfig; account: Account }>('accounts.save', {
          account,
          makeDefault
        })
        set({ config: payload.config })
        get().toast('success', tStatic(account.id ? 'accountUpdated' : 'accountCreated'))
        return true
      } catch (error) {
        fail(error, tStatic('saveAccountFailed'))
        return false
      }
    },

    deleteAccount: async (id) => {
      try {
        const payload = await call<{ config: AppConfig }>('accounts.delete', { id })
        set({ config: payload.config })
        get().toast('success', tStatic('accountDeleted'))
      } catch (error) {
        fail(error, tStatic('deleteAccountFailed'))
      }
    },

    setDefaultAccount: async (id) => {
      try {
        const payload = await call<{ config: AppConfig }>('accounts.setDefault', { id })
        set({ config: payload.config })
        get().toast('success', tStatic('defaultAccountSwitched'))
      } catch (error) {
        fail(error, tStatic('setDefaultAccountFailed'))
      }
    },

    updateSettings: async (patch) => {
      const config = get().config
      if (!config) return
      const next: AppConfig = {
        ...config,
        settings: { ...config.settings, ...patch }
      }
      set({ config: next })
      if (patch.theme) applyTheme(patch.theme)
      if (patch.language) applyLanguage(patch.language)
      try {
        const payload = await call<{ config: AppConfig }>('config.save', { config: next })
        set({
          config: {
            ...payload.config,
            settings: {
              ...payload.config.settings,
              language: normalizeLanguage(payload.config.settings.language)
            }
          }
        })
      } catch (error) {
        fail(error, tStatic('saveSettingsFailed'))
      }
    },

    updateScanRoots: async (roots) => {
      const config = get().config
      if (!config) return
      const next: AppConfig = { ...config, scanRoots: roots }
      set({ config: next })
      try {
        const payload = await call<{ config: AppConfig }>('config.save', { config: next })
        set({ config: payload.config })
        await get().scanRepos(roots)
      } catch (error) {
        fail(error, tStatic('saveScanRootsFailed'))
      }
    },

    scanRepos: async (roots) => {
      setLoading('scan', true)
      try {
        const result = await call<{ repos: RepoInfo[]; count: number; roots: string[] }>(
          'repos.scan',
          roots ? { roots } : {}
        )
        set((state) => {
          const validPaths = new Set(result.repos.map((repo) => repo.path))
          const current = state.selectedRepoPath
          const nextSelected = validPaths.has(current) ? current : result.repos[0]?.path ?? ''
          let nextTabs = state.openRepoPaths.filter((item) => validPaths.has(item))
          if (nextSelected && !nextTabs.includes(nextSelected)) {
            nextTabs = [...nextTabs, nextSelected]
          }
          persistOpenRepos(nextTabs, nextSelected)
          return {
            repos: result.repos,
            openRepoPaths: nextTabs,
            selectedRepoPath: nextSelected
          }
        })
        get().toast('success', tStatic('scanDone', { count: result.count }))
      } catch (error) {
        fail(error, tStatic('scanFailed'))
      } finally {
        setLoading('scan', false)
      }
    },

    selectRepo: async (path) => {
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
        history: null,
        lockIssue: null,
        pendingMutation: null
      })
      await get().refreshRepo({
        history: get().activePage === 'workspace'
      })
    },

    closeRepoTab: async (path) => {
      const state = get()
      if (state.openRepoPaths.length <= 1) return
      const index = state.openRepoPaths.indexOf(path)
      if (index === -1) return
      const nextTabs = state.openRepoPaths.filter((item) => item !== path)
      const nextSnapshots = { ...state.repoSnapshots }
      delete nextSnapshots[path]

      if (state.selectedRepoPath !== path) {
        persistOpenRepos(nextTabs, state.selectedRepoPath)
        set({ openRepoPaths: nextTabs, repoSnapshots: nextSnapshots })
        return
      }

      const fallbackPath = nextTabs[Math.min(index, nextTabs.length - 1)] ?? ''
      set({ openRepoPaths: nextTabs, repoSnapshots: nextSnapshots, selectedRepoPath: '' })
      if (fallbackPath) {
        await get().selectRepo(fallbackPath)
      } else {
        persistOpenRepos(nextTabs, '')
      }
    },

    switchRepoTabByOffset: async (delta) => {
      const state = get()
      if (state.openRepoPaths.length <= 1) return
      const currentIndex = state.openRepoPaths.indexOf(state.selectedRepoPath)
      const baseIndex = currentIndex === -1 ? 0 : currentIndex
      const nextIndex = (baseIndex + delta + state.openRepoPaths.length) % state.openRepoPaths.length
      const target = state.openRepoPaths[nextIndex]
      if (target) {
        if (state.activePage !== 'workspace') set({ activePage: 'workspace' })
        await get().selectRepo(target)
      }
    },

    refreshRepo: async (options = {}) => {
      const path = get().selectedRepoPath
      if (!path) return
      setLoading('repo', true)
      try {
        const [status, branchesResult, stashesResult] = await Promise.all([
          call<RepoStatus>('repo.status', { path }),
          call<{ branches: Branch[] }>('repo.branches', { path }),
          call<StashesResult>('repo.stashes', { path })
        ])
        if (get().selectedRepoPath !== path) return
        set({
          status,
          branches: branchesResult.branches,
          stashes: stashesResult.stashes
        })
        if (options.history) await get().refreshHistory()
      } catch (error) {
        if (get().selectedRepoPath === path) fail(error, tStatic('readRepoStatusFailed'))
      } finally {
        if (get().selectedRepoPath === path) setLoading('repo', false)
      }
    },

    refreshHistory: async (filter) => {
      const path = get().selectedRepoPath
      if (!path) return
      const nextFilter = filter ?? get().historyFilter
      set({ historyFilter: nextFilter })
      setLoading('history', true)
      try {
        const limit = get().config?.settings.historyLimit ?? 2000
        const history = await call<HistoryResult>('repo.history', {
          path,
          filter: nextFilter,
          limit
        })
        if (get().selectedRepoPath !== path) return
        set({
          history,
          historyFilter:
            nextFilter === 'current' && !history.current ? 'all' : nextFilter
        })
      } catch (error) {
        if (get().selectedRepoPath === path) fail(error, tStatic('readHistoryFailed'))
      } finally {
        if (get().selectedRepoPath === path) setLoading('history', false)
      }
    },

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
        await get().refreshRepo({ history: pending.options.history })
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

    switchAccount: async (accountId, protocol) => {
      const path = requireRepo()
      if (!path) return false
      setLoading('mutation', true)
      try {
        await call('repo.switchAccount', { path, accountId, protocol })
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

    switchAccounts: async (paths, accountId, protocol) => {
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
        get().toast('error', tStatic('batchSwitchFailed', { count: failures.length }), failures.join('\n'))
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

    stageFiles: async (paths) => {
      await runRepoMutation('repo.stage', { paths: paths ?? [] }, tStatic('stageDone'))
    },

    unstageFiles: async (paths) => {
      await runRepoMutation('repo.unstage', { paths: paths ?? [] }, tStatic('unstageDone'))
    },

    discardFiles: async (files) => {
      await runRepoMutation('repo.discard', { files }, tStatic('discardDone'))
    },

    commit: async (message, amend = false) => {
      return runRepoMutation('repo.commit', { message, amend }, tStatic('commitDone'), {
        history: get().activePage === 'workspace'
      })
    },

    stashPush: async (message, includeUntracked) => {
      await runRepoMutation('repo.stash.push', { message, includeUntracked }, tStatic('stashPushDone'))
    },

    stashAction: async (action, index) => {
      const actionKey =
        action === 'apply' ? 'stashApplyDone' : action === 'pop' ? 'stashPopDone' : 'stashDropDone'
      await runRepoMutation(`repo.stash.${action}`, { index }, tStatic(actionKey))
    },

    createBranch: async (name, base, switchTo) => {
      return runRepoMutation(
        'repo.branch.create',
        { name, base, switch: switchTo },
        tStatic('branchCreated'),
        { history: get().activePage === 'workspace' }
      )
    },

    switchBranch: async (name) => {
      return runRepoMutation('repo.branch.switch', { name }, tStatic('branchSwitched'), {
        history: get().activePage === 'workspace'
      })
    },

    deleteBranch: async (name, force) => {
      return runRepoMutation('repo.branch.delete', { name, force }, tStatic('branchDeleted'), {
        history: get().activePage === 'workspace'
      })
    },

    checkoutTarget: async (target) => {
      return runRepoMutation(
        'repo.checkout',
        { target },
        tStatic('checkedOutTarget', { target }),
        { history: get().activePage === 'workspace' }
      )
    },

    mergeBranch: async (target, noFf = false) => {
      return runConflictAwareOp(
        'repo.merge',
        { target, noFf },
        `已合并分支 ${target}`,
        `合并 ${target} 时发生冲突`
      )
    },

    abortOperation: async (op) => {
      const method = op === 'cherry-pick' ? 'repo.cherryPick.abort' : 'repo.merge.abort'
      const label = op === 'cherry-pick' ? '已中止 Cherry-pick' : '已中止合并'
      return runRepoMutation(method, {}, label, { history: true })
    },

    continueOperation: async (op) => {
      const method = op === 'cherry-pick' ? 'repo.cherryPick.continue' : 'repo.merge.continue'
      const label = op === 'cherry-pick' ? 'Cherry-pick 已完成提交' : '合并已完成提交'
      return runRepoMutation(method, {}, label, { history: true })
    },

    cherryPick: async (hash) => {
      return runConflictAwareOp(
        'repo.cherryPick',
        { hash },
        `已 Cherry-pick 提交 ${hash}`,
        `Cherry-pick ${hash} 时发生冲突`
      )
    },

    resolveConflict: async (file, side) => {
      return runRepoMutation('repo.conflict.resolve', { file, side }, tStatic('conflictResolved'))
    },

    saveConflictResolution: async (file, content) => {
      return runRepoMutation('repo.conflict.save', { file, content }, `已保存并暂存 ${file}`)
    },

    initRepo: async (path, remoteUrl) => {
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
    },

    loadCredentials: async () => {
      setLoading('credentials', true)
      try {
        const result = await call<{ credentials: Credential[] }>('credentials.list')
        set({ credentials: result.credentials })
      } catch (error) {
        fail(error, tStatic('readCredsFailed'))
      } finally {
        setLoading('credentials', false)
      }
    },

    revealCredential: async (target) => {
      try {
        const credential = await call<Credential>('credentials.get', { target })
        set((state) => ({
          credentials: state.credentials.map((item) =>
            item.target === target ? { ...item, secret: credential.secret } : item
          )
        }))
      } catch (error) {
        fail(error, tStatic('readCredSecretFailed'))
      }
    },

    deleteCredential: async (target) => {
      try {
        await call('credentials.delete', { target })
        get().toast('success', tStatic('credDeleted'))
        await get().loadCredentials()
      } catch (error) {
        fail(error, tStatic('deleteCredFailed'))
      }
    },

    clearGithubCredentials: async () => {
      try {
        const result = await call<{ credentials: Credential[] }>('credentials.clearGithub')
        set({ credentials: result.credentials })
        get().toast('success', tStatic('clearGithubDone'))
      } catch (error) {
        fail(error, tStatic('clearGithubFailed'))
      }
    },

    clearBinding: async () => {
      setLoading('credentials', true)
      try {
        await call('system.clearBinding')
        get().toast('success', tStatic('clearBindingDone'))
        await get().loadCredentials()
        await get().loadProxies()
      } catch (error) {
        fail(error, tStatic('clearBindingFailed'))
      } finally {
        setLoading('credentials', false)
      }
    },

    storeCredential: async (target, userName, secret) => {
      try {
        await call('credentials.store', { target, userName, secret })
        get().toast('success', tStatic('credSaved'))
        await get().loadCredentials()
      } catch (error) {
        fail(error, tStatic('saveCredFailed'))
      }
    },

    loadProxies: async () => {
      setLoading('proxies', true)
      try {
        const [git, system] = await Promise.all([
          call<GitProxyState>('proxy.git.get'),
          call<SystemProxyState>('proxy.system.get')
        ])
        set({ gitProxy: git, systemProxy: system })
      } catch (error) {
        fail(error, tStatic('readProxiesFailed'))
      } finally {
        setLoading('proxies', false)
      }
    },

    setGitProxy: async (url) => {
      try {
        const result = await call<GitProxyState>('proxy.git.set', { url })
        set({ gitProxy: result })
        get().toast('success', tStatic('gitProxySaved'))
      } catch (error) {
        fail(error, tStatic('setGitProxyFailed'))
      }
    },

    clearGitProxy: async () => {
      try {
        const result = await call<GitProxyState>('proxy.git.clear')
        set({ gitProxy: result })
        get().toast('success', tStatic('gitProxyCleared'))
      } catch (error) {
        fail(error, tStatic('clearGitProxyFailed'))
      }
    },

    setSystemProxy: async (server) => {
      try {
        const result = await call<SystemProxyState>('proxy.system.set', { server })
        set({ systemProxy: result })
        get().toast('success', tStatic('systemProxySaved'))
      } catch (error) {
        fail(error, tStatic('setSystemProxyFailed'))
      }
    },

    clearSystemProxy: async () => {
      try {
        const result = await call<SystemProxyState>('proxy.system.clear')
        set({ systemProxy: result })
        get().toast('success', tStatic('systemProxyCleared'))
      } catch (error) {
        fail(error, tStatic('clearSystemProxyFailed'))
      }
    },

    loadSsh: async () => {
      setLoading('ssh', true)
      try {
        const ssh = await call<SshInfo>('ssh.list')
        set({ ssh })
      } catch (error) {
        fail(error, tStatic('readSshFailed'))
      } finally {
        setLoading('ssh', false)
      }
    },

    generateSshKey: async (keyPath, comment, overwrite) => {
      setLoading('ssh', true)
      try {
        const result = await call<{ publicKey: string; publicPath: string }>('ssh.generate', {
          keyPath,
          comment,
          overwrite
        })
        get().toast('success', tStatic('sshKeyGenerated'))
        await get().loadSsh()
        return result
      } catch (error) {
        fail(error, tStatic('sshKeyGenFailed'))
        return null
      } finally {
        setLoading('ssh', false)
      }
    },

    saveSshConfig: async (host, hostName, user, identityFile) => {
      try {
        await call('ssh.config.upsert', { host, hostName, user, identityFile })
        get().toast('success', tStatic('sshConfigSaved'))
        await get().loadSsh()
        return true
      } catch (error) {
        fail(error, tStatic('sshConfigSaveFailed'))
        return false
      }
    },

    testSsh: async (host) => {
      try {
        const result = await call<{ success: boolean; output: string }>('ssh.test', { host })
        get().toast(
          result.success ? 'success' : 'error',
          tStatic(result.success ? 'sshConnected' : 'sshConnectFailed'),
          result.output
        )
        return result
      } catch (error) {
        fail(error, tStatic('sshTestFailed'))
        return null
      }
    },

    testGithub: async (token) => {
      setLoading('github', true)
      try {
        const user = await call<GitHubUser>('github.test', { token })
        get().toast('success', tStatic('githubConnected', { login: user.login }))
        return user
      } catch (error) {
        fail(error, tStatic('githubConnectFailed'))
        return null
      } finally {
        setLoading('github', false)
      }
    },

    listGithubRepos: async (token) => {
      setLoading('github', true)
      try {
        const result = await call<{ repos: GitHubRepo[] }>('github.listRepos', { token })
        return result.repos
      } catch (error) {
        fail(error, tStatic('listGithubReposFailed'))
        return []
      } finally {
        setLoading('github', false)
      }
    },

    createGithubRepo: async (params) => {
      setLoading('github', true)
      try {
        const repo = await call<GitHubRepo>('github.createRepo', params)
        get().toast('success', tStatic('githubRepoCreated', { name: repo.fullName }))
        return repo
      } catch (error) {
        fail(error, tStatic('createGithubRepoFailed'))
        return null
      } finally {
        setLoading('github', false)
      }
    }
  }
})
