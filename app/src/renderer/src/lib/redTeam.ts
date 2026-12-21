import type { Language } from '@/types/api'
import {
  normalizeReviewFilePath,
  normalizeReviewSeverity,
  reviewSeverityRank,
  reviewTitleKey,
  reviewTitleSimilarity,
  type ReviewAgentStatus,
  type ReviewScope,
  type ReviewSeverity
} from '@/lib/agentReview'

export type BlueVerdict = 'valid' | 'false_positive' | 'uncertain'
export type MergeGate = 'passed' | 'conditional' | 'blocked'
export type RedTeamPhase = 'red' | 'blue' | 'done'

export interface RedAttackDraft {
  severity: ReviewSeverity
  file: string
  line: number | null
  title: string
  attack: string
  expectedFailure: string
  rationale: string
}

export interface RedTeamAttack extends RedAttackDraft {
  id: string
  agents: string[]
  votes: number
}

export interface BlueAttackResponse {
  verdict: BlueVerdict
  analysis: string
  fix: string
}

export interface BlueTeamAgentRun {
  alias: string
  name: string
  extensionId: string
  status: ReviewAgentStatus | 'skipped'
  taskId?: string
  error: string
  rawOutput: string
  durationMs: number
}

export interface RedTeamState {
  blue: BlueTeamAgentRun
  attacks: RedTeamAttack[]
  responses: Record<string, BlueAttackResponse>
  gate: MergeGate
  phase: RedTeamPhase
}

export interface ReviewGateSummary {
  gate: MergeGate
  attacksTotal: number
  unresolvedTotal: number
  dismissedTotal: number
  unansweredTotal: number
  bySeverity: Record<ReviewSeverity, number>
}

const MAX_RED_COLLECT_CHARS = 60000

function tryParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Extract the first JSON array/object from an agent reply that may wrap it in
 * prose or markdown fences. Mirrors the tolerant strategy used for reviews.
 */
export function extractStructuredJson(raw: string): unknown | null {
  const text = (raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim()
  if (!text) return null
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
        const next = text.slice(index + 1).trimStart()[0] ?? ''
        if (next !== '{' && next !== ']' && next !== '"' && next !== '[') continue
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
        const next = text.slice(index + 1).trimStart()[0] ?? ''
        if (next !== '"' && next !== '}') continue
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
    if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) return parsed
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

function normalizeAttackDraft(item: unknown): RedAttackDraft | null {
  if (!item || typeof item !== 'object') return null
  const obj = item as Record<string, unknown>
  let rawFile = pickString(obj, ['file', 'path', 'filename', 'target', 'location'])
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
  const title = pickString(obj, ['title', 'name', 'summary', 'headline', 'issue'])
  const attack = pickString(obj, [
    'attack',
    'test',
    'payload',
    'input',
    'case',
    'poc',
    'reproduction',
    'exploit',
    'vector',
    'code',
    'testCode'
  ])
  const fallbackDetail = pickString(obj, ['detail', 'details', 'description', 'body', 'message'])
  const expectedFailure = pickString(obj, [
    'expectedFailure',
    'expected_failure',
    'expected',
    'failure',
    'expectedResult',
    'impact',
    'outcome'
  ])
  const rationale = pickString(obj, [
    'rationale',
    'why',
    'reason',
    'explanation',
    'detail',
    'details',
    'description',
    'body',
    'message'
  ])
  const resolvedAttack = attack || fallbackDetail || title
  const resolvedTitle = (title || fallbackDetail || resolvedAttack).slice(0, 180)
  if (!resolvedTitle || !resolvedAttack) return null
  return {
    severity,
    file,
    line,
    title: resolvedTitle,
    attack: resolvedAttack,
    expectedFailure: expectedFailure || '',
    rationale: rationale || (fallbackDetail && fallbackDetail !== resolvedAttack ? fallbackDetail : '')
  }
}

export function parseRedTeamAttacks(raw: string): {
  attacks: RedAttackDraft[]
  parseError?: string
} {
  const parsed = extractStructuredJson(raw)
  if (parsed === null) {
    const empty = !(raw ?? '').trim()
    return {
      attacks: [],
      parseError: empty ? 'empty output' : 'No JSON attacks array found in output'
    }
  }
  let items: unknown[] | null = null
  if (Array.isArray(parsed)) items = parsed
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    for (const key of ['attacks', 'tests', 'vectors', 'findings', 'issues', 'results', 'comments']) {
      if (Array.isArray(obj[key])) {
        items = obj[key] as unknown[]
        break
      }
    }
  }
  if (!items && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (pickString(obj, ['title', 'name', 'attack', 'test', 'payload', 'detail', 'description'])) {
      items = [obj]
    }
  }
  if (!items) return { attacks: [], parseError: 'No JSON attacks array found in output' }
  const attacks: RedAttackDraft[] = []
  for (const item of items) {
    const draft = normalizeAttackDraft(item)
    if (draft) attacks.push(draft)
  }
  return { attacks }
}

