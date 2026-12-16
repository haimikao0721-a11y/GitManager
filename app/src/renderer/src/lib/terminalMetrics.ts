import type {
  AgentConfigOption,
  AgentExtension,
  AgentTask
} from '@/types/api'
import { findConfigOption, flattenOptionValues, formatModelLabel } from '@/lib/agentConfig'

/** Fallback when neither ACP usage updates nor the model lookup provide a window. */
export const FALLBACK_CONTEXT_WINDOW = 128000

interface ModelWindowRule {
  pattern: RegExp
  tokens: number
}

/**
 * Best-effort context window table for the models commonly exposed through
 * ACP CLIs. ACP `usage_update.size` always wins when the agent reports it; this
 * table is only used so the UI can still show a meaningful denominator before
 * the first usage update arrives (or for agents that never report `size`).
 */
const MODEL_WINDOW_RULES: ModelWindowRule[] = [
  { pattern: /(?:^|[/\s_-])1m(?:$|[/\s_-])/i, tokens: 1000000 },
  { pattern: /gpt-4\.1/i, tokens: 1047576 },
  { pattern: /gpt-5/i, tokens: 400000 },
  { pattern: /(?:^|[/\s_-])(?:o1|o3|o4)(?:$|[-_.\s/])/i, tokens: 200000 },
  { pattern: /gpt-4o|gpt-4-turbo|gpt-4(?:$|[-_.\s/])/i, tokens: 128000 },
  { pattern: /claude/i, tokens: 200000 },
  { pattern: /gemini/i, tokens: 1048576 },
  { pattern: /grok-4/i, tokens: 256000 },
  { pattern: /grok/i, tokens: 131072 },
  { pattern: /deepseek/i, tokens: 65536 },
  { pattern: /qwen/i, tokens: 131072 },
  { pattern: /kimi|moonshot/i, tokens: 262144 },
  { pattern: /glm/i, tokens: 131072 },
  { pattern: /minimax/i, tokens: 204800 },
  { pattern: /codestral/i, tokens: 262144 },
  { pattern: /mistral/i, tokens: 131072 },
  { pattern: /llama/i, tokens: 131072 }
]

export function lookupModelContextWindow(model: string | undefined): number | null {
  const needle = (model ?? '').trim()
  if (!needle) return null
  for (const rule of MODEL_WINDOW_RULES) {
    if (rule.pattern.test(needle)) return rule.tokens
  }
  return null
}

