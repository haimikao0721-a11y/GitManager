import type { ReviewAgentRun, ReviewSession } from '@/lib/agentReview'
import {
  computeMergeGate,
  type BlueAttackResponse,
  type BlueTeamAgentRun,
  type MergeGate,
  type RedTeamAttack,
  type RedTeamPhase,
  type RedTeamState
} from '@/lib/redTeam'

export const REVIEW_STORAGE_KEY = 'gitmgr.agentReviews.v1'
export const MAX_REVIEW_SESSIONS = 12

function sanitizeRedTeam(raw: unknown, stale: boolean): RedTeamState {
  const data =
    raw && typeof raw === 'object' ? (raw as Partial<RedTeamState>) : ({} as Partial<RedTeamState>)
  const blueRaw =
    data.blue && typeof data.blue === 'object'
      ? (data.blue as Partial<BlueTeamAgentRun>)
      : ({} as Partial<BlueTeamAgentRun>)
  const allowedBlue = ['pending', 'running', 'completed', 'failed', 'cancelled', 'skipped']
  const rawBlueStatus = String(blueRaw.status ?? '')
  let blueStatus: BlueTeamAgentRun['status'] = allowedBlue.includes(rawBlueStatus)
    ? (rawBlueStatus as BlueTeamAgentRun['status'])
    : 'failed'
  if (stale && (blueStatus === 'pending' || blueStatus === 'running')) blueStatus = 'cancelled'
  const attacks = Array.isArray(data.attacks)
    ? (data.attacks as unknown[]).filter(
        (attack) =>
          attack &&
          typeof attack === 'object' &&
          typeof (attack as Partial<RedTeamAttack>).id === 'string' &&
          typeof (attack as Partial<RedTeamAttack>).title === 'string'
      )
    : []
  const responses: Record<string, BlueAttackResponse> = {}
  if (data.responses && typeof data.responses === 'object' && !Array.isArray(data.responses)) {
    for (const [key, value] of Object.entries(data.responses)) {
      if (!value || typeof value !== 'object') continue
      const response = value as Partial<BlueAttackResponse>
      const verdict =
        response.verdict === 'valid' ||
        response.verdict === 'false_positive' ||
        response.verdict === 'uncertain'
          ? response.verdict
          : 'uncertain'
      responses[key] = {
        verdict,
        analysis: typeof response.analysis === 'string' ? response.analysis : '',
        fix: typeof response.fix === 'string' ? response.fix : ''
      }
    }
  }
  let phase: RedTeamPhase =
    data.phase === 'red' || data.phase === 'blue' || data.phase === 'done' ? data.phase : 'done'
  if (stale) phase = 'done'
  const computedGate = computeMergeGate(attacks as RedTeamAttack[], responses).gate
  const gate: MergeGate =
    data.gate === 'passed' || data.gate === 'conditional' || data.gate === 'blocked'
      ? data.gate
      : computedGate
  return {
    blue: {
      alias: typeof blueRaw.alias === 'string' ? blueRaw.alias : '',
      name: typeof blueRaw.name === 'string' ? blueRaw.name : '',
      extensionId: typeof blueRaw.extensionId === 'string' ? blueRaw.extensionId : '',
      status: blueStatus,
      taskId: typeof blueRaw.taskId === 'string' ? blueRaw.taskId : undefined,
      error: typeof blueRaw.error === 'string' ? blueRaw.error : '',
      rawOutput: typeof blueRaw.rawOutput === 'string' ? blueRaw.rawOutput : '',
      durationMs: Number.isFinite(blueRaw.durationMs) ? Number(blueRaw.durationMs) : 0
    },
    attacks: attacks as RedTeamAttack[],
    responses,
    gate,
    phase
  }
}

function sanitizeAgent(raw: unknown, stale: boolean): ReviewAgentRun | null {
  if (!raw || typeof raw !== 'object') return null
  const agent = raw as Partial<ReviewAgentRun>
  if (typeof agent.alias !== 'string' || !agent.alias.trim()) return null
  const rawStatus = String(agent.status ?? '')
  const allowed = ['pending', 'running', 'completed', 'failed', 'cancelled']
  let status: ReviewAgentRun['status'] = allowed.includes(rawStatus)
    ? (rawStatus as ReviewAgentRun['status'])
    : 'failed'
  if (stale && (status === 'pending' || status === 'running')) status = 'cancelled'
  return {
    alias: agent.alias,
    name: typeof agent.name === 'string' ? agent.name : '',
    extensionId: typeof agent.extensionId === 'string' ? agent.extensionId : '',
    status,
    taskId: typeof agent.taskId === 'string' ? agent.taskId : undefined,
    findings: Array.isArray(agent.findings) ? agent.findings : [],
    error: typeof agent.error === 'string' ? agent.error : '',
    rawOutput: typeof agent.rawOutput === 'string' ? agent.rawOutput : '',
    durationMs: Number.isFinite(agent.durationMs) ? Number(agent.durationMs) : 0
  }
}

