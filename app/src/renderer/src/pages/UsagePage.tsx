import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  BarChart3,
  Clock3,
  Coins,
  Database,
  Download,
  ExternalLink,
  FileText,
  Gauge,
  RefreshCw,
  X
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Badge, Button, Card, EmptyState, Input, Select, Spinner } from '@/components/ui'
import { formatModelLabel } from '@/lib/agentConfig'
import { cn, shortPath } from '@/lib/utils'

type UsageAgentRow = {
  alias?: string
  extensionId?: string
  tasks?: number
  completed?: number
  failed?: number
  durationMs?: number
  avgDurationMs?: number
  successRate?: number
  totalTokens?: number
  contextUsed?: number
  maxContext?: number
  costAmount?: number
  currency?: string
}

type UsageModelRow = UsageAgentRow & { model?: string }
type UsageRepoRow = UsageAgentRow & { repoPath?: string }

type UsageDailyRow = {
  day?: string
  tasks?: number
  completed?: number
  failed?: number
  durationMs?: number
  totalTokens?: number
  contextUsed?: number
  maxContext?: number
  costAmount?: number
  currency?: string
}

type UsageRecentRow = {
  id?: string
  taskId?: string
  alias?: string
  extensionId?: string
  model?: string
  repoPath?: string
  status?: string
  durationMs?: number
  totalTokens?: number
  contextUsed?: number
  contextSize?: number
  costAmount?: number
  currency?: string
  createdAt?: number
  payloadState?: string
  archivedAt?: number | null
  threadId?: string
  summary?: string
  transcriptAvailable?: boolean
}

type UsageReport = {
  ok?: boolean
  windowDays?: number
  fromMs?: number
  generatedAt?: number
  activeTasks?: number
  indexedTasks?: number
  totals?: {
    tasks?: number
    completed?: number
    failed?: number
    durationMs?: number
    avgDurationMs?: number
    successRate?: number
    totalTokens?: number
    contextUsed?: number
    maxContext?: number
    costAmount?: number
    currency?: string
  }
  previousTotals?: {
    tasks?: number
    completed?: number
    failed?: number
    durationMs?: number
    totalTokens?: number
    costAmount?: number
    currency?: string
  }
  facets?: { repos?: string[]; aliases?: string[]; models?: string[] }
  byAgent?: UsageAgentRow[]
  byModel?: UsageModelRow[]
  byRepo?: UsageRepoRow[]
  daily?: UsageDailyRow[]
  recent?: UsageRecentRow[]
}

type UsageBudget = { tasks: number; cost: number }
const USAGE_BUDGET_KEY = 'gitmgr.usageBudget.v1'

function loadBudget(): UsageBudget {
  try {
    const raw = window.localStorage.getItem(USAGE_BUDGET_KEY)
    if (!raw) return { tasks: 0, cost: 0 }
    const parsed = JSON.parse(raw)
    return {
      tasks: Number(parsed?.tasks) || 0,
      cost: Number(parsed?.cost) || 0
    }
  } catch {
    return { tasks: 0, cost: 0 }
  }
}

const USAGE_LINKS = [
  { id: 'opencode', name: 'OpenCode', url: 'https://opencode.ai/' },
  { id: 'dsh-harness', name: 'DeepSeek Harness', url: 'https://platform.deepseek.com/usage' },
  { id: 'antigravity', name: 'Google Antigravity', url: 'https://antigravity.google/' },
  { id: 'cursor', name: 'Cursor / Grok', url: 'https://cursor.com/dashboard' },
  { id: 'devin', name: 'Devin', url: 'https://app.devin.ai/' },
  { id: 'claude-code', name: 'Claude Code', url: 'https://console.anthropic.com/settings/usage' },
  { id: 'codex', name: 'OpenAI Codex', url: 'https://platform.openai.com/usage' }
]

const RANGE_OPTIONS = [
  { days: 7, zh: '近 7 天', en: '7 days' },
  { days: 30, zh: '近 30 天', en: '30 days' },
  { days: 365, zh: '近 1 年', en: '1 year' }
]

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 3600000) return `${(ms / 60000).toFixed(1)}m`
  return `${(ms / 3600000).toFixed(1)}h`
}

