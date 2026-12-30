export type Theme = 'dark' | 'light' | 'sepia'
export type Language = 'zh-CN' | 'en'
export type BackgroundFit = 'cover' | 'contain' | 'fill' | 'tile'
export type TerminalSkinSetting =
  | ''
  | 'auto'
  | 'christmas'
  | 'spring'
  | 'midautumn'
  | 'halloween'
  | 'sakura'
  | 'starry'

export interface AppearanceSettings {
  backgroundImage: string
  backgroundOpacity: number
  backgroundBlur: number
  backgroundFit: BackgroundFit
  backgroundScale: number
  backgroundPositionX: number
  backgroundPositionY: number
  backgroundMuted: boolean
  backgroundVolume: number
  backgroundOverlayOpacity: number
  panelOpacity: number
  panelBlur: number
  accentColor: string
  customPaletteEnabled: boolean
  bgColor: string
  panelColor: string
  textColor: string
  borderColor: string
}

export interface ThemeCombo {
  id: string
  name: string
  theme: Theme
  appearance: AppearanceSettings
}
export type PageId =
  | 'accounts'
  | 'repos'
  | 'workspace'
  | 'agent'
  | 'theme'
  | 'terminal'
  | 'settings'
export type AgentHubTab = 'workbench' | 'setup' | 'advanced' | 'usage' | 'index'
export type WorkspaceTab = 'changes' | 'history'
export type InspectorFocus = 'working' | 'commit'
export type InspectorTab = 'commit' | 'changes' | 'tree'
export type AuthType = 'https' | 'ssh'
export type AccountQuickMode = 'safe' | 'fast'

export interface Account {
  id: string
  name: string
  githubUser: string
  gitName: string
  email: string
  httpsUser: string
  sshHost: string
  sshKey: string
  defaultOwner: string
  note: string
  authType: AuthType
  isDefault: boolean
  worktreeRoot?: string
  branchPrefix?: string
  quickMode?: AccountQuickMode
}

export interface ResolvedBackgroundMedia {
  url: string
  kind: 'image' | 'video'
  title?: string
}

export interface TerminalAppearanceSettings {
  fontFamily: string
  fontSize: number
  lineHeight: number
  letterSpacing: number
  opacity: number
  scrollback: number
  colorScheme: string
  foreground: string
  background: string
  cursor: string
  selectionBackground: string
  ansiRed: string
  ansiGreen: string
  ansiYellow: string
  ansiBlue: string
  ansiMagenta: string
  ansiCyan: string
  backgroundImage: string
  skin: TerminalSkinSetting
  skinMotion: boolean
}

export interface Settings {
  theme: Theme
  language: Language
  confirmDestructive: boolean
  editor: string
  terminal: string
  terminalLimit: number
  historyLimit: number
  terminalAppearance?: TerminalAppearanceSettings
  appearance?: AppearanceSettings
  themeCombos?: ThemeCombo[]
  shortcuts?: Record<string, string>
}

export interface AgentExtension {
  id: string
  alias: string
  name: string
  protocol: 'acp'
  command: string
  acpArgs: string[]
  installCommand: string
  loginCommand: string
  versionArgs: string
  description: string
  enabled: boolean
  acpConfigured: boolean
  autoListen: boolean
  permissionMode: 'ask' | 'auto'
  builtin: boolean
  allowAutoTest: boolean
  configValues: Record<string, string>
}

export interface AgentExtensionDetectStatus {
  id: string
  alias: string
  installed: boolean
  brokenShim: boolean
  resolvedPath: string
  version: string
  error: string
  matchedCommand?: string
  desktopHint?: string
}

export interface AgentConfigOptionValue {
  value: string
  name: string
  description?: string
  group?: string
  options?: AgentConfigOptionValue[]
}

export interface AgentConfigOption {
  id: string
  name: string
  description?: string
  category?: string
  type: string
  currentValue?: string
  options?: AgentConfigOptionValue[]
}

export interface AgentAuthMethodMeta {
  'terminal-auth'?: {
    command?: string
    args?: string[]
    label?: string
  }
  [key: string]: unknown
}

export interface AgentAuthMethod {
  id?: string
  methodId?: string
  name?: string
  description?: string
  type?: string
  args?: string[]
  env?: Record<string, string> | Array<{ name?: string; value?: string }>
  _meta?: AgentAuthMethodMeta
}

