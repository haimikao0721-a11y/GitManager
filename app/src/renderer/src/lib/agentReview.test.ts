import { describe, expect, it } from 'vitest'
import {
  aggregateReviewFindings,
  extractFilesFromDiff,
  normalizeReviewFilePath,
  normalizeReviewSeverity,
  parseReviewFindings,
  reviewSeverityCounts,
  truncateReviewRaw
} from '@/lib/agentReview'

describe('agent review parsing', () => {
  it('normalizes severities', () => {
    expect(normalizeReviewSeverity('blocker')).toBe('critical')
    expect(normalizeReviewSeverity('P0')).toBe('critical')
    expect(normalizeReviewSeverity('high')).toBe('major')
    expect(normalizeReviewSeverity('error')).toBe('major')
    expect(normalizeReviewSeverity('minor')).toBe('minor')
    expect(normalizeReviewSeverity('nitpick')).toBe('nit')
    expect(normalizeReviewSeverity('info')).toBe('nit')
    expect(normalizeReviewSeverity('something else')).toBe('minor')
  })

  it('normalizes repo-relative file paths', () => {
    expect(normalizeReviewFilePath('"src\\a.ts"', 'E:\\repo')).toBe('src/a.ts')
    expect(normalizeReviewFilePath('E:\\repo\\src\\b.ts', 'E:\\repo')).toBe('src/b.ts')
    expect(normalizeReviewFilePath('./src/c.ts')).toBe('src/c.ts')
    expect(normalizeReviewFilePath('a/src/d.ts')).toBe('src/d.ts')
    expect(normalizeReviewFilePath('b/src/e.ts')).toBe('src/e.ts')
    expect(normalizeReviewFilePath('')).toBe('')
  })

  it('parses fenced and prose-wrapped findings JSON', () => {
    const raw = [
      'Here is the review:',
      '```json',
      '[',
      '  {"severity":"high","file":"src/a.ts:12","title":"Null deref","detail":"details","suggestion":"guard"},',
      '  {"severity":"low","file":"./src/b.ts","title":"Nit","detail":""}',
      ']',
      '```'
    ].join('\n')
    const { findings, parseError } = parseReviewFindings(raw)
    expect(parseError).toBeUndefined()
    expect(findings).toHaveLength(2)
    expect(findings[0]).toMatchObject({
      severity: 'major',
      file: 'src/a.ts',
      line: 12,
      title: 'Null deref',
      suggestion: 'guard'
    })
    expect(findings[1]).toMatchObject({
      severity: 'nit',
      file: 'src/b.ts',
      title: 'Nit'
    })
  })

  it('supports object wrappers and reports parse errors', () => {
    const parsed = parseReviewFindings(
      '{"findings":[{"severity":"critical","file":"src/x.ts","message":"Bad"}]}'
    )
    expect(parsed.findings).toHaveLength(1)
    expect(parsed.findings[0].title).toBe('Bad')
    expect(parseReviewFindings('').parseError).toBe('empty output')
    expect(parseReviewFindings('no json here').parseError).toContain('No JSON findings array')
  })

  it('merges duplicate findings across agents and counts severities', () => {
    const merged = aggregateReviewFindings([
      {
        alias: 'opencode',
        findings: [
          {
            severity: 'minor',
            file: 'src/a.ts',
            line: 10,
            title: 'Null deref',
            detail: 'short',
            suggestion: ''
          },
          {
            severity: 'critical',
            file: 'src/other.ts',
            line: 1,
            title: 'Other issue',
            detail: '',
            suggestion: ''
          }
        ]
      },
      {
        alias: 'cursor',
        findings: [
          {
            severity: 'critical',
            file: 'src/a.ts',
            line: 12,
            title: 'Null deref',
            detail: 'longer detail',
            suggestion: 'guard'
          }
        ]
      }
    ])
    const nullDeref = merged.find((item) => item.file === 'src/a.ts')
    expect(nullDeref?.votes).toBe(2)
    expect(nullDeref?.agents).toEqual(['opencode', 'cursor'])
    expect(nullDeref?.severity).toBe('critical')
    expect(nullDeref?.suggestion).toBe('guard')
    expect(merged).toHaveLength(2)
    expect(merged[0].severity).toBe('critical')
    expect(reviewSeverityCounts(merged)).toEqual({
      critical: 2,
      major: 0,
      minor: 0,
      nit: 0,
      total: 2
    })
  })

  it('extracts unique files from unified diffs and truncates raw output', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '+++ b/src/a.ts',
      'diff --git a/src/b.ts b/src/b.ts',
      '+++ b/src/b.ts',
      '+++ b/src/a.ts',
      '+++ /dev/null'
    ].join('\n')
    expect(extractFilesFromDiff(diff)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(truncateReviewRaw('abcdefghij', 5)).toBe('abcde\n… [truncated 5 chars]')
    expect(truncateReviewRaw('abc', 5)).toBe('abc')
  })
})
