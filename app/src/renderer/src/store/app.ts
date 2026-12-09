import { create } from 'zustand'
import { applyLanguage, normalizeLanguage, tStatic } from '@/lib/i18n'
import type {
  Account,
  AgentAcpProbeResult,
  AgentAttachment,
  AgentAutonomy,
  AgentConfigOption,
  AgentCoordinatorRun,
  AgentExtension,
  AgentExtensionDetectStatus,
  AgentHubTab,
  AgentPlan,
  AgentTask,
  AgentUsageRecord,
  AppConfig,
  AppearanceSettings,
  Branch,
  Credential,
  EnvQuickSetupAccountParams,
  EnvQuickSetupAccountResult,
  EnvStatus,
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
  TerminalAppearanceSettings,
  TerminalTab,
  Theme,
  ThemeCombo,
  ToastItem,
  WorktreeInfo,
  WorkspaceTab
} from '@/types/api'
import {
  DEFAULT_APPEARANCE,
  applyThemeAndAppearance,
  normalizeAppearance,
  normalizeHex,
  resolveBaseThemeSwitch
} from '@/lib/appearance'
import { normalizeTerminalAppearance } from '@/lib/terminalAppearance'
import {
  clearThreadSnapshot,
  prepareFollowUpContext,
  threadIdOf
} from '@/lib/agentContext'
import { remapTerminalLayout, type TerminalLayoutNode } from '@/lib/terminalLayout'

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
  | 'terminal'
  | 'env'

function call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return window.api.invoke<T>(method, params)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function notifyDesktop(title: string, body: string): void {
  try {
    if (typeof Notification === 'undefined') return
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') return
    const show = () => {
      try {
        new Notification(title, { body: body.slice(0, 240) })
      } catch {
        // Notifications may be blocked by the host.
      }
    }
    if (Notification.permission === 'granted') {
      show()
    } else if (Notification.permission === 'default') {
      void Notification.requestPermission().then((permission) => {
        if (permission === 'granted') show()
      })
    }
  } catch {
    // Ignore notification failures.
  }
}

const THEME_CHROME_COLORS: Record<Theme, { color: string; scheme: 'dark' | 'light' }> = {
  dark: { color: '#14161a', scheme: 'dark' },
  light: { color: '#fbfbfc', scheme: 'light' },
  sepia: { color: '#ebe4d5', scheme: 'light' }
}

let configSaveTimer: number | null = null
let configRevision = 0
let configSaveChain: Promise<void> = Promise.resolve()

function cancelPendingConfigSave(): void {
  if (configSaveTimer !== null) {
    window.clearTimeout(configSaveTimer)
    configSaveTimer = null
  }
}

function enqueueConfigSave(
  rev: number,
  getLatest: () => AppConfig | null,
  onSynced: (saved: AppConfig) => void,
  onFailed: (error: unknown) => void
): Promise<void> {
  const run = configSaveChain.then(async () => {
    const latest = getLatest()
    if (!latest) return
    try {
      const payload = await call<{ config: AppConfig }>('config.save', { config: latest })
      if (rev === configRevision) {
        onSynced(payload.config)
      }
    } catch (error) {
      onFailed(error)
    }
  })
  configSaveChain = run.catch(() => {})
  return run
}

function applyTheme(theme: Theme, appearance?: Partial<AppearanceSettings> | null): void {
  const { color } = THEME_CHROME_COLORS[theme] ?? THEME_CHROME_COLORS.dark
  applyThemeAndAppearance(theme, appearance)
  const effectiveChrome =
    appearance?.customPaletteEnabled && normalizeHex(appearance.bgColor)
      ? normalizeHex(appearance.bgColor)
      : color
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', effectiveChrome)
  window.api.setTheme(theme)
}

type RepoRefreshHistory = boolean | 'ifHeadChanged'
type RepoRefreshScope = 'status' | 'bundle'

interface RepoRefreshOptions {
  history?: RepoRefreshHistory
  force?: boolean
  scope?: RepoRefreshScope
}

function mergeRefreshHistory(current: RepoRefreshHistory, next: RepoRefreshHistory): RepoRefreshHistory {
  if (current === true || next === true) return true
  if (current === 'ifHeadChanged' || next === 'ifHeadChanged') return 'ifHeadChanged'
  return false
}

function mergeRefreshScope(current: RepoRefreshScope, next: RepoRefreshScope): RepoRefreshScope {
  return current === 'bundle' || next === 'bundle' ? 'bundle' : 'status'
}

interface PendingMutation {
  method: string
  params: Record<string, unknown>
  successTitle: string
  options: { history?: boolean; refreshInfo?: boolean; scope?: RepoRefreshScope }
  path: string
}

interface ConflictUndoEntry {
  path: string
  file: string
}

interface SplitChunkDraft {
  repoPath: string
  file: string
  patch: string
  hunkHeader: string
  sourceStaged: boolean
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
  worktrees: WorktreeInfo[]
}

const OPEN_REPOS_STORAGE_KEY = 'gitmanager.openRepos.v1'
let tabsClosedPreference = false

function loadPersistedOpenRepos(): { openRepoPaths: string[]; selectedRepoPath: string } {
  try {
    const raw = window.localStorage.getItem(OPEN_REPOS_STORAGE_KEY)
    if (!raw) return { openRepoPaths: [], selectedRepoPath: '' }
    const parsed = JSON.parse(raw) as {
      openRepoPaths?: unknown
      selectedRepoPath?: unknown
      tabsClosed?: unknown
    }
    const openRepoPaths = Array.isArray(parsed.openRepoPaths)
      ? parsed.openRepoPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : []
    const selectedRepoPath = typeof parsed.selectedRepoPath === 'string' ? parsed.selectedRepoPath : ''
    tabsClosedPreference = parsed.tabsClosed === true
    const uniqueOpen = [...new Set(openRepoPaths)]
    if (selectedRepoPath && !uniqueOpen.includes(selectedRepoPath)) {
      uniqueOpen.push(selectedRepoPath)
    }
    return { openRepoPaths: uniqueOpen, selectedRepoPath }
  } catch {
    tabsClosedPreference = false
    return { openRepoPaths: [], selectedRepoPath: '' }
  }
}

