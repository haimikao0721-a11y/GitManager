import type { TerminalAgentMeta, TerminalTab } from '@/types/api'
import type { TerminalCommandBlock } from '@/lib/terminalBlocks'
import type { TerminalLayoutNode } from '@/lib/terminalLayout'
import {
  collectTerminalLeafIds,
  remapTerminalLayout,
  removeTerminalLeaf,
  sanitizeTerminalLayout
} from '@/lib/terminalLayout'
import { tStatic } from '@/lib/i18n'

const TERMINAL_STATE_KEY = 'gitmanager.terminalState.v1'

interface SavedTerminalState {
  tabs: TerminalTab[]
  activeByRepo: Record<string, string>
  layouts: Record<string, TerminalLayoutNode | null>
}

function sanitizeSavedLayouts(raw: unknown): Record<string, TerminalLayoutNode | null> {
  if (!raw || typeof raw !== 'object') return {}
  const layouts: Record<string, TerminalLayoutNode | null> = {}
  for (const [repoPath, layout] of Object.entries(raw as Record<string, unknown>)) {
    if (!repoPath) continue
    if (layout == null) {
      layouts[repoPath] = null
      continue
    }
    const sanitized = sanitizeTerminalLayout(layout)
    if (sanitized) layouts[repoPath] = sanitized
  }
  return layouts
}