function findOptionByKind(
  options: AgentConfigOption[] | undefined,
  kind: 'model' | 'effort'
): AgentConfigOption | undefined {
  if (!options) return undefined
  if (kind === 'model') {
    return (
      findConfigOption(options, 'model') ??
      options.find((option) =>
        /model/.test(`${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase())
      )
    )
  }
  return options.find((option) =>
    /think|reason|effort/.test(
      `${option.id} ${option.category ?? ''} ${option.name}`.toLowerCase()
    )
  )
}

export interface AgentModelInfo {
  modelRaw: string
  modelLabel: string
  effortRaw: string
  effortLabel: string
}

function shortEffortLabel(raw: string, name: string | undefined): string {
  const clean = (name || raw || '').trim()
  if (!clean) return ''
  // Keep compact values such as "high" / "max" / "medium"; collapse verbose
  // provider labels like "High reasoning effort" to their leading token.
  const lower = clean.toLowerCase()
  const known = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh', 'highest', 'auto']
  const hit = known.find((item) => lower === item || lower.startsWith(`${item} `))
  if (hit) return hit === 'xhigh' ? 'max' : hit
  return clean.length > 14 ? clean.slice(0, 14) : clean
}

export function resolveAgentModelInfo(
  ext: AgentExtension | undefined,
  options: AgentConfigOption[] | undefined,
  configValues?: Record<string, string>
): AgentModelInfo {
  const values = configValues ?? ext?.configValues ?? {}
  const modelOption = findOptionByKind(options, 'model')
  const effortOption = findOptionByKind(options, 'effort')
  const modelValues = flattenOptionValues(modelOption?.options)
  const effortValues = flattenOptionValues(effortOption?.options)

  let modelRaw =
    (modelOption ? values[modelOption.id] : '') ||
    values.model ||
    modelOption?.currentValue ||
    modelValues[0]?.value ||
    ''
  if (!modelRaw) {
    const modelKey = Object.keys(values).find((key) => /model/i.test(key))
    if (modelKey) modelRaw = values[modelKey] || ''
  }

  let effortRaw = effortOption
    ? values[effortOption.id] ||
      effortOption.currentValue ||
      effortValues[0]?.value ||
      ''
    : ''
  let effortName: string | undefined
  if (!effortRaw) {
    const effortKey = Object.keys(values).find((key) => /think|reason|effort/i.test(key))
    if (effortKey) effortRaw = values[effortKey] || ''
  }
  if (effortRaw) {
    const matched = effortValues.find((item) => item.value === effortRaw)
    effortName = matched?.name || matched?.value
  }
  return {
    modelRaw,
    modelLabel: formatModelLabel(modelRaw),
    effortRaw,
    effortLabel: effortRaw ? shortEffortLabel(effortRaw, effortName) : ''
  }
}

export function formatAgentTag(
  alias: string,
  modelLabel: string,
  effortLabel: string
): string {
  const cleanAlias = alias.replace(/^@/, '')
  const parts = [modelLabel, effortLabel].filter(Boolean)
  return parts.length > 0 ? `@${cleanAlias}(${parts.join(' · ')})` : `@${cleanAlias}`
}

export function formatTokens(value: number): string {
  const tokens = Number(value) || 0
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 100_000) return `${Math.round(tokens / 1000)}k`
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(1)}k`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(2)}k`
  return String(Math.round(tokens))
}

export function formatPercent(ratio: number): string {
  const pct = Math.max(0, Math.min(100, ratio * 100))
  if (pct > 0 && pct < 10) return `${pct.toFixed(1)}%`
  return `${Math.round(pct)}%`
}

function estimateTextTokens(text: string): number {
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

export interface TerminalTaskMetrics {
  /** Context tokens attributed to this task (ACP `usage.used` or estimate). */
  contextUsed: number
  contextEstimated: boolean
  /** Actual context window reported by ACP or looked up from the model. */
  contextWindow: number
  windowSource: 'reported' | 'model' | 'fallback'
  contextRatio: number
  /** Estimated output + reasoning tokens used for the average throughput calculation. */
  outputTokens: number
  /** Time spent across model generation phase(s); falls back to wall time for legacy tasks. */
  generationMs: number
  speedTokensPerSec: number
  durationMs: number
  running: boolean
  costAmount: number
  costCurrency: string
}

export function isTaskRunning(task: AgentTask): boolean {
  return (
    task.status === 'queued' ||
    task.status === 'starting' ||
    task.status === 'running' ||
    task.status === 'waiting_permission'
  )
}

export function computeTaskMetrics(
  task: AgentTask | undefined | null,
  modelLabel: string,
  now = Date.now()
): TerminalTaskMetrics | null {
  if (!task) return null
  const reportedUsed = Math.max(0, Number(task.usage?.used ?? 0))
  const reportedWindow = Math.max(0, Number(task.usage?.size ?? 0))
  const running = isTaskRunning(task)

  let contextUsed = reportedUsed
  let contextEstimated = false
  if (contextUsed <= 0) {
    const estimate =
      estimateTextTokens(task.prompt ?? '') +
      estimateTextTokens(task.outputText ?? '') +
      estimateTextTokens(task.thoughtText ?? '')
    if (estimate > 0) {
      contextUsed = estimate
      contextEstimated = true
    }
  }

  let contextWindow = reportedWindow
  let windowSource: TerminalTaskMetrics['windowSource'] = 'reported'
  if (contextWindow <= 0) {
    const lookup = lookupModelContextWindow(modelLabel || String(task.configValues?.model ?? ''))
    if (lookup) {
      contextWindow = lookup
      windowSource = 'model'
    } else {
      contextWindow = FALLBACK_CONTEXT_WINDOW
      windowSource = 'fallback'
    }
  }
  const contextRatio = contextWindow > 0 ? Math.min(1, contextUsed / contextWindow) : 0

  const outputTokens =
    estimateTextTokens(task.outputText ?? '') + estimateTextTokens(task.thoughtText ?? '')
  const createdMs = Date.parse(task.createdAt) || 0
  const updatedMs = Date.parse(task.updatedAt) || 0
  let durationMs = Number(task.durationMs) || 0
  if (durationMs <= 0 && createdMs > 0 && updatedMs > createdMs) {
    durationMs = updatedMs - createdMs
  }
  if (running && createdMs > 0) {
    durationMs = Math.max(durationMs, Math.max(0, now - createdMs))
  }
  // ACP only reports context usage (input window), not output token counts or
  // decode time. Use streaming generation time when the core measured it so
  // tool execution, permission waits and startup no longer drag the average
  // down; never fall back to usage.used (whole context) as a token count.
  const reportedGenerationMs = Math.max(0, Number(task.generationMs ?? 0))
  const generationMs = reportedGenerationMs > 0 ? reportedGenerationMs : durationMs
  const speedTokensPerSec =
    outputTokens > 0 && generationMs >= 100
      ? outputTokens / (generationMs / 1000)
      : 0

  return {
    contextUsed,
    contextEstimated,
    contextWindow,
    windowSource,
    contextRatio,
    outputTokens,
    generationMs,
    speedTokensPerSec,
    durationMs,
    running,
    costAmount: Number(task.usage?.cost?.amount ?? 0) || 0,
    costCurrency: String(task.usage?.cost?.currency ?? '') || 'USD'
  }
}

export function latestTaskOfThread(tasks: AgentTask[], task: AgentTask | undefined): AgentTask | undefined {
  if (!task) return undefined
  const threadId = task.threadId || task.id
  let latest = task
  let latestAt = Date.parse(task.updatedAt) || 0
  for (const item of tasks) {
    if ((item.threadId || item.id) !== threadId) continue
    const at = Date.parse(item.updatedAt) || 0
    if (at > latestAt) {
      latest = item
      latestAt = at
    }
  }
  return latest
}
