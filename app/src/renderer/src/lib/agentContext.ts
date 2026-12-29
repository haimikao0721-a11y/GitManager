import type { AgentTask } from '@/types/api'
import { tStatic } from '@/lib/i18n'

/**
 * Bounded, per-thread context management ("compaction").
 *
 * Each ACP turn here is a fresh process + `session/new`, so a thread is not a
 * live ACP session that keeps its own history. A thread is the logical session:
 * the chain of tasks sharing a `threadId`. To continue it we synthesise the
 * prompt from a bounded window of that thread instead of concatenating every
 * turn forever.
 *
 * The window is: pinned facts + a compacted digest of older turns + a few
 * recent turns verbatim + the new user request (always verbatim). This keeps
 * injection correct while staying under a per-model token budget.
 */

const STORAGE_KEY = 'gitmanager.agentContext.v1'

/** Local context snapshots follow the core's default 30-day skeleton retention. */
export const THREAD_SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** Compact when the ACP reports a single turn filling this share of its window. */
export const AUTO_COMPACT_RATIO = 0.8
/** Fallback context window (tokens) when the ACP never reports `usage.size`. */
export const DEFAULT_CONTEXT_WINDOW = 128000
/** Fraction of the model window we allow the injected prompt to occupy. */
const INJECT_LOAD_FACTOR = 0.6
/** Keep at least this many recent turns verbatim after compaction. */
export const MIN_RECENT_TURNS = 2
/** Compact once verbatim turns (after the last snapshot) exceed this. */
const MAX_VERBATIM_TURNS = 8
/** Manual `/compact` keeps this many recent turns verbatim. */
export const MANUAL_KEEP_TURNS = 3

const MIN_BUDGET_TOKENS = 2000
const MAX_BUDGET_TOKENS = 160000
const MAX_DIGEST_TOKENS = 16000

export interface ThreadSnapshot {
  threadId: string
  /** Stable facts: repository, ACPs, models, files touched. */
  pinned: string
  /** One-line digest of folded (compacted) turns. */
  digest: string
  /** Task ids already folded into `digest`. */
  coveredIds: string[]
  /** Total folded turns across successive compactions. */
  turns: number
  createdAt: number
}

export interface CompactionEvent {
  threadId: string
  at: number
  foldedTurns: number
  totalTurns: number
  digestTokens: number
  manual: boolean
}

let lastEvent: CompactionEvent | null = null

export function consumeCompactionEvent(
  threadId?: string,
  maxAgeMs = 5000
): CompactionEvent | null {
  if (!lastEvent) return null
  if (threadId && lastEvent.threadId !== threadId) return null
  if (Date.now() - lastEvent.at > maxAgeMs) {
    lastEvent = null
    return null
  }
  const event = lastEvent
  lastEvent = null
  return event
}

function loadSnapshots(): Record<string, ThreadSnapshot> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, ThreadSnapshot>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const now = Date.now()
    const out: Record<string, ThreadSnapshot> = {}
    for (const [threadId, snapshot] of Object.entries(parsed)) {
      if (!threadId || !snapshot || typeof snapshot.digest !== 'string') continue
      if (
        typeof snapshot.createdAt === 'number' &&
        now - snapshot.createdAt > THREAD_SNAPSHOT_TTL_MS
      ) {
        continue
      }
      out[threadId] = snapshot
    }
    return out
  } catch {
    return {}
  }
}

function persistSnapshots(snapshots: Record<string, ThreadSnapshot>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshots))
  } catch {
    // Ignore quota / serialization failures; compaction still works in-memory.
  }
  try {
    if (typeof window !== 'undefined' && typeof window.api?.invoke === 'function') {
      void window.api
        .invoke('agent.context.sync', { snapshots: Object.values(snapshots) })
        .catch(() => {})
    }
  } catch {
    // Mirroring context snapshots into the core index is best-effort.
  }
}

export function getThreadSnapshot(threadId: string): ThreadSnapshot | null {
  if (!threadId) return null
  const snapshot = loadSnapshots()[threadId]
  return snapshot && typeof snapshot.digest === 'string' ? snapshot : null
}

export function saveThreadSnapshot(snapshot: ThreadSnapshot): void {
  const snapshots = loadSnapshots()
  snapshots[snapshot.threadId] = snapshot
  persistSnapshots(snapshots)
}

export function clearThreadSnapshot(threadId: string): void {
  if (!threadId) return
  const snapshots = loadSnapshots()
  delete snapshots[threadId]
  persistSnapshots(snapshots)
}

export function clearAllThreadSnapshots(): void {
  persistSnapshots({})
}

/**
 * Drop context snapshots for threads no longer present in local history.
 * Returns the number of removed snapshots.
 */
