export type Theme = 'dark' | 'light' | 'sepia'
export type Language = 'zh-CN' | 'en'
export type BackgroundFit = 'cover' | 'contain' | 'fill' | 'tile'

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
export type PageId = 'accounts' | 'repos' | 'workspace' | 'theme' | 'terminal' | 'settings'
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
}

export interface AppConfig {
  version: number
  scanRoots: string[]
  accounts: Account[]
  repoAccountBindings?: Record<string, string>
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
