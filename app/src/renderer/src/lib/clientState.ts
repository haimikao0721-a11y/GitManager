/**
 * Shared client state bridge.
 *
 * UI preferences and terminal layout are stored in localStorage so the app can
 * render synchronously, and mirrored to the core (`app.state.get` /
 * `app.state.set`, backed by the shared SQLite index) so every window and
 * host using the same data directory sees the same state.
 */

export const SHARED_STATE_KEYS = [
  'gitmanager.terminalState.v1',
  'gitmanager.openRepos.v1',
  'gitmanager.agentRouter.v1',
  'gitmanager.shortcuts.v1',
  'gitmanager.language.v1',
  'gitmanager.agentAutonomy.v1',
  'gitmanager.terminalScreenReaderMode.v1',
  'gitmanager.diffLayout.v1',
  'gitmanager.diffSyncScroll.v1',
  'gitmanager.branchGroupCollapsed.v1',
  'gitmanager.onboarded.v1',
  'gitmanager.agentFusionHistory.v1',
  'gitmgr.terminalMacros.v1',
  'gitmgr.terminalEvidencePacks.v1',
  'gitmgr.worktreeRaces.v1',
  'gitmgr.agentReviews.v1'
] as const

export type SharedStateKey = (typeof SHARED_STATE_KEYS)[number]

const SHARED_KEY_SET = new Set<string>(SHARED_STATE_KEYS)
const DEFAULT_TIMEOUT_MS = 1500
const DEFAULT_DEBOUNCE_MS = 150

export function isSharedStateKey(key: string): boolean {
  return SHARED_KEY_SET.has(key)
}

export interface SharedStateMergePlan {
  /** Remote values that should be written into local storage. */
  apply: Record<string, string>
  /** Local-only keys that must be removed (remote state is authoritative). */
  remove: string[]
  /** Local values to upload on the first run (core has not been initialized). */
  upload: Record<string, string>
}

export function planSharedStateMerge(
  remoteState: Record<string, unknown>,
  initialized: boolean,
  storage: Pick<Storage, 'getItem'>,
  keys: readonly string[] = SHARED_STATE_KEYS
): SharedStateMergePlan {
  const apply: Record<string, string> = {}
  const remove: string[] = []
  const upload: Record<string, string> = {}
  for (const key of keys) {
    const remote = remoteState[key]
    const local = storage.getItem(key)
    if (!initialized) {
      if (local !== null) upload[key] = local
      continue
    }
    if (typeof remote === 'string') {
      if (local !== remote) apply[key] = remote
    } else if (local !== null) {
      remove.push(key)
    }
  }
  return { apply, remove, upload }
}

export interface SharedStateSyncDeps {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  invoke: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  keys?: readonly string[]
  debounceMs?: number
  schedule?: (fn: () => void, ms: number) => unknown
  cancelSchedule?: (handle: unknown) => void
}

export interface SharedStateHydration {
  applied: number
  removed: number
  uploaded: number
}

export interface SharedStateSync {
  hydrate: () => Promise<SharedStateHydration>
  schedule: (key: string, value: string | null) => void
  flush: () => Promise<void>
  pendingKeys: () => string[]
  isSharedKey: (key: string) => boolean
}

function parseStateResponse(result: unknown): {
  state: Record<string, unknown>
  initialized: boolean
} {
  if (!result || typeof result !== 'object') {
    return { state: {}, initialized: false }
  }
  const payload = result as { state?: unknown; initialized?: unknown }
  const state =
    payload.state && typeof payload.state === 'object' && !Array.isArray(payload.state)
      ? (payload.state as Record<string, unknown>)
      : {}
  return { state, initialized: payload.initialized === true }
}

