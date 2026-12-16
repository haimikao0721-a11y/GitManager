import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronUp,
  Copy,
  Gauge,
  Loader2,
  LocateFixed,
  Paperclip,
  Sparkles,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { AgentTask } from '@/types/api'
import {
  TERMINAL_BLOCK_ACTION_EVENT,
  type TerminalBlockActionDetail,
  type TerminalCommandBlock
} from '@/lib/terminalBlocks'
import {
  computeTaskMetrics,
  formatAgentTag,
  formatPercent,
  formatTokens,
  isTaskRunning,
  resolveAgentModelInfo
} from '@/lib/terminalMetrics'
import { cn } from '@/lib/utils'

const EMPTY_BLOCKS: TerminalCommandBlock[] = []

const QUICK_COMMANDS = [
  '/help',
  '/docs',
  '/session',
  '/models',
  '/effort',
  '/compact',
  '/attach',
  '/detach',
  '/think',
  '/tools',
  '/pause',
  '/resume',
  '/rollback',
  '/exit'
] as const

function formatDurationShort(ms: number): string {
  if (!ms || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

export function TerminalStatusBar({
  activeTabId,
  workspacePath,
  onRunCommand
}: {
  activeTabId?: string
  workspacePath: string
  onRunCommand: (command: string) => void
}) {
  const { t } = useI18n()
  const meta = useAppStore((state) =>
    activeTabId ? state.terminalAgentMetaByTab?.[activeTabId] ?? null : null
  )
  const blocks = useAppStore((state) =>
    activeTabId ? state.terminalBlocksByTab?.[activeTabId] ?? EMPTY_BLOCKS : EMPTY_BLOCKS
  )
  const [blocksOpen, setBlocksOpen] = useState(false)
  const blocksPopoverRef = useRef<HTMLDivElement>(null)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const agentCoordinator = useAppStore((state) => state.agentCoordinator)
  const agentFusionHistory = useAppStore((state) => state.agentFusionHistory)
  const config = useAppStore((state) => state.config)
  const extensionModels = useAppStore((state) => state.extensionModels)
  const extensionProbes = useAppStore((state) => state.extensionProbes)
  const extensionStatuses = useAppStore((state) => state.extensionStatuses)

  const fusionRun = useMemo(() => {
    if (meta?.mode !== 'fusion') return null
    if (meta.fusionRunId) {
      if (agentCoordinator?.id === meta.fusionRunId) return agentCoordinator
      return agentFusionHistory.find((run) => run.id === meta.fusionRunId) ?? null
    }
    return null
  }, [agentCoordinator, agentFusionHistory, meta])

  const task: AgentTask | undefined = useMemo(() => {
    if (meta?.taskId) {
      const found = agentTasks.find((item) => item.id === meta.taskId)
      if (found) return found
    }
    if (fusionRun) {
      const ids: string[] = []
      if (fusionRun.currentTaskId) ids.push(fusionRun.currentTaskId)
      for (const round of fusionRun.rounds ?? []) {
        if (round.brainTaskId) ids.push(round.brainTaskId)
        for (const entry of round.tasks ?? []) {
          if (entry.taskId) ids.push(entry.taskId)
        }
      }
      let latest: AgentTask | undefined
      let latestAt = 0
      for (const id of ids) {
        const candidate = agentTasks.find((item) => item.id === id)
        if (!candidate) continue
        const at = Date.parse(candidate.updatedAt) || 0
        if (!latest || at > latestAt) {
          latest = candidate
          latestAt = at
        }
      }
      if (latest) return latest
    }
    if (meta?.mode === 'prompt' && meta.alias && meta.alias !== 'fusion') {
      let latest: AgentTask | undefined
      let latestAt = 0
      for (const candidate of agentTasks) {
        if (candidate.alias.toLowerCase() !== meta.alias.toLowerCase()) continue
        if (workspacePath && candidate.repoPath && candidate.repoPath !== workspacePath) continue
        const at = Date.parse(candidate.updatedAt) || 0
        if (!latest || at > latestAt) {
          latest = candidate
          latestAt = at
        }
      }
      if (latest) return latest
    }
    if (!meta && workspacePath) {
      let latest: AgentTask | undefined
      let latestAt = 0
      for (const candidate of agentTasks) {
        if (candidate.repoPath !== workspacePath) continue
        const at = Date.parse(candidate.updatedAt) || 0
        if (!latest || at > latestAt) {
          latest = candidate
          latestAt = at
        }
      }
      return latest
    }
    return undefined
  }, [agentTasks, fusionRun, meta, workspacePath])

  const alias =
    meta?.mode === 'fusion'
      ? fusionRun?.brainAlias || 'fusion'
      : meta?.alias || task?.alias || ''

  const ext = useMemo(() => {
    if (!alias || alias === 'fusion') return undefined
    return (config?.agentExtensions ?? []).find(
      (item) => item.alias.toLowerCase() === alias.toLowerCase()
    )
  }, [alias, config?.agentExtensions])

  const extensionId = ext?.id || task?.extensionId || ''
  const modelInfo = useMemo(() => {
    if (meta?.mode === 'fusion' && fusionRun) {
      const brainExt = (config?.agentExtensions ?? []).find(
        (item) => item.alias.toLowerCase() === fusionRun.brainAlias.toLowerCase()
      )
      const options = brainExt ? extensionModels[brainExt.id] : undefined
      const info = resolveAgentModelInfo(brainExt, options, undefined)
      const brainModel = fusionRun.fusion?.brainModel
      if (brainModel) {
        const override = resolveAgentModelInfo(brainExt, options, {
          ...(brainExt?.configValues ?? {}),
          model: brainModel
        })
        return {
          modelLabel: override.modelLabel || info.modelLabel,
          effortLabel: task
            ? resolveAgentModelInfo(brainExt, options, task.configValues).effortLabel
            : info.effortLabel
        }
      }
      return {
        modelLabel: task
          ? resolveAgentModelInfo(brainExt, options, task.configValues).modelLabel
          : info.modelLabel,
        effortLabel: task
          ? resolveAgentModelInfo(brainExt, options, task.configValues).effortLabel
          : info.effortLabel
      }
    }
    const options = extensionId ? extensionModels[extensionId] : undefined
    const values = task?.configValues ?? ext?.configValues
    const info = resolveAgentModelInfo(ext, options, values)
    return { modelLabel: info.modelLabel, effortLabel: info.effortLabel }
  }, [
    config?.agentExtensions,
    ext,
    extensionId,
    extensionModels,
    fusionRun,
    meta?.mode,
    task
  ])

  const running = Boolean(task && isTaskRunning(task))
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [running])

  useEffect(() => {
    setBlocksOpen(false)
  }, [activeTabId])

  useEffect(() => {
    if (!blocksOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        blocksPopoverRef.current &&
        event.target instanceof Node &&
        !blocksPopoverRef.current.contains(event.target)
      ) {
        setBlocksOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBlocksOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [blocksOpen])

  const latestBlock = blocks.length > 0 ? blocks[blocks.length - 1] : null
  const recentBlocks = useMemo(() => blocks.slice().reverse(), [blocks])

  const dispatchBlockAction = (
    blockId: string,
    action: TerminalBlockActionDetail['action']
  ) => {
    if (!activeTabId) return
    window.dispatchEvent(
      new CustomEvent<TerminalBlockActionDetail>(TERMINAL_BLOCK_ACTION_EVENT, {
        detail: { tabId: activeTabId, blockId, action }
      })
    )
    if (action === 'scroll' || action === 'ask-agent') {
      setBlocksOpen(false)
    }
  }

  const metrics = computeTaskMetrics(task, modelInfo.modelLabel, Date.now())

  const statusLabel = (() => {
    if (meta?.mode === 'fusion') {
      const level = fusionRun?.fusion?.level || meta.fusionLevel || 'standard'
      return `${t('terminalStatusFusion')} · ${level}`
    }
    if (meta?.mode === 'running') return t('terminalStatusRunning')
    if (meta?.mode === 'prompt') return t('terminalStatusPrompt')
    return t('terminalStatusShell')
  })()

  const probe = extensionId ? extensionProbes[extensionId] : undefined
  const statusInfo = extensionId ? extensionStatuses[extensionId] : undefined
  const installed = Boolean(statusInfo?.installed)
  const loginRequired = Boolean(probe?.authError)
  const loggedIn =
    installed &&
    !loginRequired &&
    Boolean(probe?.authenticated === true || (probe?.ok && probe.authenticated !== false))
  const loginUnknown = installed && !probe && !loginRequired

  const tag = alias
    ? alias === 'fusion'
      ? `${t('terminalStatusFusion')}${metrics ? ` · ${formatAgentTag(fusionRun?.brainAlias || 'fusion', modelInfo.modelLabel, modelInfo.effortLabel)}` : ''}`
      : formatAgentTag(alias, modelInfo.modelLabel, modelInfo.effortLabel)
    : t('terminalStatusShell')

  const contextTitle = [
    metrics?.contextEstimated ? t('terminalMetricContextEstimated') : '',
    metrics?.windowSource === 'model'
      ? t('terminalMetricWindowFromModel')
      : metrics?.windowSource === 'fallback'
        ? t('terminalMetricWindowFallback')
        : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="shrink-0 border-t border-[var(--border)] bg-[var(--bg-elevated)] text-[10px] text-[var(--muted)]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              running
                ? 'animate-pulse bg-[var(--accent)]'
                : meta
                  ? 'bg-[var(--success)]'
                  : 'bg-[var(--faint)]'
            )}
          />
          <span className="max-w-[260px] truncate font-medium text-[var(--text)]" title={tag}>
            {tag}
          </span>
          {meta?.mode === 'running' ? (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent)]" />
          ) : null}
          <span className="shrink-0 rounded bg-[var(--panel-soft)] px-1.5 py-0.5 text-[9px] tabular-nums">
            {statusLabel}
          </span>
        </div>

        {ext ? (
          loginRequired ? (
            <span className="shrink-0 rounded bg-[var(--warning-soft)] px-1.5 py-0.5 text-[9px] text-[var(--warning)]">
              {t('terminalStatusLoginRequired')}
            </span>
          ) : loggedIn ? (
            <span className="shrink-0 rounded bg-[var(--success-soft)] px-1.5 py-0.5 text-[9px] text-[var(--success)]">
              {t('terminalStatusLoggedIn')}
            </span>
          ) : loginUnknown ? (
            <span className="shrink-0 rounded bg-[var(--panel-soft)] px-1.5 py-0.5 text-[9px]">
              {t('extLoginUnknownBadge')}
            </span>
          ) : null
        ) : null}

        {metrics ? (
          <>
            <span
              className="inline-flex shrink-0 items-center gap-1 tabular-nums"
              title={
                metrics
                  ? `${formatTokens(metrics.outputTokens)} ≈ tokens / ${formatDurationShort(metrics.generationMs)}`
                  : undefined
              }
            >
              <Gauge className="h-3 w-3" />
              {t('terminalMetricAvgSpeed')}{' '}
              <span className="font-medium text-[var(--text)]">
                {metrics.speedTokensPerSec > 0
                  ? `${metrics.speedTokensPerSec.toFixed(metrics.speedTokensPerSec < 10 ? 1 : 0)} tok/s`
                  : '—'}
              </span>
            </span>

            <span
              className="inline-flex min-w-0 shrink-0 items-center gap-1.5 tabular-nums"
              title={contextTitle || undefined}
            >
              <span>{t('terminalMetricContext')}</span>
              <span className="font-medium text-[var(--text)]">
                {metrics.contextEstimated ? '~' : ''}
                {formatTokens(metrics.contextUsed)} /{' '}
                {metrics.windowSource !== 'reported' ? '~' : ''}
                {formatTokens(metrics.contextWindow)}
              </span>
              <span
                className={cn(
                  'font-medium',
                  metrics.contextRatio >= 0.8
                    ? 'text-[var(--danger)]'
                    : metrics.contextRatio >= 0.6
                      ? 'text-[var(--warning)]'
                      : 'text-[var(--muted)]'
                )}
              >
                ({formatPercent(metrics.contextRatio)})
              </span>
              <span className="h-1.5 w-12 overflow-hidden rounded-full bg-[var(--panel-soft)]">
                <span
                  className={cn(
                    'block h-full rounded-full transition-[width] duration-300',
                    metrics.contextRatio >= 0.8
                      ? 'bg-[var(--danger)]'
                      : metrics.contextRatio >= 0.6
                        ? 'bg-[var(--warning)]'
                        : 'bg-[var(--accent)]'
                  )}
                  style={{ width: `${Math.max(2, metrics.contextRatio * 100)}%` }}
                />
              </span>
            </span>
          </>
        ) : (
          <span className="shrink-0 text-[var(--faint)]">{t('terminalMetricNoData')}</span>
        )}

        {modelInfo.modelLabel || modelInfo.effortLabel ? (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {modelInfo.modelLabel ? (
              <span className="rounded bg-[var(--panel-soft)] px-1.5 py-0.5">
                {t('terminalMetricModel')}: {modelInfo.modelLabel}
              </span>
            ) : null}
            {modelInfo.effortLabel ? (
              <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent)]">
                {t('terminalMetricEffort')}: {modelInfo.effortLabel}
              </span>
            ) : null}
          </span>
        ) : null}

        {latestBlock ? (
          <div ref={blocksPopoverRef} className="relative ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setBlocksOpen((open) => !open)}
              className={cn(
                'focus-ring inline-flex max-w-[260px] items-center gap-1.5 rounded border px-1.5 py-0.5 text-[10px] transition-colors',
                latestBlock.status === 'error'
                  ? 'border-[var(--danger)]/40 bg-[var(--danger-soft)] text-[var(--danger)] hover:border-[var(--danger)]'
                  : latestBlock.status === 'running'
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--text)] hover:border-[var(--border-strong)]'
              )}
              title={t('terminalBlocksToggleTooltip')}
            >
              {latestBlock.status === 'running' ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              ) : latestBlock.status === 'error' ? (
                <XCircle className="h-3 w-3 shrink-0" />
              ) : (
                <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--success)]" />
              )}
              <span className="code-font truncate">
                {latestBlock.command || t('terminalBlocksUnnamedCommand')}
              </span>
              {latestBlock.exitCode !== null && latestBlock.exitCode !== 0 ? (
                <span className="shrink-0 rounded bg-[var(--danger)]/20 px-1 text-[9px] font-semibold tabular-nums">
                  {t('terminalBlocksExitCode', { code: latestBlock.exitCode })}
                </span>
              ) : null}
              {latestBlock.durationMs !== null ? (
                <span className="shrink-0 text-[9px] tabular-nums opacity-75">
                  {formatDurationShort(latestBlock.durationMs)}
                </span>
              ) : null}
              <span className="shrink-0 rounded bg-black/15 px-1 text-[9px] tabular-nums">
                {blocks.length}
              </span>
              <ChevronUp
                className={cn(
                  'h-2.5 w-2.5 shrink-0 transition-transform',
                  blocksOpen && 'rotate-180'
                )}
              />
            </button>

            {latestBlock.exitCode !== null && latestBlock.exitCode !== 0 ? (
              <button
                type="button"
                onClick={() => dispatchBlockAction(latestBlock.id, 'ask-agent')}
                className="focus-ring inline-flex shrink-0 items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-[var(--accent-fg)]"
                title={t('terminalBlocksAskAgentTooltip')}
              >
                <Sparkles className="h-3 w-3 shrink-0" />
                {t('terminalBlocksAskAgent')}
              </button>
            ) : null}

            {blocksOpen ? (
              <div className="absolute bottom-full right-0 z-50 mb-1.5 w-[440px] max-w-[90vw] overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[var(--shadow-lg)]">
                <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-2">
                  <span className="text-[11px] font-semibold text-[var(--text-strong)]">
                    {t('terminalBlocksTitle')} ({blocks.length})
                  </span>
                  <span className="text-[10px] text-[var(--faint)]">OSC 133 / 633</span>
                </div>
                <div className="max-h-[260px] divide-y divide-[var(--border)]/60 overflow-y-auto">
                  {recentBlocks.map((block) => {
                    const failed = block.exitCode !== null && block.exitCode !== 0
                    return (
                      <div
                        key={block.id}
                        className="flex items-center gap-2 px-3 py-2 transition-colors hover:bg-[var(--panel-soft)]"
                      >
                        {block.status === 'running' ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                        ) : failed ? (
                          <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div
                            className="code-font truncate text-[11px] font-medium text-[var(--text)]"
                            title={block.command || t('terminalBlocksUnnamedCommand')}
                          >
                            {block.command || t('terminalBlocksUnnamedCommand')}
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 text-[10px] text-[var(--faint)] tabular-nums">
                            <span>
                              {block.status === 'running'
                                ? t('terminalBlocksRunning')
                                : t('terminalBlocksExitCode', { code: block.exitCode ?? 0 })}
                            </span>
                            {block.durationMs !== null ? (
                              <>
                                <span>·</span>
                                <span>{formatDurationShort(block.durationMs)}</span>
                              </>
                            ) : null}
                            <span>·</span>
                            <span>L{block.promptLine + 1}</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => dispatchBlockAction(block.id, 'scroll')}
                            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded border border-transparent text-[var(--muted)] hover:border-[var(--border)] hover:bg-[var(--bg)] hover:text-[var(--text)]"
                            title={t('terminalBlocksJump')}
                            aria-label={t('terminalBlocksJump')}
                          >
                            <LocateFixed className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => dispatchBlockAction(block.id, 'copy')}
                            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded border border-transparent text-[var(--muted)] hover:border-[var(--border)] hover:bg-[var(--bg)] hover:text-[var(--text)]"
                            title={t('terminalBlocksCopy')}
                            aria-label={t('terminalBlocksCopy')}
                          >
                            <Copy className="h-3 w-3" />
                          </button>
                          {failed ? (
                            <button
                              type="button"
                              onClick={() => dispatchBlockAction(block.id, 'ask-agent')}
                              className="focus-ring inline-flex h-6 items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 text-[10px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-[var(--accent-fg)]"
                              title={t('terminalBlocksAskAgentTooltip')}
                            >
                              <Sparkles className="h-3 w-3 shrink-0" />
                              {t('terminalBlocksAskAgent')}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto border-t border-[var(--border)]/60 px-3 py-1">
        <span className="inline-flex shrink-0 items-center gap-1 text-[9px] uppercase tracking-wide text-[var(--faint)]">
          <Paperclip className="h-2.5 w-2.5" />
          {t('terminalQuickCommandsLabel')}
        </span>
        {QUICK_COMMANDS.map((command) => (
          <button
            key={command}
            type="button"
            onClick={() => onRunCommand(command)}
            disabled={!activeTabId}
            className="focus-ring code-font shrink-0 rounded border border-transparent bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] text-[var(--muted)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-40"
            title={command}
          >
            {command}
          </button>
        ))}
      </div>
    </div>
  )
}