export interface AgentAcpProbeResult {
  ok: boolean
  resolvedPath?: string
  protocolVersion?: number
  agentInfo?: { name?: string; title?: string; version?: string }
  agentCapabilities?: Record<string, unknown>
  authMethods?: AgentAuthMethod[]
  selectedAuthMethod?: string
  authenticated?: boolean
  authError?: string
  sessionId?: string
  configOptions?: AgentConfigOption[]
  configError?: string
  error?: string
}

export type AgentTaskStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting_permission'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface AgentTaskStep {
  toolCallId?: string
  title: string
  status: string
}

export interface AgentPermissionOption {
  optionId: string
  name: string
  kind: string
}

export type AgentAutonomy = 'collaborate' | 'auto' | 'unattended'

export type AgentAttachmentKind = 'image' | 'audio' | 'video' | 'document' | 'text' | 'file'

export interface AgentAttachment {
  path: string
  name?: string
  mimeType?: string
  kind?: AgentAttachmentKind
  size?: number
}

export interface AgentTaskChangedFile {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted'
  staged: boolean
  unstaged: boolean
  untracked: boolean
  xy: string
}

export interface AgentTaskGitCheckpoint {
  repoPath: string
  capturedAt: number
  baseHeadOid: string
  baseBranch: string
  baseDirtyPaths: string[]
  baseFileSnapshots?: Record<string, string>
  baseCaptureId?: string
  baseCaptureAvailable?: boolean
  baseCaptureWarnings?: string[]
  baseStagedPatchBytes?: number
  baseDirtyPatchBytes?: number
  baseUntrackedCount?: number
  completedAt?: number
  afterHeadOid?: string
  headMoved?: boolean
  changedFiles: AgentTaskChangedFile[]
}

export interface AgentTask {
  id: string
  alias: string
  extensionId: string
  extensionName: string
  repoPath: string
  filePath: string
  prompt: string
  status: AgentTaskStatus
  createdAt: string
  updatedAt: string
  durationMs: number
  generationMs?: number
  outputText: string
  thoughtText: string
  stopReason: string
  error: string
  steps: AgentTaskStep[]
  attachments?: AgentAttachment[]
  pendingPermission: {
    title: string
    options: AgentPermissionOption[]
  } | null
  autoApprove?: boolean
  autonomy?: AgentAutonomy
  autoContinues?: number
  maxAutoContinues?: number
  parentId?: string
  threadId?: string
  configValues?: Record<string, string>
  usage?: {
    used?: number
    size?: number
    cost?: { amount?: number; currency?: string }
  } | null
  gitCheckpoint?: AgentTaskGitCheckpoint | null
  summary?: string
  payloadState?: 'full' | 'skeleton'
  archivedAt?: number | null
  expiresAt?: number | null
  payloadExpiresAt?: number | null
  transcriptAvailable?: boolean
  outputTruncated?: boolean
  thoughtTruncated?: boolean
  indexed?: boolean
  role?: string
  ownerHostId?: string
  ownerHostKind?: string
  ownerHostOnline?: boolean
  selfOwned?: boolean
  crossHost?: boolean
  controlAvailable?: boolean
  proxied?: boolean
  liveRemote?: boolean
  ownerOffline?: boolean
  indexedFallback?: boolean
}

export interface AgentUsageRecord {
  id: string
  alias: string
  extensionId: string
  status: AgentTaskStatus
  timestamp: number
  durationMs: number
  used: number
  size: number
  costAmount: number
  currency: string
  repoPath: string
  model?: string
}

export type AgentPlanStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
export type AgentPlanStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface AgentPlanStep {
  id: string
  alias: string
  prompt: string
  status: AgentPlanStepStatus
  taskId: string
  output: string
  error: string
}

export interface AgentPlan {
  id: string
  name: string
  status: AgentPlanStatus
  repoPath: string
  passPrevious: boolean
  createdAt: number
  steps: AgentPlanStep[]
}

export interface AgentCoordinatorTask {
  id: string
  alias: string
  prompt: string
  status: AgentPlanStepStatus
  taskId: string
  output: string
  error: string
}

export interface AgentCoordinatorRound {
  index: number
  brainTaskId: string
  /** Additional brain tasks (e.g. Fusion verification rounds) in this round. */
  brainTaskIds?: string[]
  brainOutput: string
  status: AgentPlanStepStatus
  summary: string
  error: string
  tasks: AgentCoordinatorTask[]
}

