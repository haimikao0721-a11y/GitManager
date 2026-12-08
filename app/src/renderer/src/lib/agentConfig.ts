import type {
  AgentConfigOption,
  AgentConfigOptionValue,
  AgentExtension
} from '@/types/api'

export interface FlatConfigValue {
  value: string
  name: string
  group?: string
  description?: string
}

/** Re-probe models only when the cached list is older than this. */
export const AGENT_MODEL_STALE_MS = 6 * 60 * 60 * 1000

/** Flatten nested ACP select options while keeping their group path. */
export function flattenOptionValues(
  options?: AgentConfigOptionValue[],
  group?: string
): FlatConfigValue[] {
  const out: FlatConfigValue[] = []
  for (const item of options ?? []) {
    const nextGroup = item.group || group
    if (item.options && item.options.length > 0) {
      out.push(...flattenOptionValues(item.options, nextGroup || item.name || item.value))
      continue
    }
    if (!item.value) continue
    out.push({
      value: item.value,
      name: item.name || item.value,
      group: nextGroup || item.group || undefined,
      description: item.description
    })
  }
  return out
}

export function findConfigOption(
  options: AgentConfigOption[] | undefined,
  idOrCategory: string
): AgentConfigOption | undefined {
  return (options ?? []).find(
    (option) => option.id === idOrCategory || option.category === idOrCategory
  )
}

export function findConfigOptionById(
  options: AgentConfigOption[] | undefined,
  id: string
): AgentConfigOption | undefined {
  return (options ?? []).find((option) => option.id === id)
}

export function selectableConfigOptions(
  options: AgentConfigOption[] | undefined
): AgentConfigOption[] {
  return (options ?? []).filter(
    (option) =>
      option.type === 'select' && flattenOptionValues(option.options).length > 0
  )
}

export function configOptionValue(
  ext: AgentExtension | undefined,
  option: AgentConfigOption | undefined
): string {
  if (!option) return ''
  return (
    ext?.configValues?.[option.id] ||
    option.currentValue ||
    flattenOptionValues(option.options)[0]?.value ||
    ''
  )
}

/**
 * Effective task config: extension defaults plus explicit per-task overrides.
 * Used by the composer and the @Agent dialog so the UI shows exactly what
 * will be sent through session/set_config_option.
 */
export function buildTaskConfig(
  ext: AgentExtension | undefined,
  options: AgentConfigOption[] | undefined,
  overrides?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const option of selectableConfigOptions(options)) {
    const value = configOptionValue(ext, option)
    if (value) out[option.id] = value
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value) out[key] = value
  }
  return out
}

export function formatModelLabel(value: string): string {
  const raw = (value || '').trim()
  if (!raw) return ''
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      const parts: string[] = []
      const collect = (item: unknown) => {
        if (typeof item === 'string') {
          if (item.trim()) parts.push(item.trim())
        } else if (Array.isArray(item)) {
          item.forEach(collect)
        } else if (item && typeof item === 'object') {
          for (const child of Object.values(item as Record<string, unknown>)) collect(child)
        }
      }
      collect(parsed)
      if (parts.length > 0) return parts[parts.length - 1]
    } catch {
      // Fall through to plain string handling.
    }
  }
  const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  return slash >= 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw
}
