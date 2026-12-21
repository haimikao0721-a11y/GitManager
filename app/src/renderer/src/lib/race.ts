import type { Language } from '@/types/api'

export type RaceSessionStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type RaceRacerStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
export type RaceFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'binary'

export const MAX_RACE_SESSIONS = 6
export const MAX_RACE_PATCH_CHARS = 80_000
export const MAX_RACE_PREVIEW_CHARS = 14_000
export const MAX_RACE_SUMMARY_CHARS = 4_000
export const MAX_RACE_CHANGED_FILES = 60

export interface RaceChangedFile {
  path: string
  status: RaceFileStatus
  additions: number
  deletions: number
}

export interface RaceRacerRun {
  id: string
  alias: string
  name: string
  extensionId: string
  status: RaceRacerStatus
  taskId?: string
  branch: string
  worktreePath: string
  worktreeRemoved: boolean
  error: string
  summary: string
  durationMs: number
  filesChanged: number
  additions: number
  deletions: number
  changedFiles: RaceChangedFile[]
  diff: string
  diffTruncated: boolean
  /** Full patch kept for applying the winner, capped by MAX_RACE_PATCH_CHARS. */
  patch: string
  patchTruncated: boolean
}

export interface RaceSession {
  id: string
  repoPath: string
  repoName: string
  baseBranch: string
  baseHead: string
  task: string
  createdAt: number
  finishedAt: number
  status: RaceSessionStatus
  racers: RaceRacerRun[]
  winnerId: string
  winnerAlias: string
  winnerChosenAt: number
  appliedRacerId: string
  appliedAt: number
  applyError: string
}

export interface RaceLeaderboardEntry {
  alias: string
  races: number
  wins: number
  winRate: number
}

export interface RacePromptInput {
  task: string
  baseBranch: string
  baseHead: string
  language: Language
}

export function buildRacePrompt(input: RacePromptInput): string {
  const chinese = input.language === 'zh-CN'
  const head = input.baseHead ? ` @ ${input.baseHead.slice(0, 12)}` : ''
  return [
    'You are one racer in a parallel implementation race. You are working inside an isolated git worktree created only for this attempt; other racers work in separate worktrees and cannot affect you.',
    '',
    'Task:',
    input.task.trim(),
    '',
    'Rules:',
    '1. Implement the task end-to-end inside this worktree. Keep changes focused and production-quality.',
    '2. Do NOT create git commits, do NOT switch or create branches, do NOT push, and do NOT modify files outside this worktree. Leave all changes in the working tree.',
    '3. Run relevant tests or builds when possible, but never start long-running watch or dev servers.',
    '4. When finished, reply with a concise summary of what you changed, how you verified it, and any caveats.',
    chinese
      ? '5. Write your final summary in Simplified Chinese.'
      : '5. Write your final summary in English.',
    '',
    `Base branch: ${input.baseBranch || '(detached HEAD)'}${head}`
  ].join('\n')
}

export function sanitizeRaceAlias(alias: string): string {
  const cleaned = alias
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return cleaned || 'agent'
}

export function truncateRaceText(
  raw: string,
  limit: number
): { text: string; truncated: boolean } {
  const text = (raw ?? '').replace(/\r\n/g, '\n').trim()
  if (text.length <= limit) return { text, truncated: false }
  return {
    text: `${text.slice(0, limit)}\n… [truncated ${text.length - limit} chars]`,
    truncated: true
  }
}

export function parseDiffStat(diff: string): {
  changedFiles: RaceChangedFile[]
  fileCount: number
  additions: number
  deletions: number
} {
  const files: RaceChangedFile[] = []
  let current: RaceChangedFile | null = null
  let inHunk = false
  const normalized = (diff ?? '').replace(/\r\n/g, '\n')
  const ensureCurrent = (): RaceChangedFile => {
    if (!current) {
      current = { path: '(unknown)', status: 'modified', additions: 0, deletions: 0 }
      files.push(current)
    }
    return current
  }
  const stripQuoted = (value: string) => value.trim().replace(/^"(.*)"$/, '$1')
  for (const line of normalized.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      const match = /^diff --git a\/(.*?) b\/(.+)$/.exec(line)
      const path = match ? stripQuoted(match[2]) : ''
      current = { path: path || '(unknown)', status: 'modified', additions: 0, deletions: 0 }
      files.push(current)
      continue
    }
    if (line.startsWith('new file mode')) {
      ensureCurrent().status = 'added'
      continue
    }
    if (line.startsWith('deleted file mode')) {
      ensureCurrent().status = 'deleted'
      continue
    }
    if (line.startsWith('rename to ')) {
      const file = ensureCurrent()
      file.status = 'renamed'
      file.path = stripQuoted(line.slice('rename to '.length))
      continue
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      const file = ensureCurrent()
      if (file.status === 'modified') file.status = 'binary'
      continue
    }
    if (line.startsWith('+++ ')) {
      const target = stripQuoted(line.slice(4))
      if (target !== '/dev/null') {
        const file = ensureCurrent()
        const cleaned = target.replace(/^b\//, '')
        if (file.path === '(unknown)' || !file.path) file.path = cleaned
      }
      continue
    }
    if (line.startsWith('--- ')) continue
    if (line.startsWith('@@')) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('+')) {
      ensureCurrent().additions += 1
    } else if (line.startsWith('-')) {
      ensureCurrent().deletions += 1
    }
  }
  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions
    deletions += file.deletions
  }
  return {
    changedFiles: files.slice(0, MAX_RACE_CHANGED_FILES),
    fileCount: files.length,
    additions,
    deletions
  }
}

export function computeRaceLeaderboard(sessions: RaceSession[]): RaceLeaderboardEntry[] {
  const map = new Map<string, { alias: string; races: number; wins: number }>()
  for (const session of sessions) {
    if (session.status !== 'completed' || !session.winnerId) continue
    for (const racer of session.racers) {
      if (racer.status !== 'completed') continue
      const key = racer.alias.toLowerCase()
      const entry = map.get(key) ?? { alias: racer.alias, races: 0, wins: 0 }
      entry.races += 1
      if (session.winnerId === racer.id) entry.wins += 1
      map.set(key, entry)
    }
  }
  return Array.from(map.values())
    .map((entry) => ({
      alias: entry.alias,
      races: entry.races,
      wins: entry.wins,
      winRate: entry.races > 0 ? entry.wins / entry.races : 0
    }))
    .sort(
      (left, right) =>
        right.wins - left.wins ||
        right.winRate - left.winRate ||
        left.alias.localeCompare(right.alias)
    )
}
