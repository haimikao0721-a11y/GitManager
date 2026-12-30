import type { AgentCoordinatorRun, AgentTask } from '@/types/api'

function taskTime(task: AgentTask): number {
  return Date.parse(task.createdAt) || 0
}

function sortByCreatedAsc(tasks: AgentTask[]): AgentTask[] {
  return tasks
    .slice()
    .sort((left, right) => taskTime(left) - taskTime(right) || left.id.localeCompare(right.id))
}

export function fusionBrainTaskIds(run: AgentCoordinatorRun | null | undefined): Set<string> {
  const ids = new Set<string>()
  if (!run) return ids
  for (const round of run.rounds ?? []) {
    if (round.brainTaskId) ids.add(round.brainTaskId)
  }
  return ids
}

/**
 * Group live/core tasks belonging to one Fusion run. Brain tasks are
 * identified by round.brainTaskId (not run.currentTaskId, which JSON-fallback
 * rounds overwrite with worker ids); every other task sharing threadId=run.id
 * is a dispatched worker.
 */
export function fusionRunTasks(
  run: AgentCoordinatorRun | null | undefined,
  tasks: AgentTask[]
): { brain: AgentTask[]; workers: AgentTask[] } {
  if (!run) return { brain: [], workers: [] }
  const brainIds = fusionBrainTaskIds(run)
  const runTasks = tasks.filter((task) => task.threadId === run.id)
  return {
    brain: sortByCreatedAsc(runTasks.filter((task) => brainIds.has(task.id))),
    workers: sortByCreatedAsc(runTasks.filter((task) => !brainIds.has(task.id)))
  }
}

/**
 * Wait until every task belonging to a Fusion run reaches a terminal state.
 * Falls back to the supplied collector so the UI's run status never flips to
 * completed while a dispatched worker is still streaming.
 */
export async function waitForFusionRunTasks(options: {
  runId: string
  collect: () => Promise<AgentTask[]>
  isCancelled?: () => boolean
  onTasks?: (tasks: AgentTask[]) => void
  pollMs?: number
  timeoutMs?: number
}): Promise<AgentTask[]> {
  const pollMs = Math.max(50, options.pollMs ?? 1200)
  const timeoutMs = options.timeoutMs ?? 0
  const startedAt = Date.now()
  while (true) {
    const tasks = await options
      .collect()
      .then((list) => list.filter((task) => task.threadId === options.runId))
      .catch(() => [] as AgentTask[])
    options.onTasks?.(tasks)
    const active = tasks.filter(
      (task) =>
        task.status === 'queued' ||
        task.status === 'starting' ||
        task.status === 'running' ||
        task.status === 'waiting_permission'
    )
    if (active.length === 0) return tasks
    if (options.isCancelled?.()) return tasks
    if (timeoutMs > 0 && Date.now() - startedAt >= timeoutMs) return tasks
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

export function taskDeepLink(taskId: string): string {
  const id = taskId.trim().slice(0, 160)
  return id ? `#task=${encodeURIComponent(id)}` : ''
}

/**
 * Parse a task id from `?task=<id>`, `#task=<id>` or `#/task/<id>` so a
 * secondary window / browser tab can open directly on a subagent.
 */
export function parseTaskIdFromUrl(search: string, hash: string): string {
  try {
    const fromSearch = new URLSearchParams(search || '').get('task')
    if (fromSearch && fromSearch.trim()) return fromSearch.trim().slice(0, 160)
  } catch {
    // Ignore malformed query strings.
  }
  const rawHash = (hash || '').replace(/^#/, '').trim()
  if (!rawHash) return ''
  if (rawHash.startsWith('/task/')) {
    const id = decodeURIComponent(rawHash.slice('/task/'.length)).trim()
    return id.slice(0, 160)
  }
  try {
    const fromHash = new URLSearchParams(rawHash).get('task')
    if (fromHash && fromHash.trim()) return fromHash.trim().slice(0, 160)
  } catch {
    // Ignore malformed hashes.
  }
  return ''
}