function simpleHash(value: string): string {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0
  }
  return Math.abs(hash).toString(36)
}

export function aggregateRedTeamAttacks(
  runs: Array<{ alias: string; attacks: RedAttackDraft[] }>
): RedTeamAttack[] {
  interface MutableAttack extends RedTeamAttack {
    key: string
  }
  const merged: MutableAttack[] = []
  for (const run of runs) {
    for (const rawDraft of run.attacks) {
      const normalizedFile = normalizeReviewFilePath(rawDraft.file) || rawDraft.file || '(unknown)'
      const draft: RedAttackDraft = { ...rawDraft, file: normalizedFile }
      const key = reviewTitleKey(draft.title)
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
          reviewTitleSimilarity(item.key, key) >= 0.45
        ) {
          return true
        }
        return reviewTitleSimilarity(item.key, key) >= 0.72
      })
      if (existing) {
        existing.agents.push(run.alias)
        existing.votes = existing.agents.length
        if (reviewSeverityRank(draft.severity) < reviewSeverityRank(existing.severity)) {
          existing.severity = draft.severity
        }
        if (draft.attack.length > existing.attack.length) existing.attack = draft.attack
        if (draft.expectedFailure.length > existing.expectedFailure.length) {
          existing.expectedFailure = draft.expectedFailure
        }
        if (draft.rationale.length > existing.rationale.length) existing.rationale = draft.rationale
        if (existing.line === null && draft.line !== null) existing.line = draft.line
      } else {
        merged.push({
          id: '',
          key,
          severity: draft.severity,
          file: draft.file,
          line: draft.line,
          title: draft.title,
          attack: draft.attack,
          expectedFailure: draft.expectedFailure,
          rationale: draft.rationale,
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
    id: `A${index + 1}`,
    severity: item.severity,
    file: item.file,
    line: item.line,
    title: item.title,
    attack: item.attack,
    expectedFailure: item.expectedFailure,
    rationale: item.rationale,
    agents: item.agents,
    votes: item.agents.length
  }))
}

function normalizeVerdict(raw: unknown): BlueVerdict {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if (
    ['false_positive', 'falsepositive', 'invalid', 'rejected', 'fp', 'not_an_issue', 'misunderstanding', 'unreachable'].includes(value)
  ) {
    return 'false_positive'
  }
  if (
    ['valid', 'true', 'confirmed', 'exploitable', 'real', 'accept', 'accepted', 'bug', 'yes'].includes(value)
  ) {
    return 'valid'
  }
  return 'uncertain'
}