export interface AgentCoordinatorRun {
  id: string
  brainAlias: string
  workerAliases: string[]
  goal: string
  repoPath: string
  maxRounds: number
  mode: 'json' | 'mcp'
  status: AgentPlanStatus
  rounds: AgentCoordinatorRound[]
  summary: string
  createdAt: number
  currentTaskId: string
  fusion?: {
    level: 'light' | 'standard' | 'heavy'
    brainModel: string
    workerModels: Record<string, string>
  }
}

export interface AppConfig {
  version: number
  scanRoots: string[]
  accounts: Account[]
  repoAccountBindings?: Record<string, string>
  agentExtensions?: AgentExtension[]
  settings: Settings
  updatedAt?: string
}

export interface TerminalInfo {
  id: string
  shell: string
  cwd: string
  cols: number
  rows: number
  running: boolean
  busy?: boolean
  passthrough?: boolean
  foregroundProcess?: string
}

export interface TerminalStartOptions {
  cwd: string
  shell?: string
  cols: number
  rows: number
}

export interface TerminalTab {
  id: string
  repoPath: string
  title: string
  shell: string
  cwd: string
  running: boolean
  createdAt: number
}

export interface TerminalAgentMeta {
  alias: string
  mode: 'prompt' | 'running' | 'fusion'
  taskId?: string
  fusionRunId?: string
  fusionLevel?: string
}

export interface GitInfo {
  installed: boolean
  version: string
  path: string
}

export interface SystemInfo {
  version: string
  configPath: string
  dataDir: string
  platform: string
  arch: string
  cwd: string
  home: string
  git: GitInfo
  resources?: {
    tier: 'low' | 'balanced' | 'high' | string
    totalRamMb: number
    availRamMb: number
    commitAvailMb: number
    vramMb: number
    lowVram: boolean
    reduceEffects: boolean
    maxConcurrentAgents: number
    outputTailBytes: number
    thoughtTailBytes: number
    stepsTail: number
    maxQueuedTasks: number
    [key: string]: unknown
  }
}

export interface RepoInfo {
  path: string
  name: string
  branch: string
  detached: boolean
  remoteName: string
  url: string
  protocol: string
  host: string
  owner: string
  repo: string
  isGitHub: boolean
  accountId: string
  accountName: string
  lastCommitHash: string
  lastCommitDate: string
  lastCommitSubject: string
  dirty: boolean
  ahead: number
  behind: number
  hasConflicts?: boolean
  userName: string
  userEmail: string
  identityMismatch: boolean
  isWorktree?: boolean
  quickMode?: AccountQuickMode
  branchPrefix?: string
  worktreeRoot?: string
}

export interface StatusFile {
  xy: string
  path: string
  displayPath: string
  label: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
  hidden?: boolean
}

export type RepoOperation = '' | 'merge' | 'cherry-pick' | 'revert' | 'rebase'

export interface RepoStatus {
  branch: string
  headOid?: string
  upstream: string
  ahead: number
  behind: number
  files: StatusFile[]
  hasConflicts: boolean
  operation?: RepoOperation
  operationMessage?: string
  error?: string
}

export interface RepoConflictInspectResult {
  path: string
  hasBase: boolean
  base: string
  hasOurs: boolean
  ours: string
  hasTheirs: boolean
  theirs: string
  hasWorktree: boolean
  worktree: string
  binary: boolean
  truncated: boolean
}

export interface DiffResult {
  diff: string
  error?: string
}

export interface RepoLockStatus {
  exists: boolean
  path: string
  ageMs: number
  held: boolean
  stale: boolean
  activeGit: number
  writable: boolean
  writeError: number
  error?: string
}

export interface ClearLockResult {
  cleared: boolean
  backup?: string
  message?: string
}

export interface Branch {
  refName: string
  shortName: string
  type: 'local' | 'remote'
  upstream: string
  hash: string
  date: string
  subject: string
  isCurrent: boolean
}

export interface BranchesResult {
  branches: Branch[]
  current: string
  upstream?: string
  error?: string
}

export interface WorktreeInfo {
  path: string
  head: string
  branch: string
  detached: boolean
  bare: boolean
  locked: boolean
  lockReason?: string
  prunable: boolean
  pruneReason?: string
  isMain: boolean
  isCurrent: boolean
}

export interface LaneRef {
  lane: number
  color: number
}

