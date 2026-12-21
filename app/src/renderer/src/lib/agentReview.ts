import type { DiffResult, Language, RepoStatus } from '@/types/api'
import type { RedTeamState } from '@/lib/redTeam'

export const MAX_REVIEW_DIFF_CHARS = 16000
export const MAX_REVIEW_RAW_OUTPUT_CHARS = 6000
export const MAX_REVIEW_FILES = 80

export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'nit'
export type ReviewScope = 'all' | 'staged' | 'unstaged'
export type ReviewSessionStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type ReviewAgentStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface ReviewFindingDraft {
  severity: ReviewSeverity
  file: string
  line: number | null
  title: string
  detail: string
  suggestion: string
}

export interface ReviewFinding extends ReviewFindingDraft {
  id: string
  agents: string[]
  votes: number
}

export interface ReviewAgentRun {
  alias: string
  name: string
  extensionId: string
  status: ReviewAgentStatus
  taskId?: string
  findings: ReviewFindingDraft[]
  error: string
  rawOutput: string
  durationMs: number
}

export type ReviewSessionKind = 'review' | 'redteam'

export interface ReviewSession {
  id: string
  kind?: ReviewSessionKind
  repoPath: string
  repoName: string
  branch: string
  scope: ReviewScope
  createdAt: number
  finishedAt: number
  status: ReviewSessionStatus
  agents: ReviewAgentRun[]
  findings: ReviewFinding[]
  diffTruncated: boolean
  changedFiles: string[]
  diffChars: number
  redTeam?: RedTeamState
}

export interface ReviewContext {
  scope: ReviewScope
  diff: string
  truncated: boolean
  files: string[]
}

export const REVIEW_SEVERITY_ORDER: ReviewSeverity[] = ['critical', 'major', 'minor', 'nit']

export function reviewSeverityRank(severity: ReviewSeverity): number {
  return REVIEW_SEVERITY_ORDER.indexOf(severity)
}

export function normalizeReviewSeverity(raw: unknown): ReviewSeverity {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
  if (['critical', 'blocker', 'p0', 'fatal', 'severe'].includes(value)) return 'critical'
  if (['major', 'high', 'p1', 'error', 'important'].includes(value)) return 'major'
  if (['nit', 'nitpick', 'low', 'p3', 'info', 'trivial', 'style', 'suggestion'].includes(value)) {
    return 'nit'
  }
  return 'minor'
}

export function normalizeReviewFilePath(raw: unknown, repoPath?: string): string {
  let text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  text = text.replace(/^[`'"]+|[`'"]+$/g, '').trim()
  text = text.replace(/\\/g, '/')
  if (repoPath) {
    const normalizedRepo = repoPath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normalizedRepo && text.toLowerCase().startsWith(normalizedRepo.toLowerCase() + '/')) {
      text = text.slice(normalizedRepo.length + 1)
    }
  }
  text = text.replace(/^\.\//, '')
  if (text.startsWith('a/') || text.startsWith('b/')) {
    if (text.length > 2) text = text.slice(2)
  }
  return text
}

function normalizeLineNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null
  }
  if (typeof raw === 'string') {
    const match = /\d+/.exec(raw)
    if (!match) return null
    const value = Number(match[0])
    return Number.isFinite(value) && value > 0 ? value : null
  }
  return null
}

function tryParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function itemsFromParsed(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    for (const key of ['findings', 'issues', 'comments', 'results', 'reviews']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[]
    }
  }
  return null
}

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function normalizeFindingDraft(item: unknown): ReviewFindingDraft | null {
  if (!item || typeof item !== 'object') return null
  const obj = item as Record<string, unknown>
  let rawFile = pickString(obj, ['file', 'path', 'filename', 'location'])
  let line = normalizeLineNumber(obj.line ?? obj.lineNumber ?? obj.startLine ?? obj.lines)
  if (rawFile) {
    const withLine = /^(.*?):(\d+)(?::\d+)?$/.exec(rawFile)
    if (withLine && line === null) {
      rawFile = withLine[1]
      line = Number(withLine[2]) || null
    }
  }
  const file = normalizeReviewFilePath(rawFile) || '(unknown)'
  const severity = normalizeReviewSeverity(obj.severity ?? obj.level ?? obj.priority)
  const rawTitle = pickString(obj, ['title', 'issue', 'summary', 'headline', 'name', 'message'])
  const rawDetail = pickString(obj, [
    'detail',
    'details',
    'description',
    'body',
    'explanation',
    'impact',
    'message',
    'content'
  ])
  const suggestion = pickString(obj, [
    'suggestion',
    'fix',
    'recommendation',
    'remediation',
    'patch'
  ])
  if (!rawTitle && !rawDetail) return null
  const title = (rawTitle || rawDetail).slice(0, 180)
  const detail = rawDetail && rawDetail !== title ? rawDetail : ''
  return { severity, file, line, title, detail, suggestion }
}

