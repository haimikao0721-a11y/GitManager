import { describe, expect, it } from 'vitest'
import {
  fusionBrainTaskIds,
  fusionRunTasks,
  parseTaskIdFromUrl,
  taskDeepLink,
  waitForFusionRunTasks
} from '@/lib/fusionWorkers'
import { makeTask } from '@/test/helpers'
import type { AgentCoordinatorRun, AgentTask } from '@/types/api'

function run(overrides: Partial<AgentCoordinatorRun> = {}): AgentCoordinatorRun {
  return {
    id: 'coord_run1',
    brainAlias: 'opencode',
    workerAliases: ['cursor', 'codex'],
    goal: 'Fix the tests',
    repoPath: 'E:\\repo',
    maxRounds: 2,
    mode: 'mcp',
    status: 'running',
    rounds: [
      {
        index: 1,
        brainTaskId: 'task_brain',
        brainOutput: '',
        status: 'running',
        summary: '',
        error: '',
        tasks: []
      }
    ],
    summary: '',
    createdAt: 1,
    currentTaskId: 'task_brain',
    ...overrides
  }
}

describe('fusion worker grouping', () => {
  it('separates the brain task from MCP-dispatched workers', () => {
    const fusion = run()
    const tasks = [
      makeTask({
        id: 'task_worker2',
        alias: 'codex',
        threadId: fusion.id,
        createdAt: '2026-01-01T00:00:03.000Z'
      }),
      makeTask({
        id: 'task_brain',
        alias: 'opencode',
        threadId: fusion.id,
        createdAt: '2026-01-01T00:00:01.000Z'
      }),
      makeTask({
        id: 'task_worker1',
        alias: 'cursor',
        threadId: fusion.id,
        createdAt: '2026-01-01T00:00:02.000Z'
      }),
      makeTask({
        id: 'task_other',
        alias: 'cursor',
        threadId: 'other_thread',
        createdAt: '2026-01-01T00:00:00.000Z'
      })
    ]
    const grouped = fusionRunTasks(fusion, tasks)
    expect(grouped.brain.map((task) => task.id)).toEqual(['task_brain'])
    expect(grouped.workers.map((task) => task.id)).toEqual(['task_worker1', 'task_worker2'])
    expect(fusionBrainTaskIds(fusion)).toEqual(new Set(['task_brain']))
  })

  it('uses round brain ids rather than currentTaskId in JSON fallback rounds', () => {
    const fusion = run({
      mode: 'json',
      currentTaskId: 'task_worker_b',
      rounds: [
        {
          index: 1,
          brainTaskId: 'task_brain_1',
          brainOutput: '',
          status: 'completed',
          summary: '',
          error: '',
          tasks: [
            {
              id: 'r1-t0',
              alias: 'cursor',
              prompt: 'a',
              status: 'completed',
              taskId: 'task_worker_a',
              output: '',
              error: ''
            }
          ]
        },
        {
          index: 2,
          brainTaskId: 'task_brain_2',
          brainOutput: '',
          status: 'running',
          summary: '',
          error: '',
          tasks: []
        }
      ]
    })
    const tasks = [
      makeTask({ id: 'task_brain_1', threadId: fusion.id }),
      makeTask({ id: 'task_worker_a', threadId: fusion.id }),
      makeTask({ id: 'task_brain_2', threadId: fusion.id }),
      makeTask({ id: 'task_worker_b', threadId: fusion.id })
    ]
    const grouped = fusionRunTasks(fusion, tasks)
    expect(grouped.brain.map((task) => task.id)).toEqual(['task_brain_1', 'task_brain_2'])
    expect(grouped.workers.map((task) => task.id)).toEqual(['task_worker_a', 'task_worker_b'])
  })

  it('treats all run tasks as workers when no brain id is recorded yet', () => {
    const fusion = run({ rounds: [] })
    const tasks = [makeTask({ id: 'task_a', threadId: fusion.id })]
    expect(fusionRunTasks(fusion, tasks).brain).toEqual([])
    expect(fusionRunTasks(fusion, tasks).workers.map((task) => task.id)).toEqual(['task_a'])
    expect(fusionRunTasks(null, tasks)).toEqual({ brain: [], workers: [] })
  })
})

describe('task deep links', () => {
  it('builds and parses ?task=, #task= and #/task/ urls', () => {
    expect(taskDeepLink('task_abc')).toBe('#task=task_abc')
    expect(taskDeepLink('  ')).toBe('')
    expect(parseTaskIdFromUrl('?task=task_abc', '')).toBe('task_abc')
    expect(parseTaskIdFromUrl('', '#task=task_xyz')).toBe('task_xyz')
    expect(parseTaskIdFromUrl('', '#/task/task_123')).toBe('task_123')
    expect(parseTaskIdFromUrl('?task=task_query', '#task=task_hash')).toBe('task_query')
    expect(parseTaskIdFromUrl('', '#/task/task%20space')).toBe('task space')
    expect(parseTaskIdFromUrl('', '#other=1')).toBe('')
    expect(parseTaskIdFromUrl('', '')).toBe('')
    expect(parseTaskIdFromUrl('', `#task=${'a'.repeat(300)}`)).toHaveLength(160)
  })
})

describe('waiting for a Fusion run', () => {
  it('waits until every worker reaches a terminal status', async () => {
    let calls = 0
    const collected: AgentTask[][] = []
    const tasks = await waitForFusionRunTasks({
      runId: 'coord_wait',
      pollMs: 5,
      collect: async () => {
        calls += 1
        if (calls === 1) {
          return [
            makeTask({ id: 'task_brain', threadId: 'coord_wait', status: 'completed' }),
            makeTask({ id: 'task_worker', threadId: 'coord_wait', status: 'running' })
          ]
        }
        if (calls === 2) {
          return [
            makeTask({ id: 'task_brain', threadId: 'coord_wait', status: 'completed' }),
            makeTask({
              id: 'task_worker',
              threadId: 'coord_wait',
              status: 'completed',
              outputText: 'worker done'
            })
          ]
        }
        return []
      },
      onTasks: (list) => collected.push(list)
    })
    expect(calls).toBe(2)
    expect(collected).toHaveLength(2)
    expect(tasks.map((task) => task.id)).toEqual(['task_brain', 'task_worker'])
    expect(tasks.find((task) => task.id === 'task_worker')?.outputText).toBe('worker done')
  })

  it('ignores tasks from other runs and returns immediately when cancelled', async () => {
    let calls = 0
    const tasks = await waitForFusionRunTasks({
      runId: 'coord_cancel',
      pollMs: 5,
      isCancelled: () => true,
      collect: async () => {
        calls += 1
        return [
          makeTask({ id: 'task_other', threadId: 'coord_other', status: 'running' }),
          makeTask({ id: 'task_worker', threadId: 'coord_cancel', status: 'running' })
        ]
      }
    })
    expect(calls).toBe(1)
    expect(tasks.map((task) => task.id)).toEqual(['task_worker'])
  })
})
