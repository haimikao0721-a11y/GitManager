import type { RpcMethod } from '@/types/rpc-methods.generated'
import type {
  Branch,
  HistoryResult,
  InspectorFocus,
  InspectorTab,
  RepoStatus,
  Stash,
  WorktreeInfo
} from '@/types/api'

export type RepoRefreshHistory = boolean | 'ifHeadChanged'
export type RepoRefreshScope = 'status' | 'bundle'

export interface RepoRefreshOptions {
  history?: RepoRefreshHistory
  force?: boolean
  scope?: RepoRefreshScope
}

export function mergeRefreshHistory(
  current: RepoRefreshHistory,
  next: RepoRefreshHistory
): RepoRefreshHistory {
  if (current === true || next === true) return true
  if (current === 'ifHeadChanged' || next === 'ifHeadChanged') return 'ifHeadChanged'
  return false
}

export function mergeRefreshScope(
  current: RepoRefreshScope,
  next: RepoRefreshScope
): RepoRefreshScope {
  return current === 'bundle' || next === 'bundle' ? 'bundle' : 'status'
}

export interface PendingMutation {
  method: RpcMethod
  params: Record<string, unknown>
  successTitle: string
  options: { history?: boolean; refreshInfo?: boolean; scope?: RepoRefreshScope }
  path: string
}

export interface ConflictUndoEntry {
  path: string
  file: string
}

export interface SplitChunkDraft {
  repoPath: string
  file: string
  patch: string
  hunkHeader: string
  sourceStaged: boolean
}

export interface RepoWorkspaceSnapshot {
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