export function parseReviewFindings(raw: string): {
  findings: ReviewFindingDraft[]
  parseError?: string
} {
  const text = (raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim()
  if (!text) return { findings: [], parseError: 'empty output' }

  const candidates: string[] = []
  const fenceRe = /```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(text)) !== null) {
    const body = match[1]?.trim()
    if (body) candidates.push(body)
  }
  candidates.push(text)

  const lastClose = text.lastIndexOf(']')
  if (lastClose >= 0) {
    let tries = 0
    for (let index = 0; index < text.length && tries < 24; index += 1) {
      if (text[index] === '[') {
        candidates.push(text.slice(index, lastClose + 1))
        tries += 1
      }
    }
  }
  const lastBrace = text.lastIndexOf('}')
  if (lastBrace >= 0) {
    let tries = 0
    for (let index = 0; index < text.length && tries < 16; index += 1) {
      if (text[index] === '{') {
        candidates.push(text.slice(index, lastBrace + 1))
        tries += 1
      }
    }
  }

  const seen = new Set<string>()
  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    const parsed = tryParseJson(trimmed)
    const items = itemsFromParsed(parsed)
    if (!items) continue
    const findings: ReviewFindingDraft[] = []
    for (const item of items) {
      const draft = normalizeFindingDraft(item)
      if (draft) findings.push(draft)
    }
    return { findings }
  }
  return { findings: [], parseError: 'No JSON findings array found in output' }
}

function titleKey(title: string): string {
  const cleaned = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  return cleaned || title.toLowerCase().trim()
}

function bigramCounts(value: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (let index = 0; index < value.length - 1; index += 1) {
    const gram = value.slice(index, index + 2)
    counts.set(gram, (counts.get(gram) ?? 0) + 1)
  }
  return counts
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const left = bigramCounts(a)
  const right = bigramCounts(b)
  let leftTotal = 0
  let rightTotal = 0
  let intersection = 0
  for (const count of left.values()) leftTotal += count
  for (const [gram, count] of right) {
    rightTotal += count
    const leftCount = left.get(gram) ?? 0
    if (leftCount > 0) intersection += Math.min(leftCount, count)
  }
  if (leftTotal + rightTotal === 0) return 0
  return (2 * intersection) / (leftTotal + rightTotal)
}

function simpleHash(value: string): string {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0
  }
  return Math.abs(hash).toString(36)
}

interface MutableFinding extends ReviewFinding {
  key: string
}

export function aggregateReviewFindings(
  runs: Array<{ alias: string; findings: ReviewFindingDraft[] }>
): ReviewFinding[] {
  const merged: MutableFinding[] = []
  for (const run of runs) {
    for (const rawDraft of run.findings) {
      const normalizedFile = normalizeReviewFilePath(rawDraft.file) || rawDraft.file || '(unknown)'
      const draft: ReviewFindingDraft = { ...rawDraft, file: normalizedFile }
      const key = titleKey(draft.title)
      const fileKey = draft.file.toLowerCase()
      const existing = merged.find((item) => {
        if (item.agents.some((alias) => alias.toLowerCase() === run.alias.toLowerCase())) {
          return false
        }
        if (item.file.toLowerCase() !== fileKey) return false
        if (item.key === key) return true
        if (
          item.line !== null &&
          draft.line !== null &&
          Math.abs(item.line - draft.line) <= 4 &&
          diceSimilarity(item.key, key) >= 0.45
        ) {
          return true
        }
        return diceSimilarity(item.key, key) >= 0.72
      })
      if (existing) {
        existing.agents.push(run.alias)
        existing.votes = existing.agents.length
        if (reviewSeverityRank(draft.severity) < reviewSeverityRank(existing.severity)) {
          existing.severity = draft.severity
        }
        if (draft.detail && draft.detail.length > existing.detail.length) {
          existing.detail = draft.detail
        }
        if (draft.suggestion && draft.suggestion.length > existing.suggestion.length) {
          existing.suggestion = draft.suggestion
        }
        if (existing.line === null && draft.line !== null) existing.line = draft.line
      } else {
        merged.push({
          id: '',
          key,
          severity: draft.severity,
          file: draft.file,
          line: draft.line,
          title: draft.title,
          detail: draft.detail,
          suggestion: draft.suggestion,
          agents: [run.alias],
          votes: 1
        })
      }
    }
  }
  const sorted = merged.sort((left, right) => {
    const severityDiff =
      reviewSeverityRank(left.severity) - reviewSeverityRank(right.severity)
    if (severityDiff !== 0) return severityDiff
    if (right.votes !== left.votes) return right.votes - left.votes
    const fileDiff = left.file.localeCompare(right.file)
    if (fileDiff !== 0) return fileDiff
    const leftLine = left.line ?? Number.MAX_SAFE_INTEGER
    const rightLine = right.line ?? Number.MAX_SAFE_INTEGER
    return leftLine - rightLine
  })
  return sorted.map((item, index) => ({
    id: `rf-${index + 1}-${simpleHash(`${item.file}|${item.line ?? ''}|${item.key}`)}`,
    severity: item.severity,
    file: item.file,
    line: item.line,
    title: item.title,
    detail: item.detail,
    suggestion: item.suggestion,
    agents: item.agents,
    votes: item.agents.length
  }))
}

export function reviewSeverityCounts(findings: ReviewFinding[]): Record<ReviewSeverity, number> & {
  total: number
} {
  const counts = { critical: 0, major: 0, minor: 0, nit: 0, total: findings.length }
  for (const finding of findings) counts[finding.severity] += 1
  return counts
}

export const reviewTitleKey = titleKey
export const reviewTitleSimilarity = diceSimilarity

export function extractFilesFromDiff(diff: string): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    let candidate = ''
    const plus = /^\+\+\+ b\/(.+)$/.exec(line)
    if (plus) candidate = plus[1]
    else {
      const git = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
      if (git) candidate = git[2]
    }
    if (!candidate || candidate === '/dev/null') continue
    const normalized = normalizeReviewFilePath(candidate)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    files.push(normalized)
  }
  return files
}

async function fetchRepoDiff(repoPath: string, staged: boolean): Promise<string> {
  const result = await window.api
    .invoke<DiffResult>('repo.diff', { path: repoPath, staged, file: '' })
    .catch(() => ({ diff: '' }))
  return (result?.diff ?? '').replace(/\r\n/g, '\n').trim()
}

export async function collectReviewContext(
  repoPath: string,
  status: RepoStatus | null,
  scope: ReviewScope
): Promise<ReviewContext> {
  let rawDiff: string
  if (scope === 'staged') {
    rawDiff = await fetchRepoDiff(repoPath, true)
  } else if (scope === 'unstaged') {
    rawDiff = await fetchRepoDiff(repoPath, false)
  } else {
    const [staged, unstaged] = await Promise.all([
      fetchRepoDiff(repoPath, true),
      fetchRepoDiff(repoPath, false)
    ])
    const parts: string[] = []
    if (staged) parts.push(`# Staged changes\n${staged}`)
    if (unstaged) parts.push(`# Unstaged changes\n${unstaged}`)
    rawDiff = parts.join('\n\n')
  }

  const truncated = rawDiff.length > MAX_REVIEW_DIFF_CHARS
  const diff = truncated
    ? `${rawDiff.slice(0, MAX_REVIEW_DIFF_CHARS)}\n\n... [diff truncated: ${
        rawDiff.length - MAX_REVIEW_DIFF_CHARS
      } chars omitted]`
    : rawDiff

  const statusFiles = (status?.files ?? [])
    .filter((file) => {
      if (scope === 'staged') return file.staged && !file.conflicted
      if (scope === 'unstaged') return file.unstaged || file.untracked
      return file.staged || file.unstaged || file.untracked || file.conflicted
    })
    .map((file) => normalizeReviewFilePath(file.path, repoPath))
  const diffFiles = extractFilesFromDiff(diff)
  const files: string[] = []
  const seen = new Set<string>()
  for (const file of [...statusFiles, ...diffFiles]) {
    const key = file.toLowerCase()
    if (!file || seen.has(key)) continue
    seen.add(key)
    files.push(file)
    if (files.length >= MAX_REVIEW_FILES) break
  }
  return { scope, diff, truncated, files }
}

