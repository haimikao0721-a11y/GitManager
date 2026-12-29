import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  CheckCircle2,
  ChevronUp,
  Copy,
  Folder,
  Gauge,
  GitBranch,
  Loader2,
  LocateFixed,
  Package,
  Paperclip,
  Sparkles,
  Terminal as TerminalIcon,
  Trash2,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { AgentTask, TerminalTab } from '@/types/api'
import { fusionRunTasks } from '@/lib/fusionWorkers'
import { colorWithAlpha } from '@/lib/terminalAppearance'
import {
  TERMINAL_BLOCK_ACTION_EVENT,
  type TerminalBlockActionDetail,
  type TerminalCommandBlock
} from '@/lib/terminalBlocks'
import {
  loadEvidencePacks,
  removeEvidencePack,
  TERMINAL_EVIDENCE_ACTION_EVENT,
  TERMINAL_EVIDENCE_EVENT,
  type TerminalEvidenceActionDetail,
  type TerminalEvidencePack
} from '@/lib/terminalEvidence'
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
  '/brain',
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
  '/macro',
  '/evidence',
  '/review',
  '/redteam',
  '/race',
  '/exit'
] as const

function formatPackTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '--:--'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatDurationShort(ms: number): string {
  if (!ms || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

function isDarkHexColor(hex: string | undefined): boolean {
  if (!hex) return true
  const raw = hex.trim().replace(/^#/, '')
  const normalized =
    raw.length === 3
      ? raw
          .split('')
          .map((c) => c + c)
          .join('')
      : raw.slice(0, 6)
  if (normalized.length !== 6) return true
  const r = Number.parseInt(normalized.slice(0, 2), 16)
  const g = Number.parseInt(normalized.slice(2, 4), 16)
  const b = Number.parseInt(normalized.slice(4, 6), 16)
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return true
  // Perceived luminance (ITU-R BT.709)
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luminance < 0.55
}

function folderBaseName(pathValue: string): string {
  const cleaned = pathValue.replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

export function TerminalStatusBar({
  activeTabId,
  activeTab,
  workspacePath,
  repoBranch,
  terminalBackground,
  terminalForeground,
  terminalOpacity = 88,
  onRunCommand
}: {
  activeTabId?: string
  activeTab?: TerminalTab
  workspacePath: string
  repoBranch?: string
  terminalBackground?: string
  terminalForeground?: string
  terminalOpacity?: number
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
  const [commandsOpen, setCommandsOpen] = useState(false)
  const [evidenceOpen, setEvidenceOpen] = useState(false)
  const [workersOpen, setWorkersOpen] = useState(false)
  const [evidencePacks, setEvidencePacks] = useState<TerminalEvidencePack[]>(() =>
    loadEvidencePacks()
  )
  const blocksPopoverRef = useRef<HTMLDivElement>(null)
  const commandsPopoverRef = useRef<HTMLDivElement>(null)
  const evidencePopoverRef = useRef<HTMLDivElement>(null)
  const workersPopoverRef = useRef<HTMLDivElement>(null)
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

  const fusionWorkerEntries = useMemo(() => {
    if (!fusionRun) return []
    const grouped = fusionRunTasks(fusionRun, agentTasks)
    return [
      ...grouped.brain.map((task) => ({ task, brain: true })),
      ...grouped.workers.map((task) => ({ task, brain: false }))
    ]
  }, [agentTasks, fusionRun])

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
    const sync = () => setEvidencePacks(loadEvidencePacks())
    window.addEventListener(TERMINAL_EVIDENCE_EVENT, sync)
    return () => window.removeEventListener(TERMINAL_EVIDENCE_EVENT, sync)
  }, [])

  useEffect(() => {
    setBlocksOpen(false)
    setCommandsOpen(false)
    setWorkersOpen(false)
  }, [activeTabId])

  useEffect(() => {
    if (!blocksOpen && !commandsOpen && !evidenceOpen && !workersOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (!(event.target instanceof Node)) return
      if (blocksOpen && blocksPopoverRef.current && !blocksPopoverRef.current.contains(event.target)) {
        setBlocksOpen(false)
      }
      if (
        commandsOpen &&
        commandsPopoverRef.current &&
        !commandsPopoverRef.current.contains(event.target)
      ) {
        setCommandsOpen(false)
      }
      if (
        evidenceOpen &&
        evidencePopoverRef.current &&
        !evidencePopoverRef.current.contains(event.target)
      ) {
        setEvidenceOpen(false)
      }
      if (
        workersOpen &&
        workersPopoverRef.current &&
        !workersPopoverRef.current.contains(event.target)
      ) {
        setWorkersOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setBlocksOpen(false)
        setCommandsOpen(false)
        setEvidenceOpen(false)
        setWorkersOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [blocksOpen, commandsOpen, evidenceOpen, workersOpen])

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

  const dispatchEvidenceAction = (
    packId: string,
    action: TerminalEvidenceActionDetail['action']
  ) => {
    if (!activeTabId) return
    window.dispatchEvent(
      new CustomEvent<TerminalEvidenceActionDetail>(TERMINAL_EVIDENCE_ACTION_EVENT, {
        detail: { tabId: activeTabId, packId, action }
      })
    )
  }

  const metrics = computeTaskMetrics(task, modelInfo.modelLabel, Date.now())

  const statusLabel = (() => {
    if (meta?.mode === 'fusion') {
      const level = fusionRun?.fusion?.level || meta.fusionLevel || 'standard'
      return `${t('terminalStatusFusion')} · ${level}`
    }
    if (meta?.mode === 'running') return t('terminalStatusRunning')
    if (meta?.mode === 'prompt') return t('terminalStatusPrompt')
    return ''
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

  // Harmonize the bar with the terminal's own background instead of using a
  // bright opaque light-theme strip underneath a dark/wallpaper terminal.
  const baseBg = terminalBackground || '#0f1013'
  const isDarkSurface = isDarkHexColor(baseBg)
  const barAlpha = Math.min(0.92, Math.max(0.76, terminalOpacity / 100))
  const barBg = colorWithAlpha(baseBg, barAlpha)
  const popoverBg = colorWithAlpha(baseBg, 0.96)

  const primaryText = isDarkSurface
    ? terminalForeground || '#e6edf3'
    : terminalForeground || '#1f2328'
  const secondaryText = isDarkSurface ? 'rgba(226, 232, 240, 0.72)' : 'rgba(31, 35, 40, 0.72)'
  const subtleText = isDarkSurface ? 'rgba(226, 232, 240, 0.52)' : 'rgba(31, 35, 40, 0.54)'
  const hairlineBorder = isDarkSurface ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.14)'
  const pillBg = isDarkSurface ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)'
  const pillHoverClass = isDarkSurface
    ? 'hover:bg-white/15 hover:text-white'
    : 'hover:bg-black/10 hover:text-black'

  const effectiveCwd = activeTab?.cwd || workspacePath
  const folderLabel = folderBaseName(effectiveCwd)
  const shellLabel = activeTab?.shell || ''

  const fusionStatusLabel = (status: AgentTask['status']): string => {
    if (status === 'completed') return t('terminalAgentStatusCompleted')
    if (status === 'failed') return t('terminalAgentStatusFailed')
    if (status === 'cancelled') return t('terminalAgentStatusCancelled')
    if (status === 'paused') return t('terminalAgentStatusPaused')
    if (status === 'waiting_permission') return t('terminalAgentStatusWaiting')
    if (status === 'queued') return t('fusionWorkerStatusQueued')
    return t('terminalAgentStatusRunning')
  }

  return (
    <div
      className="shrink-0 backdrop-blur-md text-[11px] select-none"
      style={{
        backgroundColor: barBg,
        borderTop: `1px solid ${hairlineBorder}`,
        color: secondaryText
      }}
    >
      <div className="flex min-h-[34px] min-w-0 items-center gap-x-2.5 gap-y-1 px-3 py-1">
        {/* Left: Mode / Agent Identity + Shell / Repo Context */}
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                'h-2 w-2 shrink-0 rounded-full',
                running
                  ? 'animate-pulse bg-[var(--accent)]'
                  : meta
                    ? 'bg-emerald-400'
                    : activeTab?.running === false
                      ? 'bg-zinc-500'
                      : 'bg-emerald-400/90'
              )}
            />
            <span
              className="max-w-[240px] truncate font-semibold"
              style={{ color: primaryText }}
              title={tag}
            >
              {tag}
            </span>
            {meta?.mode === 'running' ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent)]" />
            ) : null}
            {statusLabel ? (
              <span
                className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
                style={{ backgroundColor: pillBg, color: primaryText }}
              >
                {statusLabel}
              </span>
            ) : shellLabel ? (
              <span
                className="code-font shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                style={{ backgroundColor: pillBg, color: secondaryText }}
              >
                {shellLabel}
              </span>
            ) : null}
          </div>

          {ext ? (
            loginRequired ? (
              <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                {t('terminalStatusLoginRequired')}
              </span>
            ) : loggedIn ? (
              <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                {t('terminalStatusLoggedIn')}
              </span>
            ) : loginUnknown ? (
              <span
                className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                style={{ backgroundColor: pillBg, color: subtleText }}
              >
                {t('extLoginUnknownBadge')}
              </span>
            ) : null
          ) : null}

          {!meta && (repoBranch || folderLabel) ? (
            <div
              className="hidden min-w-0 items-center gap-2 border-l pl-2.5 sm:flex"
              style={{ borderColor: hairlineBorder }}
            >
              {repoBranch ? (
                <span
                  className="code-font inline-flex max-w-[160px] items-center gap-1 truncate text-[11px]"
                  style={{ color: primaryText }}
                  title={repoBranch}
                >
                  <GitBranch className="h-3 w-3 shrink-0 opacity-75" />
                  <span className="truncate">{repoBranch}</span>
                </span>
              ) : null}
              {folderLabel ? (
                <span
                  className="code-font inline-flex max-w-[180px] items-center gap-1 truncate text-[11px]"
                  style={{ color: secondaryText }}
                  title={effectiveCwd}
                >
                  <Folder className="h-3 w-3 shrink-0 opacity-70" />
                  <span className="truncate">{folderLabel}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Center: Agent Live Metrics (always visible with clean idle placeholders) */}
        <div
          className="flex min-w-0 items-center gap-2.5 border-l pl-2.5"
          style={{ borderColor: hairlineBorder }}
        >
          <span
            className="inline-flex shrink-0 items-center gap-1 tabular-nums"
            title={
              metrics
                ? `${formatTokens(metrics.outputTokens)} ≈ tokens / ${formatDurationShort(metrics.generationMs)}`
                : t('terminalMetricNoData')
            }
          >
            <Gauge className="h-3 w-3 opacity-75" />
            <span className="hidden xl:inline">{t('terminalMetricAvgSpeed')}</span>
            <span
              className="font-semibold"
              style={{ color: metrics ? primaryText : subtleText }}
            >
              {metrics && metrics.speedTokensPerSec > 0
                ? `${metrics.speedTokensPerSec.toFixed(metrics.speedTokensPerSec < 10 ? 1 : 0)} tok/s`
                : '— tok/s'}
            </span>
          </span>

          <span
            className="inline-flex min-w-0 shrink-0 items-center gap-1.5 tabular-nums"
            title={contextTitle || t('terminalMetricNoData')}
          >
            <span>{t('terminalMetricContext')}</span>
            {metrics ? (
              <>
                <span className="font-semibold" style={{ color: primaryText }}>
                  {metrics.contextEstimated ? '~' : ''}
                  {formatTokens(metrics.contextUsed)} /{' '}
                  {metrics.windowSource !== 'reported' ? '~' : ''}
                  {formatTokens(metrics.contextWindow)}
                </span>
                <span
                  className={cn(
                    'font-semibold',
                    metrics.contextRatio >= 0.8
                      ? 'text-rose-400'
                      : metrics.contextRatio >= 0.6
                        ? 'text-amber-400'
                        : ''
                  )}
                >
                  ({formatPercent(metrics.contextRatio)})
                </span>
                <span
                  className="h-1.5 w-14 overflow-hidden rounded-full"
                  style={{ backgroundColor: pillBg }}
                >
                  <span
                    className={cn(
                      'block h-full rounded-full transition-[width] duration-300',
                      metrics.contextRatio >= 0.8
                        ? 'bg-rose-400'
                        : metrics.contextRatio >= 0.6
                          ? 'bg-amber-400'
                          : 'bg-[var(--accent)]'
                    )}
                    style={{ width: `${Math.max(3, Math.min(100, metrics.contextRatio * 100))}%` }}
                  />
                </span>
              </>
            ) : (
              <>
                <span className="font-medium" style={{ color: subtleText }}>
                  — / —
                </span>
                <span
                  className="h-1.5 w-12 overflow-hidden rounded-full"
                  style={{ backgroundColor: pillBg }}
                />
              </>
            )}
          </span>

          {modelInfo.modelLabel || modelInfo.effortLabel ? (
            <span className="hidden shrink-0 items-center gap-1.5 lg:inline-flex">
              {modelInfo.modelLabel ? (
                <span
                  className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                  style={{ backgroundColor: pillBg, color: primaryText }}
                >
                  {modelInfo.modelLabel}
                </span>
              ) : null}
              {modelInfo.effortLabel ? (
                <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                  {modelInfo.effortLabel}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>

        {/* Right: Fusion workers + Evidence Packs + Command Blocks + Compact Quick-Commands Popover */}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {fusionRun && fusionWorkerEntries.length > 0 ? (
            <div ref={workersPopoverRef} className="relative flex shrink-0 items-center">
              <button
                type="button"
                onClick={() => {
                  setBlocksOpen(false)
                  setCommandsOpen(false)
                  setEvidenceOpen(false)
                  setWorkersOpen((open) => !open)
                }}
                className={cn(
                  'focus-ring inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors',
                  pillHoverClass
                )}
                style={{
                  borderColor: workersOpen ? 'var(--accent-border)' : hairlineBorder,
                  backgroundColor: workersOpen ? 'var(--accent-soft)' : pillBg,
                  color: workersOpen ? 'var(--accent)' : primaryText
                }}
                title={t('fusionWorkersTitle')}
              >
                <Bot className="h-3 w-3 shrink-0 opacity-80" />
                <span>{t('fusionWorkersBtn')}</span>
                <span
                  className="rounded px-1 text-[10px] tabular-nums"
                  style={{ backgroundColor: pillBg }}
                >
                  {fusionWorkerEntries.length}
                </span>
                <ChevronUp
                  className={cn(
                    'h-3 w-3 shrink-0 transition-transform',
                    workersOpen && 'rotate-180'
                  )}
                />
              </button>

              {workersOpen ? (
                <div
                  className="absolute bottom-full right-0 z-50 mb-2 w-[380px] max-w-[90vw] overflow-hidden rounded-lg border shadow-2xl backdrop-blur-xl"
                  style={{
                    backgroundColor: popoverBg,
                    borderColor: hairlineBorder,
                    color: primaryText
                  }}
                >
                  <div
                    className="flex items-center justify-between border-b px-3 py-2"
                    style={{ borderColor: hairlineBorder }}
                  >
                    <span className="text-xs font-semibold">{t('fusionWorkersTitle')}</span>
                    <span className="code-font text-[10px]" style={{ color: subtleText }}>
                      {fusionRun.id}
                    </span>
                  </div>
                  <div
                    className="max-h-[300px] divide-y overflow-y-auto"
                    style={{ borderColor: hairlineBorder }}
                  >
                    {fusionWorkerEntries.map(({ task: entry, brain }) => {
                      const live =
                        entry.status === 'queued' ||
                        entry.status === 'starting' ||
                        entry.status === 'running' ||
                        entry.status === 'waiting_permission'
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() => {
                            useAppStore.getState().openAgentTaskDetail(entry.id)
                            setWorkersOpen(false)
                          }}
                          className={cn(
                            'flex w-full items-start gap-2 px-3 py-2 text-left transition-colors',
                            isDarkSurface ? 'hover:bg-white/5' : 'hover:bg-black/5'
                          )}
                        >
                          <span className="mt-0.5 flex h-3 w-3 shrink-0 items-center justify-center">
                            {live ? (
                              <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                            ) : entry.status === 'completed' ? (
                              <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                            ) : entry.status === 'failed' ? (
                              <XCircle className="h-3 w-3 text-rose-400" />
                            ) : (
                              <span className="h-1.5 w-1.5 rounded-full bg-zinc-500" />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span
                                className="code-font text-[11px] font-medium"
                                style={{ color: primaryText }}
                              >
                                @{entry.alias}
                              </span>
                              <span
                                className="rounded px-1 text-[9px]"
                                style={{ backgroundColor: pillBg, color: subtleText }}
                              >
                                {brain ? t('fusionBrainLabel') : t('fusionWorkerLabel')}
                              </span>
                              <span
                                className="ml-auto shrink-0 text-[10px]"
                                style={{ color: subtleText }}
                              >
                                {fusionStatusLabel(entry.status)}
                              </span>
                            </span>
                            <span
                              className="mt-0.5 block truncate text-[10px]"
                              style={{ color: subtleText }}
                              title={entry.prompt}
                            >
                              {entry.prompt || entry.id}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  <div
                    className="border-t px-3 py-1.5 text-[10px] leading-4"
                    style={{ borderColor: hairlineBorder, color: subtleText }}
                  >
                    {t('fusionWorkerDetailDesc')}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {evidencePacks.length > 0 ? (
            <div ref={evidencePopoverRef} className="relative flex shrink-0 items-center">
              <button
                type="button"
                onClick={() => {
                  setBlocksOpen(false)
                  setCommandsOpen(false)
                  setEvidenceOpen((open) => !open)
                }}
                className={cn(
                  'focus-ring inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors',
                  pillHoverClass
                )}
                style={{
                  borderColor: evidenceOpen ? 'var(--accent-border)' : hairlineBorder,
                  backgroundColor: evidenceOpen ? 'var(--accent-soft)' : pillBg,
                  color: evidenceOpen ? 'var(--accent)' : primaryText
                }}
                title={t('terminalEvidenceToggleTooltip')}
              >
                <Package className="h-3 w-3 shrink-0 opacity-80" />
                <span>{t('terminalEvidenceTitle')}</span>
                <span
                  className="rounded px-1 text-[10px] tabular-nums"
                  style={{ backgroundColor: pillBg }}
                >
                  {evidencePacks.length}
                </span>
                <ChevronUp
                  className={cn(
                    'h-3 w-3 shrink-0 transition-transform',
                    evidenceOpen && 'rotate-180'
                  )}
                />
              </button>

              {evidenceOpen ? (
                <div
                  className="absolute bottom-full right-0 z-50 mb-2 w-[430px] max-w-[90vw] overflow-hidden rounded-lg border shadow-2xl backdrop-blur-xl"
                  style={{
                    backgroundColor: popoverBg,
                    borderColor: hairlineBorder,
                    color: primaryText
                  }}
                >
                  <div
                    className="flex items-center justify-between border-b px-3 py-2"
                    style={{ borderColor: hairlineBorder }}
                  >
                    <span className="text-xs font-semibold">
                      {t('terminalEvidenceTitle')} ({evidencePacks.length})
                    </span>
                    <span className="code-font text-[10px]" style={{ color: subtleText }}>
                      .md · /evidence
                    </span>
                  </div>
                  <div
                    className="max-h-[260px] divide-y overflow-y-auto"
                    style={{ borderColor: hairlineBorder }}
                  >
                    {evidencePacks.slice(0, 12).map((pack) => {
                      const failed = pack.exitCode !== null && pack.exitCode !== 0
                      return (
                        <div
                          key={pack.id}
                          className={cn(
                            'flex items-center gap-2 px-3 py-2 transition-colors',
                            isDarkSurface ? 'hover:bg-white/5' : 'hover:bg-black/5'
                          )}
                          style={{ borderColor: hairlineBorder }}
                        >
                          <Package
                            className={cn(
                              'h-3.5 w-3.5 shrink-0',
                              failed ? 'text-rose-400' : 'text-emerald-400'
                            )}
                          />
                          <div className="min-w-0 flex-1">
                            <div
                              className="code-font truncate text-[11px] font-medium"
                              style={{ color: primaryText }}
                              title={pack.command}
                            >
                              {pack.command || t('terminalBlocksUnnamedCommand')}
                            </div>
                            <div
                              className="mt-0.5 flex items-center gap-1.5 truncate text-[10px] tabular-nums"
                              style={{ color: subtleText }}
                            >
                              <span className="shrink-0">{formatPackTime(pack.capturedAt)}</span>
                              <span className="shrink-0">·</span>
                              <span className="shrink-0">
                                {pack.exitCode === null
                                  ? t('terminalEvidenceExitUnknown')
                                  : t('terminalBlocksExitCode', { code: pack.exitCode })}
                              </span>
                              {pack.branch ? (
                                <>
                                  <span className="shrink-0">·</span>
                                  <span className="truncate">{pack.branch}</span>
                                </>
                              ) : null}
                              <span className="shrink-0">·</span>
                              <span className="truncate" title={pack.path}>
                                {pack.name}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => dispatchEvidenceAction(pack.id, 'stage')}
                              className={cn(
                                'focus-ring inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                                pillHoverClass
                              )}
                              style={{ color: secondaryText }}
                              title={t('terminalEvidenceStage')}
                              aria-label={t('terminalEvidenceStage')}
                            >
                              <Paperclip className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => dispatchEvidenceAction(pack.id, 'copy')}
                              className={cn(
                                'focus-ring inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                                pillHoverClass
                              )}
                              style={{ color: secondaryText }}
                              title={t('terminalEvidenceCopy')}
                              aria-label={t('terminalEvidenceCopy')}
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeEvidencePack(pack.id)}
                              className={cn(
                                'focus-ring inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                                pillHoverClass
                              )}
                              style={{ color: secondaryText }}
                              title={t('terminalEvidenceRemove')}
                              aria-label={t('terminalEvidenceRemove')}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  <div
                    className="border-t px-3 py-1.5 text-[10px] leading-4"
                    style={{ borderColor: hairlineBorder, color: subtleText }}
                  >
                    {t('terminalEvidenceFooter')}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {latestBlock ? (
            <div ref={blocksPopoverRef} className="relative flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setCommandsOpen(false)
                  setBlocksOpen((open) => !open)
                }}
                className={cn(
                  'focus-ring inline-flex max-w-[240px] items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] transition-colors',
                  latestBlock.status === 'error'
                    ? 'border-rose-500/40 bg-rose-500/15 text-rose-300 hover:border-rose-400'
                    : latestBlock.status === 'running'
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : pillHoverClass
                )}
                style={
                  latestBlock.status === 'success'
                    ? {
                        borderColor: hairlineBorder,
                        backgroundColor: pillBg,
                        color: primaryText
                      }
                    : undefined
                }
                title={t('terminalBlocksToggleTooltip')}
              >
                {latestBlock.status === 'running' ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                ) : latestBlock.status === 'error' ? (
                  <XCircle className="h-3 w-3 shrink-0" />
                ) : (
                  <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-400" />
                )}
                <span className="code-font truncate">
                  {latestBlock.command || t('terminalBlocksUnnamedCommand')}
                </span>
                {latestBlock.exitCode !== null && latestBlock.exitCode !== 0 ? (
                  <span className="shrink-0 rounded bg-rose-500/25 px-1 text-[10px] font-semibold tabular-nums">
                    {t('terminalBlocksExitCode', { code: latestBlock.exitCode })}
                  </span>
                ) : null}
                {latestBlock.durationMs !== null ? (
                  <span className="shrink-0 text-[10px] tabular-nums opacity-75">
                    {formatDurationShort(latestBlock.durationMs)}
                  </span>
                ) : null}
                <span
                  className="shrink-0 rounded px-1 text-[10px] tabular-nums"
                  style={{ backgroundColor: pillBg }}
                >
                  {blocks.length}
                </span>
                <ChevronUp
                  className={cn(
                    'h-3 w-3 shrink-0 transition-transform',
                    blocksOpen && 'rotate-180'
                  )}
                />
              </button>

              {latestBlock.exitCode !== null && latestBlock.exitCode !== 0 ? (
                <button
                  type="button"
                  onClick={() => dispatchBlockAction(latestBlock.id, 'ask-agent')}
                  className="focus-ring inline-flex shrink-0 items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-[var(--accent-fg)]"
                  title={t('terminalBlocksAskAgentTooltip')}
                >
                  <Sparkles className="h-3 w-3 shrink-0" />
                  {t('terminalBlocksAskAgent')}
                </button>
              ) : null}

              {latestBlock.finishedAt !== null ? (
                <button
                  type="button"
                  onClick={() => dispatchBlockAction(latestBlock.id, 'pack')}
                  className={cn(
                    'focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border transition-colors',
                    pillHoverClass
                  )}
                  style={{
                    borderColor: hairlineBorder,
                    backgroundColor: pillBg,
                    color: secondaryText
                  }}
                  title={t('terminalBlocksPackTooltip')}
                  aria-label={t('terminalBlocksPack')}
                >
                  <Package className="h-3.5 w-3.5" />
                </button>
              ) : null}

              {blocksOpen ? (
                <div
                  className="absolute bottom-full right-0 z-50 mb-2 w-[440px] max-w-[90vw] overflow-hidden rounded-lg border shadow-2xl backdrop-blur-xl"
                  style={{
                    backgroundColor: popoverBg,
                    borderColor: hairlineBorder,
                    color: primaryText
                  }}
                >
                  <div
                    className="flex items-center justify-between border-b px-3 py-2"
                    style={{ borderColor: hairlineBorder }}
                  >
                    <span className="text-xs font-semibold">
                      {t('terminalBlocksTitle')} ({blocks.length})
                    </span>
                    <span className="text-[10px]" style={{ color: subtleText }}>
                      OSC 133 / 633
                    </span>
                  </div>
                  <div className="max-h-[260px] divide-y overflow-y-auto" style={{ borderColor: hairlineBorder }}>
                    {recentBlocks.map((block) => {
                      const failed = block.exitCode !== null && block.exitCode !== 0
                      return (
                        <div
                          key={block.id}
                          className={cn(
                            'flex items-center gap-2 px-3 py-2 transition-colors',
                            isDarkSurface ? 'hover:bg-white/5' : 'hover:bg-black/5'
                          )}
                          style={{ borderColor: hairlineBorder }}
                        >
                          {block.status === 'running' ? (
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                          ) : failed ? (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div
                              className="code-font truncate text-[11px] font-medium"
                              style={{ color: primaryText }}
                              title={block.command || t('terminalBlocksUnnamedCommand')}
                            >
                              {block.command || t('terminalBlocksUnnamedCommand')}
                            </div>
                            <div
                              className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums"
                              style={{ color: subtleText }}
                            >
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
                              className={cn(
                                'focus-ring inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                                pillHoverClass
                              )}
                              style={{ color: secondaryText }}
                              title={t('terminalBlocksJump')}
                              aria-label={t('terminalBlocksJump')}
                            >
                              <LocateFixed className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => dispatchBlockAction(block.id, 'copy')}
                              className={cn(
                                'focus-ring inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                                pillHoverClass
                              )}
                              style={{ color: secondaryText }}
                              title={t('terminalBlocksCopy')}
                              aria-label={t('terminalBlocksCopy')}
                            >
                              <Copy className="h-3.5 w-3.5" />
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
                            {block.finishedAt !== null ? (
                              <button
                                type="button"
                                onClick={() => dispatchBlockAction(block.id, 'pack')}
                                className={cn(
                                  'focus-ring inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                                  pillHoverClass
                                )}
                                style={{ color: secondaryText }}
                                title={t('terminalBlocksPackTooltip')}
                                aria-label={t('terminalBlocksPack')}
                              >
                                <Package className="h-3.5 w-3.5" />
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

          <div ref={commandsPopoverRef} className="relative flex shrink-0 items-center">
            <button
              type="button"
              disabled={!activeTabId}
              onClick={() => {
                setBlocksOpen(false)
                setCommandsOpen((open) => !open)
              }}
              className={cn(
                'focus-ring inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-40',
                pillHoverClass
              )}
              style={{
                borderColor: commandsOpen ? 'var(--accent-border)' : hairlineBorder,
                backgroundColor: commandsOpen ? 'var(--accent-soft)' : pillBg,
                color: commandsOpen ? 'var(--accent)' : primaryText
              }}
              title={t('terminalQuickCommandsLabel')}
            >
              <TerminalIcon className="h-3 w-3 shrink-0 opacity-80" />
              <span>{t('terminalQuickCommandsLabel')}</span>
              <ChevronUp
                className={cn(
                  'h-3 w-3 shrink-0 transition-transform',
                  commandsOpen && 'rotate-180'
                )}
              />
            </button>

            {commandsOpen ? (
              <div
                className="absolute bottom-full right-0 z-50 mb-2 w-[320px] max-w-[90vw] overflow-hidden rounded-lg border p-2 shadow-2xl backdrop-blur-xl"
                style={{
                  backgroundColor: popoverBg,
                  borderColor: hairlineBorder,
                  color: primaryText
                }}
              >
                <div
                  className="mb-1.5 flex items-center justify-between border-b px-1 pb-1.5"
                  style={{ borderColor: hairlineBorder }}
                >
                  <span className="text-[11px] font-semibold">
                    {t('terminalQuickCommandsLabel')}
                  </span>
                  <span className="code-font text-[10px]" style={{ color: subtleText }}>
                    @alias / /fusion
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1">
                  {QUICK_COMMANDS.map((command) => (
                    <button
                      key={command}
                      type="button"
                      disabled={!activeTabId}
                      onClick={() => {
                        onRunCommand(command)
                        setCommandsOpen(false)
                      }}
                      className={cn(
                        'focus-ring code-font rounded border px-2 py-1 text-left text-[11px] font-medium transition-colors disabled:opacity-40',
                        pillHoverClass
                      )}
                      style={{
                        borderColor: hairlineBorder,
                        backgroundColor: pillBg,
                        color: primaryText
                      }}
                      title={command}
                    >
                      {command}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
