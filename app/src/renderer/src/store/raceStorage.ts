import {
  MAX_RACE_SESSIONS,
  type RaceChangedFile,
  type RaceRacerRun,
  type RaceSession
} from '@/lib/race'

export const RACE_STORAGE_KEY = 'gitmgr.worktreeRaces.v1'

const RACER_STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled']
const SESSION_STATUSES = ['running', 'completed', 'failed', 'cancelled']
const FILE_STATUSES = ['added', 'modified', 'deleted', 'renamed', 'binary']

function sanitizeChangedFiles(raw: unknown): RaceChangedFile[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(
      (item) =>
        item && typeof item === 'object' && typeof (item as RaceChangedFile).path === 'string'
    )
    .map((item) => {
      const file = item as Partial<RaceChangedFile>
      return {
        path: String(file.path ?? ''),
        status: FILE_STATUSES.includes(String(file.status))
          ? (file.status as RaceChangedFile['status'])
          : 'modified',
        additions: Number.isFinite(file.additions) ? Number(file.additions) : 0,
        deletions: Number.isFinite(file.deletions) ? Number(file.deletions) : 0
      }
    })
    .slice(0, 60)
}

function sanitizeRacer(raw: unknown, stale: boolean): RaceRacerRun | null {
  if (!raw || typeof raw !== 'object') return null
  const racer = raw as Partial<RaceRacerRun>
  if (typeof racer.id !== 'string' || typeof racer.alias !== 'string' || !racer.alias.trim()) {
    return null
  }
  const rawStatus = String(racer.status ?? '')
  let status = RACER_STATUSES.includes(rawStatus)
    ? (rawStatus as RaceRacerRun['status'])
    : 'failed'
  if (stale && (status === 'pending' || status === 'running')) status = 'cancelled'
  return {
    id: racer.id,
    alias: racer.alias,
    name: typeof racer.name === 'string' ? racer.name : '',
    extensionId: typeof racer.extensionId === 'string' ? racer.extensionId : '',
    status,
    taskId: typeof racer.taskId === 'string' ? racer.taskId : undefined,
    branch: typeof racer.branch === 'string' ? racer.branch : '',
    worktreePath: typeof racer.worktreePath === 'string' ? racer.worktreePath : '',
    worktreeRemoved: Boolean(racer.worktreeRemoved),
    error: typeof racer.error === 'string' ? racer.error : '',
    summary: typeof racer.summary === 'string' ? racer.summary : '',
    durationMs: Number.isFinite(racer.durationMs) ? Number(racer.durationMs) : 0,
    filesChanged: Number.isFinite(racer.filesChanged) ? Number(racer.filesChanged) : 0,
    additions: Number.isFinite(racer.additions) ? Number(racer.additions) : 0,
    deletions: Number.isFinite(racer.deletions) ? Number(racer.deletions) : 0,
    changedFiles: sanitizeChangedFiles(racer.changedFiles),
    diff: typeof racer.diff === 'string' ? racer.diff : '',
    diffTruncated: Boolean(racer.diffTruncated),
    patch: typeof racer.patch === 'string' ? racer.patch : '',
    patchTruncated: Boolean(racer.patchTruncated)
  }
}

