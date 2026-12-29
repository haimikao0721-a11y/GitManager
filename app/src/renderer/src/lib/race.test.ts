import { describe, expect, it } from 'vitest'
import {
  buildRacePrompt,
  computeRaceLeaderboard,
  parseDiffStat,
  sanitizeRaceAlias,
  truncateRaceText,
  type RaceRacerRun,
  type RaceSession
} from '@/lib/race'

function racer(overrides: Partial<RaceRacerRun>): RaceRacerRun {
  return {
    id: 'racer-1',
    alias: 'mock',
    name: 'Mock ACP',
    extensionId: 'mock',
    status: 'completed',
    branch: '',
    worktreePath: '',
    worktreeRemoved: false,
    error: '',
    summary: '',
    durationMs: 0,
    filesChanged: 0,
    additions: 0,
    deletions: 0,
    changedFiles: [],
    diff: '',
    diffTruncated: false,
    patch: '',
    patchTruncated: false,
    ...overrides
  }
}

function session(overrides: Partial<RaceSession>): RaceSession {
  return {
    id: 'race-1',
    repoPath: 'E:\\repo',
    repoName: 'repo',
    baseBranch: 'main',
    baseHead: 'abc123',
    task: 'do it',
    status: 'completed',
    racers: [],
    winnerId: '',
    winnerAlias: '',
    winnerChosenAt: 0,
    appliedRacerId: '',
    appliedAt: 0,
    applyError: '',
    createdAt: 0,
    finishedAt: 0,
    ...overrides
  }
}

describe('race helpers', () => {
  it('sanitizes aliases and truncates long text with a marker', () => {
    expect(sanitizeRaceAlias('  @Agent/One!! ')).toBe('agent-one')
    expect(sanitizeRaceAlias('')).toBe('agent')
    expect(truncateRaceText('short', 10)).toEqual({ text: 'short', truncated: false })
    const truncated = truncateRaceText('0123456789abcdef', 10)
    expect(truncated.truncated).toBe(true)
    expect(truncated.text).toBe('0123456789\n… [truncated 6 chars]')
  })

  it('parses unified diff stats for added, modified, deleted, renamed and binary files', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/a.ts',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+two',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1,2 +1,1 @@',
      '-old',
      '+new',
      'diff --git a/c.ts b/c.ts',
      'deleted file mode 100644',
      '--- a/c.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/old.ts b/new.ts',
      'rename to new.ts',
      'diff --git a/bin.png b/bin.png',
      'Binary files a/bin.png and b/bin.png differ'
    ].join('\n')
    const stat = parseDiffStat(diff)
    expect(stat.fileCount).toBe(5)
    expect(stat.additions).toBe(3)
    expect(stat.deletions).toBe(2)
    expect(stat.changedFiles.map((file) => file.status)).toEqual([
      'added',
      'modified',
      'deleted',
      'renamed',
      'binary'
    ])
    expect(stat.changedFiles[3].path).toBe('new.ts')
  })

  it('computes a leaderboard from completed races only', () => {
    const leaderboard = computeRaceLeaderboard([
      session({
        id: 'r1',
        winnerId: 'a1',
        racers: [
          racer({ id: 'a1', alias: 'cursor', status: 'completed' }),
          racer({ id: 'b1', alias: 'opencode', status: 'completed' })
        ]
      }),
      session({
        id: 'r2',
        winnerId: 'a2',
        racers: [
          racer({ id: 'a2', alias: 'cursor', status: 'completed' }),
          racer({ id: 'b2', alias: 'opencode', status: 'completed' })
        ]
      }),
      session({
        id: 'r3',
        winnerId: 'a3',
        racers: [
          racer({ id: 'a3', alias: 'opencode', status: 'completed' }),
          racer({ id: 'b3', alias: 'cursor', status: 'completed' })
        ]
      }),
      session({ id: 'r4', status: 'running', winnerId: 'x', racers: [racer({ id: 'x' })] })
    ])
    expect(leaderboard).toHaveLength(2)
    expect(leaderboard[0]).toMatchObject({
      alias: 'cursor',
      races: 3,
      wins: 2
    })
    expect(leaderboard[0].winRate).toBeCloseTo(2 / 3)
    expect(leaderboard[1]).toMatchObject({ alias: 'opencode', races: 3, wins: 1 })
  })

  it('builds a race prompt with rules and language instruction', () => {
    const zh = buildRacePrompt({
      task: '修复登录',
      baseBranch: 'main',
      baseHead: '0123456789abcdef',
      language: 'zh-CN'
    })
    expect(zh).toContain('修复登录')
    expect(zh).toContain('do NOT push')
    expect(zh).toContain('@ 0123456789ab')
    expect(zh).toContain('Simplified Chinese')
    const en = buildRacePrompt({
      task: 'fix login',
      baseBranch: '',
      baseHead: '',
      language: 'en'
    })
    expect(en).toContain('(detached HEAD)')
    expect(en).toContain('Write your final summary in English.')
  })
})
