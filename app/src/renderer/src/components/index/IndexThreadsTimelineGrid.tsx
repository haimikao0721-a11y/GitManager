import {
  Archive,
  ArchiveRestore,
  CheckCircle2,
  Database,
  FolderGit2,
  History,
  RotateCcw,
  Trash2
} from 'lucide-react'
import { Badge, Button, Card, EmptyState, Select } from '@/components/ui'
import { cn } from '@/lib/utils'
import {
  formatTime,
  JsonObj,
  NODE_KIND_TONE,
  type TimelineState
} from './indexUtils'

type Props = {
  en: boolean
  threads: JsonObj[]
  timeline: TimelineState | null
  busyKey: string
  checkpointResult: JsonObj | null
  compareResult: JsonObj | null
  compareTargetId: string
  setCompareTargetId: (value: string) => void
  restoreResult: JsonObj | null
  recallTimeline: (thread: JsonObj) => Promise<void>
  setThreadArchived: (thread: JsonObj, archived: boolean) => Promise<void>
  deleteThread: (thread: JsonObj) => Promise<void>
  restoreNode: (node: JsonObj) => Promise<void>
  rollbackNode: (node: JsonObj) => Promise<void>
  validateCheckpoint: (checkpoint: JsonObj) => Promise<void>
  compareCheckpoint: (checkpoint: JsonObj) => Promise<void>
  restoreCheckpoint: (checkpoint: JsonObj) => Promise<void>
}