export function parseBlueTeamResponses(
  raw: string,
  attacks: RedTeamAttack[]
): { responses: Record<string, BlueAttackResponse>; parseError?: string } {
  const parsed = extractStructuredJson(raw)
  if (parsed === null) {
    return {
      responses: {},
      parseError: !(raw ?? '').trim()
        ? 'empty output'
        : 'No JSON responses found in blue team output'
    }
  }
  let items: unknown[] | null = null
  if (Array.isArray(parsed)) items = parsed
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    for (const key of ['responses', 'defenses', 'replies', 'reviews', 'results', 'answers']) {
      const value = obj[key]
      if (Array.isArray(value)) {
        items = value
        break
      }
      if (value && typeof value === 'object') {
        const map = value as Record<string, unknown>
        items = Object.entries(map).map(([attackKey, entry]) => ({
          ...(entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : { analysis: String(entry ?? '') }),
          attackId: attackKey
        }))
        break
      }
    }
    if (!items && attacks.length === 1) {
      if (typeof obj.verdict === 'string' || typeof obj.analysis === 'string') items = [obj]
    }
  }
  if (!items) {
    return {
      responses: {},
      parseError: 'No JSON responses array found in blue team output'
    }
  }
  const knownIds = new Map<string, string>()
  for (const attack of attacks) knownIds.set(attack.id.toUpperCase(), attack.id)
  const responses: Record<string, BlueAttackResponse> = {}
  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const obj = item as Record<string, unknown>
    const rawId = pickString(obj, ['attackId', 'attack_id', 'id', 'attack', 'ref', 'target']).toUpperCase()
    let attackId = knownIds.get(rawId) ?? ''
    if (!attackId && rawId && /^A?\d+$/.test(rawId)) {
      const candidate = `A${rawId.replace(/^A/, '')}`
      attackId = knownIds.get(candidate) ?? ''
    }
    if (!attackId) {
      const positional = attacks[index]?.id
      if (positional && !responses[positional]) attackId = positional
    }
    if (!attackId || responses[attackId]) return
    responses[attackId] = {
      verdict: normalizeVerdict(obj.verdict ?? obj.result ?? obj.decision ?? obj.status),
      analysis: pickString(obj, ['analysis', 'explanation', 'reason', 'response', 'detail', 'details', 'message', 'defense']),
      fix: pickString(obj, ['fix', 'patch', 'suggestion', 'remediation', 'countermeasure', 'code', 'solution'])
    }
  })
  return { responses }
}

export function computeMergeGate(
  attacks: RedTeamAttack[],
  responses: Record<string, BlueAttackResponse>
): ReviewGateSummary {
  const bySeverity: Record<ReviewSeverity, number> = { critical: 0, major: 0, minor: 0, nit: 0 }
  let dismissedTotal = 0
  let unansweredTotal = 0
  for (const attack of attacks) {
    const response = responses[attack.id]
    if (!response) {
      unansweredTotal += 1
      bySeverity[attack.severity] += 1
      continue
    }
    if (response.verdict === 'false_positive') {
      dismissedTotal += 1
      continue
    }
    bySeverity[attack.severity] += 1
  }
  const unresolvedTotal =
    bySeverity.critical + bySeverity.major + bySeverity.minor + bySeverity.nit
  const gate: MergeGate =
    bySeverity.critical + bySeverity.major > 0
      ? 'blocked'
      : unresolvedTotal > 0
        ? 'conditional'
        : 'passed'
  return {
    gate,
    attacksTotal: attacks.length,
    unresolvedTotal,
    dismissedTotal,
    unansweredTotal,
    bySeverity
  }
}

export interface RedTeamPromptInput {
  repoPath: string
  branch: string
  scope: ReviewScope
  files: string[]
  diff: string
  truncated: boolean
  language: Language
}

function scopeText(scope: ReviewScope, chinese: boolean): string {
  if (chinese) {
    if (scope === 'staged') return '已暂存的改动（staged）'
    if (scope === 'unstaged') return '未暂存的改动（unstaged）'
    return '当前工作区改动（已暂存 + 未暂存）'
  }
  if (scope === 'staged') return 'staged changes'
  if (scope === 'unstaged') return 'unstaged changes'
  return 'current working-tree changes (staged + unstaged)'
}