export interface ReviewPromptInput {
  repoPath: string
  branch: string
  scope: ReviewScope
  files: string[]
  diff: string
  truncated: boolean
  language: Language
}

function reviewScopePromptLabel(scope: ReviewScope, chinese: boolean): string {
  if (chinese) {
    if (scope === 'staged') return '已暂存的改动（staged）'
    if (scope === 'unstaged') return '未暂存的改动（unstaged）'
    return '当前工作区改动（已暂存 + 未暂存）'
  }
  if (scope === 'staged') return 'staged changes'
  if (scope === 'unstaged') return 'unstaged changes'
  return 'current working-tree changes (staged + unstaged)'
}

export function buildReviewPrompt(input: ReviewPromptInput): string {
  const chinese = input.language === 'zh-CN'
  const fileList =
    input.files.length > 0 ? input.files.map((file) => `- ${file}`).join('\n') : '(see diff)'
  const parts: string[] = [
    'You are one judge on a multi-agent code review panel. Review the change below carefully and report concrete, actionable findings.',
    '',
    'STRICT RULES:',
    '1. This is a READ-ONLY review. Do NOT edit files, create commits, or run commands that change repository state.',
    '2. Report only real problems introduced or exposed by the provided change. Do not invent issues or pad the list; return [] when the change is clean.',
    '3. Every finding must reference a changed file (relative path) and, when possible, the line number in the new file.',
    '4. Output ONLY a JSON array (no markdown code fences, no prose before or after). Schema:',
    '[{"severity":"critical|major|minor|nit","file":"relative/path","line":123,"title":"short issue title","detail":"why it is a problem and its impact","suggestion":"concrete fix"}]',
    '5. Severity guide: critical = data loss, security, crash or broken core behavior; major = correctness regression or missing important handling; minor = edge cases, maintainability, performance; nit = naming, style, small polish.',
    `6. Write "title", "detail" and "suggestion" in ${chinese ? 'Simplified Chinese' : 'English'}. Keep JSON keys in English.`,
    '',
    `Repository: ${input.repoPath}`,
    `Branch: ${input.branch || '(unknown)'}`,
    `Review scope: ${reviewScopePromptLabel(input.scope, chinese)}`,
    '',
    `Changed files:\n${fileList}`
  ]
  if (input.truncated) {
    parts.push('', 'Note: the diff was truncated for length; focus on the provided portion.')
  }
  parts.push('', 'Diff:', input.diff)
  return parts.join('\n')
}

export function truncateReviewRaw(raw: string, limit = MAX_REVIEW_RAW_OUTPUT_CHARS): string {
  const text = (raw ?? '').replace(/\r\n/g, '\n').trim()
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… [truncated ${text.length - limit} chars]`
}