export function IndexThreadsTimelineGrid(props: Props) {
  const {
    en,
    threads,
    timeline,
    busyKey,
    checkpointResult,
    compareResult,
    compareTargetId,
    setCompareTargetId,
    restoreResult,
    recallTimeline,
    setThreadArchived,
    deleteThread,
    restoreNode,
    rollbackNode,
    validateCheckpoint,
    compareCheckpoint,
    restoreCheckpoint
  } = props

  return (
    <>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <FolderGit2 className="h-3.5 w-3.5 text-[var(--accent)]" />
              {en ? 'Threads & sessions' : '会话与线程'}
            </div>
            <span className="text-[10px] text-[var(--faint)]">{threads.length}</span>
          </div>
          {threads.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Database className="h-5 w-5" />}
                title={en ? 'No indexed threads yet' : '还没有索引会话'}
                description={en ? 'Run an ACP task or sync a context snapshot to populate the index.' : '运行 ACP 任务或同步上下文快照后会出现在这里。'}
              />
            </div>
          ) : (
            <div className="max-h-[520px] divide-y divide-[var(--border)] overflow-y-auto">
              {threads.map((thread) => {
                const id = String(thread.id ?? '')
                const archived = Boolean(thread.archivedAt)
                const active = timeline?.thread.id === id
                return (
                  <div key={id} className={cn('px-3.5 py-2.5 transition-colors', active && 'bg-[var(--accent-soft)]/50')}>
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onClick={() => void recallTimeline(thread)}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-[var(--text-strong)]">
                            {thread.title || id}
                          </span>
                          {archived ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">
                          {thread.repoPath || '—'} · {id}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--faint)]">
                          <span>{thread.taskCount ?? 0} {en ? 'tasks' : '任务'}</span>
                          <span>· {thread.nodeCount ?? 0} {en ? 'nodes' : '节点'}</span>
                          <span>· {thread.artifactCount ?? 0} {en ? 'artifacts' : '产物'}</span>
                          <span>· {formatTime(thread.lastActivityAt)}</span>
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          title={en ? 'Open timeline' : '查看时间线'}
                          onClick={() => void recallTimeline(thread)}
                          loading={busyKey === `timeline:${id}`}
                        >
                          <History className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          title={archived ? (en ? 'Unarchive' : '取消归档') : en ? 'Archive' : '归档'}
                          onClick={() => void setThreadArchived(thread, !archived)}
                          loading={busyKey === `archive:${id}`}
                        >
                          {archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          title={en ? 'Delete' : '删除'}
                          onClick={() => void deleteThread(thread)}
                          loading={busyKey === `delete:${id}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <History className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span className="truncate">
                {timeline ? timeline.thread.title || timeline.thread.id : en ? 'Timeline & checkpoints' : '时间线与检查点'}
              </span>
            </div>
            {timeline ? (
              <Badge variant={timeline.thread.archivedAt ? 'warning' : 'outline'}>
                {timeline.nodes.length} {en ? 'nodes' : '节点'} · {timeline.checkpoints.length} {en ? 'checkpoints' : '检查点'}
              </Badge>
            ) : null}
          </div>
          {!timeline ? (
            <div className="flex min-h-[220px] items-center justify-center p-6 text-xs text-[var(--muted)]">
              {en ? 'Select a thread to inspect its node timeline and checkpoints.' : '选择左侧会话查看节点时间线与检查点。'}
            </div>
          ) : (
            <div className="max-h-[620px] overflow-y-auto">
              <div className="border-b border-[var(--border)] p-3">
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                  {en ? 'Node timeline' : '节点时间线'}
                </div>
                <div className="space-y-1.5">
                  {timeline.nodes.map((node) => (
                    <div key={String(node.id)} className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2.5 py-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', NODE_KIND_TONE[String(node.kind)] ?? 'bg-[var(--panel-soft)] text-[var(--muted)]')}>
                              {String(node.kind ?? '')}
                            </span>
                            <span className="text-[11px] font-medium text-[var(--text-strong)]">
                              {node.title || node.id}
                            </span>
                            {node.alias ? <Badge variant="outline">@{String(node.alias)}</Badge> : null}
                            {node.model ? <Badge variant="muted">{String(node.model)}</Badge> : null}
                          </div>
                          {node.summary ? (
                            <div className="mt-1 line-clamp-2 text-[10px] leading-4 text-[var(--muted)]">
                              {String(node.summary)}
                            </div>
                          ) : null}
                          <div className="mt-0.5 text-[10px] text-[var(--faint)]">
                            {formatTime(node.createdAt)}
                            {node.checkpointId ? ` · ${node.checkpointId}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-0.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            title={en ? 'Fork from this node' : '从此节点 Fork 新会话'}
                            aria-label={en ? 'Fork from this node' : '从此节点 Fork 新会话'}
                            onClick={() => void restoreNode(node)}
                            loading={busyKey === `restore-node:${node.id}`}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            title={
                              en
                                ? 'Rollback to this node in a new worktree/branch (using its associated checkpoint)'
                                : '从此节点回滚到新的 worktree/分支（使用关联检查点）'
                            }
                            aria-label={
                              en
                                ? 'Rollback to this node worktree'
                                : '回滚到节点 worktree'
                            }
                            onClick={() => void rollbackNode(node)}
                            loading={busyKey === `rollback-node:${node.id}`}
                          >
                            <FolderGit2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-3">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                    {en ? 'Git checkpoints' : 'Git 检查点'}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {timeline.checkpoints.length > 0 ? (
                      <Select
                        value={compareTargetId}
                        onChange={(event) => setCompareTargetId(event.target.value)}
                        className="h-6 max-w-[210px] text-[10px]"
                        title={en ? 'Compare target checkpoint (default: auto after/current)' : '对比目标检查点（默认：自动 after/当前工作区）'}
                      >
                        <option value="">{en ? 'Compare: auto (after/current)' : '对比：自动（after/当前）'}</option>
                        {timeline.checkpoints.map((cp) => (
                          <option key={String(cp.id)} value={String(cp.id)}>
                            {String(cp.id)} @ {String(cp.gitHeadOid ?? '').slice(0, 7)}
                          </option>
                        ))}
                      </Select>
                    ) : null}
                    {checkpointResult ? (
                      <Badge variant={checkpointResult.valid ? 'success' : 'danger'}>
                        {checkpointResult.valid ? (en ? 'valid' : '校验有效') : en ? 'invalid' : '校验失败'}
                      </Badge>
                    ) : null}
                  </div>
                </div>
                {timeline.checkpoints.length === 0 ? (
                  <div className="text-[11px] text-[var(--faint)]">
                    {en ? 'No checkpoint synced for this thread yet. Agent tasks with Git checkpoints sync automatically.' : '该会话还没有检查点；带 Git 检查点的 Agent 任务会自动同步。'}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {timeline.checkpoints.map((checkpoint) => (
                      <div key={String(checkpoint.id)} className="rounded border border-[var(--border)] px-2.5 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 text-[11px]">
                            <div className="truncate font-medium text-[var(--text-strong)]">
                              {String(checkpoint.gitBranch || '—')} @ {String(checkpoint.gitHeadOid || '—').slice(0, 10)}
                            </div>
                            <div className="text-[10px] text-[var(--muted)]">
                              {formatTime(checkpoint.createdAt)} · {checkpoint.restoreAvailable ? (en ? 'restore available' : '可恢复') : en ? 'payload expired' : '载荷已过期'} · {String(checkpoint.id)}
                            </div>
                          </div>
                          <div className="flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void validateCheckpoint(checkpoint)}
                              loading={busyKey === `validate:${checkpoint.id}`}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              {en ? 'Validate' : '校验'}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void compareCheckpoint(checkpoint)}
                              loading={busyKey === `compare:${checkpoint.id}`}
                            >
                              <History className="h-3.5 w-3.5" />
                              {en ? 'Compare' : '对比'}
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!checkpoint.restoreAvailable}
                              onClick={() => void restoreCheckpoint(checkpoint)}
                              loading={busyKey === `restore:${checkpoint.id}`}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              {en ? 'Restore' : '恢复'}
                            </Button>
                          </div>
                        </div>
                        {(checkpointResult as JsonObj | null)?.checkpointId === checkpoint.id ? (
                          <div className="mt-1.5 rounded bg-[var(--panel-soft)] p-1.5 text-[10px] text-[var(--muted)]">
                            {(((checkpointResult as JsonObj).checks as JsonObj[] | undefined) ?? []).map((check) => (
                              <div key={String(check.id)} className={check.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'}>
                                {check.ok ? '✓' : '✗'} {String(check.id)}: {String(check.detail ?? '')}
                              </div>
                            ))}
                            <div className="mt-0.5 text-[var(--faint)]">
                              HEAD {String((checkpointResult as JsonObj).currentHead ?? '').slice(0, 10) || '—'} · snapshot v{String((checkpointResult as JsonObj).snapshotVersion ?? 1)} · files {String((checkpointResult as JsonObj).snapshotFileCount ?? 0)} · staged {String((checkpointResult as JsonObj).stagedPatchBytes ?? 0)} B · unstaged {String((checkpointResult as JsonObj).dirtyPatchBytes ?? 0)} B · untracked {String((checkpointResult as JsonObj).untrackedCount ?? 0)} · after {checkpointResult && (checkpointResult as JsonObj).afterPresent ? ((checkpointResult as JsonObj).afterRestoreAvailable ? (en ? 'available' : '可用') : en ? 'unavailable' : '不可用') : '—'}
                            </div>
                            {(((checkpointResult as JsonObj).warnings as string[] | undefined) ?? []).length > 0 ? (
                              <div className="mt-0.5 text-[var(--warning)]">
                                {(((checkpointResult as JsonObj).warnings as string[] | undefined) ?? []).join('; ')}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {String((compareResult as JsonObj | null)?.from?.checkpointId ?? '') === String(checkpoint.id) ? (
                          <div className="mt-1.5 rounded border border-[var(--border)] bg-[var(--panel-soft)]/50 p-1.5 text-[10px] text-[var(--muted)]">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-[var(--text-strong)]">
                                {en ? 'Compare' : '对比'}: {String((compareResult as JsonObj).to?.source ?? '')}
                                {(compareResult as JsonObj).to?.checkpointId
                                  ? ` · ${String((compareResult as JsonObj).to.checkpointId)}`
                                  : ''}
                              </span>
                              <Badge
                                variant={
                                  Number((compareResult as JsonObj).changedFileCount ?? 0) === 0 &&
                                  !(compareResult as JsonObj).patchChanged &&
                                  !(compareResult as JsonObj).headChanged
                                    ? 'success'
                                    : 'warning'
                                }
                              >
                                {en
                                  ? `${Number((compareResult as JsonObj).changedFileCount ?? 0)} file(s) differ`
                                  : `${Number((compareResult as JsonObj).changedFileCount ?? 0)} 个文件不同`}
                              </Badge>
                            </div>
                            {(compareResult as JsonObj).headChanged ? (
                              <div>
                                {en ? 'HEAD changed' : 'HEAD 已变化'}: {String((compareResult as JsonObj).from?.headOid ?? '').slice(0, 10)} → {String((compareResult as JsonObj).to?.headOid ?? '').slice(0, 10)}
                              </div>
                            ) : null}
                            {(compareResult as JsonObj).stagedPatchChanged ? (
                              <div>{en ? 'Staged patch differs' : '已暂存补丁有差异'}</div>
                            ) : null}
                            {(compareResult as JsonObj).dirtyPatchChanged ? (
                              <div>{en ? 'Unstaged patch differs' : '未暂存补丁有差异'}</div>
                            ) : null}
                            {(((compareResult as JsonObj).diffs as JsonObj[] | undefined) ?? []).slice(0, 24).map((diff, index) => (
                              <div key={`${String(diff.path)}:${index}`} className="truncate">
                                <span className="code-font text-[var(--text)]">{String(diff.change ?? '')}</span> · {String(diff.path ?? '')}
                                {diff.fromStatus || diff.toStatus
                                  ? ` · ${String(diff.fromStatus || '—')} → ${String(diff.toStatus || '—')}`
                                  : ''}
                              </div>
                            ))}
                            {(((compareResult as JsonObj).diffs as JsonObj[] | undefined) ?? []).length > 24 ? (
                              <div className="text-[var(--faint)]">
                                +{(((compareResult as JsonObj).diffs as JsonObj[] | undefined) ?? []).length - 24}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
                {restoreResult ? (
                  <div className="mt-2 rounded border border-[var(--success-border)] bg-[var(--success-soft)] p-2 text-[10px] text-[var(--success)]">
                    <div className="font-medium">
                      {restoreResult.rollback
                        ? en
                          ? 'Rollback worktree created'
                          : '已创建回滚 worktree'
                        : en
                          ? 'Restored worktree'
                          : '已恢复 worktree'}
                      : {String(restoreResult.branch ?? '')}
                      {restoreResult.state ? ` · ${String(restoreResult.state)}` : ''}
                    </div>
                    <div className="break-all">{String(restoreResult.worktreePath ?? '')}</div>
                    <div>
                      {en ? 'Applied snapshot files' : '已应用快照文件'}: {((restoreResult.appliedFiles as string[] | undefined) ?? []).join(', ') || '—'}
                    </div>
                    <div>
                      {en ? 'Patches' : '补丁'}: staged {String((restoreResult.appliedPatches as JsonObj | undefined)?.staged ?? false)} · unstaged {String((restoreResult.appliedPatches as JsonObj | undefined)?.dirty ?? false)} ·{' '}
                      {en ? 'untracked' : '未跟踪'} {((restoreResult.untrackedApplied as string[] | undefined) ?? []).length}
                    </div>
                    {(((restoreResult.warnings as string[] | undefined) ?? []).length > 0) ? (
                      <div className="text-[var(--warning)]">
                        {(((restoreResult.warnings as string[] | undefined) ?? []).join('; '))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </Card>
      </div>
    </>
  )
}
