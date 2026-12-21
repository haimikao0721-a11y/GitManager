import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Blocks,
  Bot,
  Database,
  FolderGit2,
  Gauge,
  ListChecks,
  Play,
  RefreshCw,
  Route,
  Sparkles
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  AGENT_MODEL_STALE_MS,
  buildTaskConfig,
  configOptionValue,
  flattenOptionValues,
  selectableConfigOptions
} from '@/lib/agentConfig'
import { ConfigPicker } from '@/components/ConfigPicker'
import { AgentAttachmentPicker } from '@/components/AgentAttachmentPicker'
import type { AgentAttachment, AgentAutonomy, AgentTask } from '@/types/api'
import { Badge, Button, Card, EmptyState, Input, Select, Spinner, Textarea } from '@/components/ui'
import { cn, isImeComposing, shortPath } from '@/lib/utils'
import { ExtensionsPage } from '@/pages/ExtensionsPage'
import { SchedulerPage, SchedulerTaskCard } from '@/pages/SchedulerPage'
import { UsagePage } from '@/pages/UsagePage'
import { IndexPanel } from '@/components/IndexPanel'

function Workbench() {
  const { t, language } = useI18n()
  const en = language === 'en'
  const config = useAppStore((state) => state.config)
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const selectedWorkFile = useAppStore((state) => state.selectedWorkFile)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const agentDispatchOpen = useAppStore((state) => state.agentDispatchOpen)
  const agentDispatchPrefill = useAppStore((state) => state.agentDispatchPrefill)
  const setAgentDispatchOpen = useAppStore((state) => state.setAgentDispatchOpen)
  const extensionModels = useAppStore((state) => state.extensionModels)
  const extensionModelsUpdatedAt = useAppStore((state) => state.extensionModelsUpdatedAt)
  const extensionModelsError = useAppStore((state) => state.extensionModelsError)
  const loadingModels = useAppStore((state) => state.loadingModels)
  const loadExtensionModels = useAppStore((state) => state.loadExtensionModels)
  const startAgentTask = useAppStore((state) => state.startAgentTask)
  const refreshAgentTasks = useAppStore((state) => state.refreshAgentTasks)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const agentAutonomy = useAppStore((state) => state.agentAutonomy)
  const setAgentAutonomy = useAppStore((state) => state.setAgentAutonomy)
  const autonomyHint =
    agentAutonomy === 'unattended'
      ? t('agentAutonomyUnattendedHint')
      : agentAutonomy === 'auto'
        ? t('agentAutonomyAutoHint')
        : t('agentAutonomyCollaborateHint')

  const extensions = useMemo(
    () => (config?.agentExtensions ?? []).filter((ext) => ext.enabled),
    [config?.agentExtensions]
  )
  const selectedRepo = repos.find((repo) => repo.path === selectedRepoPath)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const [alias, setAlias] = useState('')
  const [prompt, setPrompt] = useState('')
  const [attachFile, setAttachFile] = useState(true)
  const [attachments, setAttachments] = useState<AgentAttachment[]>([])
  const [sending, setSending] = useState(false)
  const [taskConfig, setTaskConfig] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState<'all' | 'running' | 'completed' | 'failed'>('all')
  const [taskQuery, setTaskQuery] = useState('')
  const [historyRepo, setHistoryRepo] = useState('all')
  const [includeArchived, setIncludeArchived] = useState(true)
  const [historyTasks, setHistoryTasks] = useState<AgentTask[]>([])
  const [historyTotal, setHistoryTotal] = useState(0)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false)
  const HISTORY_PAGE = 40

  useEffect(() => {
    if (!alias && extensions.length > 0) setAlias(extensions[0].alias)
    if (alias && extensions.length > 0 && !extensions.some((ext) => ext.alias === alias)) {
      setAlias(extensions[0].alias)
    }
  }, [alias, extensions])

  useEffect(() => {
    if (!agentDispatchPrefill) return
    const match = agentDispatchPrefill.trim().match(/^@([a-zA-Z0-9_-]+)\s*([\s\S]*)$/)
    if (match) {
      setAlias(match[1].toLowerCase())
      setPrompt((match[2] ?? '').trimStart())
    } else {
      setPrompt(agentDispatchPrefill)
    }
    setAgentDispatchOpen(agentDispatchOpen, '')
    window.setTimeout(() => inputRef.current?.focus(), 30)
  }, [agentDispatchOpen, agentDispatchPrefill, setAgentDispatchOpen])

  const selectedExt = extensions.find((ext) => ext.alias === alias)
  const composerOptions = selectableConfigOptions(
    selectedExt ? extensionModels[selectedExt.id] : undefined
  )

  useEffect(() => {
    if (!selectedExt) return
    const models = extensionModels[selectedExt.id] ?? []
    const updatedAt = extensionModelsUpdatedAt[selectedExt.id] ?? 0
    const fresh = models.length > 0 && Date.now() - updatedAt < AGENT_MODEL_STALE_MS
    if (fresh || loadingModels[selectedExt.id] || extensionModelsError[selectedExt.id]) return
    void loadExtensionModels(selectedExt.id, true)
  }, [
    selectedExt,
    extensionModels,
    extensionModelsUpdatedAt,
    extensionModelsError,
    loadingModels,
    loadExtensionModels
  ])

  useEffect(() => {
    setTaskConfig(buildTaskConfig(selectedExt, composerOptions))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedExt?.id, selectedExt?.configValues, composerOptions])

  useEffect(() => {
    const focusComposer = () => inputRef.current?.focus()
    window.addEventListener('gitmanager:focus-agent-composer', focusComposer)
    return () => window.removeEventListener('gitmanager:focus-agent-composer', focusComposer)
  }, [])

  useEffect(() => {
    void refreshAgentTasks()
    const timer = window.setInterval(() => {
      void refreshAgentTasks()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [refreshAgentTasks])

  const loadHistory = useCallback(
    async (offset: number, append: boolean) => {
      if (append) setHistoryLoadingMore(true)
      else setHistoryLoading(true)
      try {
        const res = await window.api.invoke<{
          tasks?: AgentTask[]
          total?: number
          hasMore?: boolean
        }>('agent.task.history', {
          query: taskQuery.trim(),
          status: filter === 'all' ? '' : filter,
          repoPath: historyRepo === 'all' ? '' : historyRepo,
          includeArchived,
          limit: HISTORY_PAGE,
          offset
        })
        setHistoryTotal(Number(res.total ?? 0))
        setHistoryTasks((previous) => {
          const map = new Map<string, AgentTask>()
          if (append) {
            for (const task of previous) map.set(task.id, task)
          }
          for (const task of res.tasks ?? []) map.set(task.id, task)
          return Array.from(map.values())
        })
      } catch {
        if (!append) {
          setHistoryTasks([])
          setHistoryTotal(0)
        }
      } finally {
        setHistoryLoading(false)
        setHistoryLoadingMore(false)
      }
    },
    [filter, historyRepo, includeArchived, taskQuery]
  )

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadHistory(0, false)
    }, taskQuery.trim() ? 250 : 40)
    return () => window.clearTimeout(timer)
  }, [loadHistory, taskQuery])

  const visibleTasks = useMemo(() => {
    const matches = (task: AgentTask): boolean => {
      if (!includeArchived && task.archivedAt) return false
      if (historyRepo !== 'all' && task.repoPath !== historyRepo) return false
      if (filter === 'running') {
        if (
          !(
            task.status === 'queued' ||
            task.status === 'starting' ||
            task.status === 'running' ||
            task.status === 'waiting_permission'
          )
        ) {
          return false
        }
      } else if (filter === 'completed' && task.status !== 'completed') {
        return false
      } else if (filter === 'failed' && task.status !== 'failed' && task.status !== 'cancelled') {
        return false
      }
      const query = taskQuery.trim().toLowerCase()
      if (query) {
        const text = [
          task.id,
          task.alias,
          task.repoPath,
          task.prompt,
          task.summary,
          task.outputText,
          task.error,
          task.configValues?.model ?? ''
        ]
          .join('\n')
          .toLowerCase()
        if (!text.includes(query)) return false
      }
      return true
    }
    const map = new Map<string, AgentTask>()
    for (const task of historyTasks) {
      if (matches(task)) map.set(task.id, task)
    }
    for (const live of agentTasks) {
      if (!matches(live)) continue
      const existing = map.get(live.id)
      if (!existing) {
        map.set(live.id, live)
        continue
      }
      const liveTime = Date.parse(live.updatedAt) || 0
      const existingTime = Date.parse(existing.updatedAt) || 0
      const liveStatus =
        live.status === 'queued' ||
        live.status === 'starting' ||
        live.status === 'running' ||
        live.status === 'waiting_permission'
      if (liveTime >= existingTime || liveStatus) map.set(live.id, live)
    }
    return Array.from(map.values()).sort(
      (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
    )
  }, [agentTasks, filter, historyRepo, historyTasks, includeArchived, taskQuery])

  const historyHasMore = historyTasks.length < historyTotal
  const repoOptions = useMemo(() => {
    const paths = new Set<string>()
    for (const repo of repos) if (repo.path) paths.add(repo.path)
    for (const task of agentTasks) if (task.repoPath) paths.add(task.repoPath)
    for (const task of historyTasks) if (task.repoPath) paths.add(task.repoPath)
    return Array.from(paths).sort()
  }, [agentTasks, historyTasks, repos])

  const runningCount = agentTasks.filter(
    (task) =>
      task.status === 'queued' ||
      task.status === 'starting' ||
      task.status === 'running' ||
      task.status === 'waiting_permission'
  ).length

  const dispatch = async () => {
    if (!selectedExt || !prompt.trim() || sending) return
    setSending(true)
    try {
      const task = await startAgentTask({
        aliasOrId: selectedExt.alias,
        prompt: prompt.trim(),
        repoPath: selectedRepoPath,
        filePath: attachFile && selectedWorkFile?.path ? selectedWorkFile.path : '',
        attachments,
        configValues: taskConfig,
        autonomy: agentAutonomy
      })
      if (task) {
        setPrompt('')
        setAttachments([])
      }
    } finally {
      setSending(false)
    }
  }

  if (extensions.length === 0) {
    return (
      <Card className="mx-auto max-w-lg p-6 text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
          <Bot className="h-5 w-5" />
        </div>
        <h2 className="text-sm font-semibold text-[var(--text-strong)]">
          {en ? 'Enable an agent first' : '先启用一个 Agent'}
        </h2>
        <p className="mt-1.5 text-xs leading-5 text-[var(--muted)]">
          {en
            ? 'Install and log in to Cursor / Codex / OpenCode in Setup, then come back here to dispatch.'
            : '到「扩展设置」安装并登录 Cursor / Codex / OpenCode，再回到这里下指令。'}
        </p>
        <Button
          size="sm"
          variant="primary"
          className="mt-4"
          onClick={() => setAgentHubTab('setup')}
        >
          <Blocks className="h-3.5 w-3.5" />
          {en ? 'Open setup' : '打开扩展设置'}
        </Button>
      </Card>
    )
  }

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {extensions.map((ext) => {
              const active = ext.alias === alias
              return (
                <button
                  key={ext.id}
                  type="button"
                  onClick={() => setAlias(ext.alias)}
                  className={cn(
                    'focus-ring inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs transition-colors',
                    active
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
                  )}
                >
                  <Bot className="h-3 w-3" />
                  <span className="code-font">@{ext.alias}</span>
                </button>
              )
            })}
          </div>
          <div className="flex items-center gap-2 text-[11px] text-[var(--faint)]">
            {selectedRepo ? (
              <span className="inline-flex max-w-[220px] items-center gap-1 truncate">
                <FolderGit2 className="h-3 w-3 shrink-0" />
                {selectedRepo.name}
              </span>
            ) : (
              <span>{en ? 'No repository selected' : '未选择仓库'}</span>
            )}
            {runningCount > 0 ? (
              <Badge variant="accent">
                <Spinner className="mr-1 h-2.5 w-2.5" />
                {runningCount}
              </Badge>
            ) : null}
          </div>
        </div>

        {selectedExt && composerOptions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {composerOptions.map((option) => {
              const values = flattenOptionValues(option.options)
              const isModel = option.id === 'model' || option.category === 'model'
              return (
                <div key={option.id} className="flex items-center gap-1.5">
                  <span className="shrink-0 text-[10px] text-[var(--faint)]">{option.name}</span>
                  <ConfigPicker
                    size="md"
                    value={taskConfig[option.id] ?? configOptionValue(selectedExt, option)}
                    values={values}
                    onChange={(next) =>
                      setTaskConfig((current) => ({
                        ...current,
                        [option.id]: next
                      }))
                    }
                    placeholder={option.name}
                    className={isModel ? 'w-[260px]' : 'w-[160px]'}
                    searchPlaceholder={t('agentModelSearch')}
                    emptyText={t('agentModelNoMatch')}
                  />
                </div>
              )
            })}
          </div>
        ) : selectedExt ? (
          <div className="flex items-center gap-2 text-[11px] text-[var(--muted)]">
            {loadingModels[selectedExt.id] ? (
              <>
                <Spinner className="h-3 w-3" />
                {t('extModelsLoading')}
              </>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[10px]"
                onClick={() => void loadExtensionModels(selectedExt.id)}
              >
                <RefreshCw className="h-3 w-3" />
                {t('extLoadModelsBtn')}
              </Button>
            )}
            {extensionModelsError[selectedExt.id] ? (
              <span className="line-clamp-1 text-[var(--warning)]">
                {extensionModelsError[selectedExt.id]}
              </span>
            ) : null}
          </div>
        ) : null}

        <Textarea
          ref={inputRef}
          rows={3}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
              event.preventDefault()
              void dispatch()
            }
          }}
          placeholder={
            en
              ? `Tell @${alias || 'agent'} what to do in this repository…`
              : `告诉 @${alias || 'agent'} 在当前仓库做什么…`
          }
          className="text-sm leading-6"
        />

        <AgentAttachmentPicker value={attachments} onChange={setAttachments} />

        <div className="flex flex-wrap items-center gap-2 text-[10px] text-[var(--faint)]">
          <span>{t('agentAutonomyLabel')}</span>
          <Select
            value={agentAutonomy}
            onChange={(event) => setAgentAutonomy(event.target.value as AgentAutonomy)}
            className="h-7 w-[108px] text-[10px]"
            title={autonomyHint}
          >
            <option value="collaborate">{t('agentAutonomyCollaborate')}</option>
            <option value="auto">{t('agentAutonomyAuto')}</option>
            <option value="unattended">{t('agentAutonomyUnattended')}</option>
          </Select>
          <span>{autonomyHint}</span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-[var(--faint)]">
            {selectedWorkFile?.path && attachFile ? (
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={attachFile}
                  onChange={(event) => setAttachFile(event.target.checked)}
                  className="accent-[var(--accent)]"
                />
                {t('agentAttachFileLabel')}: {selectedWorkFile.path}
              </label>
            ) : (
              <span>
                {en ? 'Enter to run · Shift+Enter for newline' : 'Enter 发送 · Shift+Enter 换行'}
              </span>
            )}
          </div>
          <Button
            size="sm"
            variant="primary"
            loading={sending}
            disabled={!selectedExt || !prompt.trim()}
            onClick={() => void dispatch()}
          >
            <Play className="h-3.5 w-3.5" />
            {en ? 'Run' : '执行'}
          </Button>
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          value={taskQuery}
          onChange={(event) => setTaskQuery(event.target.value)}
          placeholder={en ? 'Search tasks (prompt, summary, id, alias, repo, model)…' : '搜索任务（提示词、摘要、ID、别名、仓库、模型）…'}
          className="h-7 w-[260px] text-[11px]"
        />
        <Select
          value={historyRepo}
          onChange={(event) => setHistoryRepo(event.target.value)}
          className="h-7 max-w-[200px] text-[11px]"
          title={en ? 'Filter by repository' : '按仓库筛选'}
        >
          <option value="all">{en ? 'All repositories' : '全部仓库'}</option>
          {repoOptions.map((path) => (
            <option key={path} value={path}>{shortPath(path) || path}</option>
          ))}
        </Select>
        {(
          [
            { id: 'all', label: en ? 'All' : '全部' },
            { id: 'running', label: en ? 'Running' : '执行中' },
            { id: 'completed', label: en ? 'Completed' : '已完成' },
            { id: 'failed', label: en ? 'Failed' : '失败' }
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setFilter(item.id)}
            className={cn(
              'focus-ring rounded-md border px-2 py-1 text-[11px] transition-colors',
              filter === item.id
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
            )}
          >
            {item.label}
          </button>
        ))}
        <Button
          size="sm"
          variant={includeArchived ? 'secondary' : 'ghost'}
          onClick={() => setIncludeArchived((current) => !current)}
          title={en ? 'Toggle archived tasks visibility' : '切换是否显示已归档任务'}
        >
          {includeArchived ? (en ? 'Archived shown' : '显示已归档') : en ? 'Archived hidden' : '隐藏已归档'}
        </Button>
        <span className="text-[10px] tabular-nums text-[var(--faint)]">
          {visibleTasks.length}/{Math.max(historyTotal, visibleTasks.length)}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-7"
          loading={historyLoading || historyLoadingMore}
          onClick={() => {
            void refreshAgentTasks()
            void loadHistory(0, false)
          }}
        >
          <RefreshCw className="h-3 w-3" />
          {en ? 'Refresh' : '刷新'}
        </Button>
      </div>

      {visibleTasks.length === 0 ? (
        <Card className="p-6">
          <EmptyState
            icon={<Sparkles className="h-5 w-5" />}
            title={en ? 'No tasks match' : '还没有匹配的任务'}
            description={
              en
                ? 'Pick an agent above, describe the work, and run it. Results stay in the indexed board.'
                : '选好 Agent，写清要做什么，点执行；也可以在索引页签查看历史任务。'
            }
          />
        </Card>
      ) : (
        <Card className="divide-y divide-[var(--border)] p-0 px-4">
          {visibleTasks.map((task) => (
            <SchedulerTaskCard key={task.id} task={task} />
          ))}
        </Card>
      )}

      {historyHasMore ? (
        <div className="flex justify-center">
          <Button
            size="sm"
            variant="secondary"
            loading={historyLoadingMore}
            onClick={() => void loadHistory(historyTasks.length, true)}
          >
            {en
              ? `Load more (${historyTasks.length}/${historyTotal})`
              : `加载更多（${historyTasks.length}/${historyTotal}）`}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export function AgentHubPage() {
  const { t } = useI18n()
  const activeTab = useAppStore((state) => state.agentHubTab)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const extensionStatuses = useAppStore((state) => state.extensionStatuses)
  const detectExtensions = useAppStore((state) => state.detectExtensions)
  const contentRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0 })
  }, [activeTab])

  useEffect(() => {
    if (Object.keys(extensionStatuses).length === 0) void detectExtensions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const tabs = [
    { id: 'workbench' as const, label: t('navWorkbench'), icon: Sparkles },
    { id: 'setup' as const, label: t('navSetup'), icon: Blocks },
    { id: 'advanced' as const, label: t('navAdvanced'), icon: Route },
    { id: 'usage' as const, label: t('navUsage'), icon: Gauge },
    { id: 'index' as const, label: t('navIndex'), icon: Database }
  ]

  return (
    <div className="h-full min-h-0 p-2">
      <Card className="agent-surface flex h-full min-h-0 flex-col overflow-hidden p-0">
        <div className="shrink-0 px-5 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
                <Bot className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h1 className="text-sm font-semibold text-[var(--text-strong)]">
                  {t('agentHubTitle')}
                </h1>
                <p className="truncate text-[11px] text-[var(--muted)]">{t('agentHubDesc')}</p>
              </div>
            </div>
            {activeTab !== 'workbench' ? (
              <Button size="sm" variant="secondary" onClick={() => setAgentHubTab('workbench')}>
                <ListChecks className="h-3.5 w-3.5" />
                {t('navWorkbench')}
              </Button>
            ) : null}
          </div>

          <div className="-mb-px mt-2.5 flex flex-wrap items-center gap-1">
            {tabs.map((tab) => {
              const Icon = tab.icon
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setAgentHubTab(tab.id)}
                  className={cn(
                    'focus-ring -mb-px inline-flex items-center gap-1.5 border-b-2 px-2.5 pb-2 pt-1.5 text-[12px] font-medium transition-colors',
                    activeTab === tab.id
                      ? 'border-[var(--accent)] text-[var(--accent)]'
                      : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tab.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="h-px shrink-0 bg-[var(--border)]" />

        <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {activeTab === 'workbench' ? <Workbench /> : null}
          {activeTab === 'setup' ? <ExtensionsPage embedded /> : null}
          {activeTab === 'advanced' ? <SchedulerPage embedded advancedOnly /> : null}
          {activeTab === 'usage' ? <UsagePage embedded /> : null}
          {activeTab === 'index' ? <IndexPanel /> : null}
        </div>
      </Card>
    </div>
  )
}