export function pruneThreadSnapshots(keepThreadIds: Iterable<string>): number {
  const keep = new Set(keepThreadIds)
  const snapshots = loadSnapshots()
  let removed = 0
  for (const threadId of Object.keys(snapshots)) {
    if (keep.has(threadId)) continue
    delete snapshots[threadId]
    removed += 1
  }
  if (removed > 0) persistSnapshots(snapshots)
  return removed
}

/** Tasks of one thread, oldest first. */
export function collectThreadTasks(
  allTasks: AgentTask[],
  threadId: string
): AgentTask[] {
  if (!threadId) return []
  const key = (task: AgentTask) => task.threadId || task.id
  return allTasks
    .filter((task) => key(task) === threadId)
    .slice()
    .sort((a, b) => {
      const at = Date.parse(a.createdAt) || 0
      const bt = Date.parse(b.createdAt) || 0
      if (at !== bt) return at - bt
      return a.id.localeCompare(b.id)
    })
}

export function threadIdOf(task: AgentTask | null | undefined): string {
  return task ? task.threadId || task.id : ''
}

/** Rough token estimate: ASCII ~ 4 chars/token, CJK/other ~ 1 char/token. */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let ascii = 0
  let wide = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 128) ascii += 1
    else wide += 1
  }
  return Math.ceil(ascii / 4 + wide)
}

/** Context window reported by the most recent ACP turn, else the fallback. */
export function contextWindowFor(tasks: AgentTask[]): number {
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    const size = Number(tasks[i].usage?.size ?? 0)
    if (size > 0) return size
  }
  return DEFAULT_CONTEXT_WINDOW
}

/** How full the latest ACP turn was, relative to its window (0..1). */
export function usageRatio(tasks: AgentTask[]): number {
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    const size = Number(tasks[i].usage?.size ?? 0)
    if (size <= 0) continue
    const used = Number(tasks[i].usage?.used ?? 0)
    return Math.max(0, Math.min(1, used / size))
  }
  return 0
}

function oneLine(value: string, limit: number): string {
  const text = (value ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)))
}

function computePinned(tasks: AgentTask[], repoPath?: string): string {
  const repo = repoPath || tasks.find((t) => t.repoPath)?.repoPath || ''
  const aliases = unique(tasks.map((t) => t.alias))
  const models = unique(
    tasks.map((t) => String(t.configValues?.model ?? '')).filter(Boolean)
  )
  const files = unique(
    tasks.map((t) => String(t.filePath ?? '')).filter(Boolean)
  ).slice(-8)
  const lines: string[] = []
  if (repo) lines.push(`Repository: ${repo}`)
  if (aliases.length) lines.push(`ACP(s): ${aliases.map((a) => `@${a}`).join(', ')}`)
  if (models.length) lines.push(`Model(s): ${models.join(', ')}`)
  if (files.length) lines.push(`Files touched: ${files.join(', ')}`)
  return lines.join('\n')
}

function mergePinned(previous: string, next: string): string {
  if (!previous) return next
  if (!next) return previous
  const lines = new Set<string>([...previous.split('\n'), ...next.split('\n')])
  return Array.from(lines).filter(Boolean).join('\n')
}

function extractTodoSignals(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) =>
      /(?:TODO|FIXME|Next steps?|Remaining|Follow[- ]?up|待办|后续|尚未|剩下|下一步)/i.test(line)
    )
  return unique(lines).slice(-4).map((line) => oneLine(line, 180)).join('; ')
}

function digestLine(task: AgentTask): string {
  const model = String(task.configValues?.model ?? '')
  const user = oneLine(task.prompt ?? '', 500)
  const output = task.outputText ?? ''
  const assistant =
    oneLine(output.length > 1600 ? output.slice(-1600) : output, 900) ||
    '(no text output)'
  const tools = unique((task.steps ?? []).map((step) => step.title))
    .slice(0, 4)
    .join('; ')
  const todo = extractTodoSignals(output)
  let line = `- @${task.alias}${model ? ` (${model})` : ''}: user "${user}" -> ${assistant}`
  if (tools) line += ` [tools: ${oneLine(tools, 220)}]`
  if (todo) line += ` [todo: ${todo}]`
  if (task.status !== 'completed') {
    line += ` {${task.status}${task.error ? `: ${oneLine(task.error, 160)}` : ''}}`
  }
  return line
}

function trimDigestLines(digest: string, maxTokens: number): string {
  if (estimateTokens(digest) <= maxTokens) return digest
  const lines = digest.split('\n').filter(Boolean)
  const kept: string[] = []
  let budget = maxTokens
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = estimateTokens(lines[i])
    if (cost > budget && kept.length > 0) break
    kept.unshift(lines[i])
    budget -= cost
    if (budget <= 0) break
  }
  return `…(${lines.length - kept.length} earlier turns elided)\n${kept.join('\n')}`
}

