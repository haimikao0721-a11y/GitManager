import { useCallback, useEffect, useMemo, useState } from 'react'
import { Activity, BarChart3, Clock3, Coins, Database, ExternalLink, Gauge, RefreshCw } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Badge, Button, Card } from '@/components/ui'
import { formatModelLabel } from '@/lib/agentConfig'
import { cn } from '@/lib/utils'

type UsageReportData = {
  windowDays?: number
  totals?: {
    tasks?: number
    completed?: number
    failed?: number
    durationMs?: number
    totalTokens?: number
    maxContext?: number
    costAmount?: number
    currency?: string
  }
  byAgent?: Array<Record<string, any>>
  byModel?: Array<Record<string, any>>
  daily?: Array<Record<string, any>>
  storedDaily?: Array<Record<string, any>>
  recent?: Array<Record<string, any>>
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

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

function formatCost(cost: number): string {
  if (cost <= 0) return '—'
  return cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`
}

export function UsagePage({ embedded = false }: { embedded?: boolean }) {
  const { language } = useI18n()
  const en = language === 'en'
  const config = useAppStore((state) => state.config)
  const records = useAppStore((state) => state.agentUsageHistory)
  const tasks = useAppStore((state) => state.agentTasks)
  const [reportDays, setReportDays] = useState(7)
  const [report, setReport] = useState<UsageReportData | null>(null)
  const [reportLoading, setReportLoading] = useState(false)
  const [reportError, setReportError] = useState('')

  const loadReport = useCallback(async (days: number) => {
    setReportLoading(true)
    setReportError('')
    try {
      const res = await window.api.invoke<UsageReportData>('agent.usage.report', { days })
      setReport(res)
    } catch (error) {
      setReportError(error instanceof Error ? error.message : String(error))
    } finally {
      setReportLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadReport(reportDays)
  }, [loadReport, reportDays])

  const backendTotals = report?.totals ?? {}
  const backendDaily = useMemo(
    () => (report?.daily ?? []).slice().reverse(),
    [report]
  )
  const maxBackendDaily = Math.max(1, ...backendDaily.map((day) => Number(day.tasks ?? 0)))

  const now = Date.now()
  const weekStart = now - 7 * 24 * 60 * 60 * 1000
  const lastWeek = records.filter((record) => record.timestamp >= weekStart)
  const extensions = config?.agentExtensions ?? []
  const running = tasks.filter(
    (task) =>
      task.status === 'queued' || task.status === 'starting' ||
      task.status === 'running' ||
      task.status === 'waiting_permission'
  ).length

  const totals = useMemo(() => {
    const completed = lastWeek.filter((record) => record.status === 'completed').length
    const failed = lastWeek.filter(
      (record) => record.status === 'failed' || record.status === 'cancelled'
    ).length
    const duration = lastWeek.reduce((sum, record) => sum + record.durationMs, 0)
    const cost = lastWeek.reduce((sum, record) => sum + record.costAmount, 0)
    const currency = lastWeek.find((record) => record.currency)?.currency || 'USD'
    const maxContext = lastWeek.reduce((max, record) => Math.max(max, record.used), 0)
    return { completed, failed, duration, cost, currency, maxContext }
  }, [lastWeek])

  const perExtension = useMemo(() => {
    const map = new Map<
      string,
      { alias: string; tasks: number; completed: number; failed: number; duration: number; cost: number }
    >()
    for (const record of lastWeek) {
      const current = map.get(record.extensionId) ?? {
        alias: record.alias,
        tasks: 0,
        completed: 0,
        failed: 0,
        duration: 0,
        cost: 0
      }
      current.tasks += 1
      if (record.status === 'completed') current.completed += 1
      if (record.status === 'failed' || record.status === 'cancelled') current.failed += 1
      current.duration += record.durationMs
      current.cost += record.costAmount
      map.set(record.extensionId, current)
    }
    return Array.from(map.entries())
      .map(([id, value]) => ({ id, ...value }))
      .sort((a, b) => b.tasks - a.tasks)
  }, [lastWeek])

  const perModel = useMemo(() => {
    const map = new Map<
      string,
      {
        alias: string
        model: string
        tasks: number
        completed: number
        failed: number
        duration: number
        cost: number
      }
    >()
    for (const record of lastWeek) {
      const model = record.model?.trim() || ''
      const key = `${record.alias}\u0000${model}`
      const current = map.get(key) ?? {
        alias: record.alias,
        model,
        tasks: 0,
        completed: 0,
        failed: 0,
        duration: 0,
        cost: 0
      }
      current.tasks += 1
      if (record.status === 'completed') current.completed += 1
      if (record.status === 'failed' || record.status === 'cancelled') current.failed += 1
      current.duration += record.durationMs
      current.cost += record.costAmount
      map.set(key, current)
    }
    return Array.from(map.values()).sort((a, b) => b.tasks - a.tasks)
  }, [lastWeek])

  const daily = useMemo(() => {    const days: Array<{ key: string; label: string; count: number }> = []
    for (let i = 6; i >= 0; i--) {
      const date = new Date(now - i * 24 * 60 * 60 * 1000)
      const key = dayKey(date.getTime())
      days.push({
        key,
        label: date.toLocaleDateString(en ? 'en' : 'zh-CN', { weekday: 'short' }),
        count: records.filter((record) => dayKey(record.timestamp) === key).length
      })
    }
    return days
  }, [en, now, records])

  const maxDaily = Math.max(1, ...daily.map((day) => day.count))

  return (
    <div className={cn('mx-auto flex flex-col gap-4', embedded ? 'max-w-none p-0' : 'max-w-[1400px] p-5')}>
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
              ? 'Local task, context and cost statistics from ACP usage updates. Weekly account quota is not a standard ACP field, so official provider pages are linked below.'
              : '这里统计 ACP 上报的本地任务、上下文和成本数据。各家账户周额度没有统一 ACP 字段，因此下方提供官方额度入口。'}
          </p>
        </div>
      ) : null}

      <Card className="grid grid-cols-2 divide-y divide-[var(--border)] md:grid-cols-4 md:divide-x md:divide-y-0">
        {[
          {
            label: en ? 'Tasks · 7 days' : '近 7 天任务',
            value: lastWeek.length,
            sub: `${totals.completed} ${en ? 'completed' : '成功'} · ${totals.failed} ${en ? 'failed' : '失败/取消'}`,
            icon: Activity
          },
          {
            label: en ? 'Runtime · 7 days' : '近 7 天耗时',
            value: formatDuration(totals.duration),
            sub: en ? 'Sum of task durations' : '所有任务耗时之和',
            icon: Clock3
          },
          {
            label: en ? 'Context peak' : '上下文峰值',
            value: totals.maxContext ? `${Math.round(totals.maxContext / 1000)}k` : '0k',
            sub: en ? 'Highest context window used' : '单次任务最高上下文占用',
            icon: BarChart3
          },
          {
            label: en ? 'Reported cost · 7 days' : '近 7 天上报成本',
            value: totals.cost > 0 ? `${formatCost(totals.cost)} ${totals.currency}` : '—',
            sub: en ? 'Only agents that report cost' : '仅统计主动上报 cost 的 Agent',
            icon: Coins
          }
        ].map((item) => {
          const Icon = item.icon
          return (
            <div key={item.label} className="min-w-0 px-3.5 py-2.5">
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-[var(--faint)]">
                <span>{item.label}</span>
                <Icon className="h-3.5 w-3.5" />
              </div>
              <div className="mt-0.5 text-xl font-semibold text-[var(--text-strong)]">
                {item.value}
              </div>
              <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">{item.sub}</div>
            </div>
          )
        })}
      </Card>

      <Card className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
            <Database className="h-4 w-4 text-[var(--accent)]" />
            {en ? 'Persisted index usage report' : 'SQLite 持久化用量报表'}
          </div>
          <div className="flex items-center gap-1.5">
            {[7, 30, 365].map((days) => (
              <Button
                key={days}
                size="sm"
                variant={reportDays === days ? 'primary' : 'secondary'}
                onClick={() => setReportDays(days)}
              >
                {days === 365 ? (en ? '1y' : '1年') : `${days}d`}
              </Button>
            ))}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void loadReport(reportDays)}
              disabled={reportLoading}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', reportLoading && 'animate-spin')} />
            </Button>
          </div>
        </div>
        {reportError ? (
          <div className="mt-2 text-xs text-[var(--danger)]">{reportError}</div>
        ) : null}
        <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-5">
          {[
            {
              label: en ? 'Indexed tasks' : '索引任务',
              value: String(backendTotals.tasks ?? 0),
              sub: `${backendTotals.completed ?? 0} ok · ${backendTotals.failed ?? 0} failed`
            },
            {
              label: en ? 'Total runtime' : '累计耗时',
              value: formatDuration(Number(backendTotals.durationMs ?? 0)),
              sub: `window ${report?.windowDays ?? reportDays}d`
            },
            {
              label: en ? 'Total tokens' : '累计 Tokens',
              value: String(backendTotals.totalTokens ?? 0),
              sub: 'used / total context'
            },
            {
              label: en ? 'Peak context' : '上下文峰值',
              value: backendTotals.maxContext ? `${Math.round(Number(backendTotals.maxContext) / 1000)}k` : '0k',
              sub: 'context size'
            },
            {
              label: en ? 'Reported cost' : '上报成本',
              value: backendTotals.costAmount ? `${formatCost(Number(backendTotals.costAmount))} ${backendTotals.currency ?? ''}` : '—',
              sub: 'persisted records'
            }
          ].map((item) => (
            <div key={item.label} className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">{item.label}</div>
              <div className="mt-0.5 text-base font-semibold tabular-nums text-[var(--text-strong)]">{item.value}</div>
              <div className="truncate text-[10px] text-[var(--muted)]">{item.sub}</div>
            </div>
          ))}
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <div>
            <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">
              {en ? 'Indexed daily tasks' : '索引按日任务量'}
            </div>
            {backendDaily.length === 0 ? (
              <div className="flex h-20 items-center justify-center text-[11px] text-[var(--faint)]">
                {en ? 'No persisted usage in this window.' : '该时间窗口内没有持久化用量。'}
              </div>
            ) : (
              <div className="flex h-24 items-end gap-1">
                {backendDaily.map((day) => (
                  <div key={String(day.day)} className="flex min-w-0 flex-1 flex-col items-center gap-1" title={`${day.day}: ${day.tasks ?? 0} tasks`}>
                    <div className="flex w-full flex-1 items-end">
                      <div
                        className="w-full rounded-t bg-[var(--accent)]/60"
                        style={{ height: `${Math.max(4, (Number(day.tasks ?? 0) / maxBackendDaily) * 100)}%` }}
                      />
                    </div>
                    <span className="max-w-full truncate text-[9px] text-[var(--faint)]">
                      {String(day.day ?? '').slice(5)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div>
            <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">
              {en ? 'Indexed agents' : '索引按 Agent'}
            </div>
            {(report?.byAgent ?? []).length === 0 ? (
              <div className="flex h-20 items-center justify-center text-[11px] text-[var(--faint)]">
                {en ? 'No agent usage yet.' : '暂无 Agent 用量。'}
              </div>
            ) : (
              <div className="max-h-32 space-y-1 overflow-y-auto pr-1">
                {(report?.byAgent ?? []).map((item, index) => (
                  <div key={`${String(item.alias)}:${String(item.extensionId)}:${index}`} className="flex items-center gap-2 text-[11px]">
                    <Badge variant="outline" className="code-font">@{String(item.alias ?? '')}</Badge>
                    <span className="min-w-0 flex-1 truncate text-[var(--muted)]">{String(item.extensionId ?? '')}</span>
                    <span className="tabular-nums text-[var(--muted)]">{String(item.tasks ?? 0)} tasks</span>
                    <span className="tabular-nums text-[var(--success)]">{String(item.completed ?? 0)}</span>
                    <span className="tabular-nums text-[var(--danger)]">{String(item.failed ?? 0)}</span>
                    <span className="w-16 text-right tabular-nums text-[var(--faint)]">{formatDuration(Number(item.durationMs ?? 0))}</span>
                    <span className="w-20 text-right tabular-nums text-[var(--faint)]">{Number(item.totalTokens ?? 0)} tok</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-4">
          <Card className="p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                <BarChart3 className="h-4 w-4 text-[var(--accent)]" />
                {en ? 'Last 7 days' : '最近 7 天'}
              </div>
              <span className="text-[10px] text-[var(--faint)]">
                {running} {en ? 'running now' : '正在执行'}
              </span>
            </div>
            {lastWeek.length === 0 ? (
              <div className="flex h-24 items-center justify-center text-xs text-[var(--muted)]">
                {en ? 'No task data for the last 7 days.' : '最近 7 天还没有任务数据。'}
              </div>
            ) : (
              <div className="flex h-32 items-end gap-2">
                {daily.map((day) => (
                  <div key={day.key} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                    <div className="flex w-full flex-1 items-end">
                      <div
                        className="w-full rounded-t bg-[var(--accent)]/70"
                        style={{ height: `${Math.max(4, (day.count / maxDaily) * 100)}%` }}
                        title={`${day.count} tasks`}
                      />
                    </div>
                    <span className="text-[10px] text-[var(--faint)]">{day.label}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
              <span className="text-sm font-semibold text-[var(--text-strong)]">
                {en ? 'Per ACP · last 7 days' : '按 ACP 统计 · 近 7 天'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">
                {en ? 'tasks · ok · failed · time · cost' : '任务 · 成功 · 失败 · 耗时 · 成本'}
              </span>
            </div>
            {perExtension.length === 0 ? (
              <div className="p-6 text-center text-xs text-[var(--muted)]">
                {en ? 'No completed tasks recorded yet.' : '还没有已记录的任务。'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {perExtension.map((item) => {
                  const ext = extensions.find((entry) => entry.id === item.id)
                  return (
                    <div key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                      <Badge variant="outline" className="code-font">@{item.alias}</Badge>
                      <span className="min-w-0 flex-1 truncate text-xs text-[var(--text)]">
                        {ext?.name ?? item.id}
                      </span>
                      <span className="text-[11px] tabular-nums text-[var(--muted)]">
                        {item.tasks} {en ? 'tasks' : '任务'}
                      </span>
                      <span className="text-[11px] tabular-nums text-[var(--success)]">
                        {item.completed}
                      </span>
                      <span className="text-[11px] tabular-nums text-[var(--danger)]">
                        {item.failed}
                      </span>
                      <span className="w-16 text-right text-[11px] tabular-nums text-[var(--faint)]">
                        {formatDuration(item.duration)}
                      </span>
                      <span className="w-20 text-right text-[11px] tabular-nums text-[var(--faint)]">
                        {formatCost(item.cost)}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
              <span className="text-sm font-semibold text-[var(--text-strong)]">
                {en ? 'Per model · last 7 days' : '按模型统计 · 近 7 天'}
              </span>
              <span className="text-[10px] text-[var(--faint)]">
                {en ? 'tasks · ok · failed · time · cost' : '任务 · 成功 · 失败 · 耗时 · 成本'}
              </span>
            </div>
            {perModel.length === 0 ? (
              <div className="p-6 text-center text-xs text-[var(--muted)]">
                {en ? 'No model usage recorded yet.' : '还没有模型使用记录。'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {perModel.map((item) => (
                  <div
                    key={`${item.alias}:${item.model}`}
                    className="flex flex-wrap items-center gap-3 px-4 py-2.5"
                  >
                    <Badge variant="outline" className="code-font">@{item.alias}</Badge>
                    <span
                      className="min-w-0 flex-1 truncate text-xs text-[var(--text)]"
                      title={item.model || (en ? 'Default / not recorded' : '默认 / 未记录')}
                    >
                      {item.model
                        ? formatModelLabel(item.model)
                        : en
                          ? 'Default / not recorded'
                          : '默认 / 未记录'}
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--muted)]">
                      {item.tasks} {en ? 'tasks' : '任务'}
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--success)]">
                      {item.completed}
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--danger)]">
                      {item.failed}
                    </span>
                    <span className="w-16 text-right text-[11px] tabular-nums text-[var(--faint)]">
                      {formatDuration(item.duration)}
                    </span>
                    <span className="w-20 text-right text-[11px] tabular-nums text-[var(--faint)]">
                      {formatCost(item.cost)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>

        <div className="space-y-3">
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
              ? 'Local stats are stored on this machine. Token usage is the context window reported by the agent, not necessarily billed tokens. Cost is only shown when an agent sends ACP usage_update with a cost field.'
              : '本地统计保存在这台机器上。上下文用量是 Agent 上报的窗口占用，不一定等于实际计费 token；只有 Agent 上报 ACP usage_update 且带 cost 时才显示成本。'}
          </Card>
        </div>
      </div>
    </div>
  )
}
