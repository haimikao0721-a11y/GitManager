import { describe, expect, it } from 'vitest'
import {
  SHARED_STATE_KEYS,
  createSharedStateSync,
  isSharedStateKey,
  planSharedStateMerge
} from '@/lib/clientState'
import { MemoryStorage } from '@/test/helpers'

describe('shared client state merge plan', () => {
  it('uses remote values as authoritative once initialized', () => {
    const storage = new MemoryStorage()
    storage.setItem('gitmanager.terminalState.v1', 'local-old')
    storage.setItem('gitmgr.terminalMacros.v1', 'stale-local')
    const plan = planSharedStateMerge(
      {
        'gitmanager.terminalState.v1': 'remote-new',
        'gitmanager.language.v1': 'en'
      },
      true,
      storage
    )
    expect(plan.apply).toEqual({
      'gitmanager.terminalState.v1': 'remote-new',
      'gitmanager.language.v1': 'en'
    })
    expect(plan.remove).toEqual(['gitmgr.terminalMacros.v1'])
    expect(plan.upload).toEqual({})
  })

  it('uploading existing local values on first run', () => {
    const storage = new MemoryStorage()
    storage.setItem('gitmanager.terminalState.v1', '{"tabs":[]}')
    const plan = planSharedStateMerge({}, false, storage)
    expect(plan.apply).toEqual({})
    expect(plan.remove).toEqual([])
    expect(plan.upload).toEqual({ 'gitmanager.terminalState.v1': '{"tabs":[]}' })
  })

  it('does not write local values that already match remote', () => {
    const storage = new MemoryStorage()
    storage.setItem('gitmanager.language.v1', 'en')
    const plan = planSharedStateMerge({ 'gitmanager.language.v1': 'en' }, true, storage)
    expect(plan).toEqual({ apply: {}, remove: [], upload: {} })
  })
})

describe('shared client state allowlist', () => {
  it('includes terminal layout and key local preferences only', () => {
    expect(isSharedStateKey('gitmanager.terminalState.v1')).toBe(true)
    expect(isSharedStateKey('gitmanager.openRepos.v1')).toBe(true)
    expect(isSharedStateKey('gitmanager.language.v1')).toBe(true)
    expect(isSharedStateKey('gitmanager.agentTaskHistory.v1')).toBe(false)
    expect(isSharedStateKey('unrelated.key')).toBe(false)
    expect(SHARED_STATE_KEYS.length).toBe(new Set(SHARED_STATE_KEYS).size)
    expect(SHARED_STATE_KEYS.length).toBeGreaterThanOrEqual(10)
  })
})

describe('shared client state sync', () => {
  const keys = ['gitmanager.language.v1', 'gitmanager.terminalState.v1'] as const

  it('hydrates first-run local values by uploading them to the core', async () => {
    const storage = new MemoryStorage()
    storage.setItem('gitmanager.language.v1', 'en')
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const invoke = async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })
      if (method === 'app.state.get') return { state: {}, initialized: false }
      return { state: params?.patch ?? {}, initialized: true }
    }
    const sync = createSharedStateSync({
      storage,
      invoke,
      keys,
      schedule: () => 1,
      cancelSchedule: () => {}
    })
    const result = await sync.hydrate()
    expect(result).toEqual({ applied: 0, removed: 0, uploaded: 1 })
    expect(calls.map((call) => call.method)).toEqual(['app.state.get', 'app.state.set'])
    expect(calls[1].params?.patch).toEqual({ 'gitmanager.language.v1': 'en' })
  })

  it('applies remote state, removes stale keys and skips upload when initialized', async () => {
    const storage = new MemoryStorage()
    storage.setItem('gitmanager.terminalState.v1', 'local-old')
    storage.setItem('gitmgr.terminalMacros.v1', 'stale-local')
    const calls: string[] = []
    const invoke = async (method: string) => {
      calls.push(method)
      if (method === 'app.state.get') {
        return {
          state: {
            'gitmanager.terminalState.v1': 'remote-new',
            'gitmanager.language.v1': 'en'
          },
          initialized: true
        }
      }
      return { state: {}, initialized: true }
    }
    const sync = createSharedStateSync({
      storage,
      invoke,
      keys: [...keys, 'gitmgr.terminalMacros.v1'],
      schedule: () => 1,
      cancelSchedule: () => {}
    })
    const result = await sync.hydrate()
    expect(result).toEqual({ applied: 2, removed: 1, uploaded: 0 })
    expect(storage.getItem('gitmanager.terminalState.v1')).toBe('remote-new')
    expect(storage.getItem('gitmanager.language.v1')).toBe('en')
    expect(storage.getItem('gitmgr.terminalMacros.v1')).toBeNull()
    expect(calls).toEqual(['app.state.get'])
  })

  it('batches scheduled writes, skips unknown keys and flushes them', async () => {
    const storage = new MemoryStorage()
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const cancelled: unknown[] = []
    let handle = 0
    const invoke = async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })
      return { state: {}, initialized: true }
    }
    const sync = createSharedStateSync({
      storage,
      invoke,
      keys,
      debounceMs: 50,
      schedule: (fn, ms) => {
        scheduled.push({ fn, ms })
        handle += 1
        return handle
      },
      cancelSchedule: (item) => cancelled.push(item)
    })
    sync.schedule('gitmanager.language.v1', 'en')
    const firstHandle = handle
    sync.schedule('gitmanager.terminalState.v1', 'state')
    sync.schedule('unrelated.key', 'ignored')
    expect(cancelled).toEqual([firstHandle])
    expect(scheduled[scheduled.length - 1].ms).toBe(50)
    expect(sync.pendingKeys()).toEqual([
      'gitmanager.language.v1',
      'gitmanager.terminalState.v1'
    ])
    scheduled[scheduled.length - 1].fn()
    await sync.flush()
    expect(calls).toEqual([
      {
        method: 'app.state.set',
        params: {
          patch: {
            'gitmanager.language.v1': 'en',
            'gitmanager.terminalState.v1': 'state'
          }
        }
      }
    ])
    expect(sync.pendingKeys()).toEqual([])
  })

  it('sends null to remove a key and retries failed flushes', async () => {
    const storage = new MemoryStorage()
    const calls: Array<Record<string, unknown> | undefined> = []
    let failNext = true
    const invoke = async (method: string, params?: Record<string, unknown>) => {
      expect(method).toBe('app.state.set')
      calls.push(params)
      if (failNext) {
        failNext = false
        throw new Error('core unavailable')
      }
      return { state: {}, initialized: true }
    }
    const sync = createSharedStateSync({
      storage,
      invoke,
      keys,
      schedule: () => 1,
      cancelSchedule: () => {}
    })
    sync.schedule('gitmanager.language.v1', null)
    await sync.flush()
    expect(sync.pendingKeys()).toEqual(['gitmanager.language.v1'])
    await sync.flush()
    expect(calls).toEqual([
      { patch: { 'gitmanager.language.v1': null } },
      { patch: { 'gitmanager.language.v1': null } }
    ])
    expect(sync.pendingKeys()).toEqual([])
  })
})
