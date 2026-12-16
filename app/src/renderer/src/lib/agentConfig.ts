import type {
  AgentAuthMethod,
  AgentConfigOption,
  AgentConfigOptionValue,
  AgentExtension
} from '@/types/api'
import { tStatic } from '@/lib/i18n'

export interface FlatConfigValue {
  value: string
  name: string
  group?: string
  description?: string
  tag?: string
}

/** Re-probe models only when the cached list is older than this. */
export const AGENT_MODEL_STALE_MS = 6 * 60 * 60 * 1000

export function authMethodId(method: AgentAuthMethod | undefined | null): string {
  if (!method) return ''
  return (method.id || method.methodId || '').trim()
}

export function isTerminalAuthMethod(method: AgentAuthMethod | undefined | null): boolean {
  if (!method) return false
  if (method.type) return method.type.toLowerCase() === 'terminal'
  return Boolean(method._meta?.['terminal-auth'])
}

export function isAgentAuthMethod(method: AgentAuthMethod | undefined | null): boolean {
  if (!method || isTerminalAuthMethod(method)) return false
  return Boolean(authMethodId(method))
}

function quoteTerminalArg(value: string): string {
  if (!value) return '""'
  if (!/[\s"']/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

/** Resolve the interactive login command advertised by ACP, falling back to the extension's command. */
export function terminalAuthCommand(
  ext: Pick<AgentExtension, 'command' | 'acpArgs' | 'loginCommand'>,
  methods?: AgentAuthMethod[]
): string {
  const method = (methods ?? []).find((item) => isTerminalAuthMethod(item))
  if (method) {
    const meta = method._meta?.['terminal-auth']
    if (meta && typeof meta.command === 'string' && meta.command.trim()) {
      const args = Array.isArray(meta.args) ? meta.args.filter((arg) => typeof arg === 'string') : []
      return [meta.command.trim(), ...args].map(quoteTerminalArg).join(' ')
    }
    if ((method.type || '').toLowerCase() === 'terminal') {
      const args = Array.isArray(method.args)
        ? method.args.filter((arg): arg is string => typeof arg === 'string')
        : []
      return [ext.command, ...(ext.acpArgs ?? []), ...args]
        .filter(Boolean)
        .map(quoteTerminalArg)
        .join(' ')
    }
  }
  return ext.loginCommand
}

function classifyModelSource(value: string, name: string): Pick<FlatConfigValue, 'group' | 'tag' | 'description'> | null {
  const raw = value.trim()
  if (!raw || raw.startsWith('[') || raw.startsWith('{')) return null
  const slash = raw.indexOf('/')
  if (slash <= 0) return null
  const provider = raw.slice(0, slash).toLowerCase()
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(provider)) return null
  const providerLabel = name.includes('/') ? name.slice(0, name.indexOf('/')).trim() : provider
  const isFree =
    /(^|[-_/ ])free($|[-_/ ])/i.test(raw) ||
    /\bfree\b/i.test(name) ||
    /免费/.test(name)
  if (provider === 'opencode-go') {
    return {
      group: tStatic('modelGroupOpenCodeGo'),
      tag: tStatic('modelSourceGoPlan'),
      description: tStatic('modelSourceGoPlanDesc')
    }
  }
  if (provider === 'opencode') {
    return {
      group: tStatic('modelGroupOpenCodeZen'),
      tag: isFree ? tStatic('modelSourceFree') : tStatic('modelSourceZenApi'),
      description: isFree
        ? tStatic('modelSourceFreeDesc')
        : tStatic('modelSourceZenApiDesc')
    }
  }
  if (provider.includes('copilot') || provider.includes('coding-plan') || provider.endsWith('-plan')) {
    return {
      group: tStatic('modelGroupSubscription', { provider: providerLabel }),
      tag: tStatic('modelSourceSubscription')
    }
  }
  return {
    group: tStatic('modelGroupApi', { provider: providerLabel }),
    tag: tStatic('modelSourceApi'),
    description: tStatic('modelSourceApiDesc', { provider: providerLabel })
  }
}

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
    const name = item.name || item.value
    const source = classifyModelSource(item.value, name)
    out.push({
      value: item.value,
      name,
      group: nextGroup || item.group || source?.group || undefined,
      description: item.description || source?.description,
      tag: source?.tag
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
