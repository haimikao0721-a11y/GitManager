import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  BrainCircuit,
  CheckCircle2,
  Layers,
  ListChecks,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Route,
  Server,
  ShieldCheck,
  Square,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { AgentAttachment, AgentExtension, AgentTask } from '@/types/api'
import {
  AGENT_MODEL_STALE_MS,
  configOptionValue,
  findConfigOption,
  flattenOptionValues,
  formatModelLabel,
  selectableConfigOptions
} from '@/lib/agentConfig'
import { ConfigPicker } from '@/components/ConfigPicker'
import { AgentAttachmentPicker } from '@/components/AgentAttachmentPicker'
import { AgentTaskCheckpointBar } from '@/components/AgentTaskCheckpointBar'
import { estimateFusionLevel, resolveFusionWorkers } from '@/lib/agentFusion'
import { Badge, Button, Card, EmptyState, Input, Select, Spinner, Switch, Textarea } from '@/components/ui'
import { cn } from '@/lib/utils'

type RouteDifficulty = 'light' | 'standard' | 'heavy'

interface AgentRouteRule {
  alias: string
  model: string
  custom?: boolean
}

interface AgentRouteConfig {
  weeklyCostBudget: number
  weeklyTaskBudget: number
  routes: Record<RouteDifficulty, AgentRouteRule>
}

const ROUTE_STORAGE_KEY = 'gitmanager.agentRouter.v1'
const DEFAULT_ROUTE_CONFIG: AgentRouteConfig = {
  weeklyCostBudget: 0,
  weeklyTaskBudget: 0,
  routes: {
    light: { alias: '', model: '', custom: false },
    standard: { alias: '', model: '', custom: false },
    heavy: { alias: '', model: '', custom: false }
  }
}

function loadRouteConfig(): AgentRouteConfig {
  try {
    const raw = window.localStorage.getItem(ROUTE_STORAGE_KEY)
    if (!raw) return DEFAULT_ROUTE_CONFIG
    const parsed = JSON.parse(raw) as Partial<AgentRouteConfig>
    return {
      weeklyCostBudget: Number(parsed.weeklyCostBudget) || 0,
      weeklyTaskBudget: Number(parsed.weeklyTaskBudget) || 0,
      routes: {
        light: { ...DEFAULT_ROUTE_CONFIG.routes.light, ...(parsed.routes?.light ?? {}) },
        standard: {
          ...DEFAULT_ROUTE_CONFIG.routes.standard,
          ...(parsed.routes?.standard ?? {})
        },
        heavy: { ...DEFAULT_ROUTE_CONFIG.routes.heavy, ...(parsed.routes?.heavy ?? {}) }
      }
    }
  } catch {
    return DEFAULT_ROUTE_CONFIG
  }
}

