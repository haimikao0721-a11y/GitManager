import type { ReviewAgentRun, ReviewSession } from '@/lib/agentReview'

export const REVIEW_STORAGE_KEY = 'gitmgr.agentReviews.v1'
export const MAX_REVIEW_SESSIONS = 12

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
  return {
    id: item.id,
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
    diffChars: Number.isFinite(item.diffChars) ? Number(item.diffChars) : 0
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

export function persistReviewSessions(sessions: ReviewSession[]): void {
  try {
    window.localStorage.setItem(
      REVIEW_STORAGE_KEY,
      JSON.stringify(sessions.slice(0, MAX_REVIEW_SESSIONS))
    )
  } catch {
    // Ignore storage quota / restrictions.
  }
}
