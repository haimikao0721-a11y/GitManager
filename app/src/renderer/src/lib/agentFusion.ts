import type { AgentConfigOption, AgentExtension } from '@/types/api'
import {
  configOptionValue,
  findConfigOption,
  flattenOptionValues,
  formatModelLabel
} from '@/lib/agentConfig'

export type FusionLevel = 'light' | 'standard' | 'heavy'

export interface FusionRouteRule {
  alias: string
  model: string
}

export interface FusionAssignment {
  alias: string
  extensionId: string
  model: string
  thinkingId: string
  thinkingValue: string
  configValues: Record<string, string>
}

export interface FusionPlan {
  level: FusionLevel
  brain: FusionAssignment
  workers: FusionAssignment[]
  maxRounds: number
}

const ROUTE_STORAGE_KEY = 'gitmanager.agentRouter.v1'

function loadRoutes(): Record<FusionLevel, FusionRouteRule> {
  const empty: Record<FusionLevel, FusionRouteRule> = {
    light: { alias: '', model: '' },
    standard: { alias: '', model: '' },
    heavy: { alias: '', model: '' }
  }
  try {
    const raw = window.localStorage.getItem(ROUTE_STORAGE_KEY)
    if (!raw) return empty
    const parsed = JSON.parse(raw) as {
      routes?: Partial<Record<FusionLevel, Partial<FusionRouteRule>>>
    }
    for (const level of ['light', 'standard', 'heavy'] as FusionLevel[]) {
      empty[level] = {
        alias: String(parsed.routes?.[level]?.alias ?? ''),
        model: String(parsed.routes?.[level]?.model ?? '')
      }
    }
  } catch {
    // Fall back to defaults.
  }
  return empty
}

export function normalizeFusionLevel(value: string): FusionLevel | null {
  const text = value.toLowerCase().replace(/^-+/, '')
  if (text === 'lite' || text === 'light' || text === '小' || text === '轻') return 'light'
  if (text === 'std' || text === 'standard' || text === '中' || text === '标准')
    return 'standard'
  if (text === 'heavy' || text === 'strong' || text === '重' || text === '重任务')
    return 'heavy'
  return null
}

export function estimateFusionLevel(goal: string): FusionLevel {
  const text = goal.toLowerCase()
  let score = 0
  if (goal.length > 1500) score += 3
  else if (goal.length > 600) score += 2
  else if (goal.length > 250) score += 1

  const heavyWords = [
    'architecture',
    'refactor',
    'migration',
    'migrate',
    'security',
    'performance',
    'entire repo',
    'multiple files',
    'across files',
    '重构',
    '架构',
    '迁移',
    '安全',
    '性能',
    '跨文件',
    '整个仓库',
    '测试覆盖'
  ]
  const lightWords = [
    'typo',
    'rename',
    'explain',
    'read this',
    'simple',
    'quick',
    '小改',
    '改名',
    '解释',
    '看看',
    '简单'
  ]
  if (heavyWords.some((word) => text.includes(word))) score += 2
  if (lightWords.some((word) => text.includes(word))) score -= 1
  return score >= 3 ? 'heavy' : score >= 1 ? 'standard' : 'light'
}

function pickModel(
  ext: AgentExtension,
  options: AgentConfigOption[] | undefined,
  level: FusionLevel,
  routeModel: string
): string {
  if (routeModel) return routeModel
  const modelOption = findConfigOption(options, 'model')
  const values = flattenOptionValues(modelOption?.options)
  if (values.length === 0) return configOptionValue(ext, modelOption)
  const tokens =
    level === 'light'
      ? ['free', 'flash', 'haiku', 'mini', 'lite', 'nano', 'fast']
      : level === 'heavy'
        ? ['pro', 'opus', 'sonnet', 'max', 'ultra', 'thinking', 'reason']
        : []
  if (tokens.length > 0) {
    const match = values.find((value) =>
      tokens.some((token) =>
        `${value.name} ${value.value}`.toLowerCase().includes(token)
      )
    )
    if (match) return match.value
  }
  return (
    ext.configValues?.model ||
    modelOption?.currentValue ||
    values[0]?.value ||
    ''
  )
}

