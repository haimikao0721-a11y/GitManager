import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// Import the store first so the app ->
// i18n -> store -> agentStorage initialization order matches the browser.
import '@/store/app'
import {
  AGENT_TASK_HISTORY_LIMIT,
  cacheAgentModels,
  loadAgentAutonomy,
  loadAgentFusionHistory,
  loadAgentModelCache,
  loadAgentTaskHistory,
  persistAgentAutonomy,
  persistAgentFusionHistory,
  persistAgentTaskHistory,
  removeAgentModelsCache
} from '@/store/agentStorage'
import { MemoryStorage, createMockWindow, makeTask } from '@/test/helpers'

describe('agent storage', () => {
  let storage: MemoryStorage

  beforeEach(() => {
    storage = new MemoryStorage()
    vi.stubGlobal('window', createMockWindow(storage))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('normalizes autonomy values', () => {
    expect(loadAgentAutonomy()).toBe('auto')
    persistAgentAutonomy('collaborate')
    expect(loadAgentAutonomy()).toBe('collaborate')
    storage.setItem('gitmanager.agentAutonomy.v1', 'bogus')
    expect(loadAgentAutonomy()).toBe('auto')
  })

  it('marks interrupted tasks failed on load and sorts/limits history', () => {
    const tasks = [
      makeTask({
        id: 'a',
        status: 'running',
        updatedAt: '2026-01-01T00:00:01.000Z'
      }),
      makeTask({
        id: 'b',
        status: 'completed',
        updatedAt: '2026-01-01T00:00:03.000Z'
      }),
      makeTask({
        id: 'c',
        status: 'queued',
        updatedAt: '2026-01-01T00:00:02.000Z'
      }),
      { id: '', alias: 'broken' }
    ]
    storage.setItem('gitmanager.agentTaskHistory.v1', JSON.stringify(tasks))
    const loaded = loadAgentTaskHistory()
    // Interrupted tasks get updatedAt=now, so they sort above older completed tasks.
    expect(loaded.map((task) => task.id)).toEqual(['c', 'a', 'b'])
    expect(loaded.find((task) => task.id === 'a')?.status).toBe('failed')
    expect(loaded.find((task) => task.id === 'a')?.error).toBeTruthy()
    expect(loaded.find((task) => task.id === 'c')?.status).toBe('failed')
    expect(loaded.find((task) => task.id === 'b')?.status).toBe('completed')

    const many = Array.from({ length: AGENT_TASK_HISTORY_LIMIT + 5 }, (_, i) =>
      makeTask({
        id: `t${i}`,
        updatedAt: new Date(2026, 0, 1, 0, 0, i).toISOString()
      })
    )
    storage.setItem('gitmanager.agentTaskHistory.v1', JSON.stringify(many))
    const limited = loadAgentTaskHistory()
    expect(limited).toHaveLength(AGENT_TASK_HISTORY_LIMIT)
    expect(limited[0].id).toBe(`t${AGENT_TASK_HISTORY_LIMIT + 4}`)
  })

  it('persists compacted task history asynchronously', () => {
    vi.useFakeTimers()
    persistAgentTaskHistory([
      makeTask({
        outputText: 'x'.repeat(20000),
        thoughtText: 'y'.repeat(20000)
      })
    ])
    expect(storage.getItem('gitmanager.agentTaskHistory.v1')).toBeNull()
    vi.advanceTimersByTime(300)
    const saved = JSON.parse(storage.getItem('gitmanager.agentTaskHistory.v1') ?? '[]')
    expect(saved).toHaveLength(1)
    expect(saved[0].outputText.length).toBeLessThan(20000)
    expect(saved[0].thoughtText.length).toBeLessThan(20000)
  })

  it('converts interrupted fusion runs to failed on load', () => {
    storage.setItem(
      'gitmanager.agentFusionHistory.v1',
      JSON.stringify([
        { id: 'run-1', status: 'running', summary: '' },
        { id: 'run-2', status: 'completed', summary: 'ok' },
        { status: 'completed' }
      ])
    )
    const loaded = loadAgentFusionHistory()
    expect(loaded).toHaveLength(2)
    expect(loaded[0]).toMatchObject({ id: 'run-1', status: 'failed' })
    expect(loaded[0].summary).toContain('interrupted')
    expect(loaded[1]).toMatchObject({ id: 'run-2', status: 'completed' })

    persistAgentFusionHistory(
      Array.from({ length: 25 }, (_, i) => ({
        id: `run-${i}`,
        status: 'completed',
        summary: 'x'.repeat(15000)
      })) as never[]
    )
    const stored = JSON.parse(storage.getItem('gitmanager.agentFusionHistory.v1') ?? '[]')
    expect(stored).toHaveLength(20)
    expect(stored[0].summary.length).toBe(12000)
  })

  it('caches and removes agent model options', () => {
    expect(loadAgentModelCache()).toEqual({})
    cacheAgentModels('ext-1', [{ id: 'model', name: 'Model', type: 'select' }], 123)
    expect(loadAgentModelCache()['ext-1']).toEqual({
      options: [{ id: 'model', name: 'Model', type: 'select' }],
      updatedAt: 123
    })
    cacheAgentModels('ext-1', [], 456)
    expect(loadAgentModelCache()).toEqual({})
    cacheAgentModels('ext-2', [{ id: 'model', name: 'Model', type: 'select' }], 1)
    removeAgentModelsCache('ext-2')
    expect(loadAgentModelCache()).toEqual({})
  })
})
