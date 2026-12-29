import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  Pause,
  Square,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Badge, Button, Dialog, Spinner } from '@/components/ui'
import { AgentTaskCheckpointBar } from '@/components/AgentTaskCheckpointBar'
import { formatModelLabel } from '@/lib/agentConfig'
import { fusionRunTasks, taskDeepLink } from '@/lib/fusionWorkers'
import { isTaskRunning } from '@/lib/terminalMetrics'
import { cn, copyText } from '@/lib/utils'
import type { AgentTask } from '@/types/api'

function formatDuration(ms: number): string {
  const value = Number(ms) || 0
  if (value < 1000) return `${value}ms`
  if (value < 60000) return `${(value / 1000).toFixed(1)}s`
  return `${Math.floor(value / 60000)}m ${Math.round((value % 60000) / 1000)}s`
}

function TaskStatusBadge({ task, en }: { task: AgentTask; en: boolean }) {
  if (task.status === 'completed') {
    return (
      <Badge variant="success">
        <CheckCircle2 className="mr-1 h-3 w-3" />
        {en ? 'Completed' : '完成'}
      </Badge>
    )
  }
  if (task.status === 'failed') {
    return (
      <Badge variant="danger">
        <XCircle className="mr-1 h-3 w-3" />
        {en ? 'Failed' : '失败'}
      </Badge>
    )
  }
  if (task.status === 'cancelled') {
    return <Badge variant="muted">{en ? 'Cancelled' : '已取消'}</Badge>
  }
  if (task.status === 'paused') {
    return <Badge variant="warning">{en ? 'Paused' : '已暂停'}</Badge>
  }
  if (task.status === 'queued') {
    return <Badge variant="muted">{en ? 'Queued' : '排队中'}</Badge>
  }
  if (task.status === 'waiting_permission') {
    return (
      <Badge variant="warning">
        <AlertTriangle className="mr-1 h-3 w-3" />
        {en ? 'Waiting approval' : '等待确认'}
      </Badge>
    )
  }
  return (
    <Badge variant="accent">
      <Spinner className="mr-1 h-2.5 w-2.5" />
      {en ? 'Running' : '执行中'}
    </Badge>
  )
}

