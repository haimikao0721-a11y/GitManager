import { FileText, History, Server } from 'lucide-react'
import { Badge, Button, Card, Input, Select } from '@/components/ui'
import { formatTime, JsonObj, type TaskViewerState } from './indexUtils'

type Props = {
  en: boolean
  tasks: JsonObj[]
  filteredTasks: JsonObj[]
  taskFilter: string
  setTaskFilter: (value: string) => void
  taskSearch: string
  setTaskSearch: (value: string) => void
  taskBusy: string
  taskViewer: TaskViewerState | null
  setTaskViewer: (value: TaskViewerState | null) => void
  readTaskTranscript: (
    task: JsonObj,
    kind: 'output' | 'prompt' | 'thought'
  ) => Promise<void>
  recallTimeline: (thread: JsonObj) => Promise<void>
}

export function IndexTaskRecordsCard(props: Props) {
  const {
    en,
    tasks,
    filteredTasks,
    taskFilter,
    setTaskFilter,
    taskSearch,
    setTaskSearch,
    taskBusy,
    taskViewer,
    setTaskViewer,
    readTaskTranscript,
    recallTimeline
  } = props

  return (
    <>
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Task records & content' : '任务记录与正文读取'}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={taskSearch}
              onChange={(event) => setTaskSearch(event.target.value)}
              placeholder={en ? 'Search id, alias, prompt, repo…' : '搜索 ID、别名、提示词、仓库…'}
              aria-label={en ? 'Search task records' : '搜索任务记录'}
              className="h-7 w-52 text-[11px]"
            />
            <Select
              value={taskFilter}
              onChange={(event) => setTaskFilter(event.target.value)}
              className="h-7 w-40 text-[11px]"
              aria-label={en ? 'Filter task records by status' : '按状态筛选任务记录'}
            >
              <option value="all">{en ? 'All statuses' : '全部状态'}</option>
              <option value="running">{en ? 'Running' : '执行中'}</option>
              <option value="completed">{en ? 'Completed' : '已完成'}</option>
              <option value="failed">{en ? 'Failed / cancelled' : '失败 / 取消'}</option>
              <option value="skeleton">{en ? 'Skeleton only' : '仅骨架'}</option>
              <option value="archived">{en ? 'Archived' : '已归档'}</option>
            </Select>
            <span className="text-[10px] text-[var(--faint)]">
              {filteredTasks.length}/{tasks.length}
            </span>
          </div>
        </div>
        {filteredTasks.length === 0 ? (
          <div className="p-5 text-center text-xs text-[var(--muted)]">
            {en ? 'No indexed task records match this filter.' : '没有匹配该筛选条件的任务记录。'}
          </div>
        ) : (
          <div className="max-h-[380px] divide-y divide-[var(--border)] overflow-y-auto">
            {filteredTasks.map((task) => {
              const id = String(task.id ?? '')
              const skeleton = task.payloadState === 'skeleton'
              const archived = Boolean(task.archivedAt)
              return (
                <div key={id} className="flex flex-wrap items-start justify-between gap-2 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="code-font">@{String(task.alias ?? '—')}</Badge>
                      <Badge
                        variant={
                          task.status === 'completed'
                            ? 'success'
                            : task.status === 'failed' || task.status === 'cancelled'
                              ? 'danger'
                              : task.status === 'waiting_permission'
                                ? 'warning'
                                : 'muted'
                        }
                      >
                        {String(task.status ?? '')}
                      </Badge>
                      {task.crossHost ? (
                        <Badge
                          variant={task.ownerHostOnline === false ? 'warning' : 'accent'}
                          title={`${String(task.ownerHostKind ?? '')} · ${String(task.ownerHostId ?? '')}`}
                        >
                          <Server className="mr-1 h-3 w-3" />
                          {task.ownerHostKind === 'mcp'
                            ? en
                              ? 'MCP host'
                              : 'MCP 宿主'
                            : task.ownerHostKind === 'desktop' || task.ownerHostKind === 'native-desktop'
                              ? en
                                ? 'Desktop host'
                                : '桌面宿主'
                              : String(task.ownerHostKind || (en ? 'Remote host' : '远程宿主'))}
                          {' · '}
                          {task.ownerHostOnline === false ? (en ? 'offline' : '离线') : en ? 'live' : '在线'}
                        </Badge>
                      ) : null}
                      {archived ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                      {skeleton ? <Badge variant="warning">{en ? 'skeleton' : '仅骨架'}</Badge> : null}
                      {task.configValues?.model ? (
                        <span className="code-font truncate text-[10px] text-[var(--faint)]">
                          {String(task.configValues.model)}
                        </span>
                      ) : null}
                      <span className="text-[10px] text-[var(--faint)]">{id}</span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text)]">
                      {String(task.prompt || task.summary || '—')}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">
                      {String(task.repoPath || '—')} · {formatTime(Date.parse(String(task.updatedAt ?? '')) || 0)} ·{' '}
                      {Number(task.durationMs ?? 0)} ms ·{' '}
                      {skeleton
                        ? en
                          ? 'payload expired (summary only)'
                          : '载荷已过期（仅摘要）'
                        : en
                          ? 'payload retained'
                          : '载荷可读'}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={taskBusy === `${id}:output`}
                      onClick={() => void readTaskTranscript(task, 'output')}
                    >
                      {en ? 'Output' : '输出'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={taskBusy === `${id}:thought`}
                      onClick={() => void readTaskTranscript(task, 'thought')}
                    >
                      {en ? 'Thought' : '思考'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={en ? 'Open task thread timeline' : '查看任务会话时间线'}
                      aria-label={en ? 'Open task thread timeline' : '查看任务会话时间线'}
                      onClick={() => void recallTimeline({ id: String(task.threadId || id), title: task.prompt || id })}
                    >
                      <History className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {taskViewer ? (
          <div className="border-t border-[var(--border)] bg-[var(--panel-soft)]/30 p-3">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 truncate text-[11px] font-medium text-[var(--text-strong)]">
                {String(taskViewer.task.alias ?? '')} · {String(taskViewer.task.id ?? '')} ·{' '}
                {taskViewer.kind} · {taskViewer.size} bytes
              </div>
              <div className="flex items-center gap-1">
                {(['output', 'prompt', 'thought'] as const).map((kind) => (
                  <Button
                    key={kind}
                    size="sm"
                    variant={taskViewer.kind === kind ? 'primary' : 'ghost'}
                    loading={taskBusy === `${String(taskViewer.task.id ?? '')}:${kind}`}
                    onClick={() => void readTaskTranscript(taskViewer.task, kind)}
                  >
                    {kind === 'output'
                      ? en
                        ? 'Output'
                        : '输出'
                      : kind === 'prompt'
                        ? en
                          ? 'Prompt'
                          : '提示词'
                        : en
                          ? 'Thought'
                          : '思考'}
                  </Button>
                ))}
                <Button size="sm" variant="ghost" onClick={() => setTaskViewer(null)}>
                  {en ? 'Close' : '关闭'}
                </Button>
              </div>
            </div>
            {!taskViewer.available ? (
              <div className="rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] p-2 text-[11px] leading-5 text-[var(--warning)]">
                {en ? 'Original payload has expired. Skeleton summary: ' : '原始载荷已过期，保留骨架摘要：'}
                <div className="mt-1 whitespace-pre-wrap text-[var(--text)]">
                  {String(taskViewer.task.summary || taskViewer.task.prompt || '—')}
                </div>
              </div>
            ) : (
              <>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 text-[11px] leading-5 text-[var(--text)]">
                  {taskViewer.content || (en ? '(empty)' : '（空）')}
                </pre>
                {taskViewer.truncated ? (
                  <div className="mt-1 text-[10px] text-[var(--faint)]">
                    {en ? 'Showing the first 64 KB. Use agent.task.transcript with offset for more.' : '当前显示前 64 KB，可通过 agent.task.transcript 指定 offset 读取更多。'}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </Card>
    </>
  )
}
