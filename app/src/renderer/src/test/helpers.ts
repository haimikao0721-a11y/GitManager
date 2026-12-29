import type { AgentExtension, AgentTask } from '@/types/api'

export class MemoryStorage {
  private readonly data = new Map<string, string>()

  get length(): number {
    return this.data.size
  }

  clear(): void {
    this.data.clear()
  }

  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) ?? null) : null
  }

  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null
  }

  removeItem(key: string): void {
    this.data.delete(key)
  }

  setItem(key: string, value: string): void {
    this.data.set(key, String(value))
  }
}

export function createMockWindow(storage: MemoryStorage = new MemoryStorage()) {
  const dispatched: string[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const win = {
    localStorage: storage,
    dispatched,
    api: {
      invoke: async <T = unknown>(method: string): Promise<T> => {
        if (method === 'agent.context.sync') return { ok: true } as T
        return {} as T
      }
    },
    dispatchEvent: (event: Event): boolean => {
      dispatched.push(event.type)
      for (const listener of listeners.get(event.type) ?? []) listener(event)
      return true
    },
    addEventListener: (type: string, listener: (...args: unknown[]) => void): void => {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, listener: (...args: unknown[]) => void): void => {
      listeners.get(type)?.delete(listener)
    },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  }
  return win
}

export function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 'task_test',
    alias: 'mock',
    extensionId: 'mock',
    extensionName: 'Mock ACP',
    repoPath: 'E:\\repo',
    filePath: '',
    prompt: 'Do the work',
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    outputText: 'Done',
    thoughtText: '',
    stopReason: 'end_turn',
    error: '',
    steps: [],
    pendingPermission: null,
    ...overrides
  }
}

export function makeExtension(overrides: Partial<AgentExtension> = {}): AgentExtension {
  return {
    id: 'mock',
    alias: 'mock',
    name: 'Mock ACP',
    protocol: 'acp',
    command: 'agent',
    acpArgs: [],
    installCommand: '',
    loginCommand: '',
    versionArgs: '',
    description: '',
    enabled: true,
    acpConfigured: true,
    autoListen: false,
    permissionMode: 'ask',
    builtin: false,
    allowAutoTest: false,
    configValues: {},
    ...overrides
  }
}
