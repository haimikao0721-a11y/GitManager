import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FolderGit2,
  Play,
  Server,
  ShieldCheck,
  Square,
  X,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  AGENT_MODEL_STALE_MS,
  buildTaskConfig,
  configOptionValue,
  flattenOptionValues,
  formatModelLabel,
  selectableConfigOptions
} from '@/lib/agentConfig'
import { ConfigPicker } from '@/components/ConfigPicker'
import { AgentAttachmentPicker } from '@/components/AgentAttachmentPicker'
import { AgentTaskCheckpointBar } from '@/components/AgentTaskCheckpointBar'
import type { AgentAttachment, AgentAutonomy } from '@/types/api'
import { Badge, Button, Card, Dialog, Kbd, Select, Spinner, Textarea } from '@/components/ui'
import { cn, isImeComposing } from '@/lib/utils'

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function AgentDispatchPanel() {
  const { t, language } = useI18n()
  const en = language === 'en'
  const config = useAppStore((state) => state.config)
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const selectedWorkFile = useAppStore((state) => state.selectedWorkFile)
  const agentDispatchOpen = useAppStore((state) => state.agentDispatchOpen)
  const agentDispatchPrefill = useAppStore((state) => state.agentDispatchPrefill)
  const setAgentDispatchOpen = useAppStore((state) => state.setAgentDispatchOpen)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const agentDrawerOpen = useAppStore((state) => state.agentDrawerOpen)
  const setAgentDrawerOpen = useAppStore((state) => state.setAgentDrawerOpen)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const startAgentTask = useAppStore((state) => state.startAgentTask)
  const followUpAgentTask = useAppStore((state) => state.followUpAgentTask)
  const respondAgentPermission = useAppStore((state) => state.respondAgentPermission)
  const cancelAgentTask = useAppStore((state) => state.cancelAgentTask)
  const extensionModels = useAppStore((state) => state.extensionModels)
  const extensionModelsUpdatedAt = useAppStore((state) => state.extensionModelsUpdatedAt)
  const extensionModelsError = useAppStore((state) => state.extensionModelsError)
  const loadingModels = useAppStore((state) => state.loadingModels)
  const loadExtensionModels = useAppStore((state) => state.loadExtensionModels)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const agentAutonomy = useAppStore((state) => state.agentAutonomy)
  const setAgentAutonomy = useAppStore((state) => state.setAgentAutonomy)
  const autonomyHint =
    agentAutonomy === 'unattended'
      ? t('agentAutonomyUnattendedHint')
      : agentAutonomy === 'auto'
        ? t('agentAutonomyAutoHint')
        : t('agentAutonomyCollaborateHint')

  const [input, setInput] = useState('')
  const [attachFile, setAttachFile] = useState(true)
  const [attachments, setAttachments] = useState<AgentAttachment[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [dispatchConfig, setDispatchConfig] = useState<Record<string, string>>({})
  const [followUpTaskId, setFollowUpTaskId] = useState('')
  const [followUpText, setFollowUpText] = useState('')
  const [followUpAttachments, setFollowUpAttachments] = useState<AgentAttachment[]>([])
  const [followUpBusy, setFollowUpBusy] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const taskScrollRef = useRef<HTMLDivElement | null>(null)
  const taskVirtualizer = useVirtualizer({
    count: agentTasks.length,
    getScrollElement: () => taskScrollRef.current,
    estimateSize: () => 150,
    overscan: 4,
    getItemKey: (index) => agentTasks[index]?.id ?? index
  })

  const extensions = config?.agentExtensions ?? []
  const enabledExtensions = useMemo(() => extensions.filter((ext) => ext.enabled), [extensions])
  const selectedRepo = repos.find((r) => r.path === selectedRepoPath)

  useEffect(() => {
    if (!agentDispatchOpen) return
    if (agentDispatchPrefill) {
      setInput(agentDispatchPrefill)
    } else if (enabledExtensions.length > 0 && !input.trim().startsWith('@')) {
      setInput(`@${enabledExtensions[0].alias} `)
    }
    window.setTimeout(() => inputRef.current?.focus(), 20)
  }, [agentDispatchOpen, agentDispatchPrefill, enabledExtensions])

  const parsed = useMemo(() => {
    const trimmed = input.trimStart()
    const match = trimmed.match(/^@([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/)
    if (!match) {
      return { alias: '', prompt: '' }
    }
    return {
      alias: match[1].toLowerCase(),
      prompt: (match[2] ?? '').trim()
    }
  }, [input])

  const matchedExt = enabledExtensions.find((ext) => ext.alias.toLowerCase() === parsed.alias)
  const matchedConfigOptions = matchedExt ? extensionModels[matchedExt.id] : undefined
  const matchedOptions = selectableConfigOptions(matchedConfigOptions)

  useEffect(() => {
    if (!agentDispatchOpen || !matchedExt) return
    const models = extensionModels[matchedExt.id] ?? []
    const updatedAt = extensionModelsUpdatedAt[matchedExt.id] ?? 0
    const fresh = models.length > 0 && Date.now() - updatedAt < AGENT_MODEL_STALE_MS
    if (fresh || loadingModels[matchedExt.id] || extensionModelsError[matchedExt.id]) return
    void loadExtensionModels(matchedExt.id, true)
  }, [
    agentDispatchOpen,
    matchedExt,
    extensionModels,
    extensionModelsUpdatedAt,
    extensionModelsError,
    loadingModels,
    loadExtensionModels
  ])

  useEffect(() => {
    setDispatchConfig(buildTaskConfig(matchedExt, matchedConfigOptions))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchedExt?.id, matchedExt?.configValues, matchedConfigOptions])

  const handleDispatch = async () => {
    if (submitting || !matchedExt || !parsed.prompt) return
    setSubmitting(true)
    try {
      const task = await startAgentTask({
        aliasOrId: matchedExt.alias,
        prompt: parsed.prompt,
        repoPath: selectedRepoPath,
        filePath: attachFile && selectedWorkFile?.path ? selectedWorkFile.path : '',
        attachments,
        configValues: dispatchConfig,
        autonomy: agentAutonomy
      })
      if (task) {
        setInput('')
        setAttachments([])
        setAgentDrawerOpen(true)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleFollowUp = async (taskId: string) => {
    if (!followUpText.trim() || followUpBusy) return
    setFollowUpBusy(true)
    try {
      const task = await followUpAgentTask(taskId, followUpText, followUpAttachments)
      if (task) {
        setFollowUpTaskId('')
        setFollowUpText('')
        setFollowUpAttachments([])
      }
    } finally {
      setFollowUpBusy(false)
    }
  }

  return (
    <>
      <Dialog
        open={agentDispatchOpen}
        onOpenChange={(open) => setAgentDispatchOpen(open)}
        title={t('agentDispatchTitle')}
        description={t('agentDispatchDesc')}
        width="max-w-xl"
      >
        <div className="space-y-3">
          {enabledExtensions.length === 0 ? (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-4 text-center">
              <p className="text-xs text-[var(--muted)]">{t('agentNoEnabledExt')}</p>
              <Button
                size="sm"
                variant="primary"
                className="mt-3"
                onClick={() => {
                  setAgentDispatchOpen(false)
                  setAgentHubTab('setup')
                  setActivePage('agent')
                }}
              >
                {t('agentGoExtensionsBtn')}
              </Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {enabledExtensions.map((ext) => {
                  const active = ext.alias.toLowerCase() === parsed.alias
                  return (
                    <button
                      key={ext.id}
                      type="button"
                      onClick={() => {
                        const rest = parsed.prompt
                        setInput(`@${ext.alias} ${rest}`)
                        inputRef.current?.focus()
                      }}
                      className={cn(
                        'focus-ring inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors',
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
                {selectedRepo ? (
                  <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-[var(--faint)]">
                    <FolderGit2 className="h-3 w-3" />
                    {selectedRepo.name}
                  </span>
                ) : null}
              </div>

              {matchedExt ? (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2">
                    {matchedOptions.length > 0 ? (
                      matchedOptions.map((option) => {
                        const values = flattenOptionValues(option.options)
                        return (
                          <div key={option.id} className="flex min-w-0 items-center gap-1.5">
                            <span className="shrink-0 text-[10px] text-[var(--faint)]">
                              {option.name}
                            </span>
                            <ConfigPicker
                              size="sm"
                              value={
                                dispatchConfig[option.id] ?? configOptionValue(matchedExt, option)
                              }
                              values={values}
                              onChange={(next) =>
                                setDispatchConfig((current) => ({
                                  ...current,
                                  [option.id]: next
                                }))
                              }
                              className="w-[196px]"
                              searchPlaceholder={t('agentModelSearch')}
                              emptyText={t('agentModelNoMatch')}
                              portal={false}
                            />
                          </div>
                        )
                      })
                    ) : loadingModels[matchedExt.id] ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--muted)]">
                        <Spinner className="h-3 w-3" />
                        {t('extModelsLoading')}
                      </span>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                        <span className="code-font truncate text-[10px] text-[var(--faint)]">
                          {matchedExt.configValues?.model || t('extModelsNotLoaded')}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 shrink-0 gap-1 px-2 text-[10px]"
                          loading={Boolean(loadingModels[matchedExt.id])}
                          onClick={() => void loadExtensionModels(matchedExt.id)}
                        >
                          {t('extLoadModelsBtn')}
                        </Button>
                      </div>
                    )}
                  </div>
                  {extensionModelsError[matchedExt.id] && matchedOptions.length === 0 ? (
                    <div className="line-clamp-2 text-[10px] leading-4 text-[var(--warning)]">
                      {extensionModelsError[matchedExt.id]}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <Textarea
                ref={inputRef}
                rows={4}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    (e.ctrlKey || e.metaKey || !e.shiftKey) &&
                    !isImeComposing(e)
                  ) {
                    e.preventDefault()
                    void handleDispatch()
                  }
                }}
                placeholder={t('agentDispatchPlaceholder')}
                className="code-font text-xs"
              />

              <AgentAttachmentPicker
                value={attachments}
                onChange={setAttachments}
                disabled={submitting}
              />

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
                <div className="flex items-center gap-3 text-[11px] text-[var(--muted)]">
                  {selectedWorkFile?.path ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={attachFile}
                        onChange={(e) => setAttachFile(e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      <span>
                        {t('agentAttachFileLabel')}: {selectedWorkFile.path}
                      </span>
                    </label>
                  ) : (
                    <span>Enter 发送 · Shift+Enter 换行</span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <Kbd>Ctrl+J</Kbd>
                  <Button
                    variant="primary"
                    size="sm"
                    loading={submitting}
                    disabled={!matchedExt || !parsed.prompt}
                    onClick={() => void handleDispatch()}
                  >
                    <Play className="h-3.5 w-3.5" />
                    {t('agentDispatchSendBtn')}
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </Dialog>

      {agentDrawerOpen ? (
        <div
          style={{ boxShadow: 'var(--shadow-lg)' }}
          className="fixed bottom-4 right-4 z-[95] flex h-[min(560px,75vh)] w-[460px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--panel-solid)]"
        >
          <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 text-[var(--accent)]" />
              <span className="text-xs font-semibold text-[var(--text-strong)]">
                {t('agentTasksDrawerTitle')}
              </span>
              <Badge variant="outline">{agentTasks.length}</Badge>
            </div>
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setAgentDrawerOpen(false)
                  setAgentHubTab('workbench')
                  setActivePage('agent')
                }}
              >
                {t('navWorkbench')}
              </Button>
              <button
                type="button"
                aria-label={t('close')}
                onClick={() => setAgentDrawerOpen(false)}
                className="focus-ring rounded p-1 text-[var(--faint)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div ref={taskScrollRef} className="min-h-0 flex-1 overflow-y-auto p-3">
            {agentTasks.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--muted)]">
                {t('agentTasksEmpty')}
              </div>
            ) : (
              <div
                className="relative w-full"
                style={{ height: `${taskVirtualizer.getTotalSize()}px` }}
              >
                {taskVirtualizer.getVirtualItems().map((virtualItem) => {
                  const task = agentTasks[virtualItem.index]
                  if (!task) return null
                  const running =
                    task.status === 'queued' ||
                    task.status === 'starting' ||
                    task.status === 'running' ||
                    task.status === 'waiting_permission'
                  const canControl =
                    task.controlAvailable !== false &&
                    !(task.crossHost && task.ownerHostOnline === false)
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
                  return (
                    <div
                      key={task.id}
                      data-index={virtualItem.index}
                      ref={taskVirtualizer.measureElement}
                      className="absolute left-0 top-0 w-full pb-2.5"
                      style={{ transform: `translateY(${virtualItem.start}px)` }}
                    >
                      <Card className="space-y-2 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="code-font">
                                @{task.alias}
                              </Badge>
                              {task.status === 'completed' ? (
                                <Badge variant="success">
                                  <CheckCircle2 className="mr-1 h-3 w-3" />
                                  完成 · {formatDuration(task.durationMs)}
                                </Badge>
                              ) : task.status === 'failed' ? (
                                <Badge variant="danger">
                                  <XCircle className="mr-1 h-3 w-3" />
                                  失败
                                </Badge>
                              ) : task.status === 'cancelled' ? (
                                <Badge variant="muted">已取消</Badge>
                              ) : task.status === 'queued' ? (
                                <Badge variant="muted">排队中</Badge>
                              ) : task.status === 'waiting_permission' ? (
                                <Badge variant="warning">
                                  <AlertTriangle className="mr-1 h-3 w-3" />
                                  等待确认
                                </Badge>
                              ) : (
                                <Badge variant="accent">
                                  <Spinner className="mr-1 h-2.5 w-2.5" />
                                  执行中
                                </Badge>
                              )}
                              {task.autoApprove ? (
                                <Badge variant="success">
                                  <ShieldCheck className="mr-1 h-3 w-3" />
                                  {t('agentPermissionAutoTakeoverShort')}
                                </Badge>
                              ) : null}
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
                              {task.autoContinues ? (
                                <Badge variant="accent">
                                  {t('agentAutoContinueBadge', {
                                    count: String(task.autoContinues)
                                  })}
                                </Badge>
                              ) : null}
                              {task.configValues?.model ? (
                                <span
                                  className="code-font min-w-0 truncate text-[10px] text-[var(--faint)]"
                                  title={task.configValues.model}
                                >
                                  {formatModelLabel(task.configValues.model)}
                                </span>
                              ) : null}
                              {task.configValues?.mode ? (
                                <Badge variant="muted" className="code-font">
                                  {task.configValues.mode}
                                </Badge>
                              ) : null}
                            </div>
                            <div className="mt-1 line-clamp-2 text-xs font-medium text-[var(--text-strong)]">
                              {task.prompt || task.summary || '—'}
                            </div>
                            {task.crossHost && !canControl ? (
                              <div className="mt-0.5 text-[10px] text-[var(--warning)]">
                                {en
                                  ? 'Owner host is offline: read-only indexed snapshot, task controls are unavailable.'
                                  : '任务所属宿主离线：当前为只读索引快照，无法执行控制操作。'}
                              </div>
                            ) : null}
                            {task.payloadState === 'skeleton' ? (
                              <div className="mt-0.5 text-[10px] text-[var(--warning)]">
                                {en
                                  ? 'Heavy payload expired; skeleton summary retained.'
                                  : '重载荷已过期清理，仅保留骨架摘要。'}
                              </div>
                            ) : null}
                          </div>

                          {running ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canControl}
                              onClick={() => void cancelAgentTask(task.id)}
                            >
                              <Square className="h-3 w-3" />
                              {t('agentCancelBtn')}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                setActivePage('workspace')
                                setAgentDrawerOpen(false)
                              }}
                            >
                              {t('agentOpenDiffBtn')}
                            </Button>
                          )}
                        </div>

                        {task.steps && task.steps.length > 0 ? (
                          <div className="space-y-1 rounded border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-1.5 text-[11px]">
                            {task.steps.slice(-4).map((step, idx) => (
                              <div
                                key={step.toolCallId || idx}
                                className="flex items-center justify-between gap-2"
                              >
                                <span className="truncate text-[var(--text)]">{step.title}</span>
                                <span className="shrink-0 text-[10px] text-[var(--faint)]">
                                  {step.status}
                                </span>
                              </div>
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
                                  onClick={() =>
                                    void respondAgentPermission(task.id, 'selected', opt.optionId)
                                  }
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

                        {task.outputText ? (
                          <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 text-[11.5px] leading-5 text-[var(--text)]">
                            {task.outputText}
                            {task.outputTruncated ? (
                              <div className="mt-1 text-[10px] text-[var(--faint)]">
                                {en
                                  ? '… tail preview only; load full transcript from Index & Archive or Usage.'
                                  : '… 仅显示尾部预览，可在「索引与归档」或「用量」读取完整记录。'}
                              </div>
                            ) : null}
                          </div>
                        ) : task.summary ? (
                          <div className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 p-2 text-[11px] leading-5 text-[var(--muted)]">
                            {task.payloadState === 'skeleton'
                              ? en
                                ? 'Skeleton summary: '
                                : '骨架摘要：'
                              : en
                                ? 'Result summary: '
                                : '结果摘要：'}
                            {task.summary}
                          </div>
                        ) : null}

                        {task.thoughtText ? (
                          <details className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2 py-1 text-[11px] text-[var(--muted)]">
                            <summary className="cursor-pointer select-none text-[10px] font-medium uppercase tracking-wide text-[var(--faint)]">
                              {t('agentReasoningLabel')}
                            </summary>
                            <div className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words leading-5">
                              {task.thoughtText}
                            </div>
                          </details>
                        ) : null}

                        {task.gitCheckpoint ? (
                          <AgentTaskCheckpointBar task={task} compact />
                        ) : null}

                        {task.error ? (
                          <div className="whitespace-pre-wrap break-words rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] p-2 text-[11px] text-[var(--danger)]">
                            {task.error}
                          </div>
                        ) : null}

                        {!running ? (
                          <div className="space-y-2 border-t border-[var(--border)] pt-2">
                            {followUpTaskId === task.id ? (
                              <div className="space-y-1.5">
                                <Textarea
                                  rows={2}
                                  value={followUpText}
                                  onChange={(event) => setFollowUpText(event.target.value)}
                                  placeholder={t('agentFollowUpPlaceholder')}
                                  className="text-xs"
                                />
                                <AgentAttachmentPicker
                                  value={followUpAttachments}
                                  onChange={setFollowUpAttachments}
                                  disabled={followUpBusy}
                                  compact
                                />
                                <div className="flex items-center justify-end gap-1.5">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                      setFollowUpTaskId('')
                                      setFollowUpText('')
                                      setFollowUpAttachments([])
                                    }}
                                  >
                                    {t('cancel')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    loading={followUpBusy}
                                    disabled={!followUpText.trim()}
                                    onClick={() => void handleFollowUp(task.id)}
                                  >
                                    {t('agentFollowUpSendBtn')}
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[10px] leading-4 text-[var(--faint)]">
                                  {task.threadId
                                    ? t('agentFollowUpThreadHint')
                                    : t('agentFollowUpHint')}
                                </span>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setFollowUpTaskId(task.id)
                                    setFollowUpText('')
                                    setFollowUpAttachments([])
                                  }}
                                >
                                  {t('agentFollowUpBtn')}
                                </Button>
                              </div>
                            )}
                          </div>
                        ) : null}
                      </Card>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </>
  )
}