function formatCost(cost: number, currency?: string): string {
  if (!Number.isFinite(cost) || cost <= 0) return '—'
  const value = cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)
  return currency ? `${value} ${currency}` : value
}

function formatTime(ms: number): string {
  if (!ms) return '—'
  return new Date(ms).toLocaleString()
}

function statusTone(status: string): 'success' | 'danger' | 'warning' | 'muted' {
  if (status === 'completed') return 'success'
  if (status === 'failed' || status === 'cancelled') return 'danger'
  if (status === 'waiting_permission') return 'warning'
  return 'muted'
}

export function UsagePage({ embedded = false }: { embedded?: boolean }) {
  const { language } = useI18n()
  const en = language === 'en'
  const toast = useAppStore((state) => state.toast)
  const [days, setDays] = useState(7)
  const [repoFilter, setRepoFilter] = useState('')
  const [aliasFilter, setAliasFilter] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [exportBusy, setExportBusy] = useState('')
  const [budget, setBudget] = useState<UsageBudget>(loadBudget)
  const [report, setReport] = useState<UsageReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [viewerBusy, setViewerBusy] = useState('')
  const [viewer, setViewer] = useState<{
    record: UsageRecentRow
    kind: 'output' | 'prompt' | 'thought'
    content: string
    size: number
    truncated: boolean
    available: boolean
  } | null>(null)
  const [viewerError, setViewerError] = useState('')

  const loadReport = useCallback(async (rangeDays: number) => {
    setLoading(true)
    setError('')
    try {
      const res = await window.api.invoke<UsageReport>('agent.usage.report', {
        days: rangeDays,
        repoPath: repoFilter || undefined,
        alias: aliasFilter || undefined,
        model: modelFilter || undefined
      })
      setReport(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [aliasFilter, modelFilter, repoFilter])

  useEffect(() => {
    void loadReport(days)
    const timer = window.setInterval(() => {
      void loadReport(days)
    }, 15000)
    return () => window.clearInterval(timer)
  }, [days, loadReport])

  useEffect(() => {
    try {
      window.localStorage.setItem(USAGE_BUDGET_KEY, JSON.stringify(budget))
    } catch {
      // Budget preferences are local-only.
    }
  }, [budget])

  const exportCsv = useCallback(
    async (mode: 'daily' | 'tasks') => {
      setExportBusy(mode)
      try {
        const res = await window.api.invoke<{ path?: string; rows?: number }>('agent.usage.export', {
          mode,
          days,
          repoPath: repoFilter || undefined,
          alias: aliasFilter || undefined,
          model: modelFilter || undefined
        })
        toast(
          'success',
          en ? 'Usage CSV exported' : '用量 CSV 已导出',
          `${String(res.path ?? '')} (${res.rows ?? 0} rows)`
        )
      } catch (err) {
        toast('error', en ? 'Export failed' : '导出失败', err instanceof Error ? err.message : String(err))
      } finally {
        setExportBusy('')
      }
    },
    [aliasFilter, days, en, modelFilter, repoFilter, toast]
  )

  const totals = report?.totals ?? {}
  const dailyAscending = useMemo(
    () => (report?.daily ?? []).slice().reverse(),
    [report]
  )
  const chartDays = useMemo(
    () => (dailyAscending.length > 31 ? dailyAscending.slice(-31) : dailyAscending),
    [dailyAscending]
  )
  const maxDaily = Math.max(1, ...chartDays.map((day) => Number(day.tasks ?? 0)))
  const byAgent = report?.byAgent ?? []
  const byModel = report?.byModel ?? []
  const byRepo = report?.byRepo ?? []
  const recent = report?.recent ?? []
  const facets = report?.facets ?? {}
  const previousTotals = report?.previousTotals ?? {}
  const budgetExceededTasks = budget.tasks > 0 && Number(totals.tasks ?? 0) > budget.tasks
  const budgetExceededCost = budget.cost > 0 && Number(totals.costAmount ?? 0) > budget.cost
  const hasActiveFilter = Boolean(repoFilter || aliasFilter || modelFilter)
  const successPct = (value: unknown) => `${Math.round((Number(value) || 0) * 100)}%`

  const readTranscript = useCallback(
    async (record: UsageRecentRow, kind: 'output' | 'prompt' | 'thought') => {
      const taskId = String(record.taskId || record.id || '')
      if (!taskId) return
      setViewerError('')
      setViewerBusy(`${taskId}:${kind}`)
      try {
        const res = await window.api.invoke<{
          available?: boolean
          content?: string
          size?: number
          truncated?: boolean
        }>('agent.task.transcript', { taskId, kind, offset: 0, limit: 64 * 1024 })
        setViewer({
          record,
          kind,
          content: res.content ?? '',
          size: Number(res.size ?? 0),
          truncated: Boolean(res.truncated),
          available: Boolean(res.available)
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        setViewerError(message)
        toast('error', en ? 'Failed to read transcript' : '读取任务正文失败', message)
      } finally {
        setViewerBusy('')
      }
    },
    [en, toast]
  )

  return (
    <div className={cn('mx-auto flex flex-col gap-4', embedded ? 'max-w-none p-0' : 'max-w-[1440px] p-5')}>
      {!embedded ? (
        <div>
          <div className="flex items-center gap-2">
            <Gauge className="h-5 w-5 text-[var(--accent)]" />
            <h1 className="text-lg font-semibold text-[var(--text-strong)]">
              {en ? 'Usage & Quota' : '用量与额度'}
            </h1>
          </div>
          <p className="mt-1 text-xs leading-5 text-[var(--muted)]">
            {en
              ? 'Unified local usage report from SQLite persisted task records and daily aggregates across desktop/MCP hosts, plus official provider quota links.'
              : '统一来自 SQLite 持久化任务记录与日聚合的本地用量报表，覆盖桌面与 MCP 宿主；各家周额度通过官方页面查看。'}
          </p>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {RANGE_OPTIONS.map((option) => (
            <Button
              key={option.days}
              size="sm"
              variant={days === option.days ? 'primary' : 'secondary'}
              onClick={() => setDays(option.days)}
            >
              {en ? option.en : option.zh}
            </Button>
          ))}
          <span className="ml-1 text-[10px] text-[var(--faint)]">
            {report?.generatedAt ? formatTime(report.generatedAt) : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => void exportCsv('daily')} loading={exportBusy === 'daily'}>
            <Download className="h-3.5 w-3.5" />
            {en ? 'Daily CSV' : '日汇总 CSV'}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void exportCsv('tasks')} loading={exportBusy === 'tasks'}>
            <Download className="h-3.5 w-3.5" />
            {en ? 'Tasks CSV' : '任务明细 CSV'}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void loadReport(days)} disabled={loading}>
            {loading ? <Spinner /> : <RefreshCw className="h-3.5 w-3.5" />}
            {en ? 'Refresh' : '刷新'}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={repoFilter}
          onChange={(event) => setRepoFilter(event.target.value)}
          className="h-7 max-w-[280px] text-[11px]"
          title={en ? 'Filter by repository' : '按仓库筛选'}
        >
          <option value="">{en ? 'All repositories' : '全部仓库'}</option>
          {(facets.repos ?? []).map((repo) => (
            <option key={repo} value={repo}>{shortPath(repo)}</option>
          ))}
        </Select>
        <Select
          value={aliasFilter}
          onChange={(event) => setAliasFilter(event.target.value)}
          className="h-7 w-36 text-[11px]"
          title={en ? 'Filter by Agent' : '按 Agent 筛选'}
        >
          <option value="">{en ? 'All agents' : '全部 Agent'}</option>
          {(facets.aliases ?? []).map((alias) => (
            <option key={alias} value={alias}>@{alias}</option>
          ))}
        </Select>
        <Select
          value={modelFilter}
          onChange={(event) => setModelFilter(event.target.value)}
          className="h-7 max-w-[220px] text-[11px]"
          title={en ? 'Filter by model' : '按模型筛选'}
        >
          <option value="">{en ? 'All models' : '全部模型'}</option>
          {(facets.models ?? []).map((model) => (
            <option key={model} value={model}>{formatModelLabel(model)}</option>
          ))}
        </Select>
        {hasActiveFilter ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setRepoFilter('')
              setAliasFilter('')
              setModelFilter('')
            }}
          >
            <X className="h-3.5 w-3.5" />
            {en ? 'Clear filters' : '清除筛选'}
          </Button>
        ) : null}
        <span className="ml-auto flex flex-wrap items-center gap-2 text-[10px] text-[var(--faint)]">
          <span>
            {en ? 'Prev period' : '上一周期'}: {Number(previousTotals.tasks ?? 0)} {en ? 'tasks' : '任务'} ·{' '}
            {formatDuration(Number(previousTotals.durationMs ?? 0))} ·{' '}
            {Number(previousTotals.totalTokens ?? 0)} tok ·{' '}
            {formatCost(Number(previousTotals.costAmount ?? 0), previousTotals.currency)}
          </span>
          <span>
            {en ? 'Success' : '成功率'} {successPct(totals.successRate)} · {en ? 'Avg' : '平均'}{' '}
            {formatDuration(Number(totals.avgDurationMs ?? 0))}
          </span>
        </span>
      </div>

      {budgetExceededTasks || budgetExceededCost ? (
        <Card className="border border-[var(--warning-border)] bg-[var(--warning-soft)] p-2.5 text-[11px] text-[var(--warning)]">
          {en ? 'Budget alert:' : '预算提醒：'}
          {budgetExceededTasks ? ` ${en ? 'tasks' : '任务数'} ${Number(totals.tasks ?? 0)} > ${budget.tasks}` : ''}
          {budgetExceededCost
            ? ` ${en ? 'cost' : '成本'} ${formatCost(Number(totals.costAmount ?? 0), totals.currency)} > ${formatCost(budget.cost, totals.currency)}`
            : ''}
        </Card>
      ) : null}

      {error ? (
        <Card className="border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-xs text-[var(--danger)]">
          {error}
        </Card>
      ) : null}

      <Card className="grid grid-cols-2 divide-x divide-y divide-[var(--border)] md:grid-cols-4 xl:grid-cols-7">
        {[
          {
            label: en ? 'Indexed tasks' : '索引任务',
            value: String(report?.indexedTasks ?? totals.tasks ?? 0),
            sub: `${totals.tasks ?? 0} in window`,
            icon: Database
          },
          {
            label: en ? 'Active now' : '正在执行',
            value: String(report?.activeTasks ?? 0),
            sub: en ? 'queued/running/waiting' : '排队 / 运行 / 等待权限',
            icon: Activity
          },
          {
            label: en ? 'Completed' : '已完成',
            value: String(totals.completed ?? 0),
            sub: `${totals.failed ?? 0} ${en ? 'failed/cancelled' : '失败/取消'}`,
            icon: Gauge
          },
          {
            label: en ? 'Runtime' : '累计耗时',
            value: formatDuration(Number(totals.durationMs ?? 0)),
            sub: `${en ? 'window' : '窗口'} ${report?.windowDays ?? days}d`,
            icon: Clock3
          },
          {
            label: en ? 'Context tokens used' : '上下文已用 Tokens',
            value: String(totals.contextUsed ?? totals.totalTokens ?? 0),
            sub: en ? 'ACP usage_update.used' : 'ACP usage_update.used 汇总',
            icon: BarChart3
          },
          {
            label: en ? 'Context peak' : '上下文峰值',
            value: totals.maxContext
              ? `${Math.round(Number(totals.maxContext) / 1000)}k`
              : '—',
            sub: en ? 'highest used in window' : '窗口内单次最高占用',
            icon: BarChart3
          },
          {
            label: en ? 'Reported cost' : '上报成本',
            value: formatCost(Number(totals.costAmount ?? 0), totals.currency || undefined),
            sub: en ? 'only when reported' : '仅统计 Agent 上报的 cost',
            icon: Coins
          }
        ].map((item) => {
          const Icon = item.icon
          return (
            <div key={item.label} className="min-w-0 bg-[var(--panel)] px-3.5 py-2.5">
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-[var(--faint)]">
                <span className="truncate">{item.label}</span>
                <Icon className="h-3.5 w-3.5 shrink-0" />
              </div>
              <div className="mt-0.5 truncate text-lg font-semibold tabular-nums text-[var(--text-strong)]">
                {item.value}
              </div>
              <div className="truncate text-[10px] text-[var(--muted)]">{item.sub}</div>
            </div>
          )
        })}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-4">
          <Card className="p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                <BarChart3 className="h-4 w-4 text-[var(--accent)]" />
                {en ? 'Tasks per day' : '按日任务量'}
              </div>
              <span className="text-[10px] text-[var(--faint)]">
                {dailyAscending.length} {en ? 'days with data' : '天有记录'}
                {dailyAscending.length > 31 ? (en ? ' · showing last 31' : ' · 仅展示最近 31 天') : ''}
              </span>
            </div>
            {chartDays.length === 0 ? (
              <EmptyState
                icon={<BarChart3 className="h-5 w-5" />}
                title={en ? 'No usage in this window' : '该时间窗口没有用量记录'}
                description={en ? 'Run an ACP task to populate persisted usage data.' : '运行一次 ACP 任务后这里会展示持久化统计。'}
              />
            ) : (
              <div className="flex h-36 items-end gap-1">
                {chartDays.map((day) => (
                  <div
                    key={String(day.day)}
                    className="flex min-w-0 flex-1 flex-col items-center gap-1"
                    title={`${day.day}: ${day.tasks ?? 0} ${en ? 'tasks' : '任务'}, ${day.failed ?? 0} ${en ? 'failed' : '失败'}, ${formatDuration(Number(day.durationMs ?? 0))}`}
                  >
                    <div className="flex w-full flex-1 items-end">
                      <div
                        className="w-full rounded-t bg-[var(--accent)]/65"
                        style={{
                          height: `${Math.max(4, (Number(day.tasks ?? 0) / maxDaily) * 100)}%`
                        }}
                      />
                    </div>
                    <span className="max-w-full truncate text-[9px] text-[var(--faint)]">
                      {String(day.day ?? '').slice(5)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
              <span className="text-sm font-semibold text-[var(--text-strong)]">
                {en ? 'Per Agent' : '按 Agent 统计'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">
                {en ? 'tasks · ok · failed · rate · avg · total · context · cost' : '任务 · 成功 · 失败 · 成功率 · 平均 · 总耗时 · 上下文 · 成本'}
              </span>
            </div>
            {byAgent.length === 0 ? (
              <div className="p-6 text-center text-xs text-[var(--muted)]">
                {en ? 'No Agent usage recorded in this window.' : '该窗口内还没有 Agent 用量记录。'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {byAgent.map((item, index) => (
                  <div key={`${item.alias}:${item.extensionId}:${index}`} className="flex flex-wrap items-center gap-2.5 px-4 py-2.5">
                    <Badge variant="outline" className="code-font">@{item.alias || '—'}</Badge>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--muted)]">
                      {item.extensionId || '—'}
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--muted)]">{item.tasks ?? 0} {en ? 'tasks' : '任务'}</span>
                    <span className="text-[11px] tabular-nums text-[var(--success)]">{item.completed ?? 0}</span>
                    <span className="text-[11px] tabular-nums text-[var(--danger)]">{item.failed ?? 0}</span>
                    <span className="w-10 text-right text-[11px] tabular-nums text-[var(--faint)]">{successPct(item.successRate)}</span>
                    <span className="w-14 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatDuration(Number(item.avgDurationMs ?? 0))}</span>
                    <span className="w-16 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatDuration(Number(item.durationMs ?? 0))}</span>
                    <span className="w-24 text-right text-[11px] tabular-nums text-[var(--faint)]">{item.contextUsed ?? item.totalTokens ?? 0} tok</span>
                    <span className="w-20 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatCost(Number(item.costAmount ?? 0), item.currency)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
              <span className="text-sm font-semibold text-[var(--text-strong)]">
                {en ? 'Per repository' : '按仓库统计'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">
                {en ? 'tasks · ok · failed · rate · avg · total · context · cost' : '任务 · 成功 · 失败 · 成功率 · 平均 · 总耗时 · 上下文 · 成本'}
              </span>
            </div>
            {byRepo.length === 0 ? (
              <div className="p-6 text-center text-xs text-[var(--muted)]">
                {en ? 'No repository usage recorded in this window.' : '该窗口内还没有仓库用量记录。'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {byRepo.map((item, index) => (
                  <div key={`${item.repoPath}:${index}`} className="flex flex-wrap items-center gap-2.5 px-4 py-2.5">
                    <span
                      className="min-w-0 flex-1 truncate text-[11px] text-[var(--text)]"
                      title={item.repoPath || ''}
                    >
                      {item.repoPath ? shortPath(item.repoPath) : '—'}
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--muted)]">{item.tasks ?? 0} {en ? 'tasks' : '任务'}</span>
                    <span className="text-[11px] tabular-nums text-[var(--success)]">{item.completed ?? 0}</span>
                    <span className="text-[11px] tabular-nums text-[var(--danger)]">{item.failed ?? 0}</span>
                    <span className="w-10 text-right text-[11px] tabular-nums text-[var(--faint)]">{successPct(item.successRate)}</span>
                    <span className="w-14 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatDuration(Number(item.avgDurationMs ?? 0))}</span>
                    <span className="w-16 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatDuration(Number(item.durationMs ?? 0))}</span>
                    <span className="w-24 text-right text-[11px] tabular-nums text-[var(--faint)]">{item.contextUsed ?? item.totalTokens ?? 0} tok</span>
                    <span className="w-20 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatCost(Number(item.costAmount ?? 0), item.currency)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
              <span className="text-sm font-semibold text-[var(--text-strong)]">
                {en ? 'Per model' : '按模型统计'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">
                {en ? 'tasks · ok · failed · rate · avg · total · context · cost' : '任务 · 成功 · 失败 · 成功率 · 平均 · 总耗时 · 上下文 · 成本'}
              </span>
            </div>
            {byModel.length === 0 ? (
              <div className="p-6 text-center text-xs text-[var(--muted)]">
                {en ? 'No model usage recorded in this window.' : '该窗口内还没有模型用量记录。'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {byModel.map((item, index) => (
                  <div key={`${item.alias}:${item.model}:${index}`} className="flex flex-wrap items-center gap-2.5 px-4 py-2.5">
                    <Badge variant="outline" className="code-font">@{item.alias || '—'}</Badge>
                    <span
                      className="min-w-0 flex-1 truncate text-[11px] text-[var(--text)]"
                      title={item.model || (en ? 'Default / not recorded' : '默认 / 未记录')}
                    >
                      {item.model ? formatModelLabel(item.model) : en ? 'Default / not recorded' : '默认 / 未记录'}
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--muted)]">{item.tasks ?? 0} {en ? 'tasks' : '任务'}</span>
                    <span className="text-[11px] tabular-nums text-[var(--success)]">{item.completed ?? 0}</span>
                    <span className="text-[11px] tabular-nums text-[var(--danger)]">{item.failed ?? 0}</span>
                    <span className="w-10 text-right text-[11px] tabular-nums text-[var(--faint)]">{successPct(item.successRate)}</span>
                    <span className="w-14 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatDuration(Number(item.avgDurationMs ?? 0))}</span>
                    <span className="w-16 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatDuration(Number(item.durationMs ?? 0))}</span>
                    <span className="w-24 text-right text-[11px] tabular-nums text-[var(--faint)]">{item.contextUsed ?? item.totalTokens ?? 0} tok</span>
                    <span className="w-20 text-right text-[11px] tabular-nums text-[var(--faint)]">{formatCost(Number(item.costAmount ?? 0), item.currency)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
              <span className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                <FileText className="h-4 w-4 text-[var(--accent)]" />
                {en ? 'Recent persisted task records' : '近期持久化任务记录'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">{recent.length}</span>
            </div>
            {recent.length === 0 ? (
              <div className="p-6 text-center text-xs text-[var(--muted)]">
                {en ? 'No task usage records in this window.' : '该窗口内没有任务用量记录。'}
              </div>
            ) : (
              <div className="max-h-[360px] overflow-y-auto">
                <div className="divide-y divide-[var(--border)]">
                  {recent.map((record) => {
                    const taskId = String(record.taskId || record.id || '')
                    const status = String(record.status || '')
                    const available = record.transcriptAvailable !== false && record.payloadState !== 'skeleton'
                    return (
                      <div key={`${taskId}:${record.createdAt ?? 0}`} className="flex flex-wrap items-center gap-2 px-4 py-2 text-[11px]">
                        <span className="w-32 shrink-0 truncate text-[10px] text-[var(--faint)]">{formatTime(Number(record.createdAt ?? 0))}</span>
                        <Badge variant="outline" className="code-font">@{record.alias || '—'}</Badge>
                        <Badge variant={statusTone(status)}>{status || '—'}</Badge>
                        {record.archivedAt ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                        {record.payloadState === 'skeleton' ? (
                          <Badge variant="warning">{en ? 'skeleton only' : '仅骨架'}</Badge>
                        ) : null}
                        <span className="min-w-0 flex-1 truncate text-[var(--muted)]" title={record.model || ''}>
                          {record.model ? formatModelLabel(record.model) : '—'}
                          {record.repoPath ? ` · ${shortPath(record.repoPath)}` : ''}
                        </span>
                        <span className="w-14 text-right tabular-nums text-[var(--faint)]">{formatDuration(Number(record.durationMs ?? 0))}</span>
                        <span className="w-28 text-right tabular-nums text-[var(--faint)]">
                          {record.contextUsed ?? record.totalTokens ?? 0}/{record.contextSize ?? 0} tok
                        </span>
                        <span className="w-16 text-right tabular-nums text-[var(--faint)]">{formatCost(Number(record.costAmount ?? 0), record.currency)}</span>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!available}
                          loading={viewerBusy === `${taskId}:output`}
                          title={available ? undefined : en ? 'Payload expired; only skeleton summary remains' : '载荷已过期，仅保留骨架摘要'}
                          onClick={() => void readTranscript(record, 'output')}
                        >
                          {available ? (en ? 'Read' : '读取正文') : en ? 'Skeleton' : '骨架'}
                        </Button>
                        <div className="w-full truncate text-[10px] text-[var(--muted)]" title={record.summary || taskId}>
                          {record.summary || taskId}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </Card>
        </div>

        <div className="space-y-3">
          <Card className="p-3.5">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--text-strong)]">
                {en ? 'Budget alerts (this range)' : '预算提醒（当前区间）'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">
                {en ? 'local preferences' : '本地偏好'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[10px] text-[var(--muted)]">
              <label className="space-y-1">
                <span>{en ? 'Task count budget (0=off)' : '任务数预算（0=关闭）'}</span>
                <Input
                  type="number"
                  min="0"
                  value={budget.tasks || ''}
                  placeholder="0"
                  onChange={(event) =>
                    setBudget((current) => ({
                      ...current,
                      tasks: Math.max(0, Number(event.target.value) || 0)
                    }))
                  }
                  className="h-7 text-[11px]"
                />
              </label>
              <label className="space-y-1">
                <span>{en ? 'Cost budget (0=off)' : '成本预算（0=关闭）'}</span>
                <Input
                  type="number"
                  min="0"
                  step="0.01"
                  value={budget.cost || ''}
                  placeholder="0"
                  onChange={(event) =>
                    setBudget((current) => ({
                      ...current,
                      cost: Math.max(0, Number(event.target.value) || 0)
                    }))
                  }
                  className="h-7 text-[11px]"
                />
              </label>
            </div>
            <div className="mt-1.5 text-[10px] text-[var(--faint)]">
              {en
                ? `Current: ${totals.tasks ?? 0} tasks · ${formatCost(Number(totals.costAmount ?? 0), totals.currency)}`
                : `当前：${totals.tasks ?? 0} 个任务 · ${formatCost(Number(totals.costAmount ?? 0), totals.currency)}`}
            </div>
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
                <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                {viewer ? (en ? 'Task content' : '任务正文') : en ? 'Task content viewer' : '任务正文查看'}
              </span>
              <div className="flex items-center gap-1">
                {viewer ? (
                  <>
                    {(['output', 'prompt', 'thought'] as const).map((kind) => (
                      <Button
                        key={kind}
                        size="sm"
                        variant={viewer.kind === kind ? 'primary' : 'ghost'}
                        loading={viewerBusy === `${String(viewer.record.taskId || viewer.record.id)}:${kind}`}
                        onClick={() => void readTranscript(viewer.record, kind)}
                      >
                        {kind === 'output' ? (en ? 'Output' : '输出') : kind === 'prompt' ? (en ? 'Prompt' : '提示词') : en ? 'Thought' : '思考'}
                      </Button>
                    ))}
                    <Button size="sm" variant="ghost" onClick={() => setViewer(null)} title={en ? 'Close' : '关闭'}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
            {viewer ? (
              <div className="p-3">
                <div className="mb-1.5 truncate text-[10px] text-[var(--faint)]">
                  {String(viewer.record.alias || '')} · {String(viewer.record.taskId || viewer.record.id || '')} · {viewer.size} bytes
                  {viewer.truncated ? (en ? ' · truncated (first 64 KB)' : ' · 截断（前 64 KB）') : ''}
                </div>
                {!viewer.available ? (
                  <div className="rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] p-2 text-[11px] text-[var(--warning)]">
                    {en ? 'Payload expired; only the skeleton summary remains in the index.' : '载荷已过期，索引中仅保留骨架摘要；原始正文已随 TTL 清理。'}
                  </div>
                ) : (
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 text-[11px] leading-5 text-[var(--text)]">
                    {viewer.content || (en ? '(empty)' : '（空）')}
                  </pre>
                )}
              </div>
            ) : (
              <div className="p-4 text-center text-[11px] leading-5 text-[var(--muted)]">
                {en
                  ? 'Click “Read” in recent records to inspect persisted output/prompt/thought content.'
                  : '在近期记录中点击「读取正文」可查看持久化的输出、提示词或思考内容。'}
                {viewerError ? <div className="mt-1 text-[var(--danger)]">{viewerError}</div> : null}
              </div>
            )}
          </Card>

          <Card className="p-4">
            <div className="mb-1 text-sm font-semibold text-[var(--text-strong)]">
              {en ? 'Official quota pages' : '官方额度入口'}
            </div>
            <p className="mb-3 text-[11px] leading-5 text-[var(--muted)]">
              {en
                ? 'Weekly remaining quota lives in each provider account. Open the official page to check it.'
                : '每周剩余额度在各家账户后台，点击对应官方页面查看。'}
            </p>
            <div className="space-y-1.5">
              {USAGE_LINKS.map((link) => (
                <button
                  key={link.id}
                  type="button"
                  onClick={() => void window.api.openExternal(link.url)}
                  className={cn(
                    'focus-ring flex w-full items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2 text-left text-xs transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-strong)]'
                  )}
                >
                  <span>{link.name}</span>
                  <ExternalLink className="h-3.5 w-3.5 text-[var(--faint)]" />
                </button>
              ))}
            </div>
          </Card>

          <Card className="p-4 text-[11px] leading-5 text-[var(--muted)]">
            {en
              ? 'Counts come from SQLite task records and daily aggregates (covers desktop/MCP hosts and survives local cache cleanup). Raw rows follow skeleton TTL; daily aggregates remain. Context token usage is the ACP reported context window usage, not necessarily billed tokens. Cost is shown only when an ACP provider reports it.'
              : '计数来自 SQLite 任务记录与日聚合（覆盖桌面/MCP 宿主，并在本地缓存清理后仍保留）。原始记录随骨架 TTL 清理，日聚合长期保留。上下文字段为 Agent 通过 ACP 上报的窗口占用，不一定等于实际计费 token；成本仅在 Agent 上报 cost 时显示。'}
          </Card>
        </div>
      </div>
    </div>
  )
}