export function buildRedTeamPrompt(input: RedTeamPromptInput): string {
  const chinese = input.language === 'zh-CN'
  const fileList =
    input.files.length > 0 ? input.files.map((file) => `- ${file}`).join('\n') : '(see diff)'
  const parts: string[] = [
    'You are the RED TEAM in an adversarial code review of a change (the patch under test).',
    'Your job: design concrete, reproducible adversarial tests, attack inputs or edge cases that would break this patch, and predict the failure. Think like a hostile QA / security engineer.',
    '',
    'STRICT RULES:',
    '1. READ-ONLY: do NOT edit files, create commits, or run commands that change repository state.',
    '2. Attack the provided diff only; no generic advice. Every attack must include a concrete test (code, command, request or input payload) and the expected failure.',
    '3. Output ONLY a JSON array (no markdown code fences, no prose before or after). Schema:',
    '[{"severity":"critical|major|minor|nit","file":"relative/path","line":123,"title":"short attack title","attack":"concrete test code or input payload","expectedFailure":"what assertion fails / what breaks","rationale":"why this patch is vulnerable"}]',
    '4. Severity guide: critical = data loss, security, crash or broken core behavior; major = correctness regression or missing important handling; minor = edge cases, maintainability, performance; nit = naming, style, small polish.',
    `5. Write "title", "attack", "expectedFailure" and "rationale" in ${chinese ? 'Simplified Chinese' : 'English'}. Keep JSON keys in English.`,
    '6. Return [] when you cannot find a credible attack; do not pad the list.',
    '',
    `Repository: ${input.repoPath}`,
    `Branch: ${input.branch || '(unknown)'}`,
    `Patch scope: ${scopeText(input.scope, chinese)}`,
    '',
    `Changed files:\n${fileList}`
  ]
  if (input.truncated) {
    parts.push('', 'Note: the diff was truncated for length; focus on the provided portion.')
  }
  parts.push('', 'Diff (patch under test):', input.diff)
  return parts.join('\n')
}

export function buildBlueTeamPrompt(
  input: RedTeamPromptInput & { attacks: RedTeamAttack[] }
): string {
  const chinese = input.language === 'zh-CN'
  const fileList =
    input.files.length > 0 ? input.files.map((file) => `- ${file}`).join('\n') : '(see diff)'
  const attacksPayload = input.attacks.map((attack) => ({
    attackId: attack.id,
    severity: attack.severity,
    file: attack.file,
    line: attack.line,
    title: attack.title,
    attack: attack.attack,
    expectedFailure: attack.expectedFailure,
    rationale: attack.rationale
  }))
  const attacksJson = JSON.stringify(attacksPayload, null, 2)
  const parts: string[] = [
    'You are the BLUE TEAM defending the patch under test against the RED TEAM attacks below.',
    'For EACH attack: decide whether it is real ("valid"), a false positive ("false_positive"), or needs runtime verification ("uncertain"); explain briefly; and for valid/uncertain attacks provide a concrete fix (unified diff snippet or exact code change) in "fix".',
    '',
    'STRICT RULES:',
    '1. READ-ONLY: do NOT edit files, create commits, or run commands that change repository state.',
    '2. Judge each attack on technical merit against the provided diff. Do not dismiss a real issue to be nice, and do not accept an unreachable/unrealistic attack.',
    '3. Output ONLY a JSON object (no markdown code fences, no prose before or after). Schema:',
    '{"responses":[{"attackId":"A1","verdict":"valid|false_positive|uncertain","analysis":"short explanation","fix":"concrete fix or empty string"}]}',
    '4. Include every attackId exactly once. Use "false_positive" only when the attack cannot happen or misunderstands the code; use "valid" when it is a real defect in this patch.',
    `5. Write "analysis" and "fix" in ${chinese ? 'Simplified Chinese' : 'English'}. Keep JSON keys in English.`,
    '',
    `Repository: ${input.repoPath}`,
    `Branch: ${input.branch || '(unknown)'}`,
    `Patch scope: ${scopeText(input.scope, chinese)}`,
    '',
    `Changed files:\n${fileList}`,
    '',
    'Red team attacks:',
    attacksJson
  ]
  if (input.truncated) {
    parts.push('', 'Note: the diff was truncated for length; focus on the provided portion.')
  }
  parts.push('', 'Diff (patch under test):', input.diff)
  const full = parts.join('\n')
  return full.length > MAX_RED_COLLECT_CHARS
    ? `${full.slice(0, MAX_RED_COLLECT_CHARS)}\n… [blue prompt truncated]`
    : full
}
