import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  ChevronDown,
  ExternalLink,
  GitCommitHorizontal,
  Minimize2,
  Play,
  Settings2,
  Sparkles
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  AGENT_MODEL_STALE_MS,
  buildTaskConfig,
  flattenOptionValues,
  selectableConfigOptions
} from '@/lib/agentConfig'
import { ConfigPicker } from '@/components/ConfigPicker'
import { AgentAttachmentPicker } from '@/components/AgentAttachmentPicker'
import { AgentTaskCheckpointBar } from '@/components/AgentTaskCheckpointBar'
import type { AgentAttachment } from '@/types/api'
import { Badge, Button, Kbd, Spinner, Switch, Textarea } from '@/components/ui'
import { cn, isImeComposing } from '@/lib/utils'

function shortHash(hash: string): string {
  return hash.length > 10 ? hash.slice(0, 7) : hash
}

export function WorkspaceAgentFloat() {
  const { t } = useI18n()
  const config = useAppStore((state) => state.config)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const history = useAppStore((state) => state.history)
  const selectedCommitHash = useAppStore((state) => state.selectedCommitHash)
  const selectedWorkFile = useAppStore((state) => state.selectedWorkFile)
  const open = useAppStore((state) => state.workspaceAgentFloatOpen)
  const setOpen = useAppStore((state) => state.setWorkspaceAgentFloatOpen)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const setAgentDrawerOpen = useAppStore((state) => state.setAgentDrawerOpen)
  const startAgentTask = useAppStore((state) => state.startAgentTask)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const extensionModels = useAppStore((state) => state.extensionModels)
  const extensionModelsUpdatedAt = useAppStore((state) => state.extensionModelsUpdatedAt)
  const extensionModelsError = useAppStore((state) => state.extensionModelsError)
  const loadingModels = useAppStore((state) => state.loadingModels)
  const loadExtensionModels = useAppStore((state) => state.loadExtensionModels)

  const [alias, setAlias] = useState('')
  const [prompt, setPrompt] = useState('')
  const [attachCommit, setAttachCommit] = useState(true)
  const [attachFile, setAttachFile] = useState(true)
  const [attachments, setAttachments] = useState<AgentAttachment[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [taskConfig, setTaskConfig] = useState<Record<string, string>>({})
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const enabledExtensions = useMemo(
    () => (config?.agentExtensions ?? []).filter((ext) => ext.enabled),
    [config?.agentExtensions]
  )

  const selectedRow = useMemo(
    () => (history?.rows ?? []).find((row) => row.hash === selectedCommitHash) ?? null,
    [history?.rows, selectedCommitHash]
  )

  const selectedExt =
    enabledExtensions.find((ext) => ext.alias.toLowerCase() === alias.toLowerCase()) ||
    enabledExtensions[0] ||
    null

  const composerOptions = selectableConfigOptions(
    selectedExt ? extensionModels[selectedExt.id] : undefined
  )

  useEffect(() => {
    if (!selectedExt) {
      setAlias('')
      return
    }
    if (
      !alias ||
      !enabledExtensions.some((ext) => ext.alias.toLowerCase() === alias.toLowerCase())
    ) {
      setAlias(selectedExt.alias)
    }
  }, [alias, enabledExtensions, selectedExt])

  useEffect(() => {
    if (!open || !selectedExt) return
    const models = extensionModels[selectedExt.id] ?? []
    const updatedAt = extensionModelsUpdatedAt[selectedExt.id] ?? 0
    const fresh = models.length > 0 && Date.now() - updatedAt < AGENT_MODEL_STALE_MS
    if (fresh || loadingModels[selectedExt.id] || extensionModelsError[selectedExt.id]) return
    void loadExtensionModels(selectedExt.id, true)
  }, [
    open,
    selectedExt,
    extensionModels,
    extensionModelsUpdatedAt,
    extensionModelsError,
    loadingModels,
    loadExtensionModels
  ])

  useEffect(() => {
    setTaskConfig(buildTaskConfig(selectedExt ?? undefined, composerOptions))
  }, [selectedExt?.id, selectedExt?.configValues, composerOptions])

  useEffect(() => {
    if (!open) return
    window.setTimeout(() => inputRef.current?.focus(), 30)
  }, [open])

  useEffect(() => {
    const focus = () => {
      setOpen(true)
      window.setTimeout(() => inputRef.current?.focus(), 30)
    }
    window.addEventListener('gitmanager:focus-workspace-agent', focus)
    return () => window.removeEventListener('gitmanager:focus-workspace-agent', focus)
  }, [setOpen])

  const runningCount = agentTasks.filter(
    (task) =>
      task.status === 'queued' ||
      task.status === 'starting' ||
      task.status === 'running' ||
      task.status === 'waiting_permission'
  ).length

  const latestChangedTask = useMemo(
    () =>
      agentTasks.find(
        (task) =>
          task.repoPath === selectedRepoPath &&
          Boolean(task.gitCheckpoint?.completedAt) &&
          (task.gitCheckpoint?.changedFiles.length ?? 0) > 0
      ) ?? null,
    [agentTasks, selectedRepoPath]
  )

  const buildPrompt = () => {
    const body = prompt.trim()
    if (!body) return ''
    const parts = [body]
    if (attachCommit && selectedRow) {
      parts.push(
        [
          '[Selected commit]',
          `hash: ${selectedRow.hash}`,
          `author: ${selectedRow.author}`,
          `date: ${selectedRow.date}`,
          `subject: ${selectedRow.subject}`
        ].join('\n')
      )
    }
    return parts.join('\n\n')
  }

  const handleSend = async () => {
    if (submitting || !selectedExt) return
    const fullPrompt = buildPrompt()
    if (!fullPrompt) return
    setSubmitting(true)
    try {
      const task = await startAgentTask({
        aliasOrId: selectedExt.alias,
        prompt: fullPrompt,
        repoPath: selectedRepoPath,
        filePath: attachFile && selectedWorkFile?.path ? selectedWorkFile.path : '',
        attachments,
        configValues: taskConfig
      })
      if (task) {
        setPrompt('')
        setAttachments([])
        setAgentDrawerOpen(true)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const goSetup = () => {
    setActivePage('agent')
    setAgentHubTab('setup')
  }

  const goWorkbench = () => {
    setActivePage('agent')
    setAgentHubTab('workbench')
  }

  if (!open) {
    return (
      <button
        type="button"
        className={cn(
          'fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full border border-[var(--border)]',
          'bg-[var(--panel)] px-3.5 py-2.5 text-sm font-medium text-[var(--text-strong)] shadow-lg',
          'transition hover:border-[var(--accent)] hover:text-[var(--accent)]'
        )}
        onClick={() => setOpen(true)}
        title={t('workspaceAgentFloatOpenHint')}
      >
        <Bot className="h-4 w-4 text-[var(--accent)]" />
        {t('workspaceAgentFloatFab')}
        {runningCount > 0 ? (
          <Badge variant="accent" className="ml-0.5">
            {runningCount}
          </Badge>
        ) : (
          <Kbd className="ml-1 hidden sm:inline-flex">Ctrl+J</Kbd>
        )}
      </button>
    )
  }

  return (
    <div
      className={cn(
        'fixed bottom-4 right-4 z-40 flex w-[min(420px,calc(100vw-1.5rem))] flex-col',
        'overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] shadow-2xl'
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">{t('workspaceAgentFloatTitle')}</span>
          </div>
          <p className="truncate text-[10px] text-[var(--faint)]">{t('workspaceAgentFloatDesc')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {runningCount > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-1.5 text-[10px]"
              onClick={() => setAgentDrawerOpen(true)}
            >
              {t('workspaceAgentFloatRunning', { count: String(runningCount) })}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            className="h-7 w-7 px-0"
            title={t('navWorkbench')}
            onClick={goWorkbench}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </Button>
          <Button size="sm" variant="ghost" className="h-7 w-7 px-0" onClick={() => setOpen(false)}>
            <Minimize2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="space-y-2.5 p-3">
        {enabledExtensions.length === 0 ? (
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-4 text-center">
            <p className="text-xs text-[var(--muted)]">{t('agentNoEnabledExt')}</p>
            <Button size="sm" variant="primary" className="mt-2.5" onClick={goSetup}>
              <Settings2 className="h-3.5 w-3.5" />
              {t('agentGoExtensionsBtn')}
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5">
              {enabledExtensions.map((ext) => {
                const active = selectedExt?.id === ext.id
                return (
                  <button
                    key={ext.id}
                    type="button"
                    onClick={() => setAlias(ext.alias)}
                    className={cn(
                      'rounded-md border px-2 py-1 text-[11px] transition',
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border)] text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--text)]'
                    )}
                  >
                    @{ext.alias}
                  </button>
                )
              })}
            </div>

            {composerOptions.length > 0 ? (
              <div className="space-y-1.5">
                {composerOptions.map((option) => (
                  <div key={option.id} className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-[10px] text-[var(--faint)]">{option.name}</span>
                    <ConfigPicker
                      size="sm"
                      value={taskConfig[option.id] ?? ''}
                      values={flattenOptionValues(option.options)}
                      onChange={(next) => setTaskConfig((prev) => ({ ...prev, [option.id]: next }))}
                      className="w-[220px] shrink-0"
                      searchPlaceholder={t('agentModelSearch')}
                      emptyText={t('agentModelNoMatch')}
                    />
                  </div>
                ))}
              </div>
            ) : null}

            <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2">
              <label className="flex items-start gap-2">
                <div className="mt-0.5">
                  <Switch
                    checked={attachCommit && Boolean(selectedRow)}
                    disabled={!selectedRow}
                    onCheckedChange={setAttachCommit}
                  />
                </div>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1 text-[11px] font-medium text-[var(--text)]">
                    <GitCommitHorizontal className="h-3 w-3 text-[var(--accent)]" />
                    {t('workspaceAgentAttachCommit')}
                  </span>
                  {selectedRow ? (
                    <span className="mt-0.5 block truncate text-[10px] text-[var(--muted)]">
                      <span className="code-font">{shortHash(selectedRow.hash)}</span>
                      <span className="mx-1 text-[var(--faint)]">·</span>
                      {selectedRow.subject}
                    </span>
                  ) : (
                    <span className="mt-0.5 block text-[10px] text-[var(--faint)]">
                      {t('workspaceAgentNoCommit')}
                    </span>
                  )}
                </span>
              </label>
              {selectedWorkFile?.path ? (
                <label className="mt-2 flex items-center gap-2 border-t border-[var(--border)] pt-2">
                  <Switch checked={attachFile} onCheckedChange={setAttachFile} />
                  <span className="min-w-0 flex-1 truncate text-[10px] text-[var(--muted)]">
                    {t('agentAttachFileLabel')}:{' '}
                    <span className="code-font text-[var(--text)]">{selectedWorkFile.path}</span>
                  </span>
                </label>
              ) : null}
            </div>

            <Textarea
              ref={inputRef}
              rows={4}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t('workspaceAgentFloatPlaceholder')}
              className="min-h-[88px] resize-none text-xs"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
                  event.preventDefault()
                  void handleSend()
                }
              }}
            />

            <AgentAttachmentPicker
              value={attachments}
              onChange={setAttachments}
              disabled={submitting}
            />

            {latestChangedTask ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px] text-[var(--faint)]">
                  <span>{t('agentCheckpointRecentTitle')}</span>
                  <span className="code-font">@{latestChangedTask.alias}</span>
                </div>
                <AgentTaskCheckpointBar task={latestChangedTask} compact />
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-[10px] text-[var(--faint)] hover:text-[var(--muted)]"
                onClick={goWorkbench}
              >
                <ChevronDown className="h-3 w-3 rotate-[-90deg]" />
                {t('workspaceAgentOpenBoard')}
              </button>
              <Button
                size="sm"
                variant="primary"
                disabled={!selectedExt || !prompt.trim() || submitting}
                loading={submitting}
                onClick={() => void handleSend()}
              >
                {submitting ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                {t('workspaceAgentSendBtn')}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
