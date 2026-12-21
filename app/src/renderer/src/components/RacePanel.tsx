import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Flag,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Loader2,
  Play,
  SquareTerminal,
  Trash2,
  Trophy,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Button, Dialog, EmptyState, Select, Textarea } from '@/components/ui'
import {
  computeRaceLeaderboard,
  type RaceRacerRun,
  type RaceRacerStatus,
  type RaceSession,
  type RaceSessionStatus
} from '@/lib/race'
import { cn, isImeComposing } from '@/lib/utils'

function formatRaceTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '--'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}`
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

function taskPreview(task: string, limit = 26): string {
  const oneLine = task.replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine
}

function sessionStatusKey(
  status: RaceSessionStatus
): 'raceSessionRunning' | 'raceSessionCompleted' | 'raceSessionFailed' | 'raceSessionCancelled' {
  if (status === 'running') return 'raceSessionRunning'
  if (status === 'completed') return 'raceSessionCompleted'
  if (status === 'cancelled') return 'raceSessionCancelled'
  return 'raceSessionFailed'
}

function racerStatusKey(
  status: RaceRacerStatus
):
  | 'raceRacerPending'
  | 'raceRacerRunning'
  | 'raceRacerCompleted'
  | 'raceRacerFailed'
  | 'raceRacerCancelled' {
  if (status === 'pending') return 'raceRacerPending'
  if (status === 'running') return 'raceRacerRunning'
  if (status === 'completed') return 'raceRacerCompleted'
  if (status === 'cancelled') return 'raceRacerCancelled'
  return 'raceRacerFailed'
}

function RacerStatusIcon({ status }: { status: RaceRacerStatus }) {
  if (status === 'running') {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
  }
  if (status === 'completed') {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
  }
  if (status === 'failed') {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
  }
  if (status === 'cancelled') {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
  }
  return <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
}

function DiffPreview({ diff, truncated }: { diff: string; truncated: boolean }) {
  const { t } = useI18n()
  if (!diff.trim()) return null
  const lines = diff.replace(/\r\n/g, '\n').split('\n')
  return (
    <div className="overflow-hidden rounded border border-[var(--border)] bg-[var(--panel-soft)]">
      <div className="max-h-[360px] overflow-auto p-2 font-mono text-[10.5px] leading-4">
        {lines.map((line, index) => {
          const isMeta =
            line.startsWith('diff --git') ||
            line.startsWith('index ') ||
            line.startsWith('+++') ||
            line.startsWith('---') ||
            line.startsWith('@@')
          const tone = isMeta
            ? 'text-[var(--muted)]'
            : line.startsWith('+')
              ? 'bg-[var(--success-soft)] text-[var(--success)]'
              : line.startsWith('-')
                ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                : 'text-[var(--text)]'
          return (
            <div key={index} className={cn('whitespace-pre-wrap break-words px-0.5', tone)}>
              {line || ' '}
            </div>
          )
        })}
      </div>
      {truncated ? (
        <div className="border-t border-[var(--border)] px-2 py-1 text-[10px] text-[var(--warning)]">
          {t('raceDiffTruncatedNote')}
        </div>
      ) : null}
    </div>
  )
}

export function RacePanel() {
  const { t, language } = useI18n()
  const open = useAppStore((state) => state.racePanelOpen)
  const sessions = useAppStore((state) => state.raceSessions)
  const activeId = useAppStore((state) => state.activeRaceId)
  const setRacePanelOpen = useAppStore((state) => state.setRacePanelOpen)
  const setActiveRaceSession = useAppStore((state) => state.setActiveRaceSession)
  const removeRaceSession = useAppStore((state) => state.removeRaceSession)
  const startRaceRun = useAppStore((state) => state.startRaceRun)
  const cancelRaceRun = useAppStore((state) => state.cancelRaceRun)
  const chooseRaceWinner = useAppStore((state) => state.chooseRaceWinner)
  const applyRaceWinner = useAppStore((state) => state.applyRaceWinner)
  const cleanupRaceRacer = useAppStore((state) => state.cleanupRaceRacer)
  const openWorktreeWorkspace = useAppStore((state) => state.openWorktreeWorkspace)
  const openWorktreeTerminal = useAppStore((state) => state.openWorktreeTerminal)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const repos = useAppStore((state) => state.repos)
  const toast = useAppStore((state) => state.toast)

  const [taskDraft, setTaskDraft] = useState('')
  const [starting, setStarting] = useState(false)
  const [applying, setApplying] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const session = useMemo(
    () => sessions.find((item) => item.id === activeId) ?? sessions[0] ?? null,
    [sessions, activeId]
  )
  const running = Boolean(session && session.status === 'running')
  const anyRunning = sessions.some((item) => item.status === 'running')
  const leaderboard = useMemo(() => computeRaceLeaderboard(sessions), [sessions])

  useEffect(() => {
    if (!open || !running) return
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, running])

  const startRace = () => {
    if (starting || anyRunning) return
    const task = taskDraft.trim()
    if (!task) {
      toast('error', t('raceTaskRequired'))
      return
    }
    if (!selectedRepoPath) {
      toast('error', t('raceNoRepo'))
      return
    }
    setStarting(true)
    const repo = repos.find((item) => item.path === selectedRepoPath)
    void startRaceRun({
      repoPath: selectedRepoPath,
      branch: repo?.branch,
      task,
      language
    })
      .then(() => {
        setTaskDraft('')
      })
      .catch((error) => {
        toast('error', t('raceStartFailed'), error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        setStarting(false)
      })
  }

  const handleChooseWinner = (racer: RaceRacerRun) => {
    if (!session) return
    try {
      chooseRaceWinner(session.id, racer.id)
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error))
    }
  }

  const handleApplyWinner = async () => {
    if (!session || applying) return
    setApplying(true)
    try {
      await applyRaceWinner(session.id)
    } catch (error) {
      toast('error', t('raceApplyFailed'), error instanceof Error ? error.message : String(error))
    } finally {
      setApplying(false)
    }
  }

  const handleOpenRacer = async (racer: RaceRacerRun, target: 'workspace' | 'terminal') => {
    if (!racer.worktreePath) return
    try {
      if (target === 'terminal') await openWorktreeTerminal(racer.worktreePath)
      else await openWorktreeWorkspace(racer.worktreePath)
      setRacePanelOpen(false)
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error))
    }
  }

  const completedRacers = session
    ? session.racers.filter((racer) => racer.status === 'completed').length
    : 0
  const elapsedMs = session
    ? running
      ? Math.max(0, nowTick - session.createdAt)
      : Math.max(0, session.finishedAt - session.createdAt)
    : 0

  return (
    <Dialog
      open={open}
      onOpenChange={setRacePanelOpen}
      title={t('racePanelTitle')}
      description={t('racePanelDesc')}
      width="max-w-[min(1240px,96vw)]"
    >
      <div className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
              {t('raceNewTaskLabel')}
            </div>
            <Textarea
              value={taskDraft}
              onChange={(event) => setTaskDraft(event.target.value)}
              rows={2}
              disabled={anyRunning || starting}
              placeholder={t('raceTaskPlaceholder')}
              className="min-h-[54px] text-xs"
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  (event.ctrlKey || event.metaKey) &&
                  !isImeComposing(event)
                ) {
                  event.preventDefault()
                  startRace()
                }
              }}
            />
          </div>
          <Button
            variant="primary"
            size="sm"
            className="h-9 shrink-0"
            disabled={anyRunning || starting || !selectedRepoPath}
            loading={starting && !anyRunning}
            onClick={startRace}
          >
            <Flag className="h-3.5 w-3.5" />
            {anyRunning || starting ? t('raceRunningShort') : t('raceStartBtn')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {session && running ? (
            <Button size="sm" variant="ghost" onClick={() => cancelRaceRun(session.id)}>
              <XCircle className="h-3.5 w-3.5" />
              {t('reviewCancelBtn')}
            </Button>
          ) : null}
          {session && !running ? (
            <Button size="sm" variant="ghost" onClick={() => removeRaceSession(session.id)}>
              <Trash2 className="h-3.5 w-3.5" />
              {t('reviewDeleteBtn')}
            </Button>
          ) : null}
          {sessions.length > 0 ? (
            <Select
              aria-label={t('raceHistoryAria')}
              value={session?.id ?? ''}
              onChange={(event) => setActiveRaceSession(event.target.value)}
              className="ml-auto h-8 w-[min(430px,100%)] text-[11px]"
            >
              {sessions.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {index === 0 ? `${t('reviewLatestTag')} · ` : ''}
                  {formatRaceTime(item.createdAt)} · {item.repoName} ·{' '}
                  {t(sessionStatusKey(item.status))} · {taskPreview(item.task, 22)}
                </option>
              ))}
            </Select>
          ) : null}
        </div>

        {leaderboard.length > 0 ? (
          <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
              <Trophy className="h-3 w-3 text-[var(--warning)]" />
              {t('raceLeaderboardTitle')}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {leaderboard.slice(0, 8).map((entry, index) => (
                <span
                  key={entry.alias}
                  className="inline-flex items-center gap-1.5 rounded border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-[11px]"
                >
                  <span className="tabular-nums text-[var(--faint)]">#{index + 1}</span>
                  <span className="font-medium text-[var(--text-strong)]">@{entry.alias}</span>
                  <span className="tabular-nums text-[var(--muted)]">
                    {t('raceLeaderboardEntry', {
                      wins: String(entry.wins),
                      races: String(entry.races),
                      rate: `${Math.round(entry.winRate * 100)}%`
                    })}
                  </span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {!session ? (
          <EmptyState
            icon={<Flag className="h-5 w-5" />}
            title={t('raceEmptyTitle')}
            description={t('raceEmptyDesc')}
          />
        ) : (
          <>
            <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--muted)]">
                <span
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium',
                    session.status === 'running'
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : session.status === 'completed'
                        ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                        : session.status === 'cancelled'
                          ? 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)]'
                          : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                  )}
                >
                  {running ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                  {t(sessionStatusKey(session.status))}
                </span>
                <span className="inline-flex items-center gap-1 font-medium text-[var(--text-strong)]">
                  <FolderGit2 className="h-3 w-3" />
                  {session.repoName}
                </span>
                {session.baseBranch ? (
                  <span className="code-font inline-flex items-center gap-1">
                    <GitBranch className="h-3 w-3" />
                    {session.baseBranch}
                    {session.baseHead ? ` @ ${session.baseHead.slice(0, 8)}` : ''}
                  </span>
                ) : null}
                <span>· {formatRaceTime(session.createdAt)}</span>
                {elapsedMs > 0 ? <span>· {formatDurationMs(elapsedMs)}</span> : null}
                <span className="ml-auto tabular-nums">
                  {t('raceRacerProgress', {
                    completed: String(completedRacers),
                    total: String(session.racers.length)
                  })}
                </span>
              </div>
              <div className="mt-2 whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs leading-5 text-[var(--text-strong)]">
                {session.task}
              </div>
              <div className="mt-1.5 text-[10.5px] leading-4 text-[var(--faint)]">
                {t('raceBaseNote', {
                  branch: session.baseBranch || 'HEAD',
                  head: session.baseHead ? session.baseHead.slice(0, 8) : '—'
                })}
              </div>
            </div>

            <div
              className={cn(
                'grid grid-cols-1 gap-2',
                session.racers.length > 1 && 'lg:grid-cols-2'
              )}
            >
              {session.racers.map((racer) => {
                const isWinner = session.winnerId === racer.id
                const racerBusy = racer.status === 'pending' || racer.status === 'running'
                const hasWorktree = Boolean(racer.worktreePath) && !racer.worktreeRemoved
                return (
                  <div
                    key={racer.id}
                    className={cn(
                      'flex min-w-0 flex-col rounded-md border bg-[var(--panel)] p-3',
                      isWinner
                        ? 'border-[var(--warning-border)] shadow-[inset_0_0_0_1px_var(--warning-border)]'
                        : 'border-[var(--border)]'
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <RacerStatusIcon status={racer.status} />
                      <span className="text-xs font-semibold text-[var(--text-strong)]">
                        @{racer.alias}
                      </span>
                      <span className="rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                        {t(racerStatusKey(racer.status))}
                      </span>
                      {isWinner ? (
                        <span className="inline-flex items-center gap-1 rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--warning)]">
                          <Trophy className="h-3 w-3" />
                          {t('raceWinnerBadge')}
                        </span>
                      ) : null}
                      <span className="ml-auto flex items-center gap-2 text-[10px] tabular-nums text-[var(--faint)]">
                        {racer.durationMs > 0 ? <span>{formatDurationMs(racer.durationMs)}</span> : null}
                        {racerBusy && session.status === 'running' ? (
                          <span>{Math.floor(Math.max(0, elapsedMs) / 1000)}s</span>
                        ) : null}
                      </span>
                    </div>

                    {racer.branch || racer.worktreePath ? (
                      <div className="mt-1.5 space-y-0.5 text-[10px] text-[var(--faint)]">
                        {racer.branch ? (
                          <div className="code-font flex max-w-full items-center gap-1">
                            <GitBranch className="h-3 w-3 shrink-0" />
                            <span className="truncate">{racer.branch}</span>
                          </div>
                        ) : null}
                        {racer.worktreePath ? (
                          <div
                            className="code-font truncate"
                            title={racer.worktreePath}
                          >
                            {racer.worktreeRemoved
                              ? t('raceWorktreeRemoved')
                              : racer.worktreePath}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {racer.error ? (
                      <div className="mt-2 whitespace-pre-wrap break-words rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-1.5 text-[10.5px] leading-4 text-[var(--danger)]">
                        {racer.error}
                      </div>
                    ) : null}

                    {racer.status === 'completed' ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="font-medium text-[var(--text-strong)]">
                          {t('raceStatsFiles', { count: String(racer.filesChanged) })}
                        </span>
                        <span className="tabular-nums text-[var(--success)]">
                          +{racer.additions}
                        </span>
                        <span className="tabular-nums text-[var(--danger)]">
                          -{racer.deletions}
                        </span>
                        {racer.filesChanged === 0 ? (
                          <span className="rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] px-1.5 py-0.5 text-[10px] text-[var(--warning)]">
                            {t('raceNoChangesBadge')}
                          </span>
                        ) : null}
                        {racer.patchTruncated ? (
                          <span className="rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] px-1.5 py-0.5 text-[10px] text-[var(--warning)]">
                            {t('racePatchTooLargeBadge')}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    {racer.status === 'completed' && racer.changedFiles.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {racer.changedFiles.map((file) => (
                          <span
                            key={file.path}
                            className="code-font inline-flex max-w-full items-center gap-1 truncate rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]"
                            title={`${file.path} +${file.additions} -${file.deletions}`}
                          >
                            <span
                              className={cn(
                                'shrink-0 font-semibold',
                                file.status === 'added'
                                  ? 'text-[var(--success)]'
                                  : file.status === 'deleted'
                                    ? 'text-[var(--danger)]'
                                    : 'text-[var(--warning)]'
                              )}
                            >
                              {file.status === 'added'
                                ? 'A'
                                : file.status === 'deleted'
                                  ? 'D'
                                  : file.status === 'renamed'
                                    ? 'R'
                                    : file.status === 'binary'
                                      ? 'B'
                                      : 'M'}
                            </span>
                            <span className="truncate">{file.path}</span>
                            <span className="shrink-0 tabular-nums text-[var(--faint)]">
                              +{file.additions} -{file.deletions}
                            </span>
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {racerBusy ? (
                      <div className="mt-2 flex items-center gap-2 rounded border border-dashed border-[var(--border-strong)] bg-[var(--panel-soft)] px-2.5 py-2 text-[11px] text-[var(--muted)]">
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                        <span>{t('raceRacerRunningNote', { alias: racer.alias })}</span>
                      </div>
                    ) : racer.status === 'completed' && racer.diff ? (
                      <div className="mt-2">
                        <DiffPreview diff={racer.diff} truncated={racer.diffTruncated} />
                      </div>
                    ) : racer.status === 'completed' ? (
                      <div className="mt-2 text-[11px] text-[var(--muted)]">
                        {t('raceNoDiffPreview')}
                      </div>
                    ) : null}

                    {racer.summary ? (
                      <details className="mt-2 rounded border border-[var(--border)] bg-[var(--panel-soft)] px-2 py-1.5 text-[11px]">
                        <summary className="cursor-pointer list-none text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                          {t('raceAgentSummaryLabel')}
                        </summary>
                        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-4 text-[var(--muted)]">
                          {racer.summary}
                        </pre>
                      </details>
                    ) : null}

                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant={isWinner ? 'secondary' : 'primary'}
                        className="h-7 gap-1 px-2 text-[11px]"
                        disabled={
                          session.status !== 'completed' ||
                          racer.status !== 'completed' ||
                          session.appliedAt > 0 ||
                          isWinner
                        }
                        onClick={() => handleChooseWinner(racer)}
                      >
                        <Trophy className="h-3 w-3" />
                        {isWinner ? t('raceWinnerChosen') : t('raceChooseWinner')}
                      </Button>
                      {hasWorktree ? (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 gap-1 px-2 text-[11px]"
                            onClick={() => void handleOpenRacer(racer, 'workspace')}
                          >
                            <FolderOpen className="h-3 w-3" />
                            {t('raceOpenWorkspace')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 gap-1 px-2 text-[11px]"
                            onClick={() => void handleOpenRacer(racer, 'terminal')}
                          >
                            <SquareTerminal className="h-3 w-3" />
                            {t('raceOpenTerminal')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 gap-1 px-2 text-[11px] text-[var(--muted)] hover:text-[var(--danger)]"
                            disabled={racerBusy}
                            title={t('raceCleanupTooltip')}
                            onClick={() => {
                              if (!session) return
                              void cleanupRaceRacer(session.id, racer.id)
                            }}
                          >
                            <Trash2 className="h-3 w-3" />
                            {t('raceCleanupBtn')}
                          </Button>
                        </>
                      ) : racer.worktreeRemoved ? (
                        <span className="text-[10px] text-[var(--faint)]">
                          {t('raceWorktreeRemoved')}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>

            {session.status === 'completed' ? (
              <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
                {session.appliedAt > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--success)]">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span className="font-medium">
                      {t('raceAppliedBanner', {
                        alias: `@${
                          session.winnerAlias ||
                          session.racers.find((racer) => racer.id === session.appliedRacerId)
                            ?.alias ||
                          ''
                        }`
                      })}
                    </span>
                    <span className="text-[10.5px] text-[var(--muted)]">
                      {t('raceAppliedNote')}
                    </span>
                  </div>
                ) : session.winnerId ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-strong)]">
                      <Trophy className="h-3.5 w-3.5 text-[var(--warning)]" />
                      {t('raceWinnerBanner', { alias: `@${session.winnerAlias}` })}
                    </span>
                    <Button
                      size="sm"
                      variant="primary"
                      className="h-7 gap-1 px-2 text-[11px]"
                      loading={applying}
                      onClick={() => void handleApplyWinner()}
                    >
                      {!applying ? <Play className="h-3 w-3" /> : null}
                      {t('raceApplyWinnerBtn')}
                    </Button>
                    <span className="text-[10.5px] text-[var(--muted)]">
                      {t('raceApplyHint')}
                    </span>
                  </div>
                ) : (
                  <div className="text-[11px] text-[var(--muted)]">
                    {t('raceChooseWinnerHint')}
                  </div>
                )}
                {session.applyError ? (
                  <div className="mt-2 flex items-start gap-1.5 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-1.5 text-[10.5px] leading-4 text-[var(--danger)]">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span className="whitespace-pre-wrap break-words">{session.applyError}</span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}

        <div className="border-t border-[var(--border)] pt-2 text-[10px] leading-4 text-[var(--faint)]">
          {t('racePanelFooter')}
        </div>
      </div>
    </Dialog>
  )
}
