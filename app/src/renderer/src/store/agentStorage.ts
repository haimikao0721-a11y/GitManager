import type { AgentAutonomy, AgentConfigOption, AgentCoordinatorRun, AgentTask, AgentUsageRecord } from '@/types/api'
import { tStatic } from '@/lib/i18n'

const AGENT_USAGE_KEY = 'gitmanager.agentUsage.v1'
const AGENT_TASK_HISTORY_KEY = 'gitmanager.agentTaskHistory.v1'
const AGENT_MODEL_CACHE_KEY = 'gitmanager.agentModelCache.v3'
const AGENT_FUSION_HISTORY_KEY = 'gitmanager.agentFusionHistory.v1'
const AGENT_AUTONOMY_KEY = 'gitmanager.agentAutonomy.v1'
export function loadAgentAutonomy(): AgentAutonomy {
  try {
    const raw = window.localStorage.getItem(AGENT_AUTONOMY_KEY)
    if (raw === 'collaborate' || raw === 'auto' || raw === 'unattended') return raw
  } catch {
    // Ignore storage restrictions.
  }
  return 'auto'
}

export function persistAgentAutonomy(value: AgentAutonomy): void {
  try {
    window.localStorage.setItem(AGENT_AUTONOMY_KEY, value)
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function loadAgentUsage(): AgentUsageRecord[] {
  try {
    const raw = window.localStorage.getItem(AGENT_USAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as AgentUsageRecord[]).slice(-2000) : []
  } catch {
    return []
  }
}

export function persistAgentUsage(records: AgentUsageRecord[]): void {
  try {
    window.localStorage.setItem(AGENT_USAGE_KEY, JSON.stringify(records.slice(-2000)))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export const AGENT_TASK_HISTORY_LIMIT = 120
const AGENT_TASK_TEXT_LIMIT = 16000

export function loadAgentTaskHistory(): AgentTask[] {
  try {
    const raw = window.localStorage.getItem(AGENT_TASK_HISTORY_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const tasks: AgentTask[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const task = entry as AgentTask
      if (!task.id || !task.alias) continue
      const interrupted =
        task.status === 'queued' || task.status === 'starting' ||
        task.status === 'running' ||
        task.status === 'waiting_permission'
      tasks.push(
        interrupted
          ? {
              ...task,
              status: 'failed',
              error: task.error || tStatic('agentTaskInterruptedNotice'),
              pendingPermission: null,
              updatedAt: new Date().toISOString()
            }
          : task
      )
    }
    return tasks
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, AGENT_TASK_HISTORY_LIMIT)
  } catch {
    return []
  }
}

let taskHistoryTimer: number | null = null

export function persistAgentTaskHistory(tasks: AgentTask[]): void {
  if (taskHistoryTimer !== null) window.clearTimeout(taskHistoryTimer)
  taskHistoryTimer = window.setTimeout(() => {
    taskHistoryTimer = null
    try {
      const compact = tasks.slice(0, AGENT_TASK_HISTORY_LIMIT).map((task) => ({
        ...task,
        outputText: (task.outputText ?? '').slice(0, AGENT_TASK_TEXT_LIMIT),
        thoughtText: (task.thoughtText ?? '').slice(0, AGENT_TASK_TEXT_LIMIT),
        steps: (task.steps ?? []).slice(-80),
        pendingPermission: null
      }))
      window.localStorage.setItem(AGENT_TASK_HISTORY_KEY, JSON.stringify(compact))
    } catch {
      // Ignore storage quota or sandbox restrictions.
    }
  }, 250)
}

export interface AgentModelCacheEntry {
  options: AgentConfigOption[]
  updatedAt: number
}

export function loadAgentModelCache(): Record<string, AgentModelCacheEntry> {
  try {
    const raw = window.localStorage.getItem(AGENT_MODEL_CACHE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, AgentModelCacheEntry> = {}
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue
      const value = entry as Partial<AgentModelCacheEntry>
      if (!Array.isArray(value.options) || typeof value.updatedAt !== 'number') continue
      out[id] = { options: value.options, updatedAt: value.updatedAt }
    }
    return out
  } catch {
    return {}
  }
}

export function persistAgentModelCache(cache: Record<string, AgentModelCacheEntry>): void {
  try {
    window.localStorage.setItem(AGENT_MODEL_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function cacheAgentModels(id: string, options: AgentConfigOption[], updatedAt: number): void {
  const cache = loadAgentModelCache()
  if (options.length === 0) delete cache[id]
  else cache[id] = { options, updatedAt }
  persistAgentModelCache(cache)
}

export function removeAgentModelsCache(id: string): void {
  const cache = loadAgentModelCache()
  if (!(id in cache)) return
  delete cache[id]
  persistAgentModelCache(cache)
}

export function loadAgentFusionHistory(): AgentCoordinatorRun[] {
  try {
    const raw = window.localStorage.getItem(AGENT_FUSION_HISTORY_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is AgentCoordinatorRun => Boolean(item && typeof item === 'object' && item.id))
      .map((run) =>
        run.status === 'running'
          ? {
              ...run,
              status: 'failed' as const,
              summary:
                run.summary ||
                'Fusion run was interrupted by app exit（应用退出，Fusion 运行已中断）'
            }
          : run
      )
      .slice(0, 20)
  } catch {
    return []
  }
}

export function persistAgentFusionHistory(runs: AgentCoordinatorRun[]): void {
  try {
    const compact = runs.slice(0, 20).map((run) => ({
      ...run,
      rounds: (run.rounds ?? []).slice(-12),
      summary: (run.summary ?? '').slice(0, 12000)
    }))
    window.localStorage.setItem(AGENT_FUSION_HISTORY_KEY, JSON.stringify(compact))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export const initialAgentModelCache = loadAgentModelCache()