function persistOpenRepos(
  openRepoPaths: string[],
  selectedRepoPath: string,
  tabsClosed = false
): void {
  tabsClosedPreference = tabsClosed
  try {
    window.localStorage.setItem(
      OPEN_REPOS_STORAGE_KEY,
      JSON.stringify({ openRepoPaths, selectedRepoPath, tabsClosed })
    )
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

const REPOS_CACHE_KEY = 'gitmanager.repos.v1'
const AGENT_USAGE_KEY = 'gitmanager.agentUsage.v1'
const AGENT_TASK_HISTORY_KEY = 'gitmanager.agentTaskHistory.v1'
const AGENT_MODEL_CACHE_KEY = 'gitmanager.agentModelCache.v1'
const AGENT_FUSION_HISTORY_KEY = 'gitmanager.agentFusionHistory.v1'
const AGENT_AUTONOMY_KEY = 'gitmanager.agentAutonomy.v1'
const TERMINAL_STATE_KEY = 'gitmanager.terminalState.v1'
const cancelledAgentPlans = new Set<string>()
const cancelledCoordinators = new Set<string>()

interface SavedTerminalState {
  tabs: TerminalTab[]
  activeByRepo: Record<string, string>
  layouts: Record<string, TerminalLayoutNode | null>
}

function loadTerminalState(): SavedTerminalState | null {
  try {
    const raw = window.localStorage.getItem(TERMINAL_STATE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SavedTerminalState
    if (!parsed || !Array.isArray(parsed.tabs)) return null
    return {
      tabs: parsed.tabs.filter(
        (tab) =>
          tab &&
          typeof tab.id === 'string' &&
          typeof tab.repoPath === 'string' &&
          typeof tab.shell === 'string'
      ),
      activeByRepo:
        parsed.activeByRepo && typeof parsed.activeByRepo === 'object'
          ? parsed.activeByRepo
          : {},
      layouts:
        parsed.layouts && typeof parsed.layouts === 'object' ? parsed.layouts : {}
    }
  } catch {
    return null
  }
}

const initialTerminalState = loadTerminalState()

let terminalPersistTimer: number | null = null
function scheduleTerminalStatePersist(
  tabs: TerminalTab[],
  activeByRepo: Record<string, string>,
  layouts: Record<string, TerminalLayoutNode | null>
): void {
  if (typeof window === 'undefined') return
  if (terminalPersistTimer !== null) window.clearTimeout(terminalPersistTimer)
  terminalPersistTimer = window.setTimeout(() => {
    terminalPersistTimer = null
    try {
      if (tabs.length === 0) {
        window.localStorage.removeItem(TERMINAL_STATE_KEY)
        return
      }
      const payload: SavedTerminalState = {
        tabs: tabs.slice(0, 32).map((tab) => ({
          id: tab.id,
          repoPath: tab.repoPath,
          title: tab.title,
          shell: tab.shell,
          cwd: tab.cwd,
          running: tab.running,
          createdAt: tab.createdAt
        })),
        activeByRepo,
        layouts
      }
      window.localStorage.setItem(TERMINAL_STATE_KEY, JSON.stringify(payload))
    } catch {
      // Ignore storage quota/restrictions.
    }
  }, 250)
}

function loadAgentAutonomy(): AgentAutonomy {
  try {
    const raw = window.localStorage.getItem(AGENT_AUTONOMY_KEY)
    if (raw === 'collaborate' || raw === 'auto' || raw === 'unattended') return raw
  } catch {
    // Ignore storage restrictions.
  }
  return 'auto'
}

function persistAgentAutonomy(value: AgentAutonomy): void {
  try {
    window.localStorage.setItem(AGENT_AUTONOMY_KEY, value)
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function isCachedRepo(value: unknown): value is RepoInfo {
  if (!value || typeof value !== 'object') return false
  const repo = value as Partial<RepoInfo>
  return typeof repo.path === 'string' && typeof repo.name === 'string'
}

function loadCachedRepos(): RepoInfo[] {
  try {
    const raw = window.localStorage.getItem(REPOS_CACHE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(isCachedRepo) : []
  } catch {
    return []
  }
}

function persistRepos(repos: RepoInfo[]): void {
  try {
    window.localStorage.setItem(REPOS_CACHE_KEY, JSON.stringify(repos))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function loadAgentUsage(): AgentUsageRecord[] {
  try {
    const raw = window.localStorage.getItem(AGENT_USAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as AgentUsageRecord[]).slice(-2000) : []
  } catch {
    return []
  }
}

function persistAgentUsage(records: AgentUsageRecord[]): void {
  try {
    window.localStorage.setItem(AGENT_USAGE_KEY, JSON.stringify(records.slice(-2000)))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

const AGENT_TASK_HISTORY_LIMIT = 60
const AGENT_TASK_TEXT_LIMIT = 16000

function loadAgentTaskHistory(): AgentTask[] {
  try {
    const raw = window.localStorage.getItem(AGENT_TASK_HISTORY_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const tasks: AgentTask[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const task = entry as AgentTask
      if (!task.id || !task.alias) continue
      const interrupted =
        task.status === 'queued' || task.status === 'starting' ||
        task.status === 'running' ||
        task.status === 'waiting_permission'
      tasks.push(
        interrupted
          ? {
              ...task,
              status: 'failed',
              error: task.error || tStatic('agentTaskInterruptedNotice'),
              pendingPermission: null,
              updatedAt: new Date().toISOString()
            }
          : task
      )
    }
    return tasks
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, AGENT_TASK_HISTORY_LIMIT)
  } catch {
    return []
  }
}

let taskHistoryTimer: number | null = null

function persistAgentTaskHistory(tasks: AgentTask[]): void {
  if (taskHistoryTimer !== null) window.clearTimeout(taskHistoryTimer)
  taskHistoryTimer = window.setTimeout(() => {
    taskHistoryTimer = null
    try {
      const compact = tasks.slice(0, AGENT_TASK_HISTORY_LIMIT).map((task) => ({
        ...task,
        outputText: (task.outputText ?? '').slice(0, AGENT_TASK_TEXT_LIMIT),
        thoughtText: (task.thoughtText ?? '').slice(0, AGENT_TASK_TEXT_LIMIT),
        steps: (task.steps ?? []).slice(-80),
        pendingPermission: null
      }))
      window.localStorage.setItem(AGENT_TASK_HISTORY_KEY, JSON.stringify(compact))
    } catch {
      // Ignore storage quota or sandbox restrictions.
    }
  }, 250)
}

interface AgentModelCacheEntry {
  options: AgentConfigOption[]
  updatedAt: number
}

function loadAgentModelCache(): Record<string, AgentModelCacheEntry> {
  try {
    const raw = window.localStorage.getItem(AGENT_MODEL_CACHE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, AgentModelCacheEntry> = {}
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue
      const value = entry as Partial<AgentModelCacheEntry>
      if (!Array.isArray(value.options) || typeof value.updatedAt !== 'number') continue
      out[id] = { options: value.options, updatedAt: value.updatedAt }
    }
    return out
  } catch {
    return {}
  }
}

function persistAgentModelCache(cache: Record<string, AgentModelCacheEntry>): void {
  try {
    window.localStorage.setItem(AGENT_MODEL_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function cacheAgentModels(id: string, options: AgentConfigOption[], updatedAt: number): void {
  const cache = loadAgentModelCache()
  if (options.length === 0) delete cache[id]
  else cache[id] = { options, updatedAt }
  persistAgentModelCache(cache)
}

function removeAgentModelsCache(id: string): void {
  const cache = loadAgentModelCache()
  if (!(id in cache)) return
  delete cache[id]
  persistAgentModelCache(cache)
}

function loadAgentFusionHistory(): AgentCoordinatorRun[] {
  try {
    const raw = window.localStorage.getItem(AGENT_FUSION_HISTORY_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is AgentCoordinatorRun => Boolean(item && typeof item === 'object' && item.id))
      .map((run) =>
        run.status === 'running'
          ? {
              ...run,
              status: 'failed' as const,
              summary:
                run.summary ||
                'Fusion run was interrupted by app exit（应用退出，Fusion 运行已中断）'
            }
          : run
      )
      .slice(0, 20)
  } catch {
    return []
  }
}

function persistAgentFusionHistory(runs: AgentCoordinatorRun[]): void {
  try {
    const compact = runs.slice(0, 20).map((run) => ({
      ...run,
      rounds: (run.rounds ?? []).slice(-12),
      summary: (run.summary ?? '').slice(0, 12000)
    }))
    window.localStorage.setItem(AGENT_FUSION_HISTORY_KEY, JSON.stringify(compact))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

const initialAgentModelCache = loadAgentModelCache()

interface AppState {
  config: AppConfig | null
  system: SystemInfo | null
  version: string
  repos: RepoInfo[]
  openRepoPaths: string[]
  repoSnapshots: Record<string, RepoWorkspaceSnapshot>
  selectedRepoPath: string
  activePage: PageId
  agentHubTab: AgentHubTab
  terminalFullscreen: boolean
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
  worktrees: WorktreeInfo[]
  splitChunkDraft: SplitChunkDraft | null
  worktreeDialogOpen: boolean
  lockIssue: RepoLockStatus | null
  pendingMutation: PendingMutation | null
  terminalTabs: TerminalTab[]
  terminalActiveByRepo: Record<string, string>
  terminalLayoutByRepo: Record<string, TerminalLayoutNode | null>
  terminalRestorePending: boolean
  conflictUndoStack: ConflictUndoEntry[]
  credentials: Credential[]
  ssh: SshInfo | null
  gitProxy: GitProxyState
  systemProxy: SystemProxyState
  loading: Partial<Record<LoadingKey, boolean>>
  toasts: ToastItem[]
  paletteOpen: boolean
  bootError: string
  envStatus: EnvStatus | null
  envSetupOpen: boolean
  envBannerDismissed: boolean

  extensionStatuses: Record<string, AgentExtensionDetectStatus>
  extensionProbes: Record<string, AgentAcpProbeResult>
  extensionModels: Record<string, AgentConfigOption[]>
  extensionModelsUpdatedAt: Record<string, number>
  extensionModelsError: Record<string, string>
  detectingExtensions: boolean
  probingExtensionId: string
  loadingModels: Record<string, boolean>
  agentTasks: AgentTask[]
  agentUsageHistory: AgentUsageRecord[]
  agentPlans: AgentPlan[]
  agentCoordinator: AgentCoordinatorRun | null
  agentFusionHistory: AgentCoordinatorRun[]
  agentDispatchOpen: boolean
  agentDispatchPrefill: string
  agentDrawerOpen: boolean
  workspaceAgentFloatOpen: boolean
  agentAutonomy: AgentAutonomy

  setEnvSetupOpen: (open: boolean) => void
  dismissEnvBanner: () => void
  loadEnvStatus: (refresh?: boolean) => Promise<EnvStatus | null>

  detectExtensions: (id?: string) => Promise<void>
  saveExtension: (ext: AgentExtension, silent?: boolean) => Promise<boolean>
  deleteExtension: (id: string) => Promise<void>
  probeExtensionAcp: (id: string, enableOnSuccess?: boolean) => Promise<AgentAcpProbeResult | null>
  loadExtensionModels: (id: string, silent?: boolean) => Promise<AgentAcpProbeResult | null>
  setAgentDispatchOpen: (open: boolean, prefill?: string) => void
  setAgentDrawerOpen: (open: boolean) => void
  setWorkspaceAgentFloatOpen: (open: boolean) => void
  setAgentAutonomy: (value: AgentAutonomy) => void
  startAgentTask: (params: {
    aliasOrId: string
    prompt: string
    repoPath?: string
    filePath?: string
    selectedText?: string
    attachments?: AgentAttachment[]
    mcpServers?: unknown[]
    configValues?: Record<string, string>
    displayPrompt?: string
    parentId?: string
    threadId?: string
    autoApprove?: boolean
    autonomy?: AgentAutonomy
    silent?: boolean
  }) => Promise<AgentTask | null>
  followUpAgentTask: (parentId: string, prompt: string, attachments?: AgentAttachment[]) => Promise<AgentTask | null>
  runAgentPlan: (params: {
    name: string
    steps: Array<{ alias: string; prompt: string }>
    repoPath: string
    passPrevious: boolean
  }) => Promise<string | null>
  cancelAgentPlan: (planId: string) => void
  runAgentCoordinator: (params: {
    brainAlias: string
    workerAliases: string[]
    goal: string
    repoPath: string
    maxRounds: number
    useMcp?: boolean
    difficulty?: 'light' | 'standard' | 'heavy'
    brainConfigValues?: Record<string, string>
    workerConfigValues?: Record<string, Record<string, string>>
    attachments?: AgentAttachment[]
  }) => Promise<string | null>
  cancelAgentCoordinator: () => void
  refreshAgentTasks: () => Promise<void>
  clearAgentSessionHistory: (repoPath?: string) => Promise<number>
  respondAgentPermission: (taskId: string, outcome: 'selected' | 'cancelled' | 'auto', optionId?: string) => Promise<void>
  cancelAgentTask: (id: string) => Promise<void>
  handleAgentTaskEvent: (payload: { event: string; task: AgentTask }) => void
  recordAgentUsage: (task: AgentTask) => void
  setupGitDefaults: (params?: {
    userName?: string
    userEmail?: string
    credentialHelper?: string
    defaultBranch?: string
    applyRecommended?: boolean
  }) => Promise<boolean>
  quickSetupAccount: (
    params: EnvQuickSetupAccountParams
  ) => Promise<EnvQuickSetupAccountResult | null>
  runInTerminal: (command: string) => Promise<boolean>

  bootstrap: () => Promise<void>
  setActivePage: (page: PageId) => void
  setAgentHubTab: (tab: AgentHubTab) => void
  setTerminalFullscreen: (fullscreen: boolean) => void
  toggleTerminalFullscreen: () => void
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
  updateTerminalAppearance: (
    patch: Partial<TerminalAppearanceSettings>,
    options?: { saveNow?: boolean }
  ) => Promise<void>
  switchBaseTheme: (theme: Theme) => Promise<void>
  updateAppearance: (
    patch: Partial<AppearanceSettings>,
    options?: { saveNow?: boolean }
  ) => Promise<void>
  setBackgroundFromPath: (sourcePath: string) => Promise<void>
  uploadBackgroundFile: (file: File) => Promise<void>
  uploadTerminalBackground: (file: File) => Promise<void>
  clearBackground: () => Promise<void>
  applyThemeScheme: (
    theme: Theme,
    appearancePatch: Partial<AppearanceSettings>,
    options?: { preserveBackground?: boolean }
  ) => Promise<void>
  saveThemeCombo: (name: string) => Promise<boolean>
  applyThemeCombo: (combo: ThemeCombo) => Promise<void>
  deleteThemeCombo: (id: string) => Promise<void>
  resetAppearance: () => Promise<void>
  updateScanRoots: (roots: string[]) => Promise<void>

  scanRepos: (roots?: string[], options?: { silent?: boolean }) => Promise<void>
  selectRepo: (path: string) => Promise<void>
  closeRepoTab: (path: string) => Promise<void>
  switchRepoTabByOffset: (delta: -1 | 1) => Promise<void>
  refreshRepo: (options?: RepoRefreshOptions) => Promise<void>
  refreshHistory: (filter?: string, options?: { full?: boolean }) => Promise<void>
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
  addWorktree: (params: {
    branch: string
    baseRef?: string
    targetPath?: string
    createBranch?: boolean
    accountId?: string
    openAfter?: boolean
  }) => Promise<string | null>
  removeWorktree: (
    targetPath: string,
    opts?: { force?: boolean; deleteBranch?: boolean; branchName?: string }
  ) => Promise<boolean>
  pruneWorktrees: () => Promise<void>
  openWorktreeWorkspace: (targetPath: string) => Promise<void>
  openWorktreeTerminal: (targetPath: string) => Promise<void>
  splitPatchToWorktree: (params: {
    patch: string
    sourceStaged?: boolean
    removeFromSource?: boolean
    branch: string
    baseRef?: string
    targetPath?: string
    createBranch?: boolean
    accountId?: string
    openAfter?: boolean
  }) => Promise<string | null>
  setSplitChunkDraft: (draft: SplitChunkDraft | null) => void
  setWorktreeDialogOpen: (open: boolean) => void
  resolveConflict: (file: string, side: 'ours' | 'theirs') => Promise<boolean>
  saveConflictResolution: (file: string, content: string) => Promise<boolean>
  undoConflictResolution: (file?: string) => Promise<boolean>
  createTerminal: (
    repoPath: string,
    cols: number,
    rows: number,
    shell?: string
  ) => Promise<string | null>
  closeTerminal: (id: string) => Promise<void>
  closeRepoTerminals: (repoPath: string) => Promise<void>
  restoreTerminals: () => Promise<void>
  setActiveTerminal: (repoPath: string, id: string) => void
  setTerminalLayout: (repoPath: string, layout: TerminalLayoutNode | null) => void
  updateTerminalLayout: (
    repoPath: string,
    updater: (current: TerminalLayoutNode | null) => TerminalLayoutNode | null
  ) => void
  markTerminalExited: (id: string) => void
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
    method: string,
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

  const persistedRepos = loadPersistedOpenRepos()
  const cachedRepos = loadCachedRepos()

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
    config: null,
    system: null,
    version: '0.1.5',
    repos: cachedRepos,
    openRepoPaths: persistedRepos.openRepoPaths,
    repoSnapshots: {},
    selectedRepoPath: persistedRepos.selectedRepoPath,
    activePage: 'workspace',
    agentHubTab: 'workbench',
    terminalFullscreen: false,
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
    worktrees: [],
    splitChunkDraft: null,
    worktreeDialogOpen: false,
    lockIssue: null,
    pendingMutation: null,
    terminalTabs: [],
    terminalActiveByRepo: {},
    terminalLayoutByRepo: {},
    terminalRestorePending: Boolean(initialTerminalState?.tabs.length),
    conflictUndoStack: [],
    credentials: [],
    ssh: null,
    gitProxy: { http: '', https: '' },
    systemProxy: { enabled: false, server: '', autoConfig: '', rawEnabled: 0 },
    loading: {},
    toasts: [],
    paletteOpen: false,
    bootError: '',
    envStatus: null,
    envSetupOpen: false,
    envBannerDismissed: false,
    extensionStatuses: {},
    extensionProbes: {},
    extensionModels: Object.fromEntries(
      Object.entries(initialAgentModelCache).map(([id, entry]) => [id, entry.options])
    ),
    extensionModelsUpdatedAt: Object.fromEntries(
      Object.entries(initialAgentModelCache).map(([id, entry]) => [id, entry.updatedAt])
    ),
    extensionModelsError: {},
    detectingExtensions: false,
    probingExtensionId: '',
    loadingModels: {},
    agentTasks: loadAgentTaskHistory(),
    agentUsageHistory: loadAgentUsage(),
    agentPlans: [],
    agentCoordinator: null,
    agentFusionHistory: loadAgentFusionHistory(),
    agentDispatchOpen: false,
    agentDispatchPrefill: '',
    agentDrawerOpen: false,
    workspaceAgentFloatOpen: false,
    agentAutonomy: loadAgentAutonomy(),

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
        applyTheme(normalizedConfig.settings.theme, normalizedConfig.settings.appearance)
        applyLanguage(normalizedConfig.settings.language)
        if (tabsClosedPreference) {
          set({ activePage: 'repos' })
        } else {
          const first = get().repos[0]
          if (!get().selectedRepoPath && first) {
            const nextTabs = get().openRepoPaths.includes(first.path)
              ? get().openRepoPaths
              : [...get().openRepoPaths, first.path]
            set({ selectedRepoPath: first.path, openRepoPaths: nextTabs })
            persistOpenRepos(nextTabs, first.path, false)
          }
        }
        // Defer full environment probe (winget, gh, ssh, fonts) so initial paint stays responsive.
        const win = window as Window & {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        }
        window.setTimeout(() => {
          if (get().envStatus || get().loading.env) return
          if (typeof win.requestIdleCallback === 'function') {
            win.requestIdleCallback(() => {
              if (!get().envStatus && !get().loading.env) {
                void get().loadEnvStatus(false)
              }
            }, { timeout: 1200 })
          } else {
            void get().loadEnvStatus(false)
          }
        }, 1200)
      } catch (error) {
        set({ bootError: errorMessage(error) })
        fail(error, tStatic('initFailed'))
      } finally {
        setLoading('bootstrap', false)
      }
    },

    setActivePage: (page) =>
      set((state) => ({
        activePage: page,
        terminalFullscreen: page === 'terminal' ? state.terminalFullscreen : false
      })),
    setAgentHubTab: (tab) => {
      const legacy: Record<string, AgentHubTab> = {
        scheduler: 'workbench',
        extensions: 'setup'
      }
      set({ agentHubTab: legacy[tab] ?? tab })
    },
    setTerminalFullscreen: (fullscreen) => set({ terminalFullscreen: fullscreen }),
    toggleTerminalFullscreen: () =>
      set((state) => ({ terminalFullscreen: !state.terminalFullscreen })),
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
        applyTheme(normalizedConfig.settings.theme, normalizedConfig.settings.appearance)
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
      cancelPendingConfigSave()
      const rev = ++configRevision
      const nextAppearance =
        patch.theme !== undefined && patch.appearance === undefined
          ? resolveBaseThemeSwitch(patch.theme, config.settings.appearance)
          : patch.appearance !== undefined
            ? normalizeAppearance(patch.appearance)
            : config.settings.appearance
      const next: AppConfig = {
        ...config,
        settings: {
          ...config.settings,
          ...patch,
          appearance: nextAppearance
        }
      }
      set({ config: next })
      if (patch.theme !== undefined || patch.appearance !== undefined) {
        applyTheme(next.settings.theme, next.settings.appearance)
      }
      if (patch.language) applyLanguage(normalizeLanguage(patch.language))
      await enqueueConfigSave(
        rev,
        () => get().config,
        (saved) => {
          const normalizedSaved: AppConfig = {
            ...saved,
            settings: {
              ...saved.settings,
              language: normalizeLanguage(saved.settings.language)
            }
          }
          set({ config: normalizedSaved })
          applyTheme(normalizedSaved.settings.theme, normalizedSaved.settings.appearance)
          applyLanguage(normalizedSaved.settings.language)
        },
        (error) => fail(error, tStatic('saveSettingsFailed'))
      )
    },

    updateTerminalAppearance: async (patch, options) => {
      const config = get().config
      if (!config) return
      cancelPendingConfigSave()
      const rev = ++configRevision
      const nextTerminalAppearance = normalizeTerminalAppearance({
        ...normalizeTerminalAppearance(config.settings.terminalAppearance),
        ...patch
      })
      const next: AppConfig = {
        ...config,
        settings: {
          ...config.settings,
          terminalAppearance: nextTerminalAppearance
        }
      }
      set({ config: next })

      const flush = () =>
        enqueueConfigSave(
          rev,
          () => get().config,
          (saved) => set({ config: saved }),
          (error) => fail(error, tStatic('saveSettingsFailed'))
        )

      if (options?.saveNow) {
        await flush()
        return
      }
      configSaveTimer = window.setTimeout(() => {
        configSaveTimer = null
        void flush()
      }, 260)
    },

    switchBaseTheme: async (theme) => {
      const config = get().config
      if (!config) return
      cancelPendingConfigSave()
      const rev = ++configRevision
      const prevPalette = Boolean(config.settings.appearance?.customPaletteEnabled)
      const nextAppearance = resolveBaseThemeSwitch(theme, config.settings.appearance)
      const next: AppConfig = {
        ...config,
        settings: {
          ...config.settings,
          theme,
          appearance: nextAppearance
        }
      }
      set({ config: next })
      applyTheme(theme, nextAppearance)
      if (prevPalette) {
        get().toast('info', tStatic('switchedToBaseThemeTitle'), tStatic('switchedToBaseThemeDesc'))
      }
      await enqueueConfigSave(
        rev,
        () => get().config,
        (saved) => {
          set({ config: saved })
          applyTheme(saved.settings.theme, saved.settings.appearance)
        },
        (error) => fail(error, tStatic('switchThemeFailed'))
      )
    },

    updateAppearance: async (patch, options) => {
      const config = get().config
      if (!config) return
      const nextAppearance = normalizeAppearance({
        ...normalizeAppearance(config.settings.appearance),
        ...patch
      })
      const next: AppConfig = {
        ...config,
        settings: {
          ...config.settings,
          appearance: nextAppearance
        }
      }
      const rev = ++configRevision
      set({ config: next })
      applyTheme(next.settings.theme, nextAppearance)

      const flush = () =>
        enqueueConfigSave(
          rev,
          () => get().config,
          (saved) => {
            set({ config: saved })
            applyTheme(saved.settings.theme, saved.settings.appearance)
          },
          (error) => fail(error, tStatic('saveAppearanceFailed'))
        )

      cancelPendingConfigSave()
      if (options?.saveNow) {
        await flush()
        return
      }
      configSaveTimer = window.setTimeout(() => {
        configSaveTimer = null
        void flush()
      }, 260)
    },

    setBackgroundFromPath: async (sourcePath) => {
      try {
        cancelPendingConfigSave()
        configRevision++
        const payload = await call<{ config: AppConfig }>('appearance.setBackground', {
          sourcePath,
          path: sourcePath
        })
        set({ config: payload.config })
        applyTheme(payload.config.settings.theme, payload.config.settings.appearance)
        get().toast('success', tStatic('bgUpdated'))
      } catch (error) {
        fail(error, tStatic('setBgFailed'))
      }
    },

    uploadBackgroundFile: async (file) => {
      try {
        cancelPendingConfigSave()
        configRevision++
        const payload = await window.api.uploadBackground(file)
        const nextConfig = payload.config as AppConfig
        set({ config: nextConfig })
        applyTheme(nextConfig.settings.theme, nextConfig.settings.appearance)
        get().toast('success', tStatic('bgUploaded'))
      } catch (error) {
        fail(error, tStatic('uploadBgFailed'))
      }
    },

    uploadTerminalBackground: async (file) => {
      try {
        cancelPendingConfigSave()
        configRevision++
        const payload = await window.api.uploadTerminalBackground(file)
        set({ config: payload.config as AppConfig })
        get().toast('success', tStatic('terminalBgUpdated'))
      } catch (error) {
        fail(error, tStatic('terminalBgUploadFailed'))
      }
    },

    clearBackground: async () => {
      try {
        cancelPendingConfigSave()
        configRevision++
        const payload = await call<{ config: AppConfig }>('appearance.clearBackground')
        set({ config: payload.config })
        applyTheme(payload.config.settings.theme, payload.config.settings.appearance)
        get().toast('success', tStatic('bgCleared'))
      } catch (error) {
        fail(error, tStatic('clearBgFailed'))
      }
    },

    applyThemeScheme: async (theme, appearancePatch, options) => {
      const config = get().config
      if (!config) return
      cancelPendingConfigSave()
      const rev = ++configRevision
      const current = normalizeAppearance(config.settings.appearance)
      const keepBg = Boolean(options?.preserveBackground && current.backgroundImage)
      const nextAppearance = normalizeAppearance({
        ...DEFAULT_APPEARANCE,
        ...appearancePatch,
        ...(keepBg
          ? {
              backgroundImage: current.backgroundImage,
              backgroundFit: current.backgroundFit,
              backgroundOpacity: current.backgroundOpacity,
              backgroundBlur: current.backgroundBlur
            }
          : {})
      })
      const next: AppConfig = {
        ...config,
        settings: {
          ...config.settings,
          theme,
          appearance: nextAppearance
        }
      }
      set({ config: next })
      applyTheme(theme, nextAppearance)
      await enqueueConfigSave(
        rev,
        () => get().config,
        (saved) => {
          set({ config: saved })
          applyTheme(saved.settings.theme, saved.settings.appearance)
          get().toast('success', tStatic(keepBg ? 'schemeColorsApplied' : 'schemeApplied'))
        },
        (error) => fail(error, tStatic('applySchemeFailed'))
      )
    },

    saveThemeCombo: async (name) => {
      const config = get().config
      if (!config) return false
      const trimmed = name.trim()
      if (!trimmed) {
        get().toast('error', tStatic('comboNameRequired'))
        return false
      }
      try {
        cancelPendingConfigSave()
        const rev = ++configRevision
        const payload = await call<{ combo: ThemeCombo; config: AppConfig }>(
          'appearance.saveCombo',
          {
            name: trimmed,
            theme: config.settings.theme,
            appearance: normalizeAppearance(config.settings.appearance)
          }
        )
        if (rev === configRevision) {
          set({ config: payload.config })
          applyTheme(payload.config.settings.theme, payload.config.settings.appearance)
        }
        get().toast('success', tStatic('comboSaved', { name: payload.combo.name }))
        return true
      } catch (error) {
        fail(error, tStatic('saveComboFailed'))
        return false
      }
    },

    applyThemeCombo: async (combo) => {
      const config = get().config
      if (!config) return
      cancelPendingConfigSave()
      const rev = ++configRevision
      const nextAppearance = normalizeAppearance(combo.appearance)
      const next: AppConfig = {
        ...config,
        settings: {
          ...config.settings,
          theme: combo.theme,
          appearance: nextAppearance
        }
      }
      set({ config: next })
      applyTheme(combo.theme, nextAppearance)
      await enqueueConfigSave(
        rev,
        () => get().config,
        (saved) => {
          set({ config: saved })
          applyTheme(saved.settings.theme, saved.settings.appearance)
          get().toast('success', tStatic('comboApplied', { name: combo.name }))
        },
        (error) => fail(error, tStatic('applyComboFailed'))
      )
    },

    deleteThemeCombo: async (id) => {
      try {
        cancelPendingConfigSave()
        const rev = ++configRevision
        const payload = await call<{ config: AppConfig }>('appearance.deleteCombo', { id })
        if (rev === configRevision) {
          set({ config: payload.config })
        }
        get().toast('success', tStatic('comboDeleted'))
      } catch (error) {
        fail(error, tStatic('deleteComboFailed'))
      }
    },

    resetAppearance: async () => {
      const config = get().config
      if (!config) return
      cancelPendingConfigSave()
      const rev = ++configRevision
      const currentImg = config.settings.appearance?.backgroundImage ?? ''
      let baseConfig = config
      try {
        if (currentImg && !currentImg.startsWith('preset:')) {
          const cleared = await call<{ config: AppConfig }>('appearance.clearBackground')
          baseConfig = cleared.config
        }
        const next: AppConfig = {
          ...baseConfig,
          settings: {
            ...baseConfig.settings,
            appearance: { ...DEFAULT_APPEARANCE }
          }
        }
        set({ config: next })
        applyTheme(next.settings.theme, next.settings.appearance)
        await enqueueConfigSave(
          rev,
          () => get().config,
          (saved) => {
            set({ config: saved })
            applyTheme(saved.settings.theme, saved.settings.appearance)
            get().toast('success', tStatic('defaultThemeRestored'))
          },
          (error) => fail(error, tStatic('restoreDefaultThemeFailed'))
        )
      } catch (error) {
        fail(error, tStatic('restoreDefaultThemeFailed'))
      }
    },

    updateScanRoots: async (roots) => {
      const config = get().config
      if (!config) return
      cancelPendingConfigSave()
      const rev = ++configRevision
      const next: AppConfig = { ...config, scanRoots: roots }
      set({ config: next })
      await enqueueConfigSave(
        rev,
        () => get().config,
        (saved) => {
          set({ config: saved })
        },
        (error) => fail(error, tStatic('saveScanRootsFailed'))
      )
      await get().scanRepos(roots)
    },

    scanRepos: async (roots, options) => {
      const silent = Boolean(options?.silent)
      if (!silent) setLoading('scan', true)
      try {
        const result = await call<{ repos: RepoInfo[]; count: number; roots: string[] }>(
          'repos.scan',
          roots ? { roots } : {}
        )
        persistRepos(result.repos)
        set((state) => {
          const keepClosed = tabsClosedPreference && state.openRepoPaths.length === 0
          const validPaths = new Set(result.repos.map((repo) => repo.path))
          const current = state.selectedRepoPath
          const nextSelected = keepClosed
            ? ''
            : validPaths.has(current)
              ? current
              : result.repos[0]?.path ?? ''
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

    closeRepoTab: async (path) => {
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
            const prevHeadOid = sameRepo ? prevState.status?.headOid ?? '' : ''
            const prevBranch = sameRepo ? prevState.status?.branch ?? '' : ''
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

      return async (filter, options) => {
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
          const backgroundUpgrade = full && prevState.history !== null && prevState.historyFilter === nextFilter
          if (!backgroundUpgrade) setLoading('history', true)
          try {
            const history = await call<HistoryResult>('repo.history', {
              path,
              filter: nextFilter,
              limit
            })
            if (get().selectedRepoPath !== path) return
            const resolvedFilter =
              nextFilter === 'current' && !history.current ? 'all' : nextFilter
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

    switchAccount: async (accountId, protocol) => {
      const path = requireRepo()
      if (!path) return false
      setLoading('mutation', true)
      try {
        const res = await call<{ config?: AppConfig }>('repo.switchAccount', { path, accountId, protocol })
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

    setSplitChunkDraft: (draft) => set({ splitChunkDraft: draft }),
    setWorktreeDialogOpen: (open) => set({ worktreeDialogOpen: open }),

    openWorktreeWorkspace: async (targetPath) => {
      if (!targetPath) return
      const exists = get().repos.some(
        (item) => item.path.toLowerCase() === targetPath.toLowerCase()
      )
      if (!exists) {
        try {
          const info = await call<RepoInfo>('repo.info', { path: targetPath, includeStatus: false })
          set((state) => ({
            repos: [...state.repos.filter((r) => r.path.toLowerCase() !== info.path.toLowerCase()), info]
          }))
        } catch {
          await get().refreshReposLight()
        }
      }
      await get().selectRepo(targetPath)
      set({ activePage: 'workspace' })
    },

    openWorktreeTerminal: async (targetPath) => {
      if (!targetPath) return
      await get().openWorktreeWorkspace(targetPath)
      set({ activePage: 'terminal' })
    },

    addWorktree: async (params) => {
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
        get().toast('success', tStatic('worktreeCreatedSuccess', { branch: res.branch || params.branch }))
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

    removeWorktree: async (targetPath, opts) => {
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

    splitPatchToWorktree: async (params) => {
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
          get().toast('success', tStatic('splitHunkSuccess', { branch: res.branch || params.branch }))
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

    mergeBranch: async (target, noFf = false) => {
      return runConflictAwareOp(
        'repo.merge',
        { target, noFf },
        tStatic('branchMerged', { target }),
        tStatic('branchMergeConflict', { target })
      )
    },

    abortOperation: async (op) => {
      const method = op === 'cherry-pick' ? 'repo.cherryPick.abort' : 'repo.merge.abort'
      const label = tStatic(op === 'cherry-pick' ? 'cherryPickAborted' : 'mergeAborted')
      const ok = await runRepoMutation(method, {}, label, { history: true })
      if (ok) set({ conflictUndoStack: [] })
      return ok
    },

    continueOperation: async (op) => {
      const method = op === 'cherry-pick' ? 'repo.cherryPick.continue' : 'repo.merge.continue'
      const label = tStatic(op === 'cherry-pick' ? 'cherryPickCommitted' : 'mergeCommitted')
      const ok = await runRepoMutation(method, {}, label, { history: true })
      if (ok) set({ conflictUndoStack: [] })
      return ok
    },

    cherryPick: async (hash) => {
      return runConflictAwareOp(
        'repo.cherryPick',
        { hash },
        tStatic('cherryPickDone', { hash }),
        tStatic('cherryPickConflict', { hash })
      )
    },

    resolveConflict: async (file, side) => {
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

    saveConflictResolution: async (file, content) => {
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

    undoConflictResolution: async (file) => {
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

    restoreTerminals: async () => {
      if (!get().terminalRestorePending) return
      const saved = initialTerminalState
      if (!saved || saved.tabs.length === 0) {
        set({ terminalRestorePending: false })
        return
      }
      setLoading('terminal', true)
      try {
        let live = new Map<string, { running: boolean }>()
        try {
          const available = await window.api.terminal.list()
          live = new Map(available.map((info) => [info.id, { running: info.running }]))
        } catch {
          // Core may not be ready; recreate all sessions below.
        }
        const mapping = new Map<string, string>()
        const restoredTabs: TerminalTab[] = []
        for (const tab of saved.tabs) {
          if (restoredTabs.length >= 16) break
          const current = live.get(tab.id)
          if (current?.running) {
            mapping.set(tab.id, tab.id)
            restoredTabs.push({ ...tab, running: true })
            continue
          }
          try {
            const info = await window.api.terminal.start({
              cwd: tab.cwd || tab.repoPath,
              cols: 100,
              rows: 30,
              shell: tab.shell || 'auto'
            })
            mapping.set(tab.id, info.id)
            restoredTabs.push({
              ...tab,
              id: info.id,
              shell: info.shell || tab.shell,
              cwd: info.cwd || tab.cwd,
              running: info.running !== false
            })
          } catch {
            // Drop tabs whose shell/profile disappeared.
          }
        }
        const layouts: Record<string, TerminalLayoutNode | null> = {}
        for (const [repoPath, layout] of Object.entries(saved.layouts || {})) {
          layouts[repoPath] = layout ? remapTerminalLayout(layout, mapping) : null
        }
        const activeByRepo: Record<string, string> = {}
        for (const [repoPath, id] of Object.entries(saved.activeByRepo || {})) {
          const mapped = mapping.get(id)
          if (mapped && restoredTabs.some((tab) => tab.id === mapped)) {
            activeByRepo[repoPath] = mapped
          }
        }
        for (const tab of restoredTabs) {
          if (!activeByRepo[tab.repoPath]) activeByRepo[tab.repoPath] = tab.id
        }
        set({
          terminalTabs: restoredTabs,
          terminalLayoutByRepo: layouts,
          terminalActiveByRepo: activeByRepo,
          terminalRestorePending: false
        })
      } finally {
        setLoading('terminal', false)
        set({ terminalRestorePending: false })
      }
    },

    createTerminal: async (repoPath, cols, rows, shell) => {
      const path = repoPath || get().selectedRepoPath || get().system?.home || get().system?.cwd || ''
      if (!path) {
        get().toast('info', tStatic('selectRepoFirst'))
        return null
      }
      const limit = Math.max(1, Math.min(8, get().config?.settings.terminalLimit ?? 4))
      const repoTabs = get().terminalTabs.filter((tab) => tab.repoPath === path)
      if (repoTabs.length >= limit) {
        get().toast('info', tStatic('terminalLimitReached', { count: limit }))
        return null
      }
      setLoading('terminal', true)
      try {
        const info = await window.api.terminal.start({
          cwd: path,
          cols: Math.max(20, cols),
          rows: Math.max(5, rows),
          shell: shell || 'auto'
        })
        const usedTitles = new Set(repoTabs.map((tab) => tab.title))
        let index = 1
        while (usedTitles.has(tStatic('terminalTabTitle', { index }))) index += 1
        const tab: TerminalTab = {
          id: info.id,
          repoPath: path,
          title: tStatic('terminalTabTitle', { index }),
          shell: info.shell,
          cwd: info.cwd,
          running: info.running,
          createdAt: Date.now()
        }
        set((state) => ({
          terminalTabs: [...state.terminalTabs, tab],
          terminalActiveByRepo: {
            ...state.terminalActiveByRepo,
            [path]: tab.id
          }
        }))
        return tab.id
      } catch (error) {
        fail(error, tStatic('terminalStartFailed'))
        return null
      } finally {
        setLoading('terminal', false)
      }
    },

    closeTerminal: async (id) => {
      const tab = get().terminalTabs.find((item) => item.id === id)
      if (!tab) return
      set((state) => {
        const remaining = state.terminalTabs.filter((item) => item.id !== id)
        const sameRepo = remaining.filter((item) => item.repoPath === tab.repoPath)
        const currentActive = state.terminalActiveByRepo[tab.repoPath]
        return {
          terminalTabs: remaining,
          terminalActiveByRepo: {
            ...state.terminalActiveByRepo,
            [tab.repoPath]:
              currentActive === id ? sameRepo[sameRepo.length - 1]?.id ?? '' : currentActive
          }
        }
      })
      try {
        await window.api.terminal.close(id)
      } catch {
        // The core may already have closed the process.
      }
    },

    closeRepoTerminals: async (repoPath) => {
      const tabs = get().terminalTabs.filter((tab) => tab.repoPath === repoPath)
      if (tabs.length === 0) return
      set((state) => ({
        terminalTabs: state.terminalTabs.filter((tab) => tab.repoPath !== repoPath),
        terminalActiveByRepo: { ...state.terminalActiveByRepo, [repoPath]: '' },
        terminalLayoutByRepo: { ...state.terminalLayoutByRepo, [repoPath]: null }
      }))
      await Promise.allSettled(tabs.map((tab) => window.api.terminal.close(tab.id)))
    },

    setActiveTerminal: (repoPath, id) => {
      set((state) => ({
        terminalActiveByRepo: { ...state.terminalActiveByRepo, [repoPath]: id }
      }))
    },

    setTerminalLayout: (repoPath, layout) => {
      set((state) => ({
        terminalLayoutByRepo: { ...state.terminalLayoutByRepo, [repoPath]: layout }
      }))
    },

    updateTerminalLayout: (repoPath, updater) => {
      set((state) => ({
        terminalLayoutByRepo: {
          ...state.terminalLayoutByRepo,
          [repoPath]: updater(state.terminalLayoutByRepo[repoPath] ?? null)
        }
      }))
    },

    markTerminalExited: (id) => {
      set((state) => ({
        terminalTabs: state.terminalTabs.map((tab) =>
          tab.id === id ? { ...tab, running: false } : tab
        )
      }))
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

    setEnvSetupOpen: (open) => {
      set({ envSetupOpen: open })
      if (open && !get().envStatus) {
        void get().loadEnvStatus(false)
      }
    },

    dismissEnvBanner: () => set({ envBannerDismissed: true }),

    loadEnvStatus: async (refresh = false) => {
      setLoading('env', true)
      try {
        const status = await call<EnvStatus>('env.status', { refresh })
        set((state) => ({
          envStatus: status,
          system: state.system ? { ...state.system, git: status.git } : state.system
        }))
        return status
      } catch {
        return null
      } finally {
        setLoading('env', false)
      }
    },

    setupGitDefaults: async (params = { applyRecommended: true }) => {
      setLoading('env', true)
      try {
        await call('env.setupGit', params)
        await get().loadEnvStatus(false)
        get().toast('success', tStatic('envGitDefaultsSaved'))
        return true
      } catch (error) {
        fail(error, tStatic('envSetupGitFailed'))
        return false
      } finally {
        setLoading('env', false)
      }
    },

    quickSetupAccount: async (params) => {
      setLoading('env', true)
      try {
        const res = await call<EnvQuickSetupAccountResult>('env.quickSetupAccount', { ...params })
        set({ config: res.config })
        get().toast('success', tStatic('envQuickSetupDoneTitle'), res.warnings[0])
        await Promise.all([
          get().loadCredentials(),
          get().loadSsh(),
          get().loadEnvStatus(false)
        ])
        return res
      } catch (error) {
        fail(error, tStatic('envQuickSetupFailed'))
        return null
      } finally {
        setLoading('env', false)
      }
    },

    runInTerminal: async (command) => {
      const cleaned = command.trim()
      if (!cleaned) return false
      // Pick up CLIs installed after the app started (agy/grok/devin/npm -g).
      await call('env.status', { refresh: true }).catch(() => {})
      const targetPath =
        get().selectedRepoPath || get().system?.home || get().system?.cwd || ''
      if (!targetPath) {
        get().toast('info', tStatic('selectRepoFirst'))
        return false
      }
      const tabs = get().terminalTabs.filter((tab) => tab.repoPath === targetPath && tab.running)
      const limit = Math.max(1, Math.min(8, get().config?.settings.terminalLimit ?? 4))
      let tabId = ''
      let createdNew = false
      if (tabs.length < limit) {
        tabId = (await get().createTerminal(targetPath, 100, 30, 'auto')) ?? ''
        createdNew = Boolean(tabId)
      }
      if (!tabId && tabs.length > 0) {
        const activeId = get().terminalActiveByRepo[targetPath]
        tabId = tabs.find((tab) => tab.id === activeId)?.id ?? tabs[tabs.length - 1].id
      }
      if (!tabId) return false
      get().setActiveTerminal(targetPath, tabId)
      set({
        activePage: 'terminal',
        envSetupOpen: false,
        agentDrawerOpen: false,
        agentDispatchOpen: false
      })
      window.setTimeout(
        () => {
          void window.api.terminal.write(tabId, `${cleaned}\r`).catch(() => {})
        },
        createdNew ? 450 : 60
      )
      get().toast('info', tStatic('envCommandSentTitle'), tStatic('envCommandSentDesc'))
      return true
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
    },

    detectExtensions: async (id) => {
      set({ detectingExtensions: true })
      try {
        const res = await call<{ statuses: AgentExtensionDetectStatus[] }>('extensions.detect', id ? { id } : {})
        set((state) => {
          const next = { ...state.extensionStatuses }
          for (const st of res.statuses ?? []) next[st.id] = st
          return { extensionStatuses: next }
        })
      } catch (error) {
        fail(error)
      } finally {
        set({ detectingExtensions: false })
      }
    },

    saveExtension: async (ext, silent = false) => {
      try {
        const previous = get().config?.agentExtensions?.find((item) => item.id === ext.id)
        const commandChanged =
          Boolean(previous) &&
          (previous!.command !== ext.command ||
            JSON.stringify(previous!.acpArgs ?? []) !== JSON.stringify(ext.acpArgs ?? []))
        const res = await call<{ config: AppConfig }>('extensions.save', { extension: ext })
        set((state) => {
          if (!commandChanged) return { config: res.config }
          removeAgentModelsCache(ext.id)
          const models = { ...state.extensionModels }
          const updated = { ...state.extensionModelsUpdatedAt }
          const errors = { ...state.extensionModelsError }
          delete models[ext.id]
          delete updated[ext.id]
          delete errors[ext.id]
          return {
            config: res.config,
            extensionModels: models,
            extensionModelsUpdatedAt: updated,
            extensionModelsError: errors
          }
        })
        if (!silent) get().toast('success', tStatic('extSaveSuccess'))
        return true
      } catch (error) {
        fail(error)
        return false
      }
    },

    deleteExtension: async (id) => {
      try {
        const res = await call<{ config: AppConfig }>('extensions.delete', { id })
        removeAgentModelsCache(id)
        set((state) => {
          const models = { ...state.extensionModels }
          const updated = { ...state.extensionModelsUpdatedAt }
          const errors = { ...state.extensionModelsError }
          delete models[id]
          delete updated[id]
          delete errors[id]
          return {
            config: res.config,
            extensionModels: models,
            extensionModelsUpdatedAt: updated,
            extensionModelsError: errors
          }
        })
      } catch (error) {
        fail(error)
      }
    },

    probeExtensionAcp: async (id, enableOnSuccess = false) => {
      set({ probingExtensionId: id })
      try {
        const cwd = get().selectedRepoPath || get().system?.home || get().system?.cwd || ''
        const res = await call<AgentAcpProbeResult>('extensions.probeAcp', { id, cwd })
        set((state) => ({
          extensionProbes: { ...state.extensionProbes, [id]: res }
        }))
        if (res.ok) {
          const name = res.agentInfo?.title || res.agentInfo?.name || id
          get().toast(
            'success',
            tStatic('extProbeSuccess', { name, proto: res.protocolVersion ?? 1 })
          )
          if (enableOnSuccess) {
            const current = get().config?.agentExtensions?.find((item) => item.id === id)
            if (current) {
              await get().saveExtension(
                { ...current, acpConfigured: true, enabled: true },
                true
              )
            }
          }
        } else {
          get().toast('error', tStatic('extProbeFailed'), res.error)
        }
        return res
      } catch (error) {
        fail(error, tStatic('extProbeFailed'))
        return null
      } finally {
        set({ probingExtensionId: '' })
      }
    },

    loadExtensionModels: async (id, silent = false) => {
      if (get().loadingModels[id]) return null
      set((state) => ({
        loadingModels: { ...state.loadingModels, [id]: true },
        extensionModelsError: { ...state.extensionModelsError, [id]: '' }
      }))
      try {
        const cwd = get().selectedRepoPath || get().system?.home || get().system?.cwd || ''
        const res = await call<AgentAcpProbeResult>('extensions.models', { id, cwd })
        const options = Array.isArray(res.configOptions) ? res.configOptions : []
        const success = Boolean(res.ok) && options.length > 0
        const failureText =
          res.error || res.configError || tStatic('extModelsEmptyDesc')
        const updatedAt = Date.now()
        if (success) cacheAgentModels(id, options, updatedAt)
        set((state) => ({
          extensionProbes: { ...state.extensionProbes, [id]: res },
          extensionModels: success
            ? { ...state.extensionModels, [id]: options }
            : state.extensionModels,
          extensionModelsUpdatedAt: success
            ? { ...state.extensionModelsUpdatedAt, [id]: updatedAt }
            : state.extensionModelsUpdatedAt,
          extensionModelsError: {
            ...state.extensionModelsError,
            [id]: success ? '' : failureText
          }
        }))
        if (!res.ok) {
          if (!silent) get().toast('error', tStatic('extModelsFailed'), res.error)
        } else if (options.length === 0) {
          if (!silent) {
            get().toast(
              'info',
              tStatic('extModelsEmpty'),
              res.configError || tStatic('extModelsEmptyDesc')
            )
          }
        }
        return res
      } catch (error) {
        const message = errorMessage(error)
        set((state) => ({
          extensionModelsError: { ...state.extensionModelsError, [id]: message }
        }))
        if (!silent) fail(error, tStatic('extModelsFailed'))
        return null
      } finally {
        set((state) => {
          const loadingModels = { ...state.loadingModels }
          delete loadingModels[id]
          return { loadingModels }
        })
      }
    },

    setAgentDispatchOpen: (open, prefill) =>
      set((state) => ({
        agentDispatchOpen: open,
        agentDispatchPrefill: prefill !== undefined ? prefill : state.agentDispatchPrefill
      })),

    setAgentDrawerOpen: (open) => set({ agentDrawerOpen: open }),

    setWorkspaceAgentFloatOpen: (open) => set({ workspaceAgentFloatOpen: open }),

    setAgentAutonomy: (value) => {
      persistAgentAutonomy(value)
      set({ agentAutonomy: value })
    },

    startAgentTask: async ({ aliasOrId, prompt, repoPath, filePath, selectedText, attachments, mcpServers, configValues, displayPrompt, parentId, threadId, autoApprove, autonomy, silent }) => {
      try {
        const mode = autonomy ?? get().agentAutonomy
        const res = await call<{ task: AgentTask }>('agent.task.start', {
          alias: aliasOrId,
          prompt,
          repoPath: repoPath ?? get().selectedRepoPath ?? get().system?.cwd ?? '',
          filePath: filePath ?? '',
          selectedText: selectedText ?? '',
          attachments: attachments ?? [],
          mcpServers: mcpServers ?? [],
          configValues: configValues ?? {},
          displayPrompt: displayPrompt ?? '',
          parentId: parentId ?? '',
          threadId: threadId ?? '',
          autoApprove: autoApprove ?? mode !== 'collaborate',
          autonomy: mode
        })
        set((state) => ({
          agentTasks: [res.task, ...state.agentTasks.filter((t) => t.id !== res.task.id)],
          agentDispatchOpen: false
        }))
        persistAgentTaskHistory(get().agentTasks)
        if (!silent) {
          get().toast('info', tStatic('agentTaskStartedToast', { alias: res.task.alias }))
        }
        return res.task
      } catch (error) {
        fail(error)
        return null
      }
    },

    followUpAgentTask: async (parentId, prompt, attachments) => {
      const parent = get().agentTasks.find((task) => task.id === parentId)
      if (!parent) {
        get().toast('error', tStatic('agentTaskNotFound'))
        return null
      }
      if (
        parent.status === 'queued' || parent.status === 'starting' ||
        parent.status === 'running' ||
        parent.status === 'waiting_permission'
      ) {
        get().toast('error', tStatic('agentTaskBusy'))
        return null
      }
      if (!prompt.trim()) return null
      try {
        const prep = prepareFollowUpContext({
          allTasks: get().agentTasks,
          parent,
          prompt,
          repoPath: parent.repoPath
        })
        const task = await get().startAgentTask({
          aliasOrId: parent.alias,
          prompt: prep.context,
          repoPath: parent.repoPath,
          filePath: parent.filePath,
          attachments:
            attachments && attachments.length > 0
              ? attachments
              : parent.attachments ?? [],
          displayPrompt: prompt,
          parentId: parent.id,
          threadId: parent.threadId || parent.id,
          autoApprove: parent.autoApprove ?? false,
          autonomy: parent.autonomy,
          silent: true
        })
        if (task) {
          get().toast(
            'info',
            tStatic('agentTaskStartedToast', { alias: parent.alias })
          )
        }
        return task
      } catch (error) {
        fail(error)
        return null
      }
    },

    runAgentPlan: async ({ name, steps, repoPath, passPrevious }) => {
      if (steps.length === 0) return null
      const planId = `plan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const plan: AgentPlan = {
        id: planId,
        name: name.trim() || `方案 ${new Date().toLocaleString()}`,
        status: 'running',
        repoPath,
        passPrevious,
        createdAt: Date.now(),
        steps: steps.map((step, index) => ({
          id: `${planId}_step_${index}`,
          alias: step.alias,
          prompt: step.prompt,
          status: 'pending',
          taskId: '',
          output: '',
          error: ''
        }))
      }
      set((state) => ({ agentPlans: [plan, ...state.agentPlans].slice(0, 30) }))
      cancelledAgentPlans.delete(planId)

      const updatePlan = (updater: (current: AgentPlan) => AgentPlan) => {
        set((state) => ({
          agentPlans: state.agentPlans.map((item) =>
            item.id === planId ? updater(item) : item
          )
        }))
      }
      const updateStep = (stepId: string, patch: Partial<AgentPlan['steps'][number]>) => {
        updatePlan((current) => ({
          ...current,
          steps: current.steps.map((step) =>
            step.id === stepId ? { ...step, ...patch } : step
          )
        }))
      }

      let previous = ''
      try {
        for (const step of plan.steps) {
          if (cancelledAgentPlans.has(planId)) {
            updatePlan((current) => ({ ...current, status: 'cancelled' }))
            return planId
          }
          updateStep(step.id, { status: 'running' })
          let prompt = step.prompt
          if (passPrevious && previous) {
            prompt = prompt.includes('{{previous}}')
              ? prompt.split('{{previous}}').join(previous)
              : `${prompt}\n\nPrevious step result:\n${previous}`
          }
          const task = await get().startAgentTask({
            aliasOrId: step.alias,
            prompt,
            repoPath
          })
          if (!task) {
            updateStep(step.id, { status: 'failed', error: '无法启动该步骤的 ACP 任务' })
            updatePlan((current) => ({ ...current, status: 'failed' }))
            return planId
          }
          updateStep(step.id, { taskId: task.id })
          let finalTask = task
          while (true) {
            await new Promise((resolve) => window.setTimeout(resolve, 1200))
            if (cancelledAgentPlans.has(planId)) {
              await get().cancelAgentTask(finalTask.id)
              updateStep(step.id, { status: 'cancelled' })
              updatePlan((current) => ({ ...current, status: 'cancelled' }))
              return planId
            }
            const res = await call<{ task: AgentTask }>('agent.task.get', {
              id: finalTask.id
            }).catch(() => null)
            if (!res?.task) break
            finalTask = res.task
            get().handleAgentTaskEvent({ event: 'update', task: finalTask })
            if (
              finalTask.status === 'completed' ||
              finalTask.status === 'failed' ||
              finalTask.status === 'cancelled'
            ) {
              break
            }
          }
          const stepStatus =
            finalTask.status === 'completed'
              ? 'completed'
              : finalTask.status === 'cancelled'
                ? 'cancelled'
                : 'failed'
          updateStep(step.id, {
            status: stepStatus,
            output: finalTask.outputText,
            error: finalTask.error
          })
          if (stepStatus !== 'completed') {
            updatePlan((current) => ({ ...current, status: stepStatus }))
            return planId
          }
          previous = finalTask.outputText.slice(-8000)
        }
        updatePlan((current) => ({ ...current, status: 'completed' }))
        get().toast('success', `调度方案「${plan.name}」已完成`)
        return planId
      } catch (error) {
        updatePlan((current) => ({ ...current, status: 'failed' }))
        get().toast('error', '调度方案执行失败', errorMessage(error))
        return planId
      } finally {
        cancelledAgentPlans.delete(planId)
      }
    },

    cancelAgentPlan: (planId) => {
      cancelledAgentPlans.add(planId)
      set((state) => ({
        agentPlans: state.agentPlans.map((plan) =>
          plan.id === planId && plan.status === 'running'
            ? { ...plan, status: 'cancelled' }
            : plan
        )
      }))
    },

    runAgentCoordinator: async ({
      brainAlias,
      workerAliases,
      goal,
      repoPath,
      maxRounds,
      useMcp = false,
      difficulty,
      brainConfigValues,
      workerConfigValues,
      attachments = []
    }) => {
      if (!brainAlias || workerAliases.length === 0 || !goal.trim()) return null
      const runId = `coord_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const run: AgentCoordinatorRun = {
        id: runId,
        brainAlias,
        workerAliases,
        goal: goal.trim(),
        repoPath,
        maxRounds: Math.max(1, Math.min(10, Math.round(maxRounds))),
        mode: useMcp ? 'mcp' : 'json',
        status: 'running',
        rounds: [],
        summary: '',
        createdAt: Date.now(),
        currentTaskId: '',
        fusion: {
          level: difficulty ?? 'standard',
          brainModel: brainConfigValues?.model ?? '',
          workerModels: Object.fromEntries(
            workerAliases.map((alias) => [
              alias,
              workerConfigValues?.[alias]?.model ?? ''
            ])
          )
        }
      }
      set((state) => {
        const agentFusionHistory = [
          run,
          ...state.agentFusionHistory.filter((item) => item.id !== runId)
        ].slice(0, 20)
        persistAgentFusionHistory(agentFusionHistory)
        return { agentCoordinator: run, agentFusionHistory }
      })
      cancelledCoordinators.delete(runId)

      const updateRun = (updater: (current: AgentCoordinatorRun) => AgentCoordinatorRun) => {
        set((state) => {
          if (state.agentCoordinator?.id !== runId) return state
          const next = updater(state.agentCoordinator)
          const agentFusionHistory = state.agentFusionHistory.map((item) =>
            item.id === runId ? next : item
          )
          if (next.status !== 'running') {
            persistAgentFusionHistory(agentFusionHistory)
          }
          return { agentCoordinator: next, agentFusionHistory }
        })
      }

      const waitForTask = async (taskId: string): Promise<AgentTask | null> => {
        let task: AgentTask | null = null
        while (true) {
          await new Promise((resolve) => window.setTimeout(resolve, 1200))
          if (cancelledCoordinators.has(runId)) {
            if (task) await get().cancelAgentTask(task.id)
            return task
          }
          const res = await call<{ task: AgentTask }>('agent.task.get', {
            id: taskId
          }).catch(() => null)
          if (!res?.task) return task
          task = res.task
          get().handleAgentTaskEvent({ event: 'update', task })
          if (
            task.status === 'completed' ||
            task.status === 'failed' ||
            task.status === 'cancelled'
          ) {
            return task
          }
        }
      }

      const extractJson = (text: string): any | null => {
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
        const raw = fenced ? fenced[1] : text
        const start = raw.indexOf('{')
        const end = raw.lastIndexOf('}')
        if (start < 0 || end <= start) return null
        try {
          return JSON.parse(raw.slice(start, end + 1))
        } catch {
          return null
        }
      }

      let previousResults = ''
      if (useMcp) {
        try {
          const server = await window.api.invoke<{
            name: string
            command: string
            args: string[]
            env?: unknown
          }>('mcp.info', { coordinatorId: runId, repoPath })
          const round = {
            index: 1,
            brainTaskId: '',
            brainOutput: '',
            status: 'running' as const,
            summary: '',
            error: '',
            tasks: [] as AgentCoordinatorRun['rounds'][number]['tasks']
          }
          updateRun((current) => ({ ...current, rounds: [round] }))
          const mcpPrompt = [
            'You are the coordinator ("brain") for a multi-ACP workflow.',
            `Worker ACPs available: ${workerAliases.map((alias) => `@${alias}`).join(', ')}.`,
            `Goal: ${run.goal}`,
            `Repository: ${repoPath || '(current workspace)'}`,
            '',
            'You have these MCP tools:',
            '- acp_list_agents: list enabled worker ACPs',
            '- acp_dispatch(alias, prompt, repoPath?): start a worker task and get a taskId',
            '- acp_status(taskId): inspect a worker task',
            '- acp_wait(taskId, timeoutSeconds?): wait until the worker finishes',
            '- acp_cancel(taskId): cancel a worker task',
            '',
            'Use the tools to actually dispatch worker ACPs, wait for their results, and continue until the goal is complete. Do not just describe the plan. When finished, summarize what was done.'
          ].join('\n')
          const brainTask = await window.api
            .invoke<{ task: AgentTask }>('agent.task.start', {
              alias: brainAlias,
              prompt: mcpPrompt,
              repoPath,
              attachments,
              mcpServers: [server],
              configValues: brainConfigValues ?? {}
            })
            .then((res) => res.task)
            .catch(() => null)
          if (!brainTask) {
            updateRun((current) => ({
              ...current,
              status: 'failed',
              summary: '无法启动 MCP 大脑任务'
            }))
            cancelledCoordinators.delete(runId)
            return runId
          }
          updateRun((current) => ({
            ...current,
            currentTaskId: brainTask.id,
            rounds: current.rounds.map((item) => ({
              ...item,
              brainTaskId: brainTask.id
            }))
          }))
          const finalTask = await waitForTask(brainTask.id)
          if (cancelledCoordinators.has(runId)) {
            updateRun((current) => ({ ...current, status: 'cancelled' }))
            cancelledCoordinators.delete(runId)
            return runId
          }
          const output = finalTask?.outputText || finalTask?.thoughtText || ''
          const finalStatus =
            finalTask?.status === 'completed'
              ? 'completed'
              : finalTask?.status === 'cancelled'
                ? 'cancelled'
                : 'failed'
          updateRun((current) => ({
            ...current,
            status: finalStatus,
            summary: output.slice(0, 3000) || finalTask?.error || 'MCP 大脑任务已结束',
            rounds: current.rounds.map((item) => ({
              ...item,
              brainOutput: output,
              status: finalStatus,
              error: finalTask?.error || ''
            }))
          }))
          if (finalStatus === 'completed') {
            get().toast('success', 'MCP 大脑调度完成')
          } else {
            get().toast('error', 'MCP 大脑调度失败', finalTask?.error || output)
          }
          cancelledCoordinators.delete(runId)
          return runId
        } catch (error) {
          updateRun((current) => ({
            ...current,
            status: 'failed',
            summary: errorMessage(error)
          }))
          get().toast('error', 'MCP 工具桥调用失败', errorMessage(error))
          cancelledCoordinators.delete(runId)
          return runId
        }
      }

      try {
        for (let roundIndex = 1; roundIndex <= run.maxRounds; roundIndex++) {
          if (cancelledCoordinators.has(runId)) {
            updateRun((current) => ({ ...current, status: 'cancelled' }))
            return runId
          }
          const round = {
            index: roundIndex,
            brainTaskId: '',
            brainOutput: '',
            status: 'running' as const,
            summary: '',
            error: '',
            tasks: [] as AgentCoordinatorRun['rounds'][number]['tasks']
          }
          updateRun((current) => ({ ...current, rounds: [...current.rounds, round] }))

          const brainPrompt = [
            'You are the coordinator ("brain") for a multi-ACP workflow.',
            `Worker ACPs available: ${workerAliases.map((alias) => `@${alias}`).join(', ')}.`,
            `Goal: ${run.goal}`,
            `Repository: ${repoPath || '(current workspace)'}`,
            `Workload profile: ${difficulty ?? 'standard'}. ${
              difficulty === 'light'
                ? 'Keep the workflow short and cheap; one worker step is usually enough.'
                : difficulty === 'heavy'
                  ? 'Be thorough; split the work across multiple workers and verify before finishing.'
                  : 'Balance speed and quality; split only when useful.'
            }`,
            `Round ${roundIndex} of ${run.maxRounds}.`,
            previousResults
              ? `Previous worker results:\n${previousResults}`
              : 'No worker tasks have run yet.',
            '',
            'Respond with ONLY one JSON object, no markdown and no extra text:',
            '{"done": false, "tasks": [{"alias": "opencode", "prompt": "..."}]}',
            'or when the goal is complete:',
            '{"done": true, "summary": "..."}',
            'Do not execute tools yourself; only plan and dispatch worker tasks.'
          ].join('\n')

          const brainTask = await get().startAgentTask({
            aliasOrId: brainAlias,
            prompt: brainPrompt,
            repoPath,
            attachments: roundIndex === 1 ? attachments : [],
            configValues: brainConfigValues
          })
          if (!brainTask) {
            updateRun((current) => ({
              ...current,
              status: 'failed',
              summary: '无法启动大脑 ACP 任务'
            }))
            return runId
          }
          updateRun((current) => ({
            ...current,
            currentTaskId: brainTask.id,
            rounds: current.rounds.map((item) =>
              item.index === roundIndex ? { ...item, brainTaskId: brainTask.id } : item
            )
          }))
          const brainFinal = await waitForTask(brainTask.id)
          if (cancelledCoordinators.has(runId)) {
            updateRun((current) => ({ ...current, status: 'cancelled' }))
            return runId
          }
          const brainOutput = brainFinal?.outputText || brainFinal?.thoughtText || ''
          updateRun((current) => ({
            ...current,
            rounds: current.rounds.map((item) =>
              item.index === roundIndex
                ? {
                    ...item,
                    brainOutput,
                    status: brainFinal?.status === 'completed' ? 'running' : 'failed',
                    error: brainFinal?.error || ''
                  }
                : item
            )
          }))
          if (!brainFinal || brainFinal.status !== 'completed') {
            updateRun((current) => ({
              ...current,
              status: 'failed',
              summary: brainFinal?.error || '大脑任务失败'
            }))
            return runId
          }

          const decision = extractJson(brainOutput)
          if (!decision || typeof decision.done !== 'boolean') {
            updateRun((current) => ({
              ...current,
              status: 'failed',
              summary: '大脑没有返回有效 JSON 指令',
              rounds: current.rounds.map((item) =>
                item.index === roundIndex
                  ? { ...item, status: 'failed', error: 'Invalid coordinator JSON' }
                  : item
              )
            }))
            return runId
          }

          if (decision.done) {
            const summary =
              typeof decision.summary === 'string' ? decision.summary : '大脑标记任务完成'
            updateRun((current) => ({
              ...current,
              status: 'completed',
              summary,
              rounds: current.rounds.map((item) =>
                item.index === roundIndex
                  ? { ...item, status: 'completed', summary }
                  : item
              )
            }))
            get().toast('success', '大脑调度已完成', summary)
            return runId
          }

          const requestedTasks = Array.isArray(decision.tasks) ? decision.tasks : []
          if (requestedTasks.length === 0) {
            updateRun((current) => ({
              ...current,
              status: 'failed',
              summary: '大脑没有派发任何 worker 任务',
              rounds: current.rounds.map((item) =>
                item.index === roundIndex
                  ? { ...item, status: 'failed', error: 'No tasks requested' }
                  : item
              )
            }))
            return runId
          }

          const results: string[] = []
          let roundFailed = false
          for (let taskIndex = 0; taskIndex < requestedTasks.length; taskIndex++) {
            if (cancelledCoordinators.has(runId)) {
              updateRun((current) => ({ ...current, status: 'cancelled' }))
              return runId
            }
            const requested = requestedTasks[taskIndex]
            const alias = String(requested?.alias ?? '').toLowerCase()
            const prompt = String(requested?.prompt ?? '').trim()
            const workerId = `${runId}_r${roundIndex}_t${taskIndex}`
            const workerEntry = {
              id: workerId,
              alias,
              prompt,
              status: 'running' as const,
              taskId: '',
              output: '',
              error: ''
            }
            updateRun((current) => ({
              ...current,
              rounds: current.rounds.map((item) =>
                item.index === roundIndex
                  ? { ...item, tasks: [...item.tasks, workerEntry] }
                  : item
              )
            }))

            if (!workerAliases.includes(alias) || !prompt) {
              roundFailed = true
              const error = !workerAliases.includes(alias)
                ? `未授权或未选择的 worker：@${alias || '(empty)'}`
                : 'worker 任务为空'
              updateRun((current) => ({
                ...current,
                rounds: current.rounds.map((item) =>
                  item.index === roundIndex
                    ? {
                        ...item,
                        tasks: item.tasks.map((task) =>
                          task.id === workerId
                            ? { ...task, status: 'failed', error }
                            : task
                        )
                      }
                    : item
                )
              }))
              results.push(`@${alias || 'unknown'}: ${error}`)
              continue
            }

            const workerTask = await get().startAgentTask({
              aliasOrId: alias,
              prompt,
              repoPath,
              configValues: workerConfigValues?.[alias] ?? {}
            })
            if (!workerTask) {
              roundFailed = true
              updateRun((current) => ({
                ...current,
                rounds: current.rounds.map((item) =>
                  item.index === roundIndex
                    ? {
                        ...item,
                        tasks: item.tasks.map((task) =>
                          task.id === workerId
                            ? { ...task, status: 'failed', error: '无法启动 worker 任务' }
                            : task
                        )
                      }
                    : item
                )
              }))
              results.push(`@${alias}: 无法启动 worker 任务`)
              continue
            }
            updateRun((current) => ({
              ...current,
              currentTaskId: workerTask.id,
              rounds: current.rounds.map((item) =>
                item.index === roundIndex
                  ? {
                      ...item,
                      tasks: item.tasks.map((task) =>
                        task.id === workerId
                          ? { ...task, taskId: workerTask.id }
                          : task
                      )
                    }
                  : item
              )
            }))
            const workerFinal = await waitForTask(workerTask.id)
            if (cancelledCoordinators.has(runId)) {
              updateRun((current) => ({ ...current, status: 'cancelled' }))
              return runId
            }
            const workerStatus =
              workerFinal?.status === 'completed'
                ? 'completed'
                : workerFinal?.status === 'cancelled'
                  ? 'cancelled'
                  : 'failed'
            if (workerStatus !== 'completed') roundFailed = true
            updateRun((current) => ({
              ...current,
              rounds: current.rounds.map((item) =>
                item.index === roundIndex
                  ? {
                      ...item,
                      tasks: item.tasks.map((task) =>
                        task.id === workerId
                          ? {
                              ...task,
                              status: workerStatus,
                              output: workerFinal?.outputText || '',
                              error: workerFinal?.error || ''
                            }
                          : task
                      )
                    }
                  : item
              )
            }))
            results.push(
              `@${alias} (${workerStatus}):\n${
                workerFinal?.outputText || workerFinal?.error || '(no output)'
              }`
            )
          }

          previousResults = results.join('\n\n').slice(-16000)
          updateRun((current) => ({
            ...current,
            rounds: current.rounds.map((item) =>
              item.index === roundIndex
                ? { ...item, status: roundFailed ? 'failed' : 'completed' }
                : item
            )
          }))
        }

        updateRun((current) => ({
          ...current,
          status: 'completed',
          summary: `达到最大轮数（${run.maxRounds}），大脑未标记完成`
        }))
        get().toast('info', '大脑调度达到最大轮数')
        return runId
      } catch (error) {
        updateRun((current) => ({
          ...current,
          status: 'failed',
          summary: errorMessage(error)
        }))
        get().toast('error', '大脑调度失败', errorMessage(error))
        return runId
      } finally {
        cancelledCoordinators.delete(runId)
      }
    },

    cancelAgentCoordinator: () => {
      const current = get().agentCoordinator
      if (!current || current.status !== 'running') return
      cancelledCoordinators.add(current.id)
      if (current.currentTaskId) {
        void get().cancelAgentTask(current.currentTaskId)
      }
      set((state) => ({
        agentCoordinator:
          state.agentCoordinator?.id === current.id
            ? { ...state.agentCoordinator, status: 'cancelled' }
            : state.agentCoordinator
      }))
    },

    refreshAgentTasks: async () => {
      try {
        const previous = get().agentTasks
        const res = await call<{ tasks: AgentTask[] }>('agent.task.list')
        const merged = new Map<string, AgentTask>()
        for (const task of previous) merged.set(task.id, task)
        for (const task of res.tasks ?? []) merged.set(task.id, task)
        const next = Array.from(merged.values())
          .sort(
            (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
          )
          .slice(0, AGENT_TASK_HISTORY_LIMIT)
        set({ agentTasks: next })
        persistAgentTaskHistory(next)
        for (const task of res.tasks ?? []) {
          const old = previous.find((item) => item.id === task.id)
          if (!old || old.status === task.status) continue
          if (
            task.status === 'completed' ||
            task.status === 'failed' ||
            task.status === 'waiting_permission'
          ) {
            get().handleAgentTaskEvent({
              event: task.status === 'waiting_permission' ? 'permission_required' : task.status,
              task
            })
          }
        }
      } catch {
        // Ignore background task list errors.
      }
    },

    clearAgentSessionHistory: async (repoPath) => {
      try {
        await call('agent.task.clear', { repoPath: repoPath ?? '' })
        const before = get()
        const isFinished = (status: AgentTask['status']) =>
          status === 'completed' || status === 'failed' || status === 'cancelled'
        const nextTasks = before.agentTasks.filter(
          (task) =>
            !(
              isFinished(task.status) &&
              (!repoPath || task.repoPath === repoPath)
            )
        )
        const nextFusion = before.agentFusionHistory.filter(
          (run) =>
            !(
              run.status !== 'running' &&
              (!repoPath || run.repoPath === repoPath)
            )
        )
        const removed =
          before.agentTasks.length -
          nextTasks.length +
          (before.agentFusionHistory.length - nextFusion.length)
        const liveThreads = new Set(nextTasks.map((task) => threadIdOf(task)))
        for (const task of before.agentTasks) {
          const threadId = threadIdOf(task)
          if (!liveThreads.has(threadId)) clearThreadSnapshot(threadId)
        }
        set({
          agentTasks: nextTasks,
          agentFusionHistory: nextFusion
        })
        persistAgentTaskHistory(nextTasks)
        persistAgentFusionHistory(nextFusion)
        return removed
      } catch (error) {
        fail(error)
        return 0
      }
    },

    respondAgentPermission: async (taskId, outcome, optionId = '') => {
      try {
        await call('agent.task.permission', { taskId, outcome, optionId })
      } catch (error) {
        fail(error)
      }
    },

    cancelAgentTask: async (id) => {
      try {
        await call('agent.task.cancel', { id })
      } catch (error) {
        fail(error)
      }
    },

    recordAgentUsage: (task) => {
      if (
        task.status !== 'completed' &&
        task.status !== 'failed' &&
        task.status !== 'cancelled'
      ) {
        return
      }
      const timestamp = Date.parse(task.updatedAt) || Date.now()
      const record: AgentUsageRecord = {
        id: task.id,
        alias: task.alias,
        extensionId: task.extensionId,
        status: task.status,
        timestamp,
        durationMs: task.durationMs || 0,
        used: Number(task.usage?.used ?? 0) || 0,
        size: Number(task.usage?.size ?? 0) || 0,
        costAmount: Number(task.usage?.cost?.amount ?? 0) || 0,
        currency: String(task.usage?.cost?.currency ?? ''),
        repoPath: task.repoPath,
        model: task.configValues?.model || ''
      }
      set((state) => {
        if (state.agentUsageHistory.some((item) => item.id === record.id)) return state
        const next = [...state.agentUsageHistory, record].slice(-2000)
        persistAgentUsage(next)
        return { agentUsageHistory: next }
      })
    },

    handleAgentTaskEvent: ({ event, task }) => {
      set((state) => {
        const exists = state.agentTasks.some((t) => t.id === task.id)
        const nextTasks = exists
          ? state.agentTasks.map((t) => (t.id === task.id ? task : t))
          : [task, ...state.agentTasks]
        return { agentTasks: nextTasks }
      })
      persistAgentTaskHistory(get().agentTasks)
      if (
        task.status === 'completed' ||
        task.status === 'failed' ||
        task.status === 'cancelled'
      ) {
        get().recordAgentUsage(task)
      }
      if (event === 'completed') {
        const preview = task.outputText.trim().slice(0, 140)
        get().toast(
          'success',
          tStatic('agentTaskCompletedToast', { alias: task.alias }),
          preview || task.prompt
        )
        notifyDesktop(
          tStatic('agentTaskCompletedToast', { alias: task.alias }),
          preview || task.prompt
        )
        if (task.repoPath && task.repoPath === get().selectedRepoPath) {
          void get().refreshRepo({ history: 'ifHeadChanged' })
        }
      } else if (event === 'failed') {
        get().toast(
          'error',
          tStatic('agentTaskFailedToast', { alias: task.alias }),
          task.error || task.prompt
        )
        notifyDesktop(
          tStatic('agentTaskFailedToast', { alias: task.alias }),
          task.error || task.prompt
        )
      } else if (event === 'permission_required') {
        get().toast(
          'info',
          tStatic('agentTaskPermToast', { alias: task.alias }),
          task.pendingPermission?.title || task.prompt
        )
        notifyDesktop(
          tStatic('agentTaskPermToast', { alias: task.alias }),
          task.pendingPermission?.title || task.prompt
        )
        set({ agentDrawerOpen: true })
      }
    }
  }
})

useAppStore.subscribe((state, previous) => {
  if (state.terminalRestorePending) return
  if (
    state.terminalTabs === previous.terminalTabs &&
    state.terminalActiveByRepo === previous.terminalActiveByRepo &&
    state.terminalLayoutByRepo === previous.terminalLayoutByRepo
  ) {
    return
  }
  scheduleTerminalStatePersist(
    state.terminalTabs,
    state.terminalActiveByRepo,
    state.terminalLayoutByRepo
  )
})