function snapshotCoveredCount(snapshot: ThreadSnapshot | null): number {
  return snapshot ? snapshot.coveredIds.length : 0
}

function needCompact(
  tasks: AgentTask[],
  snapshot: ThreadSnapshot | null,
  window: number
): boolean {
  if (tasks.length <= MIN_RECENT_TURNS) return false
  if (usageRatio(tasks) >= AUTO_COMPACT_RATIO) return true

  const covered = new Set(snapshot?.coveredIds ?? [])
  const verbatim = tasks.filter((task) => !covered.has(task.id))
  if (verbatim.length > MAX_VERBATIM_TURNS) return true

  const rawBudget = window * INJECT_LOAD_FACTOR
  const budget = Math.min(
    MAX_BUDGET_TOKENS,
    Math.max(
      MIN_BUDGET_TOKENS,
      tasks.some((task) => Number(task.usage?.size ?? 0) > 0)
        ? rawBudget
        : Math.min(rawBudget, 24000)
    )
  )
  const raw = verbatim.map((task) => `${task.prompt}\n${task.outputText}`).join('\n')
  return estimateTokens(raw) > budget * 0.8
}

/**
 * Fold all but the last `keep` turns into a digest. Successive calls only fold
 * newly-arrived turns, so the digest survives even after old tasks are trimmed
 * from persisted history.
 */
export function compactThread(
  tasks: AgentTask[],
  options: { keep?: number; repoPath?: string; manual?: boolean } = {}
): ThreadSnapshot {
  const keep = Math.max(0, options.keep ?? MIN_RECENT_TURNS)
  const ordered = tasks.slice()
  if (ordered.length === 0) {
    throw new Error('nothing to compact')
  }
  const threadId = threadIdOf(ordered[ordered.length - 1])
  const previous = getThreadSnapshot(threadId)
  const covered = new Set(previous?.coveredIds ?? [])
  const keepIds = new Set(
    ordered.slice(Math.max(0, ordered.length - keep)).map((task) => task.id)
  )
  const toFold = ordered.filter(
    (task) => !covered.has(task.id) && !keepIds.has(task.id)
  )

  const newLines = toFold.map(digestLine)
  const digest = trimDigestLines(
    [previous?.digest ?? '', ...newLines].filter(Boolean).join('\n'),
    MAX_DIGEST_TOKENS
  )
  const pinned = mergePinned(
    previous?.pinned ?? '',
    computePinned(ordered, options.repoPath)
  )
  const snapshot: ThreadSnapshot = {
    threadId,
    pinned,
    digest,
    coveredIds: unique([...(previous?.coveredIds ?? []), ...toFold.map((t) => t.id)]),
    turns: (previous?.turns ?? 0) + toFold.length,
    createdAt: Date.now()
  }
  saveThreadSnapshot(snapshot)
  lastEvent = {
    threadId,
    at: Date.now(),
    foldedTurns: toFold.length,
    totalTurns: snapshot.turns,
    digestTokens: estimateTokens(snapshot.digest),
    manual: options.manual ?? false
  }
  return snapshot
}

interface BuildContextParams {
  tasks: AgentTask[]
  snapshot: ThreadSnapshot | null
  threadId: string
  newPrompt: string
  window: number
  targetAlias?: string
  repoPath?: string
}

function formatRecentTurn(task: AgentTask): string {
  const model = String(task.configValues?.model ?? '')
  const user = task.prompt ?? ''
  const fullAssistant = task.outputText ?? ''
  const assistant =
    fullAssistant.length > 12000 ? fullAssistant.slice(-12000) : fullAssistant
  const tools = unique((task.steps ?? []).map((step) => step.title)).slice(0, 6)
  const parts = [
    `### Turn @${task.alias}${model ? ` (${model})` : ''} — ${task.status}`,
    `User: ${oneLine(user, 2400)}`,
    `Assistant: ${oneLine(assistant, 4800) || '(no text output)'}`
  ]
  if (tools.length) parts.push(`Tools: ${oneLine(tools.join('; '), 600)}`)
  return parts.join('\n')
}