export function AgentTaskDetailDialog() {
  const { t, language } = useI18n()
  const en = language === 'en'
  const taskId = useAppStore((state) => state.agentTaskDetailId)
  const closeDetail = useAppStore((state) => state.closeAgentTaskDetail)
  const openDetail = useAppStore((state) => state.openAgentTaskDetail)
  const task = useAppStore((state) =>
    taskId ? state.agentTasks.find((item) => item.id === taskId) : undefined
  )
  const agentTasks = useAppStore((state) => state.agentTasks)
  const agentCoordinator = useAppStore((state) => state.agentCoordinator)
  const agentFusionHistory = useAppStore((state) => state.agentFusionHistory)
  const getAgentTask = useAppStore((state) => state.getAgentTask)
  const respondAgentPermission = useAppStore((state) => state.respondAgentPermission)
  const cancelAgentTask = useAppStore((state) => state.cancelAgentTask)
  const pauseAgentTask = useAppStore((state) => state.pauseAgentTask)

  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const [loadingFull, setLoadingFull] = useState(false)
  const [fullOutput, setFullOutput] = useState<{
    taskId: string
    content: string
    truncated: boolean
  } | null>(null)
  const outputRef = useRef<HTMLDivElement | null>(null)

  const fusionRun = useMemo(() => {
    if (!task?.threadId) return null
    if (agentCoordinator?.id === task.threadId) return agentCoordinator
    return agentFusionHistory.find((run) => run.id === task.threadId) ?? null
  }, [agentCoordinator, agentFusionHistory, task?.threadId])

  const runTasks = useMemo(
    () => (fusionRun ? fusionRunTasks(fusionRun, agentTasks) : { brain: [], workers: [] }),
    [fusionRun, agentTasks]
  )
  const workerNav = useMemo(() => {
    const items: Array<{ task: AgentTask; brain: boolean }> = []
    for (const brain of runTasks.brain) items.push({ task: brain, brain: true })
    for (const worker of runTasks.workers) items.push({ task: worker, brain: false })
    return items
  }, [runTasks])

  useEffect(() => {
    if (!taskId) return
    setCopied(false)
    setFullOutput(null)
    if (useAppStore.getState().agentTasks.some((item) => item.id === taskId)) return
    setLoading(true)
    void getAgentTask(taskId).finally(() => setLoading(false))
  }, [taskId, getAgentTask])

  const running = Boolean(task && isTaskRunning(task))
  const shownOutput =
    fullOutput && fullOutput.taskId === task?.id ? fullOutput.content : (task?.outputText ?? '')

  useEffect(() => {
    if (!running || fullOutput || !outputRef.current || !task?.outputText) return
    outputRef.current.scrollTop = outputRef.current.scrollHeight
  }, [fullOutput, running, task?.outputText])

  if (!taskId) return null

  const canControl =
    Boolean(task) &&
    task?.controlAvailable !== false &&
    !(task?.crossHost && task?.ownerHostOnline === false)

  const copyPrompt = async () => {
    if (!task) return
    await copyText(task.prompt ?? '')
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  const loadFullOutput = async () => {
    if (!task || loadingFull) return
    setLoadingFull(true)
    try {
      const res = await window.api.invoke<{
        available?: boolean
        content?: string
        truncated?: boolean
      }>('agent.task.transcript', {
        taskId: task.id,
        kind: 'output',
        offset: 0,
        limit: 512 * 1024
      })
      setFullOutput({
        taskId: task.id,
        content: String(res?.content ?? ''),
        truncated: Boolean(res?.truncated)
      })
    } catch (error) {
      useAppStore
        .getState()
        .toast(
          'error',
          t('fusionWorkerLoadFullOutputFailed'),
          error instanceof Error ? error.message : String(error)
        )
    } finally {
      setLoadingFull(false)
    }
  }

  const title = task
    ? t('fusionWorkerDetailTitle', { alias: task.alias })
    : t('fusionWorkerDetailTitle', { alias: taskId })

  const openTaskWindow = async () => {
    if (!task) return
    try {
      const opened = await window.api.openWindow(taskDeepLink(task.id))
      if (!opened) throw new Error(t('fusionWorkerOpenWindowFailed'))
    } catch (error) {
      useAppStore
        .getState()
        .toast(
          'error',
          t('fusionWorkerOpenWindowFailed'),
          error instanceof Error ? error.message : String(error)
        )
    }
  }

  return (
    <Dialog
      open={Boolean(taskId)}
      onOpenChange={(open) => {
        if (!open) closeDetail()
      }}
      title={title}
      description={t('fusionWorkerDetailDesc')}
      width="max-w-4xl"
    >
      {loading && !task ? (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--muted)]">
          <Spinner className="h-4 w-4" />
          {t('fusionWorkerLoadingTask')}
        </div>
      ) : !task ? (
        <div className="space-y-1 py-8 text-center text-xs text-[var(--muted)]">
          <div>{t('agentTaskNotFound')}</div>
          <div className="code-font text-[11px] text-[var(--faint)]">{taskId}</div>
        </div>
      ) : (
        <div className="space-y-3">
          {workerNav.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {workerNav.map(({ task: item, brain }) => {
                const active = item.id === task.id
                const live = isTaskRunning(item)
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => openDetail(item.id)}
                    className={cn(
                      'focus-ring inline-flex max-w-[220px] items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors',
                      active
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
                    )}
                    title={`${brain ? t('fusionBrainLabel') : t('fusionWorkerLabel')} · ${item.id}`}
                  >
                    {live ? (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                    ) : (
                      <span
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          item.status === 'completed'
                            ? 'bg-emerald-400'
                            : item.status === 'failed'
                              ? 'bg-rose-400'
                              : 'bg-zinc-500'
                        )}
                      />
                    )}
                    <span className="code-font truncate">@{item.alias}</span>
                    <span className="shrink-0 text-[9px] opacity-75">
                      {brain ? t('fusionBrainLabel') : t('fusionWorkerLabel')}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="code-font">
              @{task.alias}
            </Badge>
            <TaskStatusBadge task={task} en={en} />
            {task.configValues?.model ? (
              <span
                className="code-font truncate text-[10px] text-[var(--faint)]"
                title={task.configValues.model}
              >
                {formatModelLabel(task.configValues.model)}
              </span>
            ) : null}
            {task.autoApprove ? (
              <Badge variant="success" title={t('fusionWorkerAutoApprove')}>
                {t('fusionWorkerAutoApprove')}
              </Badge>
            ) : null}
            {task.autoContinues ? (
              <Badge variant="accent">
                {t('agentAutoContinueBadge', { count: String(task.autoContinues) })}
              </Badge>
            ) : null}
            <span className="ml-auto text-[10px] tabular-nums text-[var(--faint)]">
              {formatDuration(task.durationMs)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--faint)]">
            <span>{t('fusionWorkerTaskIdLabel')}:</span>
            <span className="code-font">{task.id}</span>
            {task.threadId ? (
              <>
                <span>·</span>
                <span>{t('fusionWorkerRunLabel')}:</span>
                <span className="code-font">{task.threadId}</span>
              </>
            ) : null}
          </div>

          {task.pendingPermission ? (
            <div className="space-y-2 rounded-md border border-[var(--warning)]/40 bg-[var(--warning-soft)]/25 p-2.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-strong)]">
                <AlertTriangle className="h-3.5 w-3.5 text-[var(--warning)]" />
                {task.pendingPermission.title}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(task.pendingPermission.options ?? []).map((opt) => (
                  <Button
                    key={opt.optionId}
                    size="sm"
                    variant={opt.kind.startsWith('allow') ? 'primary' : 'ghost'}
                    disabled={!canControl}
                    onClick={() => void respondAgentPermission(task.id, 'selected', opt.optionId)}
                  >
                    {opt.name || opt.optionId}
                  </Button>
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canControl}
                  onClick={() => void respondAgentPermission(task.id, 'cancelled')}
                >
                  {t('cancel')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!canControl}
                  title={t('agentPermissionAutoTakeover')}
                  onClick={() => void respondAgentPermission(task.id, 'auto')}
                >
                  {t('agentPermissionAutoTakeoverShort')}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="overflow-hidden rounded-md border border-[var(--border)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--panel-soft)] px-3 py-1.5">
              <span className="text-xs font-semibold text-[var(--text-strong)]">
                {t('fusionWorkerInputLabel')}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[10px]"
                onClick={() => void copyPrompt()}
              >
                <Copy className="h-3 w-3" />
                {copied ? t('fusionWorkerCopied') : t('fusionWorkerCopyInput')}
              </Button>
            </div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-3 text-[11.5px] leading-5 text-[var(--text)]">
              {task.prompt || '—'}
            </pre>
          </div>

          <div className="overflow-hidden rounded-md border border-[var(--border)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--panel-soft)] px-3 py-1.5">
              <span className="text-xs font-semibold text-[var(--text-strong)]">
                {t('fusionWorkerAnswerLabel')}
              </span>
              <div className="flex items-center gap-1.5">
                {running ? <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" /> : null}
                {!running ||
                task.outputTruncated ||
                (fullOutput?.taskId === task.id && fullOutput.truncated) ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[10px]"
                    loading={loadingFull}
                    onClick={() => void loadFullOutput()}
                  >
                    {loadingFull
                      ? t('fusionWorkerLoadingFullOutput')
                      : t('fusionWorkerLoadFullOutput')}
                  </Button>
                ) : null}
              </div>
            </div>
            <div
              ref={outputRef}
              className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words p-3 text-[11.5px] leading-5 text-[var(--text)]"
            >
              {shownOutput ? (
                shownOutput
              ) : (
                <span className="text-[var(--faint)]">{t('fusionWorkerNoOutput')}</span>
              )}
            </div>
            {fullOutput?.taskId === task.id && fullOutput.truncated ? (
              <div className="border-t border-[var(--border)] px-3 py-1.5 text-[10px] text-[var(--warning)]">
                {t('fusionWorkerFullOutputTruncated')}
              </div>
            ) : null}
          </div>

          {task.error ? (
            <div className="whitespace-pre-wrap break-words rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] p-2 text-[11px] text-[var(--danger)]">
              {task.error}
            </div>
          ) : null}

          {task.steps && task.steps.length > 0 ? (
            <details
              open
              className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2.5 py-2"
            >
              <summary className="cursor-pointer select-none text-[11px] font-semibold text-[var(--muted)]">
                {t('fusionWorkerStepsLabel')} ({task.steps.length})
              </summary>
              <div className="mt-1.5 max-h-52 space-y-1 overflow-y-auto text-[11px]">
                {task.steps.map((step, idx) => (
                  <div
                    key={`${step.toolCallId || idx}-${idx}`}
                    className="flex items-start justify-between gap-2 rounded px-1 py-0.5"
                  >
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--text)]">
                      {step.title}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 text-[10px]',
                        step.status === 'failed'
                          ? 'text-[var(--danger)]'
                          : step.status === 'completed'
                            ? 'text-emerald-400'
                            : 'text-[var(--faint)]'
                      )}
                    >
                      {step.status}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          ) : null}

          {task.thoughtText ? (
            <details className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2.5 py-2">
              <summary className="cursor-pointer select-none text-[11px] font-semibold text-[var(--muted)]">
                {t('fusionWorkerThoughtLabel')}
              </summary>
              <div className="mt-1 max-h-56 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-5 text-[var(--muted)]">
                {task.thoughtText}
              </div>
            </details>
          ) : null}

          {task.gitCheckpoint ? <AgentTaskCheckpointBar task={task} compact /> : null}

          <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border)] pt-2">
            <Button size="sm" variant="secondary" onClick={() => void openTaskWindow()}>
              <ExternalLink className="h-3 w-3" />
              {t('fusionWorkerOpenWindow')}
            </Button>
            {running ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canControl}
                  onClick={() => void pauseAgentTask(task.id)}
                >
                  <Pause className="h-3 w-3" />
                  {en ? 'Pause' : '暂停'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canControl}
                  onClick={() => void cancelAgentTask(task.id)}
                >
                  <Square className="h-3 w-3" />
                  {en ? 'Stop' : '停止'}
                </Button>
              </>
            ) : null}
            <Button size="sm" variant="secondary" onClick={closeDetail}>
              {t('close')}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  )
}