export function createSharedStateSync(deps: SharedStateSyncDeps): SharedStateSync {
  const keys = deps.keys ?? SHARED_STATE_KEYS
  const keySet = new Set<string>(keys)
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const cancelSchedule =
    deps.cancelSchedule ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let timer: unknown = null
  let pending: Record<string, string | null> = {}
  let flushChain: Promise<void> = Promise.resolve()

  const flush = (): Promise<void> => {
    if (timer !== null) {
      cancelSchedule(timer)
      timer = null
    }
    if (Object.keys(pending).length === 0) return flushChain
    const patch = pending
    pending = {}
    flushChain = flushChain.then(async () => {
      try {
        await deps.invoke('app.state.set', { patch })
      } catch {
        // Keep unsent keys for the next flush without overwriting newer values.
        for (const [key, value] of Object.entries(patch)) {
          if (!(key in pending)) pending[key] = value
        }
      }
    })
    return flushChain
  }

  const scheduleWrite = (key: string, value: string | null): void => {
    if (!keySet.has(key)) return
    pending[key] = value
    if (timer !== null) cancelSchedule(timer)
    timer = schedule(() => {
      timer = null
      void flush()
    }, debounceMs)
  }

  const hydrate = async (): Promise<SharedStateHydration> => {
    const response = await deps.invoke('app.state.get', {})
    const { state, initialized } = parseStateResponse(response)
    const plan = planSharedStateMerge(state, initialized, deps.storage, keys)
    for (const [key, value] of Object.entries(plan.apply)) {
      deps.storage.setItem(key, value)
    }
    for (const key of plan.remove) {
      deps.storage.removeItem(key)
    }
    const uploadEntries = Object.entries(plan.upload)
    if (uploadEntries.length > 0) {
      await deps.invoke('app.state.set', { patch: plan.upload })
    }
    return {
      applied: Object.keys(plan.apply).length,
      removed: plan.remove.length,
      uploaded: uploadEntries.length
    }
  }

  return {
    hydrate,
    schedule: scheduleWrite,
    flush,
    pendingKeys: () => Object.keys(pending),
    isSharedKey: (key: string) => keySet.has(key)
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

let singletonSync: SharedStateSync | null = null
let interceptorInstalled = false
let pageHiding = false

export function getSharedStateSync(): SharedStateSync | null {
  return singletonSync
}

export function installSharedStorageInterceptor(sync: SharedStateSync): boolean {
  if (interceptorInstalled) return false
  if (
    typeof window === 'undefined' ||
    typeof Storage === 'undefined' ||
    typeof Storage.prototype === 'undefined'
  ) {
    return false
  }
  const proto = Storage.prototype
  const originalSetItem = proto.setItem
  const originalRemoveItem = proto.removeItem
  proto.setItem = function (key: string, value: string): void {
    const previous = this.getItem(key)
    originalSetItem.call(this, key, value)
    if (this !== window.localStorage) return
    if (previous === String(value)) return
    if (!sync.isSharedKey(key)) return
    sync.schedule(key, String(value))
    if (pageHiding) void sync.flush()
  }
  proto.removeItem = function (key: string): void {
    const previous = this.getItem(key)
    originalRemoveItem.call(this, key)
    if (this !== window.localStorage) return
    if (previous === null) return
    if (!sync.isSharedKey(key)) return
    sync.schedule(key, null)
    if (pageHiding) void sync.flush()
  }
  interceptorInstalled = true
  return true
}

/**
 * Load shared client state from the core into localStorage and start
 * mirroring subsequent allow-listed localStorage writes back to the core.
 * Never rejects: an unavailable core simply falls back to local storage.
 */
export async function hydrateSharedClientState(options?: {
  timeoutMs?: number
}): Promise<SharedStateHydration | null> {
  if (
    typeof window === 'undefined' ||
    !window.localStorage ||
    typeof window.api?.invoke !== 'function'
  ) {
    return null
  }
  const sync = createSharedStateSync({
    storage: window.localStorage,
    invoke: (method, params) => window.api.invoke(method, params)
  })
  singletonSync = sync
  const result = await withTimeout(sync.hydrate(), options?.timeoutMs ?? DEFAULT_TIMEOUT_MS).catch(
    () => null
  )
  installSharedStorageInterceptor(sync)
  window.addEventListener('pagehide', () => {
    pageHiding = true
    void sync.flush()
  })
  window.addEventListener('beforeunload', () => {
    pageHiding = true
    void sync.flush()
  })
  return result
}
