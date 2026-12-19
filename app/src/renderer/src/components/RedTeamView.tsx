import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileDiff,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Swords,
  XCircle
} from 'lucide-react'
import { useI18n } from '@/lib/i18n'
import {
  normalizeReviewFilePath,
  type ReviewAgentRun,
  type ReviewSession,
  type ReviewSeverity
} from '@/lib/agentReview'
import {
  computeMergeGate,
  type BlueTeamAgentRun,
  type BlueVerdict,
  type MergeGate,
  type RedTeamAttack
} from '@/lib/redTeam'
import { cn } from '@/lib/utils'

const SEVERITY_LABEL_KEYS: Record<
  ReviewSeverity,
  'reviewSeverityCritical' | 'reviewSeverityMajor' | 'reviewSeverityMinor' | 'reviewSeverityNit'
> = {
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

const VERDICT_STYLES: Record<BlueVerdict, string> = {
  valid: 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
  false_positive: 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]',
  uncertain: 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
}

const VERDICT_LABEL_KEYS: Record<
  BlueVerdict,
  'redTeamVerdictValid' | 'redTeamVerdictFalsePositive' | 'redTeamVerdictUncertain'
> = {
  valid: 'redTeamVerdictValid',
  false_positive: 'redTeamVerdictFalsePositive',
  uncertain: 'redTeamVerdictUncertain'
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

function agentStatusKey(status: ReviewAgentRun['status'] | BlueTeamAgentRun['status']) {
  if (status === 'skipped') return 'redTeamBlueSkipped' as const
  if (status === 'pending') return 'reviewAgentPending' as const
  if (status === 'running') return 'reviewAgentRunning' as const
  if (status === 'completed') return 'reviewAgentCompleted' as const
  if (status === 'cancelled') return 'reviewAgentCancelled' as const
  return 'reviewAgentFailed' as const
}

function isJumpableFile(file: string): boolean {
  const normalized = normalizeReviewFilePath(file)
  return Boolean(normalized) && !normalized.startsWith('(') && !/unknown/i.test(normalized)
}

function StatusIcon({
  status
}: {
  status: ReviewAgentRun['status'] | BlueTeamAgentRun['status']
}) {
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

function AgentLogCard({
  title,
  status,
  error,
  rawOutput,
  durationMs
}: {
  title: string
  status: ReviewAgentRun['status'] | BlueTeamAgentRun['status']
  error: string
  rawOutput: string
  durationMs: number
}) {
  const { t } = useI18n()
  return (
    <details
      className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-[11px]"
      open={status === 'failed' && Boolean(error)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5">
        <StatusIcon status={status} />
        <span className="truncate font-medium text-[var(--text-strong)]">{title}</span>
        <span className="text-[var(--muted)]">{t(agentStatusKey(status))}</span>
        {durationMs > 0 ? (
          <span className="ml-auto text-[10px] tabular-nums text-[var(--faint)]">
            {formatDurationMs(durationMs)}
          </span>
        ) : null}
      </summary>
      {error ? (
        <div className="mt-1.5 whitespace-pre-wrap break-words text-[10.5px] leading-4 text-[var(--danger)]">
          {error}
        </div>
      ) : null}
      {rawOutput ? (
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--panel-soft)] p-1.5 font-mono text-[10px] leading-4 text-[var(--muted)]">
          {rawOutput}
        </pre>
      ) : null}
    </details>
  )
}

function AttackCard({
  attack,
  session,
  redAgentsCount,
  waitingBlue,
  showBlueBox,
  onJump
}: {
  attack: RedTeamAttack
  session: ReviewSession
  redAgentsCount: number
  waitingBlue: boolean
  showBlueBox: boolean
  onJump: (file: string, line: number | null) => void
}) {
  const { t } = useI18n()
  const red = session.redTeam
  const response = red?.responses[attack.id]
  const jumpable = isJumpableFile(attack.file)
  const location = attack.line ? `${attack.file}:${attack.line}` : attack.file
  return (
    <div
      className={cn(
        'rounded-md border bg-[var(--panel)] p-3',
        attack.severity === 'critical'
          ? 'border-[var(--danger-border)]'
          : 'border-[var(--border)]'
      )}
    >
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            'mt-0.5 inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
            SEVERITY_STYLES[attack.severity]
          )}
        >
          {t(SEVERITY_LABEL_KEYS[attack.severity])}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[12.5px] font-semibold leading-5 text-[var(--text-strong)]">
              {attack.title}
            </span>
            {redAgentsCount > 1 ? (
              <span
                className="rounded-full border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--muted)]"
                title={attack.agents.map((alias) => `@${alias}`).join(' ')}
              >
                {t('reviewVotes', {
                  votes: String(attack.votes),
                  total: String(redAgentsCount)
                })}
              </span>
            ) : null}
            {response ? (
              <span
                className={cn(
                  'inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold',
                  VERDICT_STYLES[response.verdict]
                )}
              >
                {t(VERDICT_LABEL_KEYS[response.verdict])}
              </span>
            ) : waitingBlue ? (
              <span className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                {t('redTeamVerdictWaiting')}
              </span>
            ) : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[10px] text-[var(--faint)]">
            <button
              type="button"
              disabled={!jumpable}
              onClick={() => onJump(attack.file, attack.line)}
              title={jumpable ? t('reviewJumpToDiff') : undefined}
              className="focus-ring code-font inline-flex max-w-full items-center gap-1 truncate rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[11px] text-[var(--text)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-strong)] disabled:cursor-default disabled:opacity-70"
            >
              <FileDiff className="h-3 w-3 shrink-0" />
              <span className="truncate">{location}</span>
            </button>
            {redAgentsCount > 1 ? (
              <span className="truncate">{attack.agents.map((alias) => `@${alias}`).join(' · ')}</span>
            ) : null}
          </div>

          <div className="mt-2.5 space-y-2">
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                {t('redTeamAttackTestLabel')}
              </div>
              <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--panel-soft)] p-2 font-mono text-[10.5px] leading-4 text-[var(--text)]">
                {attack.attack}
              </pre>
            </div>
            {attack.expectedFailure ? (
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                  {t('redTeamExpectedFailureLabel')}
                </div>
                <div className="mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-5 text-[var(--muted)]">
                  {attack.expectedFailure}
                </div>
              </div>
            ) : null}
            {attack.rationale ? (
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                  {t('redTeamRationaleLabel')}
                </div>
                <div className="mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-5 text-[var(--muted)]">
                  {attack.rationale}
                </div>
              </div>
            ) : null}
          </div>

          {response ? (
            <div className="mt-2.5 rounded border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                  {t('redTeamBlueResponseLabel')}
                </span>
                <span
                  className={cn(
                    'inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold',
                    VERDICT_STYLES[response.verdict]
                  )}
                >
                  {t(VERDICT_LABEL_KEYS[response.verdict])}
                </span>
              </div>
              {response.analysis ? (
                <div className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-5 text-[var(--text)]">
                  {response.analysis}
                </div>
              ) : null}
              {response.fix ? (
                <div className="mt-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                    {t('redTeamBlueFixLabel')}
                  </div>
                  <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--panel)] p-2 font-mono text-[10.5px] leading-4 text-[var(--text)]">
                    {response.fix}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : showBlueBox ? (
            waitingBlue ? (
              <div className="mt-2.5 flex items-center gap-2 rounded border border-dashed border-[var(--border-strong)] bg-[var(--panel-soft)] px-2.5 py-2 text-[11px] text-[var(--muted)]">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                <span>{t('redTeamWaitingBlue')}</span>
              </div>
            ) : (
              <div className="mt-2.5 flex items-center gap-2 rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] px-2.5 py-2 text-[11px] text-[var(--warning)]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{t('redTeamNoResponse')}</span>
              </div>
            )
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function RedTeamView({
  session,
  onJump
}: {
  session: ReviewSession
  onJump: (file: string, line: number | null) => void
}) {
  const { t } = useI18n()
  const red = session.redTeam
  if (!red) return null
  const computedGate = computeMergeGate(red.attacks, red.responses)
  const gate: MergeGate = computedGate.gate
  const running = session.status === 'running'
  const completed = session.status === 'completed'
  const blueSkipped = red.blue.status === 'skipped'
  const phaseLabel = running
    ? red.phase === 'red'
      ? t('redTeamPhaseRed')
      : t('redTeamPhaseBlue')
    : t('redTeamPhaseDone')
  const gateLabel =
    gate === 'passed'
      ? t('redTeamGatePassed')
      : gate === 'conditional'
        ? t('redTeamGateConditional')
        : t('redTeamGateBlocked')
  const gateStyle =
    gate === 'passed'
      ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
      : gate === 'conditional'
        ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
        : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
  const blueBoxActive = red.phase !== 'red'

  return (
    <div className="space-y-3">
      {completed ? (
        <div
          className={cn(
            'flex flex-wrap items-center gap-2.5 rounded-md border px-3 py-2.5',
            gateStyle
          )}
        >
          {gate === 'passed' ? (
            <ShieldCheck className="h-5 w-5 shrink-0" />
          ) : gate === 'blocked' ? (
            <ShieldAlert className="h-5 w-5 shrink-0" />
          ) : (
            <AlertTriangle className="h-5 w-5 shrink-0" />
          )}
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold">{gateLabel}</div>
            <div className="mt-0.5 text-[10.5px] leading-4 opacity-85">
              {t('redTeamGateStats', {
                attacks: String(computedGate.attacksTotal),
                unresolved: String(computedGate.unresolvedTotal),
                dismissed: String(computedGate.dismissedTotal),
                unanswered: String(computedGate.unansweredTotal)
              })}
            </div>
          </div>
          {gate === 'blocked' ? (
            <span className="rounded border border-current px-1.5 py-0.5 text-[10px] font-semibold">
              {t('redTeamMergeBlockedHint')}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-strong)]">
            <Swords className="h-3.5 w-3.5 text-[var(--danger)]" />
            {t('redTeamRedLabel')}
          </span>
          {session.agents.map((agent) => (
            <span
              key={agent.alias}
              className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel)] px-1.5 py-0.5 text-[10.5px]"
            >
              {agent.status === 'running' ? (
                <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
              ) : agent.status === 'completed' ? (
                <CheckCircle2 className="h-3 w-3 text-[var(--success)]" />
              ) : agent.status === 'failed' ? (
                <XCircle className="h-3 w-3 text-[var(--danger)]" />
              ) : agent.status === 'cancelled' ? (
                <XCircle className="h-3 w-3 text-[var(--muted)]" />
              ) : (
                <Clock className="h-3 w-3 text-[var(--faint)]" />
              )}
              <span className="font-medium text-[var(--text-strong)]">@{agent.alias}</span>
              <span className="text-[var(--muted)]">{t(agentStatusKey(agent.status))}</span>
            </span>
          ))}
          <span className="mx-1 hidden h-4 w-px bg-[var(--border)] sm:inline-block" />
          <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-strong)]">
            <ShieldCheck className="h-3.5 w-3.5 text-sky-500" />
            {t('redTeamBlueLabel')}
          </span>
          <span className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel)] px-1.5 py-0.5 text-[10.5px]">
            <StatusIcon status={red.blue.status} />
            <span className="font-medium text-[var(--text-strong)]">@{red.blue.alias}</span>
            <span className="text-[var(--muted)]">{t(agentStatusKey(red.blue.status))}</span>
          </span>
        </div>
        <div className="mt-1.5 text-[10.5px] text-[var(--muted)]">
          {phaseLabel}
          {!running && session.status === 'cancelled'
            ? ` · ${t('reviewSessionCancelled')}`
            : !running && session.status === 'failed'
              ? ` · ${t('reviewSessionFailed')}`
              : ''}
        </div>
      </div>

      {session.agents.length > 0 ? (
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
          {session.agents.map((agent) => (
            <AgentLogCard
              key={agent.alias}
              title={`@${agent.alias} · ${t('redTeamRedLabel')}`}
              status={agent.status}
              error={agent.error}
              rawOutput={agent.rawOutput}
              durationMs={agent.durationMs}
            />
          ))}
          <AgentLogCard
            title={`@${red.blue.alias} · ${t('redTeamBlueLabel')}`}
            status={red.blue.status}
            error={red.blue.error}
            rawOutput={red.blue.rawOutput}
            durationMs={red.blue.durationMs}
          />
        </div>
      ) : null}

      {red.attacks.length === 0 ? (
        running ? (
          <div className="flex items-center gap-2 rounded-md border border-dashed border-[var(--border-strong)] bg-[var(--panel-soft)] px-3 py-3 text-xs text-[var(--muted)]">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
            <span>{t('redTeamWaitingAttacks')}</span>
          </div>
        ) : completed ? (
          <div className="rounded-md border border-[var(--success-border)] bg-[var(--success-soft)] px-3 py-5 text-center">
            <ShieldCheck className="mx-auto h-5 w-5 text-[var(--success)]" />
            <div className="mt-1.5 text-xs font-medium text-[var(--success)]">
              {t('redTeamNoAttacksTitle')}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--muted)]">
              {t('redTeamNoAttacksDesc')}
            </div>
          </div>
        ) : session.status === 'cancelled' ? (
          <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-4 text-center text-xs text-[var(--muted)]">
            {t('reviewCancelledNote')}
          </div>
        ) : (
          <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-4 text-center text-xs text-[var(--danger)]">
            {t('reviewFailedNoteTitle')}
          </div>
        )
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--muted)]">
            <span className="font-medium text-[var(--text)]">
              {t('redTeamAttacksTitle', { count: String(red.attacks.length) })}
            </span>
            <span>{t('reviewClickToJumpHint')}</span>
          </div>
          {red.attacks.map((attack) => (
            <AttackCard
              key={attack.id}
              attack={attack}
              session={session}
              redAgentsCount={session.agents.length}
              waitingBlue={running && red.phase === 'blue' && !red.responses[attack.id]}
              showBlueBox={blueBoxActive}
              onJump={onJump}
            />
          ))}
        </div>
      )}

      {completed && blueSkipped && red.attacks.length > 0 && red.responses && Object.keys(red.responses).length === 0 ? (
        <div className="text-[10.5px] text-[var(--muted)]">{t('redTeamBlueUnansweredNote')}</div>
      ) : null}
    </div>
  )
}
