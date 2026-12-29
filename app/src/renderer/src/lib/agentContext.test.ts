import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_CONTEXT_WINDOW,
  THREAD_SNAPSHOT_TTL_MS,
  buildHandoffContext,
  buildThreadContext,
  collectThreadTasks,
  compactThread,
  consumeCompactionEvent,
  contextWindowFor,
  estimateTokens,
  getThreadSnapshot,
  prepareFollowUpContext,
  pruneThreadSnapshots,
  saveThreadSnapshot,
  usageRatio
} from '@/lib/agentContext'
import { MemoryStorage, createMockWindow, makeTask } from '@/test/helpers'

describe('agent context helpers', () => {
  let storage: MemoryStorage

  beforeEach(() => {
    storage = new MemoryStorage()
    vi.stubGlobal('window', createMockWindow(storage))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('estimates ASCII and wide tokens deterministically', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
    expect(estimateTokens('你好')).toBe(2)
    expect(estimateTokens('a你')).toBe(2)
  })

  it('collects and sorts tasks of one thread', () => {
    const tasks = [
      makeTask({ id: 'b', threadId: 't1', createdAt: '2026-01-01T00:00:02.000Z' }),
      makeTask({ id: 'a', threadId: 't1', createdAt: '2026-01-01T00:00:01.000Z' }),
      makeTask({ id: 'c', threadId: 't2', createdAt: '2026-01-01T00:00:00.000Z' }),
      makeTask({ id: 'd', createdAt: '2026-01-01T00:00:03.000Z' })
    ]
    expect(collectThreadTasks(tasks, 't1').map((task) => task.id)).toEqual(['a', 'b'])
    expect(collectThreadTasks(tasks, 'd').map((task) => task.id)).toEqual(['d'])
    expect(collectThreadTasks(tasks, '')).toEqual([])
  })

  it('uses the most recent reported context window and usage ratio', () => {
    const tasks = [
      makeTask({ usage: { used: 1000, size: 20000 } }),
      makeTask({ usage: { used: 9000, size: 10000 } })
    ]
    expect(contextWindowFor(tasks)).toBe(10000)
    expect(usageRatio(tasks)).toBe(0.9)
    expect(contextWindowFor([makeTask()])).toBe(DEFAULT_CONTEXT_WINDOW)
    expect(usageRatio([makeTask()])).toBe(0)
    expect(usageRatio([makeTask({ usage: { used: 999, size: 100 } })])).toBe(1)
  })

  it('compacts older turns into a persisted digest and only folds new turns', () => {
    const tasks = [
      makeTask({
        id: 't1',
        threadId: 'thread-1',
        prompt: 'first',
        outputText: 'Next steps: fix failing test'
      }),
      makeTask({
        id: 't2',
        threadId: 'thread-1',
        prompt: 'second',
        outputText: 'second output',
        status: 'failed',
        error: 'boom'
      }),
      makeTask({ id: 't3', threadId: 'thread-1', prompt: 'third', outputText: 'third output' }),
      makeTask({ id: 't4', threadId: 'thread-1', prompt: 'fourth', outputText: 'fourth output' }),
      makeTask({ id: 't5', threadId: 'thread-1', prompt: 'fifth', outputText: 'fifth output' })
    ]
    const snapshot = compactThread(tasks, { keep: 2, repoPath: 'E:\\repo' })
    expect(snapshot.threadId).toBe('thread-1')
    expect(snapshot.coveredIds).toEqual(['t1', 't2', 't3'])
    expect(snapshot.turns).toBe(3)
    expect(snapshot.pinned).toContain('Repository: E:\\repo')
    expect(snapshot.pinned).toContain('ACP(s): @mock')
    expect(snapshot.digest).toContain('fix failing test')
    expect(snapshot.digest).toContain('boom')
    expect(snapshot.digest).toContain('user "first"')
    expect(getThreadSnapshot('thread-1')?.digest).toContain('user "first"')

    const event = consumeCompactionEvent('thread-1')
    expect(event?.foldedTurns).toBe(3)
    expect(event?.totalTurns).toBe(3)
    expect(event?.manual).toBe(false)
    expect(consumeCompactionEvent('thread-1')).toBeNull()

    const more = [
      ...tasks,
      makeTask({ id: 't6', threadId: 'thread-1', prompt: 'sixth', outputText: 'sixth output' }),
      makeTask({ id: 't7', threadId: 'thread-1', prompt: 'seventh', outputText: 'seventh output' })
    ]
    const next = compactThread(more, { keep: 2, repoPath: 'E:\\repo', manual: true })
    expect(next.coveredIds).toEqual(['t1', 't2', 't3', 't4', 't5'])
    expect(next.turns).toBe(5)
    expect(consumeCompactionEvent('thread-1')?.manual).toBe(true)
  })

  it('builds a bounded follow-up context with summary, recent turns and request', () => {
    const tasks = [
      makeTask({ id: 'a', threadId: 'thread-2', prompt: 'first', outputText: 'first out' }),
      makeTask({ id: 'b', threadId: 'thread-2', prompt: 'second', outputText: 'second out' })
    ]
    const snapshot = compactThread(tasks, { keep: 1 })
    const context = buildThreadContext({
      tasks,
      snapshot,
      threadId: 'thread-2',
      newPrompt: 'please continue',
      window: 128000,
      repoPath: 'E:\\repo'
    })
    expect(context).toContain('Compacted summary of earlier turns:')
    expect(context).toContain('Recent turns:')
    expect(context).toContain('please continue')
    expect(context).toContain('Project facts:')
    expect(buildHandoffContext([], 'cursor')).toBe('')
  })

  it('prepares a follow-up and auto-compacts when the window is nearly full', () => {
    const tasks = [
      makeTask({
        id: 'u1',
        threadId: 'thread-3',
        prompt: 'one',
        outputText: 'one out',
        usage: { used: 9000, size: 10000 }
      }),
      makeTask({ id: 'u2', threadId: 'thread-3', prompt: 'two', outputText: 'two out' }),
      makeTask({ id: 'u3', threadId: 'thread-3', prompt: 'three', outputText: 'three out' })
    ]
    const prep = prepareFollowUpContext({
      allTasks: tasks,
      parent: tasks[2],
      prompt: 'next step',
      repoPath: 'E:\\repo',
      targetAlias: 'cursor'
    })
    expect(prep.threadId).toBe('thread-3')
    expect(prep.compacted).toBe(true)
    expect(prep.totalTurns).toBe(3)
    expect(prep.recentTurns).toBe(2)
    expect(prep.context).toContain('next step')
    expect(prep.context).toContain('@cursor')
    expect(prep.contextTokens).toBeGreaterThan(0)
  })

  it('drops expired context snapshots on load', () => {
    const now = Date.now()
    storage.setItem(
      'gitmanager.agentContext.v1',
      JSON.stringify({
        old: {
          threadId: 'old',
          pinned: '',
          digest: 'old digest',
          coveredIds: [],
          turns: 1,
          createdAt: now - THREAD_SNAPSHOT_TTL_MS - 1000
        },
        fresh: {
          threadId: 'fresh',
          pinned: '',
          digest: 'fresh digest',
          coveredIds: [],
          turns: 1,
          createdAt: now
        }
      })
    )
    expect(getThreadSnapshot('old')).toBeNull()
    expect(getThreadSnapshot('fresh')?.digest).toBe('fresh digest')
  })

  it('prunes snapshots for threads that are no longer present', () => {
    saveThreadSnapshot({
      threadId: 'keep',
      pinned: '',
      digest: 'keep digest',
      coveredIds: [],
      turns: 1,
      createdAt: Date.now()
    })
    saveThreadSnapshot({
      threadId: 'drop',
      pinned: '',
      digest: 'drop digest',
      coveredIds: [],
      turns: 1,
      createdAt: Date.now()
    })
    expect(pruneThreadSnapshots(['keep'])).toBe(1)
    expect(getThreadSnapshot('keep')?.digest).toBe('keep digest')
    expect(getThreadSnapshot('drop')).toBeNull()
    expect(pruneThreadSnapshots(['keep'])).toBe(0)
  })
})