export interface HistoryRow {
  hash: string
  parents: string[]
  date: string
  author: string
  decorations: string
  subject: string
  lane: number
  color: number
  nodeFromTop: boolean
  nodeToBottom: boolean
  through: LaneRef[]
  incoming: LaneRef[]
  outgoing: LaneRef[]
  maxLane: number
}

export interface HistoryResult {
  rows: HistoryRow[]
  count: number
  shown: number
  filterLabel: string
  current: string
  upstream: string
  limit: number
  error?: string
}

export interface Stash {
  ref: string
  index: number
  message: string
  date: string
}

export interface StashesResult {
  stashes: Stash[]
  count: number
  error?: string
}

export interface Remote {
  name: string
  url: string
}

export interface Credential {
  target: string
  userName: string
  type: string
  rawType?: number
  persisted: string
  comment: string
  lastWritten: string
  isGitHub: boolean
  secret?: string
}

export interface SshKey {
  name: string
  path: string
  type: string
  comment: string
  publicKey: string
}

export interface SshInfo {
  sshDir: string
  configPath: string
  configText: string
  speedupEnabled?: boolean
  multiplexEnabled?: boolean
  keys: SshKey[]
  privateKeys: Array<{ name: string; path: string }>
}

export interface GitHubUser {
  login: string
  name: string
  id: number
  avatarUrl: string
  htmlUrl: string
  publicRepos: number
  totalPrivateRepos: number
}

export interface GitHubRepo {
  id: number
  name: string
  fullName: string
  private: boolean
  description: string
  cloneUrl: string
  sshUrl: string
  defaultBranch: string
  updatedAt: string
  owner: { login: string; avatarUrl: string }
}

export interface GitProxyState {
  http: string
  https: string
}

export interface SystemProxyState {
  enabled: boolean
  server: string
  autoConfig: string
  rawEnabled: number
}

export interface ToastItem {
  id: number
  title: string
  description?: string
  kind: 'success' | 'error' | 'info'
}

export interface CommitFileChange {
  status: string
  label: string
  path: string
  oldPath: string
  additions: number
  deletions: number
  binary: boolean
}

export interface CommitDetailsResult {
  empty?: boolean
  hash: string
  shortHash: string
  author: string
  email: string
  date: string
  subject: string
  body: string
  files: CommitFileChange[]
  fileCount: number
  totalAdditions: number
  totalDeletions: number
  error?: string
}

export interface RepoTreeEntry {
  path: string
  size: number
}

export interface RepoTreeResult {
  ref: string
  entries: RepoTreeEntry[]
  fileCount: number
  totalSize: number
  truncated: boolean
  error?: string
}

export interface RepoFileResult {
  path: string
  ref: string
  content: string
  binary?: boolean
  truncated?: boolean
  size?: number
  error?: string
}

export interface EnvToolInfo {
  installed: boolean
  path: string
  version: string
}

export interface EnvGhInfo extends EnvToolInfo {
  authenticated: boolean
  account: string
}

export interface EnvStatus {
  git: EnvToolInfo
  winget: EnvToolInfo
  gh: EnvGhInfo
  ssh: {
    installed: boolean
    path: string
    version: string
    keyCount: number
    hasConfig: boolean
    sshDir: string
  }
  gitGlobal: {
    userName: string
    userEmail: string
    credentialHelper: string
    defaultBranch: string
  }
  credentials: {
    githubCount: number
    hasGitHubCredential: boolean
  }
  fonts: {
    installed: string[]
    missing: string[]
  }
  summary: {
    gitReady: boolean
    identityReady: boolean
    helperReady: boolean
    authReady: boolean
    accountsCount: number
    overallReady: boolean
  }
}

export interface EnvQuickSetupAccountParams {
  id?: string
  authType: AuthType
  name?: string
  githubUser?: string
  gitName?: string
  email?: string
  httpsUser?: string
  token?: string
  verifyToken?: boolean
  sshHost?: string
  sshKey?: string
  overwriteSshKey?: boolean
  applyGlobal?: boolean
  makeDefault?: boolean
}

export interface EnvQuickSetupAccountResult {
  ok: boolean
  account: Account
  config: AppConfig
  publicKey: string
  publicPath: string
  githubLogin: string
  gitGlobal?: EnvStatus['gitGlobal']
  warnings: string[]
}

export type RepoEventKind = 'worktree' | 'git' | 'head'

export interface RepoChangeEvent {
  path: string
  kind: RepoEventKind
  headChanged: boolean
  seq: number
}

export interface RepoReadyEvent {
  ok: boolean
  path: string
  seq: number
}
