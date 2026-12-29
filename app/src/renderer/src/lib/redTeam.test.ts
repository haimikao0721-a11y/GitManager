import { describe, expect, it } from 'vitest'
import {
  aggregateRedTeamAttacks,
  buildBlueTeamPrompt,
  buildRedTeamPrompt,
  computeMergeGate,
  extractStructuredJson,
  parseBlueTeamResponses,
  parseRedTeamAttacks
} from '@/lib/redTeam'

const promptInput = {
  repoPath: 'E:\\repo',
  branch: 'main',
  scope: 'all' as const,
  files: ['src/a.ts'],
  diff: 'diff --git a/src/a.ts b/src/a.ts',
  truncated: false,
  language: 'en' as const
}

describe('red team parsing', () => {
  it('extracts the first structured JSON from prose and fences', () => {
    expect(extractStructuredJson('before\n```json\n[{"a":1}]\n```\nafter')).toEqual([{ a: 1 }])
    expect(extractStructuredJson('{"attack":"x"}')).toEqual({ attack: 'x' })
    expect(extractStructuredJson('no json')).toBeNull()
    expect(extractStructuredJson('')).toBeNull()
  })

  it('parses attacks, normalizes file:line and reports errors', () => {
    const raw = [
      'Red team output:',
      '```json',
      JSON.stringify([
        {
          severity: 'blocker',
          file: 'src/a.ts:42',
          title: 'Bad input crash',
          attack: 'send %00',
          expectedFailure: 'crash',
          rationale: 'missing validation'
        },
        { severity: 'low', file: 'src/b.ts', title: 'Style', detail: 'rename variable' }
      ]),
      '```'
    ].join('\n')
    const { attacks, parseError } = parseRedTeamAttacks(raw)
    expect(parseError).toBeUndefined()
    expect(attacks).toHaveLength(2)
    expect(attacks[0]).toMatchObject({
      severity: 'critical',
      file: 'src/a.ts',
      line: 42,
      title: 'Bad input crash',
      attack: 'send %00'
    })
    expect(attacks[1]).toMatchObject({
      severity: 'nit',
      file: 'src/b.ts',
      attack: 'rename variable'
    })
    expect(parseRedTeamAttacks('').parseError).toBe('empty output')
    expect(parseRedTeamAttacks('nope').parseError).toContain('No JSON attacks array')
  })

  it('accepts a single attack object', () => {
    const { attacks } = parseRedTeamAttacks(
      '{"severity":"major","file":"src/x.ts","title":"Single","attack":"payload"}'
    )
    expect(attacks).toHaveLength(1)
    expect(attacks[0].title).toBe('Single')
  })

  it('merges duplicate attacks across agents and assigns ids', () => {
    const base = {
      severity: 'minor' as const,
      file: 'src/a.ts',
      line: 10,
      title: 'Null deref',
      attack: 'payload',
      expectedFailure: '',
      rationale: ''
    }
    const merged = aggregateRedTeamAttacks([
      { alias: 'opencode', attacks: [base] },
      {
        alias: 'cursor',
        attacks: [{ ...base, severity: 'major', attack: 'longer payload', line: 12 }]
      },
      {
        alias: 'codex',
        attacks: [
          {
            ...base,
            file: 'src/other.ts',
            title: 'Other issue'
          }
        ]
      }
    ])
    expect(merged).toHaveLength(2)
    expect(merged[0].votes).toBe(2)
    expect(merged[0].agents).toEqual(['opencode', 'cursor'])
    expect(merged[0].severity).toBe('major')
    expect(merged[0].attack).toBe('longer payload')
    expect(merged[0].id).toBe('A1')
  })

  it('parses blue team responses by id, number and position', () => {
    const attacks = aggregateRedTeamAttacks([
      {
        alias: 'red',
        attacks: [
          {
            severity: 'critical',
            file: 'a.ts',
            line: 1,
            title: 'One',
            attack: 'a',
            expectedFailure: '',
            rationale: ''
          },
          {
            severity: 'minor',
            file: 'b.ts',
            line: 2,
            title: 'Two',
            attack: 'b',
            expectedFailure: '',
            rationale: ''
          }
        ]
      }
    ])
    const parsed = parseBlueTeamResponses(
      JSON.stringify([
        { attackId: 'a1', verdict: 'confirmed', analysis: 'real', fix: 'patch' },
        { attackId: '2', verdict: 'false positive', analysis: 'not real' }
      ]),
      attacks
    )
    expect(parsed.parseError).toBeUndefined()
    expect(parsed.responses.A1).toEqual({
      verdict: 'valid',
      analysis: 'real',
      fix: 'patch'
    })
    expect(parsed.responses.A2.verdict).toBe('false_positive')
    expect(parseBlueTeamResponses('', attacks).parseError).toBe('empty output')
    expect(parseBlueTeamResponses('bad', attacks).parseError).toContain('No JSON responses')
  })

  it('computes merge gates from severities, dismissals and unanswered attacks', () => {
    const attacks = aggregateRedTeamAttacks([
      {
        alias: 'red',
        attacks: [
          {
            severity: 'major',
            file: 'a.ts',
            line: 1,
            title: 'Major issue',
            attack: 'a',
            expectedFailure: '',
            rationale: ''
          },
          {
            severity: 'minor',
            file: 'b.ts',
            line: 2,
            title: 'Minor issue',
            attack: 'b',
            expectedFailure: '',
            rationale: ''
          }
        ]
      }
    ])
    const dismissed = computeMergeGate(attacks, {
      A1: { verdict: 'false_positive', analysis: '', fix: '' },
      A2: { verdict: 'false_positive', analysis: '', fix: '' }
    })
    expect(dismissed.gate).toBe('passed')
    expect(dismissed.dismissedTotal).toBe(2)
    expect(dismissed.unresolvedTotal).toBe(0)

    const blocked = computeMergeGate(attacks, {
      A1: { verdict: 'valid', analysis: '', fix: '' },
      A2: { verdict: 'false_positive', analysis: '', fix: '' }
    })
    expect(blocked.gate).toBe('blocked')
    expect(blocked.bySeverity.major).toBe(1)

    const conditional = computeMergeGate(attacks, {
      A1: { verdict: 'false_positive', analysis: '', fix: '' },
      A2: { verdict: 'uncertain', analysis: '', fix: '' }
    })
    expect(conditional.gate).toBe('conditional')
    expect(conditional.bySeverity.minor).toBe(1)

    const unanswered = computeMergeGate(attacks, {})
    expect(unanswered.gate).toBe('blocked')
    expect(unanswered.unansweredTotal).toBe(2)
  })

  it('builds red/blue prompts with scope, schema and language rules', () => {
    const red = buildRedTeamPrompt(promptInput)
    expect(red).toContain('RED TEAM')
    expect(red).toContain('READ-ONLY')
    expect(red).toContain('in English')
    expect(red).toContain('Patch scope')
    expect(buildRedTeamPrompt({ ...promptInput, language: 'zh-CN' })).toContain(
      'Simplified Chinese'
    )
    const attacks = aggregateRedTeamAttacks([
      {
        alias: 'red',
        attacks: [
          {
            severity: 'minor',
            file: 'a.ts',
            line: 1,
            title: 'One',
            attack: 'a',
            expectedFailure: '',
            rationale: ''
          }
        ]
      }
    ])
    const blue = buildBlueTeamPrompt({ ...promptInput, attacks })
    expect(blue).toContain('BLUE TEAM')
    expect(blue).toContain(attacks[0].id)
    expect(blue).toContain('attackId')
  })
})
