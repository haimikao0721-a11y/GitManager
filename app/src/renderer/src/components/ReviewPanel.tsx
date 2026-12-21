import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileDiff,
  FolderGit2,
  GitBranch,
  Loader2,
  Play,
  Scale,
  Swords,
  Trash2,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Button, Dialog, EmptyState, Select } from '@/components/ui'
import { RedTeamView } from '@/components/RedTeamView'
import {
  normalizeReviewFilePath,
  reviewSeverityCounts,
  type ReviewAgentRun,
  type ReviewFinding,
  type ReviewScope,
  type ReviewSession,
  type ReviewSessionStatus,
  type ReviewSeverity
} from '@/lib/agentReview'
import { cn } from '@/lib/utils'

const SEVERITY_LABEL_KEYS: Record<ReviewSeverity, 'reviewSeverityCritical' | 'reviewSeverityMajor' | 'reviewSeverityMinor' | 'reviewSeverityNit'> = {
  critical: 'reviewSeverityCritical',
  major: 'reviewSeverityMajor',
  minor: 'reviewSeverityMinor',
  nit: 'reviewSeverityNit'
}

const SEVERITY_STYLES: Record<ReviewSeverity, string> = {
  critical: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
  major: 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
  minor: 'border-sky-400/30 bg-sky-400/10 text-sky-500',
  nit: 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)]'
}

function scopeLabelKey(scope: ReviewScope) {
  if (scope === 'staged') return 'reviewScopeStaged' as const
  if (scope === 'unstaged') return 'reviewScopeUnstaged' as const
  return 'reviewScopeAll' as const
}

function sessionStatusKey(status: ReviewSessionStatus) {
  if (status === 'running') return 'reviewSessionRunning' as const
  if (status === 'completed') return 'reviewSessionCompleted' as const
  if (status === 'cancelled') return 'reviewSessionCancelled' as const
  return 'reviewSessionFailed' as const
}

function agentStatusKey(status: ReviewAgentRun['status']) {
  if (status === 'pending') return 'reviewAgentPending' as const
  if (status === 'running') return 'reviewAgentRunning' as const
  if (status === 'completed') return 'reviewAgentCompleted' as const
  if (status === 'cancelled') return 'reviewAgentCancelled' as const
  return 'reviewAgentFailed' as const
}