function pickThinking(
  options: AgentConfigOption[] | undefined,
  level: FusionLevel
): { id: string; value: string } {
  const option = (options ?? []).find((item) => {
    const signature = `${item.id} ${item.category ?? ''} ${item.name}`.toLowerCase()
    return /think|reason|effort/.test(signature)
  })
  if (!option) return { id: '', value: '' }
  const values = flattenOptionValues(option.options)
  if (values.length === 0) return { id: '', value: '' }
  const preferred =
    level === 'light'
      ? ['off', 'none', 'minimal', 'low', 'fast']
      : level === 'heavy'
        ? ['max', 'highest', 'extended', 'ultra', 'high']
        : ['high', 'medium', 'default', 'standard', 'on']
  for (const token of preferred) {
    const match = values.find((item) =>
      `${item.value} ${item.name}`.toLowerCase().includes(token)
    )
    if (match) return { id: option.id, value: match.value }
  }
  const fallback = level === 'heavy' ? values[values.length - 1] : values[0]
  return { id: option.id, value: fallback?.value ?? '' }
}

function assignmentFor(
  ext: AgentExtension,
  options: AgentConfigOption[] | undefined,
  level: FusionLevel,
  routeModel: string
): FusionAssignment {
  const model = pickModel(ext, options, level, routeModel)
  const thinking = pickThinking(options, level)
  const configValues: Record<string, string> = {}
  const modelOption = findConfigOption(options, 'model')
  if (model && modelOption) configValues[modelOption.id] = model
  if (thinking.id && thinking.value) configValues[thinking.id] = thinking.value
  return {
    alias: ext.alias,
    extensionId: ext.id,
    model,
    thinkingId: thinking.id,
    thinkingValue: thinking.value,
    configValues
  }
}

export function planFusion(params: {
  level: FusionLevel
  extensions: AgentExtension[]
  models: Record<string, AgentConfigOption[]>
}): { plan: FusionPlan } | { error: string } {
  const enabled = params.extensions.filter((ext) => ext.enabled)
  if (enabled.length < 2) {
    return { error: 'Fusion 需要至少两个已启用 ACP（一个 brain + 至少一个 worker）' }
  }
  const routes = loadRoutes()
  const route = routes[params.level]
  const brainExt =
    enabled.find((ext) => ext.alias.toLowerCase() === route.alias.toLowerCase()) ??
    enabled[0]
  const brain = assignmentFor(
    brainExt,
    params.models[brainExt.id],
    params.level,
    route.alias.toLowerCase() === brainExt.alias.toLowerCase() ? route.model : ''
  )
  const workers = enabled
    .filter((ext) => ext.alias !== brainExt.alias)
    .map((ext) =>
      assignmentFor(ext, params.models[ext.id], params.level, '')
    )
  return {
    plan: {
      level: params.level,
      brain,
      workers,
      maxRounds: params.level === 'light' ? 1 : params.level === 'heavy' ? 3 : 2
    }
  }
}

export function fusionConfigForWorker(
  plan: FusionPlan,
  alias: string
): Record<string, string> {
  const normalized = alias.toLowerCase()
  if (plan.brain.alias.toLowerCase() === normalized) return plan.brain.configValues
  return (
    plan.workers.find((worker) => worker.alias.toLowerCase() === normalized)
      ?.configValues ?? {}
  )
}

export function fusionAssignmentLabel(assignment: FusionAssignment): string {
  const model = assignment.model
    ? formatModelLabel(assignment.model)
    : 'default'
  const thinking = assignment.thinkingValue
  return `@${assignment.alias} (${model}${thinking ? ` · ${thinking}` : ''})`
}