function persistRouteConfig(config: AgentRouteConfig): void {
  try {
    window.localStorage.setItem(ROUTE_STORAGE_KEY, JSON.stringify(config))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function estimateDifficulty(prompt: string): {
  level: RouteDifficulty
  score: number
  reasons: string[]
} {
  const text = prompt.toLowerCase()
  let score = 0
  const reasons: string[] = []
  if (prompt.length > 1500) {
    score += 3
    reasons.push('long prompt')
  } else if (prompt.length > 600) {
    score += 2
    reasons.push('medium-long prompt')
  } else if (prompt.length > 250) {
    score += 1
    reasons.push('moderately long prompt')
  }
  const heavyWords = [
    'architecture',
    'refactor',
    'migration',
    'migrate',
    'security',
    'performance',
    'entire repo',
    'multiple files',
    'across files',
    '重构',
    '架构',
    '迁移',
    '安全',
    '性能',
    '跨文件',
    '整个仓库',
    '测试覆盖'
  ]
  let heavyHits = 0
  for (const word of heavyWords) {
    if (text.includes(word)) {
      heavyHits += 1
      reasons.push(word)
    }
  }
  score += Math.min(3, heavyHits)
  const lightWords = [
    'typo',
    'rename',
    'explain',
    'read this',
    'simple',
    'quick',
    '小改',
    '改名',
    '解释',
    '看看',
    '简单'
  ]
  if (lightWords.some((word) => text.includes(word))) {
    score -= 1
    reasons.push('light cue')
  }
  const level: RouteDifficulty = score >= 4 ? 'heavy' : score >= 2 ? 'standard' : 'light'
  return { level, score, reasons }
}

function pickModelForDifficulty(
  ext: AgentExtension | undefined,
  values: Array<{ value: string; name: string; group?: string }>,
  level: RouteDifficulty
): string {
  if (!ext) return ''
  if (values.length === 0) return ext.configValues?.model ?? ''
  const tokens =
    level === 'light'
      ? ['free', 'flash', 'haiku', 'mini', 'lite', 'nano', 'fast']
      : level === 'heavy'
        ? ['pro', 'opus', 'sonnet', 'max', 'ultra', 'thinking', 'reason']
        : []
  if (tokens.length > 0) {
    const match = values.find((value) =>
      tokens.some((token) => `${value.name} ${value.value}`.toLowerCase().includes(token))
    )
    if (match) return match.value
  }
  return ext.configValues?.model || values[0]?.value || ''
}

function statusBadge(status: AgentTask['status'], en: boolean) {
  if (status === 'completed') {
    return (
      <Badge variant="success">
        <CheckCircle2 className="mr-1 h-3 w-3" />
        {en ? 'Completed' : '完成'}
      </Badge>
    )
  }
  if (status === 'failed') {
    return (
      <Badge variant="danger">
        <XCircle className="mr-1 h-3 w-3" />
        {en ? 'Failed' : '失败'}
      </Badge>
    )
  }
  if (status === 'cancelled') {
    return <Badge variant="muted">{en ? 'Cancelled' : '已取消'}</Badge>
  }
  if (status === 'paused') {
    return <Badge variant="warning">{en ? 'Paused' : '已暂停'}</Badge>
  }
  if (status === 'queued') {
    return <Badge variant="muted">{en ? 'Queued' : '排队中'}</Badge>
  }
  if (status === 'waiting_permission') {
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

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function AgentMonitorCard({
  ext,
  en,
  onUse,
  onLoadModels
}: {
  ext: AgentExtension
  en: boolean
  onUse: (alias: string) => void
  onLoadModels: (id: string) => void
}) {
  const extensionModels = useAppStore((state) => state.extensionModels)
  const loadingModels = useAppStore((state) => state.loadingModels)
  const extensionStatuses = useAppStore((state) => state.extensionStatuses)
  const extensionModelsError = useAppStore((state) => state.extensionModelsError)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const saveExtension = useAppStore((state) => state.saveExtension)
  const configOptions = extensionModels[ext.id] ?? []
  const modelOption = configOptions.find(
    (option) => option.id === 'model' || option.category === 'model'
  )
  const modelValues = flattenOptionValues(modelOption?.options)
  const modeOption = configOptions.find(
    (option) => option.id === 'mode' || option.category === 'mode'
  )
  const modeValues = flattenOptionValues(modeOption?.options)
  const status = extensionStatuses[ext.id]
  const running = agentTasks.filter(
    (task) =>
      task.alias === ext.alias &&
      (task.status === 'queued' ||
        task.status === 'starting' ||
        task.status === 'running' ||
        task.status === 'waiting_permission')
  ).length
  const currentModel =
    ext.configValues?.model || modelOption?.currentValue || modelValues[0]?.value || ''
  const currentMode =
    ext.configValues?.mode || modeOption?.currentValue || modeValues[0]?.value || ''

  const setConfig = (key: string, value: string) => {
    void saveExtension({
      ...ext,
      configValues: { ...(ext.configValues ?? {}), [key]: value }
    })
  }

  return (
    <div className="space-y-2.5 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-[var(--text-strong)]">{ext.name}</span>
            <Badge variant="outline" className="code-font">@{ext.alias}</Badge>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--faint)]">
            {status?.installed ? (
              <span className="text-[var(--success)]">
                {en ? 'Installed' : '已安装'}
                {status.version ? ` · ${status.version.slice(0, 22)}` : ''}
              </span>
            ) : status ? (
              <span className="text-[var(--warning)]">{en ? 'Not installed' : '未安装'}</span>
            ) : (
              <span className="text-[var(--faint)]">{en ? 'Detecting…' : '检测中…'}</span>
            )}
            <span>·</span>
            <span>{ext.acpConfigured ? (en ? 'ACP ready' : 'ACP 已就绪') : en ? 'ACP not configured' : 'ACP 未配置'}</span>
            {running > 0 ? (
              <span className="text-[var(--accent)]">· {running} {en ? 'running' : '执行中'}</span>
            ) : null}
          </div>
        </div>
        <Button size="sm" variant="secondary" className="shrink-0" onClick={() => onUse(ext.alias)}>
          <Play className="h-3.5 w-3.5" />
          {en ? 'Use' : '调度'}
        </Button>
      </div>

      {modeValues.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          {modeValues.map((mode) => (
            <button
              key={mode.value}
              type="button"
              onClick={() => setConfig(modeOption?.id ?? 'mode', mode.value)}
              className={cn(
                'focus-ring rounded-md border px-1.5 py-0.5 text-[10px] transition-colors',
                currentMode === mode.value
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
              )}
              title={mode.group ? `${mode.group} / ${mode.name}` : mode.name}
            >
              {mode.name}
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-[var(--faint)]">{en ? 'Model' : '模型'}</span>
        {modelValues.length > 0 ? (
          <ConfigPicker
            size="sm"
            value={currentModel}
            values={modelValues}
            onChange={(next) => setConfig(modelOption?.id ?? 'model', next)}
            className="w-[240px] shrink-0"
            searchPlaceholder={en ? 'Search models…' : '搜索模型…'}
            emptyText={en ? 'No matching models' : '没有匹配的模型'}
          />
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-[10px]"
            loading={Boolean(loadingModels[ext.id])}
            onClick={() => onLoadModels(ext.id)}
          >
            <RefreshCw className="h-3 w-3" />
            {en ? 'Load models' : '加载模型'}
          </Button>
        )}
      </div>
      {extensionModelsError[ext.id] && modelValues.length === 0 ? (
        <div className="line-clamp-2 text-[10px] leading-4 text-[var(--warning)]">
          {extensionModelsError[ext.id]}
        </div>
      ) : null}
    </div>
  )
}

export function SchedulerTaskCard({ task }: { task: AgentTask }) {
  const { language } = useI18n()
  const en = language === 'en'
  const cancelAgentTask = useAppStore((state) => state.cancelAgentTask)
  const pauseAgentTask = useAppStore((state) => state.pauseAgentTask)
  const respondAgentPermission = useAppStore((state) => state.respondAgentPermission)
  const followUpAgentTask = useAppStore((state) => state.followUpAgentTask)
  const startAgentTask = useAppStore((state) => state.startAgentTask)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const [followOpen, setFollowOpen] = useState(false)
  const [followText, setFollowText] = useState('')
  const [followAttachments, setFollowAttachments] = useState<AgentAttachment[]>([])
  const [followBusy, setFollowBusy] = useState(false)
  const [retryBusy, setRetryBusy] = useState(false)
  const [pauseBusy, setPauseBusy] = useState(false)
  const running =
    task.status === 'queued' ||
    task.status === 'starting' ||
    task.status === 'running' ||
    task.status === 'waiting_permission'
  const model = task.configValues?.model || ''
  const mode = task.configValues?.mode || ''
  const canControl = task.controlAvailable !== false && !(task.crossHost && task.ownerHostOnline === false)
  const ownerKindLabel =
    task.ownerHostKind === 'mcp'
      ? en
        ? 'MCP host'
        : 'MCP 宿主'
      : task.ownerHostKind === 'desktop' || task.ownerHostKind === 'native-desktop'
        ? en
          ? 'Desktop host'
          : '桌面宿主'
        : task.ownerHostKind || (en ? 'Remote host' : '远程宿主')
  const pauseCurrentTask = async () => {
    if (pauseBusy || !canControl) return
    setPauseBusy(true)
    try {
      await pauseAgentTask(task.id)
    } finally {
      setPauseBusy(false)
    }
  }

  const sendFollowUp = async () => {
    if (!followText.trim() || followBusy) return
    setFollowBusy(true)
    try {
      const next = await followUpAgentTask(task.id, followText, followAttachments)
      if (next) {
        setFollowOpen(false)
        setFollowText('')
        setFollowAttachments([])
      }
    } finally {
      setFollowBusy(false)
    }
  }

  const retryTask = async () => {
    if (retryBusy) return
    setRetryBusy(true)
    try {
      await startAgentTask({
        aliasOrId: task.alias,
        prompt: task.prompt,
        repoPath: task.repoPath,
        filePath: task.filePath,
        attachments: task.attachments,
        configValues: task.configValues,
        autoApprove: task.autoApprove,
        autonomy: task.autonomy
      })
    } finally {
      setRetryBusy(false)
    }
  }

  return (
    <div className="content-auto space-y-2.5 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="code-font">@{task.alias}</Badge>
            {statusBadge(task.status, en)}
            {task.crossHost ? (
              <Badge
                variant={canControl ? 'accent' : 'warning'}
                title={`${ownerKindLabel} · ${task.ownerHostId || ''}`}
              >
                <Server className="mr-1 h-3 w-3" />
                {canControl
                  ? en
                    ? `${ownerKindLabel} · live`
                    : `${ownerKindLabel} · 在线`
                  : en
                    ? `${ownerKindLabel} · offline`
                    : `${ownerKindLabel} · 离线`}
              </Badge>
            ) : null}
            {task.archivedAt ? (
              <Badge variant="warning">{en ? 'Archived' : '已归档'}</Badge>
            ) : null}
            {task.payloadState === 'skeleton' ? (
              <Badge variant="warning">
                {en ? 'Skeleton · payload expired' : '骨架 · 载荷已过期'}
              </Badge>
            ) : null}
            {task.parentId ? (
              <Badge variant="muted">
                <Layers className="mr-1 h-3 w-3" />
                {en ? 'Follow-up' : '追问'}
              </Badge>
            ) : null}
            {task.autoApprove ? (
              <Badge variant="success">
                <ShieldCheck className="mr-1 h-3 w-3" />
                {en ? 'Auto-takeover' : '自动接管'}
              </Badge>
            ) : null}
            {task.autoContinues ? (
              <Badge variant="accent">
                {en
                  ? `Auto-continued ×${task.autoContinues}`
                  : `自动续跑 ${task.autoContinues} 轮`}
              </Badge>
            ) : null}
            {model ? (
              <span className="code-font truncate text-[10px] text-[var(--faint)]" title={model}>
                {formatModelLabel(model)}
              </span>
            ) : null}
            {mode ? (
              <Badge variant="muted" className="code-font">
                {mode}
              </Badge>
            ) : null}
          </div>
          <div className="mt-1.5 line-clamp-3 text-xs font-medium leading-5 text-[var(--text-strong)]">
            {task.prompt || task.summary || '—'}
          </div>
          {task.payloadState === 'skeleton' ? (
            <div className="mt-1 text-[10px] text-[var(--warning)]">
              {en
                ? 'Heavy transcript/payload expired; skeleton summary is retained below.'
                : '重载荷与完整输出已过期清理，仅保留骨架摘要。'}
            </div>
          ) : null}
          {task.crossHost && !canControl ? (
            <div className="mt-1 text-[10px] text-[var(--warning)]">
              {en
                ? 'Owner host is offline: read-only indexed snapshot, task controls are unavailable.'
                : '任务所属宿主离线：当前为只读索引快照，无法执行控制操作。'}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="text-[10px] tabular-nums text-[var(--faint)]">
            {formatDuration(task.durationMs)}
          </span>
          {running ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                loading={pauseBusy}
                disabled={!canControl}
                onClick={() => void pauseCurrentTask()}
                title={
                  canControl
                    ? en
                      ? task.crossHost
                        ? 'Pause via owner host IPC'
                        : 'Pause task'
                      : '暂停任务'
                    : en
                      ? 'Owner host offline'
                      : '任务所属宿主离线'
                }
              >
                <Pause className="h-3 w-3" />
                {en ? 'Pause' : '暂停'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!canControl}
                onClick={() => void cancelAgentTask(task.id)}
                title={
                  canControl
                    ? en
                      ? task.crossHost
                        ? 'Cancel via owner host IPC'
                        : 'Stop task'
                      : '停止任务'
                    : en
                      ? 'Owner host offline'
                      : '任务所属宿主离线'
                }
              >
                <Square className="h-3 w-3" />
                {en ? 'Stop' : '停止'}
              </Button>
            </>
          ) : (
            <>
              {task.status === 'failed' || task.status === 'cancelled' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={retryBusy}
                  onClick={() => void retryTask()}
                >
                  <RotateCcw className="h-3 w-3" />
                  {en ? 'Retry' : '重试'}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setActivePage('workspace')
                }}
              >
                {en ? 'Workspace' : '工作区'}
              </Button>
            </>
          )}
        </div>
      </div>

      {task.steps && task.steps.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {task.steps.slice(-8).map((step, idx) => (
            <span
              key={step.toolCallId || idx}
              className={cn(
                'max-w-[240px] truncate rounded border px-1.5 py-0.5 text-[10px]',
                step.status === 'failed'
                  ? 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                  : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)]'
              )}
              title={`${step.title} · ${step.status}`}
            >
              {step.title}
            </span>
          ))}
        </div>
      ) : null}

      {task.pendingPermission ? (
        <div className="space-y-2 rounded-md border border-[var(--warning)]/40 bg-[var(--warning-soft)]/25 p-2.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-strong)]">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--warning)]" />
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
              {en ? 'Cancel' : '取消'}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!canControl}
              title={
                en
                  ? 'Approve the current and all future permission requests for this task'
                  : '自动确认当前及该任务后续的权限请求'
              }
              onClick={() => void respondAgentPermission(task.id, 'auto')}
            >
              {en ? 'Auto-takeover' : '自动接管'}
            </Button>
          </div>
        </div>
      ) : null}

      {task.outputText ? (
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 text-[11.5px] leading-5 text-[var(--text)]">
          {task.outputText}
          {task.outputTruncated ? (
            <div className="mt-1 text-[10px] text-[var(--faint)]">
              {en ? '… tail preview only; load full transcript from Index & Archive or Usage.' : '… 仅显示尾部预览，可在「索引与归档」或「用量」读取完整记录。'}
            </div>
          ) : null}
        </div>
      ) : task.summary ? (
        <div className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 p-2 text-[11px] leading-5 text-[var(--muted)]">
          {task.payloadState === 'skeleton' ? (en ? 'Skeleton summary: ' : '骨架摘要：') : en ? 'Result summary: ' : '结果摘要：'}
          {task.summary}
        </div>
      ) : null}

      {task.thoughtText ? (
        <details className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2 py-1 text-[11px] text-[var(--muted)]">
          <summary className="cursor-pointer select-none text-[10px] font-medium uppercase tracking-wide text-[var(--faint)]">
            {en ? 'Reasoning' : '思考过程'}
          </summary>
          <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words leading-5">
            {task.thoughtText}
          </div>
        </details>
      ) : null}

      {task.gitCheckpoint ? <AgentTaskCheckpointBar task={task} /> : null}

      {task.error ? (
        <div className="whitespace-pre-wrap break-words rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] p-2 text-[11px] text-[var(--danger)]">
          {task.error}
        </div>
      ) : null}

      {!running ? (
        <div className="space-y-2 border-t border-[var(--border)] pt-2">
          {followOpen ? (
            <div className="space-y-1.5">
              <Textarea
                rows={2}
                value={followText}
                onChange={(event) => setFollowText(event.target.value)}
                placeholder={en ? 'Ask a follow-up about this task…' : '继续追问这个任务…'}
                className="text-xs"
              />
              <AgentAttachmentPicker
                value={followAttachments}
                onChange={setFollowAttachments}
                disabled={followBusy}
                compact
              />
              <div className="flex justify-end gap-1.5">
                <Button size="sm" variant="ghost" onClick={() => setFollowOpen(false)}>
                  {en ? 'Cancel' : '取消'}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={followBusy}
                  disabled={!followText.trim()}
                  onClick={() => void sendFollowUp()}
                >
                  {en ? 'Send follow-up' : '发送追问'}
                </Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setFollowOpen(true)}>
              <ListChecks className="h-3.5 w-3.5" />
              {en ? 'Follow up' : '继续追问'}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function SchedulerPage({
  embedded = false,
  advancedOnly = false
}: {
  embedded?: boolean
  advancedOnly?: boolean
}) {
  const { language } = useI18n()
  const en = language === 'en'
  const config = useAppStore((state) => state.config)
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const agentPlans = useAppStore((state) => state.agentPlans)
  const agentCoordinator = useAppStore((state) => state.agentCoordinator)
  const agentUsageHistory = useAppStore((state) => state.agentUsageHistory)
  const extensionModels = useAppStore((state) => state.extensionModels)
  const extensionModelsUpdatedAt = useAppStore((state) => state.extensionModelsUpdatedAt)
  const extensionModelsError = useAppStore((state) => state.extensionModelsError)
  const extensionStatuses = useAppStore((state) => state.extensionStatuses)
  const loadingModels = useAppStore((state) => state.loadingModels)
  const loadExtensionModels = useAppStore((state) => state.loadExtensionModels)
  const detectExtensions = useAppStore((state) => state.detectExtensions)
  const startAgentTask = useAppStore((state) => state.startAgentTask)
  const runAgentPlan = useAppStore((state) => state.runAgentPlan)
  const cancelAgentPlan = useAppStore((state) => state.cancelAgentPlan)
  const runAgentCoordinator = useAppStore((state) => state.runAgentCoordinator)
  const cancelAgentCoordinator = useAppStore((state) => state.cancelAgentCoordinator)
  const refreshAgentTasks = useAppStore((state) => state.refreshAgentTasks)
  const setAgentDispatchOpen = useAppStore((state) => state.setAgentDispatchOpen)

  const extensions = useMemo(
    () => (config?.agentExtensions ?? []).filter((ext) => ext.enabled),
    [config?.agentExtensions]
  )
  const selectedRepo = repos.find((repo) => repo.path === selectedRepoPath)
  const [alias, setAlias] = useState('')
  const [prompt, setPrompt] = useState('')
  const [sending, setSending] = useState(false)
  const [filter, setFilter] = useState<'all' | 'running' | 'completed' | 'failed'>('all')
  const [aliasFilter, setAliasFilter] = useState('all')
  const [tab, setTab] = useState<'tasks' | 'plans' | 'brain' | 'router'>(
    advancedOnly ? 'plans' : 'tasks'
  )
  const [planName, setPlanName] = useState('')
  const [planText, setPlanText] = useState('')
  const [passPrevious, setPassPrevious] = useState(true)
  const [planError, setPlanError] = useState('')
  const [brainAlias, setBrainAlias] = useState('')
  const [workerAliases, setWorkerAliases] = useState<string[]>([])
  const [brainGoal, setBrainGoal] = useState('')
  const [maxRounds, setMaxRounds] = useState(3)
  const [useMcp, setUseMcp] = useState(true)
  const [brainError, setBrainError] = useState('')
  const [routeConfig, setRouteConfig] = useState<AgentRouteConfig>(loadRouteConfig)
  const [routePrompt, setRoutePrompt] = useState('')
  const [routeDifficulty, setRouteDifficulty] = useState<'auto' | RouteDifficulty>('auto')
  const [routeIgnoreBudget, setRouteIgnoreBudget] = useState(false)
  const [routeBusy, setRouteBusy] = useState(false)
  const [taskConfig, setTaskConfig] = useState<Record<string, string>>({})

  useEffect(() => {
    if (extensions.length > 0 && Object.keys(extensionStatuses).length === 0) {
      void detectExtensions()
    }
  }, [detectExtensions, extensionStatuses, extensions.length])

  useEffect(() => {
    if (!config) return
    for (const ext of config.agentExtensions ?? []) {
      if (!ext.enabled || !ext.acpConfigured) continue
      const models = extensionModels[ext.id] ?? []
      const updatedAt = extensionModelsUpdatedAt[ext.id] ?? 0
      const fresh = models.length > 0 && Date.now() - updatedAt < AGENT_MODEL_STALE_MS
      if (fresh || loadingModels[ext.id] || extensionModelsError[ext.id]) continue
      void loadExtensionModels(ext.id, true)
    }
  }, [
    config,
    extensionModels,
    extensionModelsUpdatedAt,
    extensionModelsError,
    loadingModels,
    loadExtensionModels
  ])

  useEffect(() => {
    if (advancedOnly && tab === 'tasks') setTab('plans')
  }, [advancedOnly, tab])

  useEffect(() => {
    if (!alias && extensions.length > 0) setAlias(extensions[0].alias)
  }, [alias, extensions])

  useEffect(() => {
    if (extensions.length === 0) return
    if (!brainAlias || !extensions.some((ext) => ext.alias === brainAlias)) {
      setBrainAlias(extensions[0].alias)
    }
    setWorkerAliases((current) => {
      const valid = current.filter(
        (workerAlias) =>
          workerAlias !== brainAlias &&
          extensions.some((ext) => ext.alias === workerAlias)
      )
      if (valid.length > 0) return valid
      return extensions
        .filter((ext) => ext.alias !== (brainAlias || extensions[0]?.alias))
        .map((ext) => ext.alias)
    })
  }, [brainAlias, extensions])

  const filteredTasks = useMemo(() => {
    let list = agentTasks
    if (filter === 'running') {
      list = list.filter(
        (task) =>
          task.status === 'queued' ||
          task.status === 'starting' ||
          task.status === 'running' ||
          task.status === 'waiting_permission'
      )
    } else if (filter === 'completed') {
      list = list.filter((task) => task.status === 'completed')
    } else if (filter === 'failed') {
      list = list.filter(
        (task) => task.status === 'failed' || task.status === 'cancelled'
      )
    }
    if (aliasFilter !== 'all') {
      list = list.filter((task) => task.alias === aliasFilter)
    }
    return list
  }, [agentTasks, aliasFilter, filter])

  const runningCount = agentTasks.filter(
    (task) =>
      task.status === 'queued' ||
      task.status === 'starting' ||
      task.status === 'running' ||
      task.status === 'waiting_permission'
  ).length
  const mcpTasks = useMemo(() => {
    if (agentCoordinator?.mode !== 'mcp') return []
    const brainIds = new Set(
      (agentCoordinator.rounds ?? []).map((round) => round.brainTaskId).filter(Boolean)
    )
    return agentTasks.filter(
      (task) =>
        task.threadId === agentCoordinator.id &&
        !brainIds.has(task.id) &&
        task.alias.toLowerCase() !== agentCoordinator.brainAlias.toLowerCase()
    )
  }, [agentCoordinator, agentTasks])
  const completedCount = agentTasks.filter((task) => task.status === 'completed').length
  const failedCount = agentTasks.filter(
    (task) => task.status === 'failed' || task.status === 'cancelled'
  ).length

  const selectedExt = extensions.find((ext) => ext.alias === alias)
  const selectedConfigOptions = selectedExt
    ? extensionModels[selectedExt.id]
    : undefined
  const composerOptions = selectableConfigOptions(selectedConfigOptions)

  useEffect(() => {
    if (!selectedExt) {
      setTaskConfig({})
      return
    }
    const next: Record<string, string> = {}
    for (const option of selectableConfigOptions(selectedConfigOptions)) {
      const value = configOptionValue(selectedExt, option)
      if (value) next[option.id] = value
    }
    setTaskConfig(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedExt?.id, selectedExt?.configValues, selectedConfigOptions])

  const dispatch = async () => {
    if (!selectedExt || !prompt.trim() || sending) return
    setSending(true)
    try {
      const task = await startAgentTask({
        aliasOrId: selectedExt.alias,
        prompt: prompt.trim(),
        repoPath: selectedRepoPath,
        configValues: taskConfig
      })
      if (task) setPrompt('')
    } finally {
      setSending(false)
    }
  }

  const parsePlan = (): Array<{ alias: string; prompt: string }> => {
    const fallback = selectedExt?.alias || extensions[0]?.alias || ''
    const steps: Array<{ alias: string; prompt: string }> = []
    for (const rawLine of planText.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const match = line.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/)
      if (match) {
        steps.push({ alias: match[1].toLowerCase(), prompt: match[2].trim() })
      } else if (fallback) {
        steps.push({ alias: fallback, prompt: line })
      }
    }
    return steps
  }

  const startPlan = async () => {
    setPlanError('')
    const steps = parsePlan()
    if (steps.length === 0) {
      setPlanError(en ? 'Add at least one step, e.g. @opencode inspect the repo.' : '至少写一步，例如：@opencode 检查仓库结构')
      return
    }
    const invalid = steps.find(
      (step) => !extensions.some((ext) => ext.alias === step.alias)
    )
    if (invalid) {
      setPlanError(
        en
          ? `Unknown or disabled alias: @${invalid.alias}`
          : `未知或未启用的别名：@${invalid.alias}`
      )
      return
    }
    const id = await runAgentPlan({
      name: planName,
      steps,
      repoPath: selectedRepoPath,
      passPrevious
    })
    if (id) {
      setPlanText('')
      setPlanName('')
    }
  }

  const startBrain = async () => {
    setBrainError('')
    if (!brainAlias) {
      setBrainError(en ? 'Pick a brain ACP first.' : '请先选择大脑 ACP')
      return
    }
    if (!brainGoal.trim()) {
      setBrainError(en ? 'Describe the goal first.' : '请先写目标')
      return
    }
    const selection = resolveFusionWorkers({
      goal: brainGoal,
      extensions,
      brainAlias,
      fallbackAliases: workerAliases
    })
    const effectiveWorkers = selection.workers
    if (effectiveWorkers.length === 0) {
      setBrainError(en ? 'Pick at least one worker ACP.' : '请至少选择一个 worker ACP')
      return
    }
    if (selection.fromGoal) setWorkerAliases(effectiveWorkers)
    const brainExt = extensions.find((ext) => ext.alias === brainAlias)
    const workerConfigValues: Record<string, Record<string, string>> = {}
    for (const workerAlias of effectiveWorkers) {
      const workerExt = extensions.find((ext) => ext.alias === workerAlias)
      workerConfigValues[workerAlias.toLowerCase()] = { ...(workerExt?.configValues ?? {}) }
    }
    await runAgentCoordinator({
      brainAlias,
      workerAliases: effectiveWorkers,
      goal: brainGoal,
      repoPath: selectedRepoPath,
      maxRounds,
      useMcp,
      difficulty: estimateFusionLevel(brainGoal),
      brainConfigValues: { ...(brainExt?.configValues ?? {}) },
      workerConfigValues
    })
  }

  const modelValuesForAlias = (alias: string) => {
    const ext = extensions.find((entry) => entry.alias === alias)
    if (!ext) return []
    const option = (extensionModels[ext.id] ?? []).find(
      (item) => item.id === 'model' || item.category === 'model'
    )
    return flattenOptionValues(option?.options)
  }

  useEffect(() => {
    persistRouteConfig(routeConfig)
  }, [routeConfig])

  useEffect(() => {
    if (extensions.length === 0) return
    setRouteConfig((current) => {
      let changed = false
      const routes = { ...current.routes }
      for (const level of ['light', 'standard', 'heavy'] as RouteDifficulty[]) {
        const rule = routes[level]
        const ext =
          extensions.find((entry) => entry.alias === rule.alias) ?? extensions[0]
        if (!rule.alias || !extensions.some((entry) => entry.alias === rule.alias)) {
          routes[level] = {
            alias: ext.alias,
            model: pickModelForDifficulty(ext, modelValuesForAlias(ext.alias), level),
            custom: false
          }
          changed = true
        } else if (!rule.custom) {
          const currentModel = ext.configValues?.model ?? ''
          const shouldAutoPick = !rule.model || (currentModel && rule.model === currentModel)
          if (shouldAutoPick) {
            const picked = pickModelForDifficulty(
              ext,
              modelValuesForAlias(ext.alias),
              level
            )
            if (picked && picked !== rule.model) {
              routes[level] = { ...rule, model: picked }
              changed = true
            }
          }
        }
      }
      return changed ? { ...current, routes } : current
    })
  }, [extensions, extensionModels])

  const weekStart = Date.now() - 7 * 24 * 60 * 60 * 1000
  const weekUsage = agentUsageHistory.filter((record) => record.timestamp >= weekStart)
  const spentCost = weekUsage.reduce((sum, record) => sum + record.costAmount, 0)
  const tasksUsed = weekUsage.length
  const costBudget = routeConfig.weeklyCostBudget
  const taskBudget = routeConfig.weeklyTaskBudget
  const budgetExceeded =
    (costBudget > 0 && spentCost >= costBudget) ||
    (taskBudget > 0 && tasksUsed >= taskBudget)
  const difficultyEstimate = estimateDifficulty(routePrompt)
  const requestedDifficulty =
    routeDifficulty === 'auto' ? difficultyEstimate.level : routeDifficulty
  const configuredRoute = routeConfig.routes[requestedDifficulty]
  const configuredExt =
    extensions.find((entry) => entry.alias === configuredRoute.alias) ?? extensions[0]
  const configuredModelValues = configuredExt
    ? modelValuesForAlias(configuredExt.alias)
    : []
  const configuredModel =
    configuredRoute.model ||
    pickModelForDifficulty(configuredExt, configuredModelValues, requestedDifficulty)
  const downgrade =
    budgetExceeded && !routeIgnoreBudget && requestedDifficulty !== 'light'
  const effectiveDifficulty: RouteDifficulty = downgrade ? 'light' : requestedDifficulty
  const effectiveRoute = routeConfig.routes[effectiveDifficulty]
  const effectiveExt =
    extensions.find((entry) => entry.alias === effectiveRoute.alias) ?? extensions[0]
  const effectiveModelValues = effectiveExt
    ? modelValuesForAlias(effectiveExt.alias)
    : []
  const effectiveModel =
    (downgrade ? '' : effectiveRoute.model) ||
    pickModelForDifficulty(effectiveExt, effectiveModelValues, effectiveDifficulty)

  const updateRoute = (level: RouteDifficulty, patch: Partial<AgentRouteRule>) => {
    setRouteConfig((current) => ({
      ...current,
      routes: {
        ...current.routes,
        [level]: { ...current.routes[level], ...patch, custom: true }
      }
    }))
  }

  const executeRoute = async () => {
    if (!effectiveExt || !routePrompt.trim() || routeBusy) return
    setRouteBusy(true)
    try {
      const task = await startAgentTask({
        aliasOrId: effectiveExt.alias,
        prompt: routePrompt.trim(),
        repoPath: selectedRepoPath,
        configValues: effectiveModel ? { model: effectiveModel } : undefined
      })
      if (task) setRoutePrompt('')
    } finally {
      setRouteBusy(false)
    }
  }

  const difficultyLabel = (level: RouteDifficulty) =>
    en
      ? level === 'light'
        ? 'Light'
        : level === 'standard'
          ? 'Standard'
          : 'Heavy'
      : level === 'light'
        ? '轻量'
        : level === 'standard'
          ? '标准'
          : '重任务'

  return (
    <div className={cn('mx-auto flex flex-col gap-4', embedded ? 'max-w-none p-0' : 'max-w-[1500px] p-5')}>
      <div className={cn('flex flex-wrap items-start gap-3', embedded ? 'justify-end' : 'justify-between')}>
        {!embedded ? (
          <div>
            <div className="flex items-center gap-2">
              <Bot className="h-5 w-5 text-[var(--accent)]" />
              <h1 className="text-lg font-semibold text-[var(--text-strong)]">
                {en ? 'Agent Scheduler' : 'Agent 调度中心'}
              </h1>
            </div>
            <p className="mt-1 text-xs leading-5 text-[var(--muted)]">
              {en
                ? advancedOnly
                  ? 'Plans, brain coordination, and smart routing for multi-step ACP work.'
                  : 'One workspace for every ACP: dispatch, monitor, follow up, and run multi-step plans.'
                : advancedOnly
                  ? '方案串行、大脑协调与智能路由，留给多步编排使用。'
                  : '一个独立的 ACP 调度工作区：发起任务、分别监控、继续追问，以及按方案串行编排多个 ACP。'}
            </p>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-[var(--faint)]">
            {selectedRepo?.name ?? (en ? 'No repository' : '未选择仓库')}
          </span>
          {!advancedOnly ? (
            <Button size="sm" variant="secondary" onClick={() => void refreshAgentTasks()}>
              <RefreshCw className="h-3.5 w-3.5" />
              {en ? 'Refresh' : '刷新任务'}
            </Button>
          ) : null}
          {!embedded && !advancedOnly ? (
            <Button size="sm" variant="secondary" onClick={() => setAgentDispatchOpen(true)}>
              <Bot className="h-3.5 w-3.5" />
              @Agent
            </Button>
          ) : null}
        </div>
      </div>

      {!advancedOnly ? (
        <Card className="grid grid-cols-2 divide-y divide-[var(--border)] md:grid-cols-4 md:divide-x md:divide-y-0">
          {[
            { label: en ? 'Running' : '执行中', value: runningCount, tone: 'text-[var(--accent)]' },
            {
              label: en ? 'Completed' : '已完成',
              value: completedCount,
              tone: 'text-[var(--success)]'
            },
            {
              label: en ? 'Failed / cancelled' : '失败 / 取消',
              value: failedCount,
              tone: 'text-[var(--danger)]'
            },
            {
              label: en ? 'Enabled ACPs' : '已启用 ACP',
              value: extensions.length,
              tone: 'text-[var(--text-strong)]'
            }
          ].map((item) => (
            <div key={item.label} className="min-w-0 px-3.5 py-2.5">
              <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">{item.label}</div>
              <div className={cn('mt-0.5 text-lg font-semibold tabular-nums', item.tone)}>
                {item.value}
              </div>
            </div>
          ))}
        </Card>
      ) : null}

      <div
        className={cn(
          'grid grid-cols-1 gap-4',
          advancedOnly ? '' : 'xl:grid-cols-[320px_minmax(0,1fr)]'
        )}
      >
        {!advancedOnly ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                <Layers className="h-4 w-4 text-[var(--accent)]" />
                {en ? 'Agents' : 'ACP 监控'}
              </div>
              <span className="text-[10px] text-[var(--faint)]">{extensions.length}</span>
            </div>
            {extensions.length === 0 ? (
              <Card className="p-4 text-center text-xs text-[var(--muted)]">
                {en
                  ? 'Enable at least one ACP in Extensions first.'
                  : '请先在「扩展插件」页启用至少一个 ACP。'}
              </Card>
            ) : (
              <Card className="divide-y divide-[var(--border)] p-0">
                {extensions.map((ext) => (
                  <AgentMonitorCard
                    key={ext.id}
                    ext={ext}
                    en={en}
                    onUse={(nextAlias) => setAlias(nextAlias)}
                    onLoadModels={(id) => void loadExtensionModels(id)}
                  />
                ))}
              </Card>
            )}
          </div>
        ) : null}

        <div className="min-w-0 space-y-3">
          {tab === 'tasks' && !advancedOnly ? (
            <Card className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                  <Play className="h-4 w-4 text-[var(--accent)]" />
                  {en ? 'New dispatch' : '新建调度'}
                </div>
                {selectedRepo ? (
                  <span className="text-[11px] text-[var(--faint)]">{selectedRepo.path}</span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={alias}
                  onChange={(event) => setAlias(event.target.value)}
                  className="h-8 w-[170px] text-[11px]"
                >
                  {extensions.map((ext) => (
                    <option key={ext.id} value={ext.alias}>
                      @{ext.alias} · {ext.name}
                    </option>
                  ))}
                </Select>
                {composerOptions.length > 0 ? (
                  composerOptions.map((option) => {
                    const values = flattenOptionValues(option.options)
                    const isModel =
                      option.id === 'model' || option.category === 'model'
                    return (
                      <div key={option.id} className="flex items-center gap-1.5">
                        <span className="shrink-0 text-[10px] text-[var(--faint)]">
                          {option.name}
                        </span>
                        <ConfigPicker
                          size="md"
                          value={
                            taskConfig[option.id] ?? configOptionValue(selectedExt, option)
                          }
                          values={values}
                          onChange={(next) =>
                            setTaskConfig((current) => ({
                              ...current,
                              [option.id]: next
                            }))
                          }
                          placeholder={option.name}
                          className={isModel ? 'w-[280px]' : 'w-[168px]'}
                          searchPlaceholder={en ? 'Search models…' : '搜索模型…'}
                          emptyText={en ? 'No matching models' : '没有匹配的模型'}
                        />
                      </div>
                    )
                  })
                ) : selectedExt ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 text-[10px]"
                    loading={Boolean(loadingModels[selectedExt.id])}
                    onClick={() => void loadExtensionModels(selectedExt.id)}
                  >
                    <RefreshCw className="h-3 w-3" />
                    {en ? 'Load models' : '加载模型'}
                  </Button>
                ) : null}
              </div>
              {selectedExt &&
              composerOptions.length === 0 &&
              extensionModelsError[selectedExt.id] ? (
                <div className="line-clamp-2 text-[10px] leading-4 text-[var(--warning)]">
                  {extensionModelsError[selectedExt.id]}
                </div>
              ) : null}
              <Textarea
                rows={2}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder={en ? 'Describe the task for the selected ACP…' : '给选中的 ACP 描述任务…'}
                className="text-xs"
              />
              <div className="flex items-center justify-end gap-2">
                <span className="text-[10px] text-[var(--faint)]">
                  {composerOptions.length > 0
                    ? en
                      ? 'Model and options apply to this task only'
                      : '上方模型与参数仅对本次任务生效'
                    : en
                      ? 'Task runs in the selected repository'
                      : '任务会在当前选中仓库中运行'}
                </span>
                <Button
                  size="sm"
                  variant="primary"
                  loading={sending}
                  disabled={!selectedExt || !prompt.trim()}
                  onClick={() => void dispatch()}
                >
                  <Play className="h-3.5 w-3.5" />
                  {en ? 'Run' : '后台执行'}
                </Button>
              </div>
            </Card>
          ) : null}

          <div className="flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-0.5">
            {!advancedOnly ? (
              <button
                type="button"
                onClick={() => setTab('tasks')}
                className={cn(
                  'focus-ring rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                  tab === 'tasks'
                    ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                    : 'text-[var(--muted)] hover:text-[var(--text)]'
                )}
              >
                {en ? 'Task board' : '任务看板'} ({filteredTasks.length})
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setTab('plans')}
              className={cn(
                'focus-ring rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                tab === 'plans'
                  ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              )}
            >
              {en ? 'Plan orchestration' : '方案编排'} ({agentPlans.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('brain')}
              className={cn(
                'focus-ring rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                tab === 'brain'
                  ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              )}
            >
              <BrainCircuit className="mr-1 inline h-3.5 w-3.5" />
              {en ? 'Brain orchestration' : '大脑调度'}
              {agentCoordinator ? ' (1)' : ''}
            </button>
            <button
              type="button"
              onClick={() => setTab('router')}
              className={cn(
                'focus-ring rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                tab === 'router'
                  ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              )}
            >
              <Route className="mr-1 inline h-3.5 w-3.5" />
              {en ? 'Smart routing' : '智能路由'}
            </button>
          </div>

          {tab === 'tasks' && !advancedOnly ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { id: 'all', label: en ? 'All' : '全部' },
                  { id: 'running', label: en ? 'Running' : '执行中' },
                  { id: 'completed', label: en ? 'Completed' : '已完成' },
                  { id: 'failed', label: en ? 'Failed' : '失败' }
                ].map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFilter(item.id as typeof filter)}
                    className={cn(
                      'focus-ring rounded-md border px-2 py-1 text-[11px] transition-colors',
                      filter === item.id
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
                    )}
                  >
                    {item.label}
                    {` (${
                      item.id === 'all'
                        ? agentTasks.length
                        : item.id === 'running'
                          ? runningCount
                          : item.id === 'completed'
                            ? completedCount
                            : failedCount
                    })`}
                  </button>
                ))}
                <Select
                  value={aliasFilter}
                  onChange={(event) => setAliasFilter(event.target.value)}
                  className="ml-auto h-7 w-[130px] text-[10px]"
                >
                  <option value="all">{en ? 'All ACPs' : '全部 ACP'}</option>
                  {extensions.map((ext) => (
                    <option key={ext.id} value={ext.alias}>
                      @{ext.alias}
                    </option>
                  ))}
                </Select>
              </div>
              {filteredTasks.length === 0 ? (
                <Card className="p-6">
                  <EmptyState
                    icon={<Bot className="h-5 w-5" />}
                    title={en ? 'No tasks yet' : '还没有任务'}
                    description={
                      en
                        ? 'Pick an ACP above, write an instruction, and run it. Tasks stay here for monitoring and follow-ups.'
                        : '在上方选择 ACP、写指令并执行。任务会留在这里，方便监控和继续追问。'
                    }
                  />
                </Card>
              ) : (
                <div className="divide-y divide-[var(--border)]">
                  {filteredTasks.map((task) => (
                    <SchedulerTaskCard key={task.id} task={task} />
                  ))}
                </div>
              )}
            </>
          ) : tab === 'plans' ? (
            <div className="space-y-3">
              <Card className="space-y-3 p-4">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                  <ListChecks className="h-4 w-4 text-[var(--accent)]" />
                  {en ? 'New plan' : '新建方案'}
                </div>
                <Input
                  value={planName}
                  onChange={(event) => setPlanName(event.target.value)}
                  placeholder={en ? 'Plan name (optional)' : '方案名称（可选）'}
                  className="text-xs"
                />
                <Textarea
                  rows={5}
                  value={planText}
                  onChange={(event) => setPlanText(event.target.value)}
                  placeholder={
                    en
                      ? 'One step per line:\n@opencode inspect the architecture\n@dsh write tests for the findings\n\nUse {{previous}} to insert the previous step result.'
                      : '每行一步：\n@opencode 检查仓库架构\n@dsh 根据上一步结果补测试\n\n可用 {{previous}} 插入上一步结果。'
                  }
                  className="code-font text-[11px]"
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 text-[11px] text-[var(--muted)]">
                    <Switch checked={passPrevious} onCheckedChange={setPassPrevious} />
                    {en ? 'Pass previous result to the next step' : '把上一步结果传给下一步'}
                  </label>
                  <Button size="sm" variant="primary" onClick={() => void startPlan()}>
                    <Play className="h-3.5 w-3.5" />
                    {en ? 'Run plan' : '运行方案'}
                  </Button>
                </div>
                {planError ? (
                  <div className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] p-2 text-[11px] text-[var(--danger)]">
                    {planError}
                  </div>
                ) : null}
              </Card>

              {agentPlans.length === 0 ? (
                <Card className="p-6">
                  <EmptyState
                    icon={<ListChecks className="h-5 w-5" />}
                    title={en ? 'No plans yet' : '还没有方案'}
                    description={
                      en
                        ? 'Plans run ACP steps in order, passing results forward.'
                        : '方案会按顺序调度多个 ACP，并把结果传递给下一步。'
                    }
                  />
                </Card>
              ) : (
                <div className="divide-y divide-[var(--border)]">
                  {agentPlans.map((plan) => (
                    <div key={plan.id} className="space-y-2 py-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-[var(--text-strong)]">
                          {plan.name}
                        </span>
                        {plan.status === 'running' ? (
                          <Badge variant="accent">
                            <Spinner className="mr-1 h-2.5 w-2.5" />
                            {en ? 'Running' : '执行中'}
                          </Badge>
                        ) : plan.status === 'completed' ? (
                          <Badge variant="success">{en ? 'Completed' : '完成'}</Badge>
                        ) : plan.status === 'cancelled' ? (
                          <Badge variant="muted">{en ? 'Cancelled' : '已取消'}</Badge>
                        ) : (
                          <Badge variant="danger">{en ? 'Failed' : '失败'}</Badge>
                        )}
                      </div>
                      {plan.status === 'running' ? (
                        <Button size="sm" variant="ghost" onClick={() => cancelAgentPlan(plan.id)}>
                          <Square className="h-3 w-3" />
                          {en ? 'Stop' : '停止'}
                        </Button>
                      ) : null}
                    </div>
                    <div className="space-y-1.5">
                      {plan.steps.map((step, index) => (
                        <div
                          key={step.id}
                          className="rounded border border-[var(--border)] bg-[var(--panel-soft)]"
                        >
                          <div className="flex items-center gap-2 px-2 py-1.5 text-[11px]">
                            <span className="w-4 shrink-0 tabular-nums text-[var(--faint)]">{index + 1}</span>
                            <Badge variant="outline" className="code-font">@{step.alias}</Badge>
                            <span className="min-w-0 flex-1 truncate text-[var(--text)]">{step.prompt}</span>
                            {step.status === 'running' ? (
                              <Spinner className="h-3 w-3" />
                            ) : step.status === 'completed' ? (
                              <CheckCircle2 className="h-3 w-3 text-[var(--success)]" />
                            ) : step.status === 'failed' ? (
                              <XCircle className="h-3 w-3 text-[var(--danger)]" />
                            ) : step.status === 'cancelled' ? (
                              <Badge variant="muted">{en ? 'Cancelled' : '取消'}</Badge>
                            ) : (
                              <span className="text-[10px] text-[var(--faint)]">{en ? 'Pending' : '等待'}</span>
                            )}
                          </div>
                          {step.output ? (
                            <div className="line-clamp-2 border-t border-[var(--border)] px-2 py-1 text-[10px] leading-4 text-[var(--muted)]">
                              {step.output}
                            </div>
                          ) : null}
                          {step.error ? (
                            <div className="line-clamp-2 border-t border-[var(--danger-border)] px-2 py-1 text-[10px] leading-4 text-[var(--danger)]">
                              {step.error}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : tab === 'brain' ? (
            <div className="space-y-3">
              <Card className="space-y-3 p-4">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                  <BrainCircuit className="h-4 w-4 text-[var(--accent)]" />
                  {en ? 'Brain orchestration' : '大脑调度'}
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="space-y-1">
                    <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">
                      {en ? 'Brain ACP' : '大脑 ACP'}
                    </div>
                    <Select
                      value={brainAlias}
                      onChange={(event) => setBrainAlias(event.target.value)}
                      className="h-8 text-[11px]"
                    >
                      {extensions.map((ext) => (
                        <option key={ext.id} value={ext.alias}>
                          @{ext.alias} · {ext.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">
                      {en ? 'Worker ACPs' : 'Worker ACP'}
                    </div>
                    <div className="flex min-h-8 flex-wrap items-center gap-1">
                      {extensions
                        .filter((ext) => ext.alias !== brainAlias)
                        .map((ext) => {
                          const active = workerAliases.includes(ext.alias)
                          return (
                            <button
                              key={ext.id}
                              type="button"
                              onClick={() =>
                                setWorkerAliases((current) =>
                                  active
                                    ? current.filter((alias) => alias !== ext.alias)
                                    : [...current, ext.alias]
                                )
                              }
                              className={cn(
                                'focus-ring inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors',
                                active
                                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                  : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
                              )}
                            >
                              {active ? <CheckCircle2 className="h-3 w-3" /> : null}
                              @{ext.alias}
                            </button>
                          )
                        })}
                    </div>
                  </div>
                </div>
                <Textarea
                  rows={3}
                  value={brainGoal}
                  onChange={(event) => setBrainGoal(event.target.value)}
                  placeholder={
                    en
                      ? 'Describe the overall goal. Mention @alias to pick workers, or let the brain decide which workers to use and in what order.'
                      : '描述整体目标。可在目标中用 @别名 指定参与 worker，未指定时由大脑决定用谁、按什么顺序执行。'
                  }
                  className="text-xs"
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 text-[11px] text-[var(--muted)]">
                    {en ? 'Max rounds' : '最大轮数'}
                    <Input
                      type="number"
                      min={1}
                      max={10}
                      value={maxRounds}
                      onChange={(event) => setMaxRounds(Number(event.target.value) || 1)}
                      className="h-7 w-16 text-[11px]"
                    />
                  </label>
                  <label className="inline-flex items-center gap-2 text-[11px] text-[var(--muted)]">
                    <Switch checked={useMcp} onCheckedChange={setUseMcp} />
                    {en ? 'MCP tool bridge' : 'MCP 工具桥'}
                  </label>
                  <div className="flex items-center gap-1.5">
                    {agentCoordinator?.status === 'running' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => cancelAgentCoordinator()}
                      >
                        <Square className="h-3 w-3" />
                        {en ? 'Stop' : '停止'}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={agentCoordinator?.status === 'running'}
                      onClick={() => void startBrain()}
                    >
                      <Play className="h-3.5 w-3.5" />
                      {en ? 'Start brain' : '启动大脑'}
                    </Button>
                  </div>
                </div>
                {useMcp ? (
                  <div className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)]/40 p-2 text-[10px] leading-4 text-[var(--accent)]">
                    {en
                      ? 'MCP mode (recommended): the brain calls acp_list_agents / acp_dispatch / acp_wait natively while keeping every ACP on its own configured model. Falls back to the JSON loop if the brain does not use the bridge.'
                      : 'MCP 模式（推荐）：大脑原生调用 acp_list_agents / acp_dispatch / acp_wait，保留各 ACP 原有的模型/思考配置；若大脑未使用工具桥会自动回退到 JSON 回合制。'}
                  </div>
                ) : null}
                {brainError ? (
                  <div className="rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] p-2 text-[11px] text-[var(--danger)]">
                    {brainError}
                  </div>
                ) : null}
                {!useMcp ? (
                  <div className="text-[10px] leading-4 text-[var(--faint)]">
                    {en
                      ? 'JSON mode: the brain emits dispatch instructions only; the app executes workers in parallel and feeds results back. Every ACP keeps its own configured model/thinking.'
                      : 'JSON 回合制：大脑只输出调度指令，主程序并行执行 worker 并回传结果；所有 ACP 都保留自己原有的模型与思考配置。'}
                  </div>
                ) : null}
              </Card>

              {agentCoordinator ? (
                <Card className="space-y-3 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Badge variant="outline" className="code-font">
                        brain @{agentCoordinator.brainAlias}
                      </Badge>
                      {agentCoordinator.mode === 'mcp' ? (
                        <Badge variant="outline">MCP</Badge>
                      ) : null}
                      {agentCoordinator.status === 'running' ? (
                        <Badge variant="accent">
                          <Spinner className="mr-1 h-2.5 w-2.5" />
                          {en ? 'Running' : '执行中'}
                        </Badge>
                      ) : agentCoordinator.status === 'completed' ? (
                        <Badge variant="success">{en ? 'Completed' : '完成'}</Badge>
                      ) : agentCoordinator.status === 'cancelled' ? (
                        <Badge variant="muted">{en ? 'Cancelled' : '已取消'}</Badge>
                      ) : (
                        <Badge variant="danger">{en ? 'Failed' : '失败'}</Badge>
                      )}
                      <span className="truncate text-xs text-[var(--muted)]">
                        {agentCoordinator.goal}
                      </span>
                    </div>
                    <span className="text-[10px] text-[var(--faint)]">
                      {agentCoordinator.rounds.length}/{agentCoordinator.maxRounds} {en ? 'rounds' : '轮'}
                    </span>
                  </div>
                  {agentCoordinator.summary ? (
                    <div className="rounded border border-[var(--border)] bg-[var(--panel-soft)] p-2 text-[11px] text-[var(--text)]">
                      {agentCoordinator.summary}
                    </div>
                  ) : null}
                  {agentCoordinator.mode === 'mcp' && mcpTasks.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">
                        {en ? 'MCP dispatched tasks' : 'MCP 调度的任务'}
                      </div>
                      {mcpTasks.map((mcpTask) => (
                        <div
                          key={mcpTask.id}
                          className="rounded border border-[var(--border)] bg-[var(--panel)] p-2"
                        >
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline" className="code-font">
                              @{mcpTask.alias}
                            </Badge>
                            {statusBadge(mcpTask.status, en)}
                            <span className="min-w-0 flex-1 truncate text-[10px] text-[var(--muted)]">
                              {mcpTask.prompt}
                            </span>
                          </div>
                          {mcpTask.outputText ? (
                            <div className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded bg-[var(--input-bg)] p-1.5 text-[10px] leading-4 text-[var(--text)]">
                              {mcpTask.outputText}
                            </div>
                          ) : null}
                          {mcpTask.error ? (
                            <div className="mt-1 whitespace-pre-wrap break-words text-[10px] leading-4 text-[var(--danger)]">
                              {mcpTask.error}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {agentCoordinator.rounds.map((round) => (
                    <div
                      key={round.index}
                      className="space-y-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-[var(--text-strong)]">
                          {en ? 'Round' : '第'} {round.index} {en ? '' : '轮'}
                        </span>
                        {round.status === 'running' ? (
                          <Spinner className="h-3 w-3" />
                        ) : round.status === 'completed' ? (
                          <CheckCircle2 className="h-3 w-3 text-[var(--success)]" />
                        ) : round.status === 'failed' ? (
                          <XCircle className="h-3 w-3 text-[var(--danger)]" />
                        ) : (
                          <Badge variant="muted">{en ? 'Cancelled' : '取消'}</Badge>
                        )}
                      </div>
                      {round.brainOutput ? (
                        <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 text-[10px] leading-4 text-[var(--muted)]">
                          {round.brainOutput}
                        </pre>
                      ) : null}
                      {round.tasks.map((workerTask) => (
                        <div
                          key={workerTask.id}
                          className="rounded border border-[var(--border)] bg-[var(--panel)] p-2"
                        >
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline" className="code-font">
                              @{workerTask.alias}
                            </Badge>
                            {workerTask.status === 'running' ? (
                              <Spinner className="h-3 w-3" />
                            ) : workerTask.status === 'completed' ? (
                              <CheckCircle2 className="h-3 w-3 text-[var(--success)]" />
                            ) : workerTask.status === 'failed' ? (
                              <XCircle className="h-3 w-3 text-[var(--danger)]" />
                            ) : (
                              <Badge variant="muted">{en ? 'Cancelled' : '取消'}</Badge>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[10px] text-[var(--muted)]">
                              {workerTask.prompt}
                            </span>
                          </div>
                          {workerTask.output ? (
                            <div className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded bg-[var(--input-bg)] p-1.5 text-[10px] leading-4 text-[var(--text)]">
                              {workerTask.output}
                            </div>
                          ) : null}
                          {workerTask.error ? (
                            <div className="mt-1 whitespace-pre-wrap break-words text-[10px] leading-4 text-[var(--danger)]">
                              {workerTask.error}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ))}
                </Card>
              ) : (
                <Card className="p-6">
                  <EmptyState
                    icon={<BrainCircuit className="h-5 w-5" />}
                    title={en ? 'No brain run yet' : '还没有大脑调度'}
                    description={
                      en
                        ? 'Pick a brain, select workers, describe the goal, and let the brain dispatch ACP workers round by round.'
                        : '选择大脑、勾选 worker、写目标，大脑会逐轮派发 ACP 任务。'
                    }
                  />
                </Card>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <Card className="space-y-3 p-4">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                  <Route className="h-4 w-4 text-[var(--accent)]" />
                  {en ? 'Smart routing' : '智能路由'}
                </div>
                <Textarea
                  rows={3}
                  value={routePrompt}
                  onChange={(event) => setRoutePrompt(event.target.value)}
                  placeholder={
                    en
                      ? 'Describe the task. The router estimates difficulty, checks local weekly budget, then picks an ACP/model.'
                      : '描述任务。路由会根据难度、本地周预算自动选择 ACP/模型。'
                  }
                  className="text-xs"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-2 text-[11px] text-[var(--muted)]">
                    {en ? 'Difficulty' : '难度'}
                    <Select
                      value={routeDifficulty}
                      onChange={(event) =>
                        setRouteDifficulty(event.target.value as 'auto' | RouteDifficulty)
                      }
                      className="h-7 w-[140px] text-[11px]"
                    >
                      <option value="auto">
                        {en ? `Auto (${difficultyEstimate.level})` : `自动（${difficultyLabel(difficultyEstimate.level)}）`}
                      </option>
                      <option value="light">{difficultyLabel('light')}</option>
                      <option value="standard">{difficultyLabel('standard')}</option>
                      <option value="heavy">{difficultyLabel('heavy')}</option>
                    </Select>
                  </label>
                  <label className="inline-flex items-center gap-2 text-[11px] text-[var(--muted)]">
                    <Switch checked={routeIgnoreBudget} onCheckedChange={setRouteIgnoreBudget} />
                    {en ? 'Ignore local budget' : '忽略本地预算'}
                  </label>
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <label className="space-y-1 text-[10px] uppercase tracking-wide text-[var(--faint)]">
                    {en ? 'Weekly cost budget (USD)' : '周成本预算（USD）'}
                    <Input
                      type="number"
                      min={0}
                      value={routeConfig.weeklyCostBudget}
                      onChange={(event) =>
                        setRouteConfig((current) => ({
                          ...current,
                          weeklyCostBudget: Math.max(0, Number(event.target.value) || 0)
                        }))
                      }
                      className="h-8 text-[11px]"
                    />
                  </label>
                  <label className="space-y-1 text-[10px] uppercase tracking-wide text-[var(--faint)]">
                    {en ? 'Weekly task budget' : '周任务预算'}
                    <Input
                      type="number"
                      min={0}
                      value={routeConfig.weeklyTaskBudget}
                      onChange={(event) =>
                        setRouteConfig((current) => ({
                          ...current,
                          weeklyTaskBudget: Math.max(0, Number(event.target.value) || 0)
                        }))
                      }
                      className="h-8 text-[11px]"
                    />
                  </label>
                </div>
                <div className="text-[10px] leading-4 text-[var(--faint)]">
                  {en
                    ? `Local usage: ${tasksUsed} tasks · $${spentCost > 0 && spentCost < 0.01 ? spentCost.toFixed(4) : spentCost.toFixed(2)} this week. This is a local budget, not the provider's official quota.`
                    : `本地用量：本周 ${tasksUsed} 个任务 · $${spentCost > 0 && spentCost < 0.01 ? spentCost.toFixed(4) : spentCost.toFixed(2)}。这是本地预算，不是官方账户额度。`}
                </div>
              </Card>

              <Card className="space-y-3 p-4">
                <div className="text-sm font-semibold text-[var(--text-strong)]">
                  {en ? 'Difficulty → ACP/model' : '难度 → ACP/模型'}
                </div>
                {(['light', 'standard', 'heavy'] as RouteDifficulty[]).map((level) => {
                  const rule = routeConfig.routes[level]
                  const selectedAlias = extensions.some((ext) => ext.alias === rule.alias)
                    ? rule.alias
                    : extensions[0]?.alias ?? ''
                  const ext = extensions.find((item) => item.alias === selectedAlias)
                  const values = ext ? modelValuesForAlias(ext.alias) : []
                  const selectedModel =
                    rule.model || pickModelForDifficulty(ext, values, level)
                  return (
                    <div
                      key={level}
                      className="grid grid-cols-1 items-center gap-2 md:grid-cols-[90px_minmax(0,1fr)_minmax(0,1.4fr)]"
                    >
                      <Badge variant="outline">{difficultyLabel(level)}</Badge>
                      <Select
                        value={selectedAlias}
                        onChange={(event) => {
                          const nextExt = extensions.find(
                            (item) => item.alias === event.target.value
                          )
                          updateRoute(level, {
                            alias: event.target.value,
                            model: pickModelForDifficulty(
                              nextExt,
                              nextExt ? modelValuesForAlias(nextExt.alias) : [],
                              level
                            )
                          })
                        }}
                        className="h-8 text-[11px]"
                      >
                        {extensions.map((item) => (
                          <option key={item.id} value={item.alias}>
                            @{item.alias} · {item.name}
                          </option>
                        ))}
                      </Select>
                      <ConfigPicker
                        size="md"
                        value={selectedModel}
                        values={values}
                        onChange={(next) => updateRoute(level, { model: next })}
                        className="text-[11px]"
                        searchPlaceholder={en ? 'Search models…' : '搜索模型…'}
                        emptyText={en ? 'No matching models' : '没有匹配的模型'}
                      />
                    </div>
                  )
                })}
              </Card>

              <Card className="space-y-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--text-strong)]">
                    {en ? 'This dispatch' : '本次路由'}
                  </span>
                  <Badge variant="accent">{difficultyLabel(effectiveDifficulty)}</Badge>
                  {downgrade ? (
                    <Badge variant="warning">{en ? 'Budget downgrade' : '预算降级'}</Badge>
                  ) : null}
                  {routeIgnoreBudget && budgetExceeded ? (
                    <Badge variant="muted">{en ? 'Budget ignored' : '已忽略预算'}</Badge>
                  ) : null}
                </div>
                <div className="text-sm text-[var(--text)]">
                  {effectiveExt ? `@${effectiveExt.alias}` : en ? 'No ACP' : '没有可用 ACP'}
                  <span className="mx-1.5 text-[var(--faint)]">·</span>
                  <span className="code-font text-xs text-[var(--muted)]">
                    {effectiveModel || (en ? 'default model' : '默认模型')}
                  </span>
                </div>
                <div className="text-[10px] leading-4 text-[var(--faint)]">
                  {en
                    ? `Heuristic: ${difficultyEstimate.level} (score ${difficultyEstimate.score})${difficultyEstimate.reasons.length ? ` · ${difficultyEstimate.reasons.slice(0, 5).join(' · ')}` : ''}`
                    : `规则判定：${difficultyLabel(difficultyEstimate.level)}（分数 ${difficultyEstimate.score}）${difficultyEstimate.reasons.length ? ` · ${difficultyEstimate.reasons.slice(0, 5).join(' · ')}` : ''}`}
                </div>
                <div className="text-[10px] leading-4 text-[var(--faint)]">
                  {en
                    ? `Local budget: tasks ${taskBudget > 0 ? `${tasksUsed}/${taskBudget}` : 'not set'} · cost ${costBudget > 0 ? `$${spentCost.toFixed(2)}/$${costBudget}` : 'not set'}`
                    : `本地预算：任务 ${taskBudget > 0 ? `${tasksUsed}/${taskBudget}` : '未设置'} · 成本 ${costBudget > 0 ? `$${spentCost.toFixed(2)}/$${costBudget}` : '未设置'}`}
                </div>
                {budgetExceeded && !routeIgnoreBudget ? (
                  <div className="rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] px-2 py-1.5 text-[10px] leading-4 text-[var(--warning)]">
                    {en
                      ? 'Local weekly budget reached. Heavy/standard routes are downgraded to light. Enable “Ignore local budget” to force the configured route.'
                      : '本地周预算已到上限，标准/重任务会自动降级到轻量路由。勾选“忽略本地预算”可强制使用配置路由。'}
                  </div>
                ) : null}
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="primary"
                    loading={routeBusy}
                    disabled={!routePrompt.trim() || !effectiveExt}
                    onClick={() => void executeRoute()}
                  >
                    <Play className="h-3.5 w-3.5" />
                    {en ? 'Run routed task' : '按路由执行'}
                  </Button>
                </div>
              </Card>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