function loadTerminalState(): SavedTerminalState | null {
  try {
    const raw = window.localStorage.getItem(TERMINAL_STATE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SavedTerminalState>
    if (!parsed || !Array.isArray(parsed.tabs)) return null
    const seen = new Set<string>()
    const tabs = parsed.tabs.filter((tab): tab is TerminalTab => {
      if (
        !tab ||
        typeof tab.id !== 'string' ||
        !tab.id ||
        seen.has(tab.id) ||
        typeof tab.repoPath !== 'string' ||
        typeof tab.shell !== 'string'
      ) {
        return false
      }
      seen.add(tab.id)
      return true
    })
    return {
      tabs,
      activeByRepo:
        parsed.activeByRepo && typeof parsed.activeByRepo === 'object'
          ? (parsed.activeByRepo as Record<string, string>)
          : {},
      layouts: sanitizeSavedLayouts(parsed.layouts)
    }
  } catch {
    return null
  }
}

const initialTerminalState = loadTerminalState()

let persistTimer: number | null = null
let pendingPersistPayload: SavedTerminalState | null = null
let persistListenersInstalled = false

function writePersistedPayload(payload: SavedTerminalState | null): void {
  if (typeof window === 'undefined') return
  try {
    if (!payload || payload.tabs.length === 0) {
      window.localStorage.removeItem(TERMINAL_STATE_KEY)
      return
    }
    window.localStorage.setItem(TERMINAL_STATE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota/restrictions.
  }
}

function flushScheduledPersist(): void {
  if (persistTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer)
  }
  persistTimer = null
  const payload = pendingPersistPayload
  pendingPersistPayload = null
  if (payload) writePersistedPayload(payload)
}

function schedulePersist(
  tabs: TerminalTab[],
  activeByRepo: Record<string, string>,
  layouts: Record<string, TerminalLayoutNode | null>
): void {
  if (typeof window === 'undefined') return
  pendingPersistPayload = {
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
  if (!persistListenersInstalled) {
    persistListenersInstalled = true
    // Debounced persistence could otherwise lose the newest layout when the
    // window closes or reloads right after a split/drag action.
    window.addEventListener('pagehide', flushScheduledPersist)
    window.addEventListener('beforeunload', flushScheduledPersist)
  }
  if (persistTimer !== null) window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(() => {
    persistTimer = null
    const payload = pendingPersistPayload
    pendingPersistPayload = null
    if (payload) writePersistedPayload(payload)
  }, 250)
}

type SetFn = (partial: any) => void
type GetFn = () => any

export interface TerminalSlice {
  terminalTabs: TerminalTab[]
  terminalActiveByRepo: Record<string, string>
  terminalLayoutByRepo: Record<string, TerminalLayoutNode | null>
  terminalAgentMetaByTab: Record<string, TerminalAgentMeta>
  terminalBlocksByTab: Record<string, TerminalCommandBlock[]>
  terminalRestorePending: boolean
  setTerminalAgentMeta: (tabId: string, meta: TerminalAgentMeta | null) => void
  setTerminalBlocks: (tabId: string, blocks: TerminalCommandBlock[]) => void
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
  let restorePromise: Promise<void> | null = null

  const reconcileRepoLayout = (
    layout: TerminalLayoutNode | null,
    repoTabs: TerminalTab[],
    activeId: string
  ): { layout: TerminalLayoutNode | null; activeId: string } => {
    if (repoTabs.length === 0) return { layout: null, activeId: '' }
    const validIds = new Set(repoTabs.map((tab) => tab.id))
    let nextLayout = layout
    if (nextLayout) {
      const leaves = collectTerminalLeafIds(nextLayout)
      for (const leafId of leaves) {
        if (!validIds.has(leafId) && nextLayout) {
          nextLayout = removeTerminalLeaf(nextLayout, leafId)
        }
      }
    }
    const leaves = nextLayout ? collectTerminalLeafIds(nextLayout) : []
    let nextActive = activeId
    if (!validIds.has(nextActive) || (leaves.length > 0 && !leaves.includes(nextActive))) {
      nextActive = leaves.find((id) => validIds.has(id)) ?? repoTabs[repoTabs.length - 1]?.id ?? ''
    }
    return { layout: nextLayout, activeId: nextActive }
  }

  return {
    terminalTabs: [],
    terminalActiveByRepo: {},
    terminalLayoutByRepo: {},
    terminalAgentMetaByTab: {},
    terminalBlocksByTab: {},
    terminalRestorePending: Boolean(initialTerminalState?.tabs.length),

    setTerminalAgentMeta: (tabId, meta) => {
      if (!tabId) return
      const state = get() as any
      const current: TerminalAgentMeta | undefined = state.terminalAgentMetaByTab?.[tabId]
      if (!meta) {
        if (!current) return
        const next = { ...(state.terminalAgentMetaByTab ?? {}) }
        delete next[tabId]
        set({ terminalAgentMetaByTab: next })
        return
      }
      if (
        current &&
        current.alias === meta.alias &&
        current.mode === meta.mode &&
        current.taskId === meta.taskId &&
        current.fusionRunId === meta.fusionRunId &&
        current.fusionLevel === meta.fusionLevel
      ) {
        return
      }
      set({
        terminalAgentMetaByTab: {
          ...(state.terminalAgentMetaByTab ?? {}),
          [tabId]: meta
        }
      })
    },

    setTerminalBlocks: (tabId, blocks) => {
      if (!tabId) return
      const state = get() as any
      if (blocks.length === 0) {
        if (!state.terminalBlocksByTab?.[tabId]) return
        const next = { ...(state.terminalBlocksByTab ?? {}) }
        delete next[tabId]
        set({ terminalBlocksByTab: next })
        return
      }
      set({
        terminalBlocksByTab: {
          ...(state.terminalBlocksByTab ?? {}),
          [tabId]: blocks
        }
      })
    },

    restoreTerminals: async () => {
      if (!get().terminalRestorePending) return
      if (restorePromise) return restorePromise
      const saved = initialTerminalState
      if (!saved || saved.tabs.length === 0) {
        set({ terminalRestorePending: false })
        return
      }
      restorePromise = (async () => {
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
            if (current) {
              // Exited session still occupying a core slot; release it before
              // creating the replacement session.
              await window.api.terminal.close(tab.id).catch(() => undefined)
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
          const restoredLayouts: Record<string, TerminalLayoutNode | null> = {}
          for (const [repoPath, layout] of Object.entries(saved.layouts || {})) {
            restoredLayouts[repoPath] = layout ? remapTerminalLayout(layout, mapping) : null
          }
          const restoredActive: Record<string, string> = {}
          for (const [repoPath, id] of Object.entries(saved.activeByRepo || {})) {
            const mapped = mapping.get(id)
            if (mapped && restoredTabs.some((tab) => tab.id === mapped)) {
              restoredActive[repoPath] = mapped
            }
          }
          for (const tab of restoredTabs) {
            if (!restoredActive[tab.repoPath]) restoredActive[tab.repoPath] = tab.id
          }

          // A user (or runInTerminal) may have created tabs while the restore
          // RPCs were still in flight. Merge instead of overwriting them:
          // dropping a live tab here used to orphan a ConPTY session whose
          // stream kept writing into a disposed xterm instance.
          const current = get()
          const currentTabs: TerminalTab[] = Array.isArray(current.terminalTabs)
            ? current.terminalTabs
            : []
          const restoredIds = new Set(restoredTabs.map((tab) => tab.id))
          const extraTabs = currentTabs.filter((tab) => !restoredIds.has(tab.id))
          const mergedTabs = [...restoredTabs, ...extraTabs]
          const layouts: Record<string, TerminalLayoutNode | null> = { ...restoredLayouts }
          for (const [repoPath, layout] of Object.entries(
            (current.terminalLayoutByRepo ?? {}) as Record<string, TerminalLayoutNode | null>
          )) {
            if (layout) layouts[repoPath] = layout
          }
          const activeByRepo: Record<string, string> = { ...restoredActive }
          for (const [repoPath, id] of Object.entries(
            (current.terminalActiveByRepo ?? {}) as Record<string, string>
          )) {
            if (id) activeByRepo[repoPath] = id
          }

          // Validate every repo layout/active pair against the merged tabs.
          const repos = new Set(mergedTabs.map((tab) => tab.repoPath))
          for (const repoPath of repos) {
            const repoTabs = mergedTabs.filter((tab) => tab.repoPath === repoPath)
            const reconciled = reconcileRepoLayout(
              layouts[repoPath] ?? null,
              repoTabs,
              activeByRepo[repoPath] ?? ''
            )
            layouts[repoPath] = reconciled.layout
            activeByRepo[repoPath] = reconciled.activeId
          }

          set({
            terminalTabs: mergedTabs,
            terminalLayoutByRepo: layouts,
            terminalActiveByRepo: activeByRepo,
            terminalRestorePending: false
          })
        } finally {
          setLoading('terminal', false)
          set({ terminalRestorePending: false })
          restorePromise = null
        }
      })()
      return restorePromise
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
        const remaining: TerminalTab[] = state.terminalTabs.filter(
          (item: TerminalTab) => item.id !== id
        )
        const sameRepo = remaining.filter((item: TerminalTab) => item.repoPath === tab.repoPath)
        const currentLayout: TerminalLayoutNode | null =
          state.terminalLayoutByRepo[tab.repoPath] ?? null
        const nextLayout = currentLayout ? removeTerminalLeaf(currentLayout, id) : null
        const reconciled = reconcileRepoLayout(
          nextLayout,
          sameRepo,
          state.terminalActiveByRepo[tab.repoPath] ?? ''
        )
        const nextMeta = { ...(state.terminalAgentMetaByTab ?? {}) }
        delete nextMeta[id]
        const nextBlocks = { ...(state.terminalBlocksByTab ?? {}) }
        delete nextBlocks[id]
        return {
          terminalTabs: remaining,
          terminalActiveByRepo: {
            ...state.terminalActiveByRepo,
            [tab.repoPath]: reconciled.activeId
          },
          terminalLayoutByRepo: {
            ...state.terminalLayoutByRepo,
            [tab.repoPath]: reconciled.layout
          },
          terminalAgentMetaByTab: nextMeta,
          terminalBlocksByTab: nextBlocks
        }
      })
      try {
        await window.api.terminal.close(id)
      } catch {
        // The core may already have closed the process.
      }
    },

    closeRepoTerminals: async (repoPath) => {
      const tabs: TerminalTab[] = get().terminalTabs.filter(
        (tab: TerminalTab) => tab.repoPath === repoPath
      )
      if (tabs.length === 0) return
      set((state: any) => {
        const closingIds = new Set<string>(tabs.map((tab: TerminalTab) => tab.id))
        const nextMeta: Record<string, TerminalAgentMeta> = {
          ...(state.terminalAgentMetaByTab ?? {})
        }
        const nextBlocks: Record<string, TerminalCommandBlock[]> = {
          ...(state.terminalBlocksByTab ?? {})
        }
        for (const id of closingIds) {
          delete nextMeta[id]
          delete nextBlocks[id]
        }
        return {
          terminalTabs: state.terminalTabs.filter((tab: TerminalTab) => tab.repoPath !== repoPath),
          terminalActiveByRepo: { ...state.terminalActiveByRepo, [repoPath]: '' },
          terminalLayoutByRepo: { ...state.terminalLayoutByRepo, [repoPath]: null },
          terminalAgentMetaByTab: nextMeta,
          terminalBlocksByTab: nextBlocks
        }
      })
      await Promise.allSettled(tabs.map((tab: TerminalTab) => window.api.terminal.close(tab.id)))
    },

    setActiveTerminal: (repoPath, id) => {
      const tab = get().terminalTabs.find((item: TerminalTab) => item.id === id)
      if (!tab || tab.repoPath !== repoPath) return
      if (get().terminalActiveByRepo[repoPath] === id) return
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
      const state = get() as any
      const current: TerminalLayoutNode | null = state.terminalLayoutByRepo[repoPath] ?? null
      const next = updater(current)
      if (next === current) return
      set({
        terminalLayoutByRepo: {
          ...state.terminalLayoutByRepo,
          [repoPath]: next
        }
      })
    },

    markTerminalExited: (id) => {
      const state = get() as any
      const index = state.terminalTabs.findIndex((tab: TerminalTab) => tab.id === id)
      if (index < 0 || !state.terminalTabs[index].running) return
      set({
        terminalTabs: state.terminalTabs.map((tab: TerminalTab) =>
          tab.id === id ? { ...tab, running: false } : tab
        )
      })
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