function sanitizeSession(raw: unknown): RaceSession | null {
  if (!raw || typeof raw !== 'object') return null
  const session = raw as Partial<RaceSession>
  if (
    typeof session.id !== 'string' ||
    typeof session.repoPath !== 'string' ||
    typeof session.task !== 'string' ||
    !Array.isArray(session.racers)
  ) {
    return null
  }
  const stale = session.status === 'running'
  const rawStatus = String(session.status ?? '')
  const status = stale
    ? 'cancelled'
    : SESSION_STATUSES.includes(rawStatus)
      ? (rawStatus as RaceSession['status'])
      : 'failed'
  const racers = session.racers
    .map((racer) => sanitizeRacer(racer, stale))
    .filter((racer): racer is RaceRacerRun => Boolean(racer))
  const winnerId =
    typeof session.winnerId === 'string' && racers.some((racer) => racer.id === session.winnerId)
      ? session.winnerId
      : ''
  return {
    id: session.id,
    repoPath: session.repoPath,
    repoName:
      typeof session.repoName === 'string' && session.repoName
        ? session.repoName
        : session.repoPath.split(/[\\/]/).pop() || session.repoPath,
    baseBranch: typeof session.baseBranch === 'string' ? session.baseBranch : '',
    baseHead: typeof session.baseHead === 'string' ? session.baseHead : '',
    task: session.task,
    createdAt: Number.isFinite(session.createdAt) ? Number(session.createdAt) : Date.now(),
    finishedAt: Number.isFinite(session.finishedAt) ? Number(session.finishedAt) : 0,
    status,
    racers,
    winnerId,
    winnerAlias:
      typeof session.winnerAlias === 'string' && winnerId ? session.winnerAlias : '',
    winnerChosenAt: Number.isFinite(session.winnerChosenAt) ? Number(session.winnerChosenAt) : 0,
    appliedRacerId:
      typeof session.appliedRacerId === 'string' ? session.appliedRacerId : '',
    appliedAt: Number.isFinite(session.appliedAt) ? Number(session.appliedAt) : 0,
    applyError: typeof session.applyError === 'string' ? session.applyError : ''
  }
}

export function loadRaceSessions(): RaceSession[] {
  try {
    const raw = window.localStorage.getItem(RACE_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(sanitizeSession)
      .filter((session): session is RaceSession => Boolean(session))
      .slice(0, MAX_RACE_SESSIONS)
  } catch {
    return []
  }
}

let pendingRaceArtifactSync: RaceSession[] | null = null
let raceArtifactSyncTimer: number | null = null

function buildRaceArtifacts(sessions: RaceSession[]) {
  return sessions.slice(0, MAX_RACE_SESSIONS).map((session) => {
    const racers = session.racers ?? []
    const tags: Array<{ namespace: string; value: string }> = [
      { namespace: 'kind', value: 'race' },
      { namespace: 'repo', value: session.repoPath },
      { namespace: 'status', value: session.status }
    ]
    for (const racer of racers.slice(0, 8)) {
      tags.push({ namespace: 'alias', value: racer.alias })
      tags.push({ namespace: 'racer', value: `${racer.alias}:${racer.status}` })
    }
    if (session.winnerAlias) tags.push({ namespace: 'verdict', value: `winner:${session.winnerAlias}` })
    const winner = session.winnerAlias || 'none'
    const summary = `race · racers=${racers.map((racer) => racer.alias).join(',')} · winner=${winner} · base=${session.baseBranch}`
    return {
      id: `race:${session.id}`,
      kind: 'race',
      title: `race · ${session.repoName} · ${session.task}`,
      summary,
      status: session.status,
      verdict: session.winnerAlias ? `winner:${session.winnerAlias}` : '',
      authorType: 'agent',
      authorAlias: session.winnerAlias || racers[0]?.alias || '',
      authorExtensionId: racers[0]?.extensionId || '',
      repoPath: session.repoPath,
      createdAt: session.createdAt || Date.now(),
      tags
    }
  })
}

function scheduleRaceArtifactSync(sessions: RaceSession[]): void {
  try {
    if (typeof window === 'undefined' || typeof window.api?.invoke !== 'function') return
    pendingRaceArtifactSync = sessions.slice(0, MAX_RACE_SESSIONS)
    if (raceArtifactSyncTimer !== null) window.clearTimeout(raceArtifactSyncTimer)
    raceArtifactSyncTimer = window.setTimeout(() => {
      raceArtifactSyncTimer = null
      const latest = pendingRaceArtifactSync
      pendingRaceArtifactSync = null
      if (!latest) return
      void window.api
        .invoke('agent.artifact.sync', { artifacts: buildRaceArtifacts(latest) })
        .catch(() => {})
    }, 300)
  } catch {
    // Mirroring race history into the core index is best-effort.
  }
}

export function persistRaceSessions(sessions: RaceSession[]): void {
  try {
    window.localStorage.setItem(
      RACE_STORAGE_KEY,
      JSON.stringify(sessions.slice(0, MAX_RACE_SESSIONS))
    )
  } catch {
    // Ignore storage quota / restrictions; the live session still works in memory.
  }
  scheduleRaceArtifactSync(sessions)
}