function sanitizeSession(raw: unknown): ReviewSession | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<ReviewSession>
  if (
    typeof item.id !== 'string' ||
    typeof item.repoPath !== 'string' ||
    !Array.isArray(item.agents) ||
    !Array.isArray(item.findings)
  ) {
    return null
  }
  const stale = item.status === 'running'
  const rawStatus = String(item.status ?? '')
  const status: ReviewSession['status'] = stale
    ? 'cancelled'
    : rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'cancelled'
      ? rawStatus
      : 'failed'
  const scope =
    item.scope === 'staged' || item.scope === 'unstaged' ? item.scope : ('all' as const)
  const kind = item.kind === 'redteam' ? ('redteam' as const) : ('review' as const)
  return {
    id: item.id,
    kind,
    repoPath: item.repoPath,
    repoName:
      typeof item.repoName === 'string' && item.repoName
        ? item.repoName
        : item.repoPath.split(/[\\/]/).pop() || item.repoPath,
    branch: typeof item.branch === 'string' ? item.branch : '',
    scope,
    createdAt: Number.isFinite(item.createdAt) ? Number(item.createdAt) : Date.now(),
    finishedAt: Number.isFinite(item.finishedAt) ? Number(item.finishedAt) : 0,
    status,
    agents: item.agents
      .map((agent) => sanitizeAgent(agent, stale))
      .filter((agent): agent is ReviewAgentRun => Boolean(agent)),
    findings: item.findings.filter(
      (finding) =>
        finding &&
        typeof finding === 'object' &&
        typeof finding.id === 'string' &&
        typeof finding.title === 'string' &&
        typeof finding.file === 'string'
    ),
    diffTruncated: Boolean(item.diffTruncated),
    changedFiles: Array.isArray(item.changedFiles)
      ? item.changedFiles.filter((entry): entry is string => typeof entry === 'string')
      : [],
    diffChars: Number.isFinite(item.diffChars) ? Number(item.diffChars) : 0,
    ...(kind === 'redteam' ? { redTeam: sanitizeRedTeam(item.redTeam, stale) } : {})
  }
}

export function loadReviewSessions(): ReviewSession[] {
  try {
    const raw = window.localStorage.getItem(REVIEW_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(sanitizeSession)
      .filter((session): session is ReviewSession => Boolean(session))
      .slice(0, MAX_REVIEW_SESSIONS)
  } catch {
    return []
  }
}

let pendingReviewArtifactSync: ReviewSession[] | null = null
let reviewArtifactSyncTimer: number | null = null

function buildReviewArtifacts(sessions: ReviewSession[]) {
  return sessions.slice(0, MAX_REVIEW_SESSIONS).map((session) => {
    const kind = session.kind === 'redteam' ? 'redteam' : 'review'
    const agents = session.agents ?? []
    const aliases = agents.map((agent) => agent.alias).filter(Boolean)
    const gate = kind === 'redteam' ? String(session.redTeam?.gate ?? '') : ''
    const tags: Array<{ namespace: string; value: string }> = [
      { namespace: 'kind', value: kind },
      { namespace: 'repo', value: session.repoPath },
      { namespace: 'status', value: session.status }
    ]
    for (const alias of aliases.slice(0, 8)) {
      tags.push({ namespace: 'alias', value: alias })
    }
    if (gate) tags.push({ namespace: 'verdict', value: gate })
    if (kind === 'redteam' && session.redTeam) {
      const attacks = session.redTeam.attacks ?? []
      const responses = session.redTeam.responses ?? {}
      const counts = { valid: 0, false_positive: 0, uncertain: 0 }
      for (const attack of attacks) {
        const verdict = responses[attack.id]?.verdict
        if (verdict === 'valid' || verdict === 'false_positive' || verdict === 'uncertain') {
          counts[verdict] += 1
        }
      }
      tags.push({ namespace: 'verify', value: `valid:${counts.valid}` })
      tags.push({ namespace: 'verify', value: `false_positive:${counts.false_positive}` })
      tags.push({ namespace: 'verify', value: `uncertain:${counts.uncertain}` })
    }
    const summary =
      kind === 'redteam'
        ? `redteam ${session.scope} · agents=${aliases.join(',')} · gate=${gate || 'none'} · findings=${(session.findings ?? []).length} · files=${(session.changedFiles ?? []).length}`
        : `review ${session.scope} · agents=${aliases.join(',')} · findings=${(session.findings ?? []).length} · files=${(session.changedFiles ?? []).length}`
    return {
      id: `${kind}:${session.id}`,
      kind,
      title: `${kind} · ${session.repoName} · ${session.scope}`,
      summary,
      status: session.status,
      verdict: gate,
      authorType: 'agent',
      authorAlias: aliases[0] ?? '',
      authorExtensionId: agents[0]?.extensionId ?? '',
      repoPath: session.repoPath,
      createdAt: session.createdAt || Date.now(),
      tags
    }
  })
}

function scheduleReviewArtifactSync(sessions: ReviewSession[]): void {
  try {
    if (typeof window === 'undefined' || typeof window.api?.invoke !== 'function') return
    pendingReviewArtifactSync = sessions.slice(0, MAX_REVIEW_SESSIONS)
    if (reviewArtifactSyncTimer !== null) window.clearTimeout(reviewArtifactSyncTimer)
    reviewArtifactSyncTimer = window.setTimeout(() => {
      reviewArtifactSyncTimer = null
      const latest = pendingReviewArtifactSync
      pendingReviewArtifactSync = null
      if (!latest) return
      void window.api
        .invoke('agent.artifact.sync', { artifacts: buildReviewArtifacts(latest) })
        .catch(() => {})
    }, 300)
  } catch {
    // Mirroring review history into the core index is best-effort.
  }
}

export function persistReviewSessions(sessions: ReviewSession[]): void {
  try {
    window.localStorage.setItem(
      REVIEW_STORAGE_KEY,
      JSON.stringify(sessions.slice(0, MAX_REVIEW_SESSIONS))
    )
  } catch {
    // Ignore storage quota / restrictions.
  }
  scheduleReviewArtifactSync(sessions)
}