/** Assemble a bounded, correctly-ordered prompt for the next turn. */
export function buildThreadContext(params: BuildContextParams): string {
  const { tasks, snapshot, newPrompt, window, targetAlias } = params
  const hasReportedWindow = tasks.some(
    (task) => Number(task.usage?.size ?? 0) > 0
  )
  const rawBudget = window * INJECT_LOAD_FACTOR
  // With no reported window we cannot trust a large default, so cap hard to
  // avoid overflowing a small model before its first usage update arrives.
  const budget = Math.min(
    MAX_BUDGET_TOKENS,
    Math.max(
      MIN_BUDGET_TOKENS,
      Math.floor(hasReportedWindow ? rawBudget : Math.min(rawBudget, 24000))
    )
  )
  const target = targetAlias ? `@${targetAlias}` : ''
  const pinned = snapshot?.pinned || computePinned(tasks, params.repoPath)
  const digest = snapshot?.digest ?? ''

  const header = [
    target
      ? `You are taking over an existing conversation in this repository and continuing it as ${target}.`
      : 'You are continuing an existing conversation in this repository.',
    'The context below is a bounded window: a summary of earlier turns plus the most recent turns verbatim.',
    'Continue the work with your own capabilities and do not repeat this context verbatim.'
  ].join(' ')

  const summaryBlock = digest
    ? `\n\nCompacted summary of earlier turns:\n${digest}`
    : ''
  const pinnedBlock = pinned ? `\n\nProject facts:\n${pinned}` : ''

  const covered = new Set(snapshot?.coveredIds ?? [])
  const recent = tasks.filter((task) => !covered.has(task.id))

  const requestBlock = newPrompt
    ? `\n\nNew user request:\n${newPrompt}`
    : ''

  const fixedTokens =
    estimateTokens(header) +
    estimateTokens(pinnedBlock) +
    estimateTokens(summaryBlock) +
    estimateTokens(requestBlock) +
    estimateTokens('Recent turns:') +
    500

  let available = Math.max(0, budget - fixedTokens)
  const selected: string[] = []
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = formatRecentTurn(recent[i])
    const cost = estimateTokens(turn)
    if (cost > available && selected.length > 0) break
    selected.unshift(turn)
    available -= cost
    if (available <= 0) break
  }

  const recentBlock = selected.length
    ? `\n\nRecent turns:\n${selected.join('\n\n')}`
    : ''

  return `${header}${pinnedBlock}${summaryBlock}${recentBlock}${requestBlock}`
}

export interface FollowUpPrep {
  threadId: string
  context: string
  compacted: boolean
  window: number
  totalTurns: number
  recentTurns: number
  contextTokens: number
}

/** Decide whether to compact, then build the prompt for a follow-up turn. */
export function prepareFollowUpContext(params: {
  allTasks: AgentTask[]
  parent: AgentTask
  prompt: string
  repoPath?: string
  targetAlias?: string
}): FollowUpPrep {
  const threadId = threadIdOf(params.parent)
  const tasks = collectThreadTasks(params.allTasks, threadId)
  const effective = tasks.length > 0 ? tasks : [params.parent]
  const window = contextWindowFor(effective)
  const before = getThreadSnapshot(threadId)
  let snapshot = before
  let compacted = false
  if (needCompact(effective, before, window)) {
    snapshot = compactThread(effective, {
      keep: MIN_RECENT_TURNS,
      repoPath: params.repoPath
    })
    compacted = true
  }
  const context = buildThreadContext({
    tasks: effective,
    snapshot,
    threadId,
    newPrompt: params.prompt,
    window,
    targetAlias: params.targetAlias,
    repoPath: params.repoPath
  })
  const covered = new Set(snapshot?.coveredIds ?? [])
  return {
    threadId,
    context,
    compacted,
    window,
    totalTurns: effective.length,
    recentTurns: effective.filter((task) => !covered.has(task.id)).length,
    contextTokens: estimateTokens(context)
  }
}

/** Build a handoff prompt (no trailing user request; caller appends it). */
export function buildHandoffContext(tasks: AgentTask[], targetAlias: string): string {
  const ordered = tasks.slice().sort((a, b) => {
    const at = Date.parse(a.createdAt) || 0
    const bt = Date.parse(b.createdAt) || 0
    if (at !== bt) return at - bt
    return a.id.localeCompare(b.id)
  })
  if (ordered.length === 0) return ''
  const threadId = threadIdOf(ordered[ordered.length - 1])
  const window = contextWindowFor(ordered)
  const snapshot = getThreadSnapshot(threadId)
  return buildThreadContext({
    tasks: ordered,
    snapshot,
    threadId,
    newPrompt: '',
    window,
    targetAlias,
    repoPath: ordered[ordered.length - 1]?.repoPath
  })
}

export function formatCompactionNotice(event: CompactionEvent): string {
  const key = event.manual ? 'terminalAgentCompactManual' : 'terminalAgentCompactAuto'
  return tStatic(key, {
    folded: String(event.foldedTurns),
    total: String(event.totalTurns),
    tokens: String(event.digestTokens)
  })
}