function formatReviewTime(timestamp: number): string {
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

function AgentStatusIcon({ status }: { status: ReviewAgentRun['status'] }) {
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

function isJumpableFile(file: string): boolean {
  const normalized = normalizeReviewFilePath(file)
  return Boolean(normalized) && !normalized.startsWith('(') && !/unknown/i.test(normalized)
}

function isJumpableFinding(finding: ReviewFinding): boolean {
  return isJumpableFile(finding.file)
}

function FindingCard({
  finding,
  session,
  onJump
}: {
  finding: ReviewFinding
  session: ReviewSession
  onJump: (finding: ReviewFinding) => void
}) {
  const { t } = useI18n()
  const jumpable = isJumpableFinding(finding)
  const location = finding.line ? `${finding.file}:${finding.line}` : finding.file
  return (
    <div
      className={cn(
        'rounded-md border bg-[var(--panel)] p-3',
        finding.severity === 'critical'
          ? 'border-[var(--danger-border)]'
          : 'border-[var(--border)]'
      )}
    >
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            'mt-0.5 inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
            SEVERITY_STYLES[finding.severity]
          )}
        >
          {t(SEVERITY_LABEL_KEYS[finding.severity])}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[12.5px] font-semibold leading-5 text-[var(--text-strong)]">
              {finding.title}
            </span>
            {session.agents.length > 1 ? (
              <span
                className="rounded-full border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--muted)]"
                title={finding.agents.map((alias) => `@${alias}`).join(' ')}
              >
                {t('reviewVotes', {
                  votes: String(finding.votes),
                  total: String(session.agents.length)
                })}
              </span>
            ) : null}
          </div>
          {finding.detail ? (
            <div className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-5 text-[var(--muted)]">
              {finding.detail}
            </div>
          ) : null}
          {finding.suggestion ? (
            <div className="mt-2 whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--panel-soft)] px-2 py-1.5 text-[11px] leading-5 text-[var(--text)]">
              <span className="font-medium text-[var(--muted)]">
                {t('reviewSuggestionLabel')}
              </span>
              {finding.suggestion}
            </div>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-[var(--faint)]">
            <button
              type="button"
              disabled={!jumpable}
              onClick={() => onJump(finding)}
              title={jumpable ? t('reviewJumpToDiff') : undefined}
              className="focus-ring code-font inline-flex max-w-full items-center gap-1 truncate rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[11px] text-[var(--text)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-strong)] disabled:cursor-default disabled:opacity-70"
            >
              <FileDiff className="h-3 w-3 shrink-0" />
              <span className="truncate">{location}</span>
            </button>
            {session.agents.length > 1 ? (
              <span className="truncate">
                {finding.agents.map((alias) => `@${alias}`).join(' · ')}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

export function ReviewPanel() {
  const { t, language } = useI18n()
  const open = useAppStore((state) => state.reviewPanelOpen)
  const sessions = useAppStore((state) => state.reviewSessions)
  const activeId = useAppStore((state) => state.activeReviewId)
  const setReviewPanelOpen = useAppStore((state) => state.setReviewPanelOpen)
  const setActiveReviewSession = useAppStore((state) => state.setActiveReviewSession)
  const removeReviewSession = useAppStore((state) => state.removeReviewSession)
  const startReviewRun = useAppStore((state) => state.startReviewRun)
  const startRedTeamRun = useAppStore((state) => state.startRedTeamRun)
  const cancelReviewRun = useAppStore((state) => state.cancelReviewRun)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const repos = useAppStore((state) => state.repos)
  const toast = useAppStore((state) => state.toast)
  const [starting, setStarting] = useState(false)
  const [startingRed, setStartingRed] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const session = useMemo(
    () => sessions.find((item) => item.id === activeId) ?? sessions[0] ?? null,
    [sessions, activeId]
  )
  const running = Boolean(session && session.status === 'running')
  const anyRunning = sessions.some((item) => item.status === 'running')

  useEffect(() => {
    if (!open || !running) return
    setNowTick(Date.now())
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, running])

  const startNewReview = () => {
    if (starting || anyRunning) return
    if (!selectedRepoPath) {
      toast('error', t('reviewNoRepo'))
      return
    }
    setStarting(true)
    const repo = repos.find((item) => item.path === selectedRepoPath)
    void startReviewRun({
      repoPath: selectedRepoPath,
      branch: repo?.branch,
      scope: 'all',
      language
    })
      .catch((error) => {
        toast('error', t('reviewStartFailed'), error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        setStarting(false)
      })
  }

  const startNewRedTeam = () => {
    if (startingRed || anyRunning) return
    if (!selectedRepoPath) {
      toast('error', t('reviewNoRepo'))
      return
    }
    setStartingRed(true)
    const repo = repos.find((item) => item.path === selectedRepoPath)
    void startRedTeamRun({
      repoPath: selectedRepoPath,
      branch: repo?.branch,
      scope: 'all',
      language
    })
      .catch((error) => {
        toast('error', t('redTeamStartFailed'), error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        setStartingRed(false)
      })
  }

  const jumpToLocation = async (rawFile: string, line: number | null) => {
    if (!session || !isJumpableFile(rawFile)) return
    const state = useAppStore.getState()
    const file = normalizeReviewFilePath(rawFile)
    let mode: 'staged' | 'unstaged' = session.scope === 'staged' ? 'staged' : 'unstaged'
    if (session.scope === 'all') {
      const currentStatus = state.selectedRepoPath === session.repoPath ? state.status : null
      const target = file.toLowerCase()
      const statusFile = currentStatus?.files.find(
        (entry) => normalizeReviewFilePath(entry.path).toLowerCase() === target
      )
      if (statusFile) mode = statusFile.staged && !statusFile.unstaged ? 'staged' : 'unstaged'
    }
    if (state.selectedRepoPath !== session.repoPath) {
      try {
        await state.selectRepo(session.repoPath)
      } catch {
        // WorkspacePage will still try to open the diff if the repo is loadable.
      }
    }
    const latest = useAppStore.getState()
    latest.setActivePage('workspace')
    latest.requestReviewDiffJump({
      repoPath: session.repoPath,
      file,
      line,
      mode
    })
    latest.setReviewPanelOpen(false)
  }

  const counts = session ? reviewSeverityCounts(session.findings) : null
  const completedAgents = session
    ? session.agents.filter((agent) => agent.status === 'completed').length
    : 0
  const elapsedMs = session
    ? running
      ? Math.max(0, nowTick - session.createdAt)
      : Math.max(0, session.finishedAt - session.createdAt)
    : 0

  return (
    <Dialog
      open={open}
      onOpenChange={setReviewPanelOpen}
      title={t('reviewPanelTitle')}
      description={t('reviewPanelDesc')}
      width="max-w-[min(1080px,96vw)]"
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={anyRunning || starting || startingRed || !selectedRepoPath}
            loading={starting && !anyRunning}
            onClick={startNewReview}
          >
            <Scale className="h-3.5 w-3.5" />
            {anyRunning || starting ? t('reviewRunningShort') : t('reviewNewBtn')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={anyRunning || starting || startingRed || !selectedRepoPath}
            loading={startingRed && !anyRunning}
            onClick={startNewRedTeam}
          >
            <Swords className="h-3.5 w-3.5" />
            {t('redTeamNewBtn')}
          </Button>
          {session && running ? (
            <Button size="sm" variant="ghost" onClick={() => cancelReviewRun(session.id)}>
              <XCircle className="h-3.5 w-3.5" />
              {t('reviewCancelBtn')}
            </Button>
          ) : null}
          {session && !running ? (
            <Button size="sm" variant="ghost" onClick={() => removeReviewSession(session.id)}>
              <Trash2 className="h-3.5 w-3.5" />
              {t('reviewDeleteBtn')}
            </Button>
          ) : null}
          {sessions.length > 0 ? (
            <Select
              aria-label={t('reviewHistoryAria')}
              value={session?.id ?? ''}
              onChange={(event) => setActiveReviewSession(event.target.value)}
              className="ml-auto h-8 w-[min(380px,100%)] text-[11px]"
            >
              {sessions.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {index === 0 ? `${t('reviewLatestTag')} · ` : ''}
                  {item.kind === 'redteam'
                    ? `[${t('reviewKindRedTeamShort')}] `
                    : `[${t('reviewKindReviewShort')}] `}
                  {formatReviewTime(item.createdAt)} · {item.repoName} ·{' '}
                  {t(scopeLabelKey(item.scope))} · {t(sessionStatusKey(item.status))}
                </option>
              ))}
            </Select>
          ) : null}
        </div>

        {!session ? (
          <EmptyState
            icon={<Scale className="h-5 w-5" />}
            title={t('reviewEmptyTitle')}
            description={t('reviewEmptyDesc')}
            action={
              <Button
                variant="primary"
                loading={starting}
                disabled={!selectedRepoPath}
                onClick={startNewReview}
              >
                <Play className="h-3.5 w-3.5" />
                {t('reviewStartBtn')}
              </Button>
            }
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
                {session.branch ? (
                  <span className="code-font inline-flex items-center gap-1">
                    <GitBranch className="h-3 w-3" />
                    {session.branch}
                  </span>
                ) : null}
                <span>· {t(scopeLabelKey(session.scope))}</span>
                <span>· {formatReviewTime(session.createdAt)}</span>
                {elapsedMs > 0 ? <span>· {formatDurationMs(elapsedMs)}</span> : null}
                {session.kind === 'redteam' && session.redTeam ? (
                  <span className="ml-auto tabular-nums">
                    {t('redTeamMetaSummary', {
                      attacks: String(session.redTeam.attacks.length),
                      blue: `@${session.redTeam.blue.alias}`
                    })}
                  </span>
                ) : (
                  <span className="ml-auto tabular-nums">
                    {t('reviewJudgeSummary', {
                      completed: String(completedAgents),
                      total: String(session.agents.length),
                      count: String(counts?.total ?? 0)
                    })}
                  </span>
                )}
              </div>
              {counts && session.kind !== 'redteam' && counts.total > 0 ? (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {(['critical', 'major', 'minor', 'nit'] as ReviewSeverity[])
                    .filter((severity) => counts[severity] > 0)
                    .map((severity) => (
                      <span
                        key={severity}
                        className={cn(
                          'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium',
                          SEVERITY_STYLES[severity]
                        )}
                      >
                        {t(SEVERITY_LABEL_KEYS[severity])} {counts[severity]}
                      </span>
                    ))}
                </div>
              ) : null}
              {session.diffTruncated ? (
                <div className="mt-2 flex items-start gap-1.5 text-[10.5px] leading-4 text-[var(--warning)]">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>{t('reviewDiffTruncatedNote', { chars: String(session.diffChars) })}</span>
                </div>
              ) : null}
            </div>

            {session.kind === 'redteam' && session.redTeam ? (
              <RedTeamView
                session={session}
                onJump={(file, line) => void jumpToLocation(file, line)}
              />
            ) : (
              <>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
              {session.agents.map((agent) => (
                <details
                  key={agent.alias}
                  className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-[11px]"
                  open={agent.status === 'failed' && Boolean(agent.error)}
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1.5">
                    <AgentStatusIcon status={agent.status} />
                    <span className="font-medium text-[var(--text-strong)]">@{agent.alias}</span>
                    <span className="text-[var(--muted)]">{t(agentStatusKey(agent.status))}</span>
                    {agent.status === 'completed' ? (
                      <span className="ml-auto text-[10px] text-[var(--faint)]">
                        {t('reviewAgentFindings', { count: String(agent.findings.length) })}
                      </span>
                    ) : null}
                    {agent.durationMs > 0 ? (
                      <span
                        className={cn(
                          'text-[10px] tabular-nums text-[var(--faint)]',
                          agent.status !== 'completed' && 'ml-auto'
                        )}
                      >
                        {formatDurationMs(agent.durationMs)}
                      </span>
                    ) : null}
                  </summary>
                  {agent.error ? (
                    <div className="mt-1.5 whitespace-pre-wrap break-words text-[10.5px] leading-4 text-[var(--danger)]">
                      {agent.error}
                    </div>
                  ) : null}
                  {agent.rawOutput ? (
                    <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--panel-soft)] p-1.5 font-mono text-[10px] leading-4 text-[var(--muted)]">
                      {agent.rawOutput}
                    </pre>
                  ) : null}
                </details>
              ))}
            </div>

            {running ? (
              <div className="flex items-center gap-2 rounded-md border border-dashed border-[var(--border-strong)] bg-[var(--panel-soft)] px-3 py-3 text-xs text-[var(--muted)]">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
                <span>
                  {t('reviewRunningNote', {
                    done: String(completedAgents),
                    total: String(session.agents.length)
                  })}
                </span>
              </div>
            ) : null}

            {!running && session.findings.length === 0 ? (
              <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-5 text-center">
                {session.status === 'completed' ? (
                  <>
                    <CheckCircle2 className="mx-auto h-5 w-5 text-[var(--success)]" />
                    <div className="mt-1.5 text-xs font-medium text-[var(--text-strong)]">
                      {t('reviewNoFindingsTitle')}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                      {t('reviewNoFindingsDesc')}
                    </div>
                  </>
                ) : session.status === 'cancelled' ? (
                  <div className="text-xs text-[var(--muted)]">{t('reviewCancelledNote')}</div>
                ) : (
                  <>
                    <AlertTriangle className="mx-auto h-5 w-5 text-[var(--danger)]" />
                    <div className="mt-1.5 text-xs font-medium text-[var(--text-strong)]">
                      {t('reviewFailedNoteTitle')}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                      {t('reviewFailedNoteDesc')}
                    </div>
                  </>
                )}
              </div>
            ) : null}

            {session.findings.length > 0 ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--muted)]">
                  <span className="font-medium text-[var(--text)]">
                    {t('reviewFindingsTitle', { count: String(session.findings.length) })}
                  </span>
                  <span>{t('reviewClickToJumpHint')}</span>
                </div>
                {session.findings.map((finding) => (
                  <FindingCard
                    key={finding.id}
                    finding={finding}
                    session={session}
                    onJump={(target) => void jumpToLocation(target.file, target.line)}
                  />
                ))}
              </div>
            ) : null}
              </>
            )}
          </>
        )}

        <div className="border-t border-[var(--border)] pt-2 text-[10px] leading-4 text-[var(--faint)]">
          {t('reviewPanelFooter')}
        </div>
      </div>
    </Dialog>
  )
}
