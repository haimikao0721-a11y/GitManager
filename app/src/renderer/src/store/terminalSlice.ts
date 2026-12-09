import type { TerminalTab } from '@/types/api'
import type { TerminalLayoutNode } from '@/lib/terminalLayout'
import { remapTerminalLayout } from '@/lib/terminalLayout'
import { tStatic } from '@/lib/i18n'

const TERMINAL_STATE_KEY = 'gitmanager.terminalState.v1'

interface SavedTerminalState {
  tabs: TerminalTab[]
  activeByRepo: Record<string, string>
  layouts: Record<string, TerminalLayoutNode | null>
}

function loadTerminalState(): SavedTerminalState | null {
  try {
    const raw = window.localStorage.getItem(TERMINAL_STATE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SavedTerminalState
    if (!parsed || !Array.isArray(parsed.tabs)) return null
    return {
      tabs: parsed.tabs.filter(
        (tab) =>
          tab &&
          typeof tab.id === 'string' &&
          typeof tab.repoPath === 'string' &&
          typeof tab.shell === 'string'
      ),
      activeByRepo:
        parsed.activeByRepo && typeof parsed.activeByRepo === 'object'
          ? parsed.activeByRepo
          : {},
      layouts:
        parsed.layouts && typeof parsed.layouts === 'object' ? parsed.layouts : {}
    }
  } catch {
    return null
  }
}

const initialTerminalState = loadTerminalState()

let persistTimer: number | null = null
function schedulePersist(
  tabs: TerminalTab[],
  activeByRepo: Record<string, string>,
  layouts: Record<string, TerminalLayoutNode | null>
): void {
  if (typeof window === 'undefined') return
  if (persistTimer !== null) window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(() => {
    persistTimer = null
    try {
      if (tabs.length === 0) {
        window.localStorage.removeItem(TERMINAL_STATE_KEY)
        return
      }
      const payload: SavedTerminalState = {
        tabs: tabs.slice(0, 32).map((tab) => ({
          id: tab.id,
          repoPath: tab.repoPath,
          title: tab.title,
          shell: tab.shell,
          cwd: tab.cwd,
          running: tab.running,
          createdAt: tab.createdAt
        })),
        activeByRepo,
        layouts
      }
      window.localStorage.setItem(TERMINAL_STATE_KEY, JSON.stringify(payload))
    } catch {
      // Ignore storage quota/restrictions.
    }
  }, 250)
}

type SetFn = (partial: any) => void
type GetFn = () => any

export interface TerminalSlice {
  terminalTabs: TerminalTab[]
  terminalActiveByRepo: Record<string, string>
  terminalLayoutByRepo: Record<string, TerminalLayoutNode | null>
  terminalRestorePending: boolean
  restoreTerminals: () => Promise<void>
  createTerminal: (
    repoPath: string,
    cols: number,
    rows: number,
    shell?: string
  ) => Promise<string | null>
  closeTerminal: (id: string) => Promise<void>
  closeRepoTerminals: (repoPath: string) => Promise<void>
  setActiveTerminal: (repoPath: string, id: string) => void
  setTerminalLayout: (repoPath: string, layout: TerminalLayoutNode | null) => void
  updateTerminalLayout: (
    repoPath: string,
    updater: (current: TerminalLayoutNode | null) => TerminalLayoutNode | null
  ) => void
  markTerminalExited: (id: string) => void
}

export interface TerminalSliceDeps {
  set: SetFn
  get: GetFn
  setLoading: (key: 'terminal', value: boolean) => void
  fail: (error: unknown, title?: string) => void
}

export function createTerminalSlice(deps: TerminalSliceDeps): TerminalSlice {
  const { set, get, setLoading, fail } = deps
  return {
    terminalTabs: [],
    terminalActiveByRepo: {},
    terminalLayoutByRepo: {},
    terminalRestorePending: Boolean(initialTerminalState?.tabs.length),

    restoreTerminals: async () => {
      if (!get().terminalRestorePending) return
      const saved = initialTerminalState
      if (!saved || saved.tabs.length === 0) {
        set({ terminalRestorePending: false })
        return
      }
      setLoading('terminal', true)
      try {
        let live = new Map<string, { running: boolean }>()
        try {
          const available = await window.api.terminal.list()
          live = new Map(available.map((info) => [info.id, { running: info.running }]))
        } catch {
          // Core may not be ready; recreate all sessions below.
        }
        const mapping = new Map<string, string>()
        const restoredTabs: TerminalTab[] = []
        for (const tab of saved.tabs) {
          if (restoredTabs.length >= 16) break
          const current = live.get(tab.id)
          if (current?.running) {
            mapping.set(tab.id, tab.id)
            restoredTabs.push({ ...tab, running: true })
            continue
          }
          try {
            const info = await window.api.terminal.start({
              cwd: tab.cwd || tab.repoPath,
              cols: 100,
              rows: 30,
              shell: tab.shell || 'auto'
            })
            mapping.set(tab.id, info.id)
            restoredTabs.push({
              ...tab,
              id: info.id,
              shell: info.shell || tab.shell,
              cwd: info.cwd || tab.cwd,
              running: info.running !== false
            })
          } catch {
            // Drop tabs whose shell/profile disappeared.
          }
        }
        const layouts: Record<string, TerminalLayoutNode | null> = {}
        for (const [repoPath, layout] of Object.entries(saved.layouts || {})) {
          layouts[repoPath] = layout ? remapTerminalLayout(layout, mapping) : null
        }
        const activeByRepo: Record<string, string> = {}
        for (const [repoPath, id] of Object.entries(saved.activeByRepo || {})) {
          const mapped = mapping.get(id)
          if (mapped && restoredTabs.some((tab) => tab.id === mapped)) {
            activeByRepo[repoPath] = mapped
          }
        }
        for (const tab of restoredTabs) {
          if (!activeByRepo[tab.repoPath]) activeByRepo[tab.repoPath] = tab.id
        }
        set({
          terminalTabs: restoredTabs,
          terminalLayoutByRepo: layouts,
          terminalActiveByRepo: activeByRepo,
          terminalRestorePending: false
        })
      } finally {
        setLoading('terminal', false)
        set({ terminalRestorePending: false })
      }
    },

    createTerminal: async (repoPath, cols, rows, shell) => {
      const path =
        repoPath || get().selectedRepoPath || get().system?.home || get().system?.cwd || ''
      if (!path) {
        get().toast('info', tStatic('selectRepoFirst'))
        return null
      }
      const limit = Math.max(1, Math.min(8, get().config?.settings.terminalLimit ?? 4))
      const repoTabs = get().terminalTabs.filter((tab: TerminalTab) => tab.repoPath === path)
      if (repoTabs.length >= limit) {
        get().toast('info', tStatic('terminalLimitReached', { count: limit }))
        return null
      }
      setLoading('terminal', true)
      try {
        const info = await window.api.terminal.start({
          cwd: path,
          cols: Math.max(20, cols),
          rows: Math.max(5, rows),
          shell: shell || 'auto'
        })
        const usedTitles = new Set(repoTabs.map((tab: TerminalTab) => tab.title))
        let index = 1
        while (usedTitles.has(tStatic('terminalTabTitle', { index }))) index += 1
        const tab: TerminalTab = {
          id: info.id,
          repoPath: path,
          title: tStatic('terminalTabTitle', { index }),
          shell: info.shell,
          cwd: info.cwd,
          running: info.running,
          createdAt: Date.now()
        }
        set((state: any) => ({
          terminalTabs: [...state.terminalTabs, tab],
          terminalActiveByRepo: {
            ...state.terminalActiveByRepo,
            [path]: tab.id
          }
        }))
        return tab.id
      } catch (error) {
        fail(error, tStatic('terminalStartFailed'))
        return null
      } finally {
        setLoading('terminal', false)
      }
    },

    closeTerminal: async (id) => {
      const tab = get().terminalTabs.find((item: TerminalTab) => item.id === id)
      if (!tab) return
      set((state: any) => {
        const remaining = state.terminalTabs.filter((item: TerminalTab) => item.id !== id)
        const sameRepo = remaining.filter((item: TerminalTab) => item.repoPath === tab.repoPath)
        const currentActive = state.terminalActiveByRepo[tab.repoPath]
        return {
          terminalTabs: remaining,
          terminalActiveByRepo: {
            ...state.terminalActiveByRepo,
            [tab.repoPath]:
              currentActive === id
                ? sameRepo[sameRepo.length - 1]?.id ?? ''
                : currentActive
          }
        }
      })
      try {
        await window.api.terminal.close(id)
      } catch {
        // The core may already have closed the process.
      }
    },

    closeRepoTerminals: async (repoPath) => {
      const tabs = get().terminalTabs.filter((tab: TerminalTab) => tab.repoPath === repoPath)
      if (tabs.length === 0) return
      set((state: any) => ({
        terminalTabs: state.terminalTabs.filter((tab: TerminalTab) => tab.repoPath !== repoPath),
        terminalActiveByRepo: { ...state.terminalActiveByRepo, [repoPath]: '' },
        terminalLayoutByRepo: { ...state.terminalLayoutByRepo, [repoPath]: null }
      }))
      await Promise.allSettled(tabs.map((tab: TerminalTab) => window.api.terminal.close(tab.id)))
    },

    setActiveTerminal: (repoPath, id) => {
      set((state: any) => ({
        terminalActiveByRepo: { ...state.terminalActiveByRepo, [repoPath]: id }
      }))
    },

    setTerminalLayout: (repoPath, layout) => {
      set((state: any) => ({
        terminalLayoutByRepo: { ...state.terminalLayoutByRepo, [repoPath]: layout }
      }))
    },

    updateTerminalLayout: (repoPath, updater) => {
      set((state: any) => ({
        terminalLayoutByRepo: {
          ...state.terminalLayoutByRepo,
          [repoPath]: updater(state.terminalLayoutByRepo[repoPath] ?? null)
        }
      }))
    },

    markTerminalExited: (id) => {
      set((state: any) => ({
        terminalTabs: state.terminalTabs.map((tab: TerminalTab) =>
          tab.id === id ? { ...tab, running: false } : tab
        )
      }))
    }
  }
}

export function subscribeTerminalPersistence(
  subscribe: (
    listener: (state: any, previous: any) => void
  ) => void
): void {
  subscribe((state, previous) => {
    if (state.terminalRestorePending) return
    if (
      state.terminalTabs === previous.terminalTabs &&
      state.terminalActiveByRepo === previous.terminalActiveByRepo &&
      state.terminalLayoutByRepo === previous.terminalLayoutByRepo
    ) {
      return
    }
    schedulePersist(
      state.terminalTabs,
      state.terminalActiveByRepo,
      state.terminalLayoutByRepo
    )
  })
}
