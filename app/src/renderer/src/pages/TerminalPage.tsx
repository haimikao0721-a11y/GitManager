import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ClipboardCopy,
  ClipboardPaste,
  Columns2,
  ExternalLink,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
  SquareTerminal,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { RepoBar } from '@/components/RepoBar'
import {
  TERMINAL_CLIPBOARD_EVENT,
  TERMINAL_COMMAND_EVENT,
  TERMINAL_RECOVER_EVENT,
  TerminalPane,
  type TerminalClipboardDetail,
  type TerminalCommandDetail,
  type TerminalRecoverDetail
} from '@/components/TerminalPane'
import { TerminalStatusBar } from '@/components/TerminalStatusBar'
import { TerminalSkinLayer } from '@/components/TerminalSkinLayer'
import { resolveActiveTerminalSkin } from '@/lib/terminalSkins'
import { Badge, Button, EmptyState, Select, Tooltip } from '@/components/ui'
import { backgroundMediaUrl, resolveOpaqueTerminalChrome } from '@/lib/appearance'
import { TerminalTabBar } from '@/components/TerminalTabBar'
import {
  colorWithAlpha,
  normalizeTerminalAppearance,
  resolveTerminalTheme
} from '@/lib/terminalAppearance'
import {
  collectTerminalLeafIds,
  computeTerminalLayout,
  moveTerminalLeaf,
  nextTerminalSplitId,
  removeTerminalLeaf,
  replaceTerminalLeaf,
  splitTerminalLeaf,
  terminalLayoutContains,
  terminalLeaf,
  updateTerminalSplitRatio,
  type TerminalDividerPlacement,
  type TerminalDropZone,
  type TerminalLayoutNode,
  type TerminalLayoutRect
} from '@/lib/terminalLayout'
import { cn, shortPath } from '@/lib/utils'

const SHELL_OPTIONS: Array<{ value: string; label: string; labelKey?: 'terminalAutoShell' }> = [
  { value: 'auto', label: 'Auto', labelKey: 'terminalAutoShell' },
  { value: 'pwsh', label: 'PowerShell 7' },
  { value: 'powershell', label: 'Windows PowerShell' },
  { value: 'wsl', label: 'WSL' },
  { value: 'git-bash', label: 'Git Bash' },
  { value: 'cmd', label: 'cmd.exe' }
]

const DROP_PREVIEW_CLASS: Record<TerminalDropZone, string> = {
  left: 'left-0 top-0 h-full w-1/2',
  right: 'right-0 top-0 h-full w-1/2',
  top: 'left-0 top-0 h-1/2 w-full',
  bottom: 'left-0 bottom-0 h-1/2 w-full',
  center: 'inset-0'
}

function TerminalDropOverlay({
  rect,
  activeZone
}: {
  rect: TerminalLayoutRect
  activeZone: TerminalDropZone | null
}) {
  return (
    <div
      className="pointer-events-none absolute z-40"
      style={{
        left: `${rect.left}%`,
        top: `${rect.top}%`,
        width: `${rect.width}%`,
        height: `${rect.height}%`
      }}
    >
      <div className="absolute inset-0 bg-black/5" />
      {activeZone ? (
        <div
          className={cn(
            'absolute rounded-md border-2 border-[var(--accent)] bg-[var(--accent-soft)]',
            DROP_PREVIEW_CLASS[activeZone]
          )}
        />
      ) : (
        <>
          <div className="absolute inset-y-0 left-0 w-1/4 border-r border-dashed border-[var(--border-strong)]" />
          <div className="absolute inset-y-0 right-0 w-1/4 border-l border-dashed border-[var(--border-strong)]" />
          <div className="absolute left-1/4 top-0 h-1/4 w-1/2 border-b border-dashed border-[var(--border-strong)]" />
          <div className="absolute bottom-0 left-1/4 h-1/4 w-1/2 border-t border-dashed border-[var(--border-strong)]" />
          <div className="absolute left-1/4 top-1/4 h-1/2 w-1/2 rounded border border-dashed border-[var(--border-strong)]" />
        </>
      )}
    </div>
  )
}

export function TerminalPage({ active }: { active: boolean }) {
  const { t } = useI18n()
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const system = useAppStore((state) => state.system)
  const config = useAppStore((state) => state.config)
  const terminalTabs = useAppStore((state) => state.terminalTabs)
  const terminalActiveByRepo = useAppStore((state) => state.terminalActiveByRepo)
  const terminalRestorePending = useAppStore((state) => state.terminalRestorePending)
  const createTerminal = useAppStore((state) => state.createTerminal)
  const closeTerminal = useAppStore((state) => state.closeTerminal)
  const closeRepoTerminals = useAppStore((state) => state.closeRepoTerminals)
  const setActiveTerminal = useAppStore((state) => state.setActiveTerminal)
  const setTerminalLayout = useAppStore((state) => state.setTerminalLayout)
  const updateTerminalLayout = useAppStore((state) => state.updateTerminalLayout)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const terminalFullscreen = useAppStore((state) => state.terminalFullscreen)
  const toggleTerminalFullscreen = useAppStore((state) => state.toggleTerminalFullscreen)
  const toast = useAppStore((state) => state.toast)
  const loading = useAppStore((state) => state.loading)
  const repo = repos.find((item) => item.path === selectedRepoPath)
  const workspacePath = repo?.path || system?.home || system?.cwd || ''
  const layout = useAppStore((state) => state.terminalLayoutByRepo[workspacePath] ?? null)

  const [shell, setShell] = useState('auto')
  const [dragging, setDragging] = useState(false)
  const [dragSourceId, setDragSourceId] = useState<string | null>(null)
  const [dragHover, setDragHover] = useState<{ tabId: string; zone: TerminalDropZone } | null>(null)
  const dragHoverRef = useRef<{ tabId: string; zone: TerminalDropZone } | null>(null)
  const dragClickGuardRef = useRef(0)
  const autoCreatedRepos = useRef<Set<string>>(new Set())
  const layoutRef = useRef<HTMLDivElement | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const [chromeRevealed, setChromeRevealed] = useState(false)
  const chromeHoverRef = useRef(false)
  const chromeFocusRef = useRef(false)
  const suppressAutoReplaceRef = useRef(false)

  const terminalChrome = useMemo(
    () =>
      resolveOpaqueTerminalChrome(config?.settings.theme ?? 'dark', config?.settings.appearance),
    [config?.settings.appearance, config?.settings.theme]
  )
  const terminalAppearance = useMemo(
    () => normalizeTerminalAppearance(config?.settings.terminalAppearance),
    [config?.settings.terminalAppearance]
  )
  const terminalTheme = useMemo(
    () => resolveTerminalTheme(terminalAppearance, config?.settings.theme ?? 'dark'),
    [config?.settings.theme, terminalAppearance]
  )
  const terminalSurface = useMemo(
    () => colorWithAlpha(terminalTheme.background || '#0f1013', terminalAppearance.opacity / 100),
    [terminalAppearance.opacity, terminalTheme.background]
  )
  const terminalBackgroundUrl = useMemo(
    () => backgroundMediaUrl(terminalAppearance.backgroundImage),
    [terminalAppearance.backgroundImage]
  )
  const activeTerminalSkin = useMemo(
    () => resolveActiveTerminalSkin(terminalAppearance.skin),
    [terminalAppearance.skin]
  )

  const setLayout = (
    updater: (current: TerminalLayoutNode | null) => TerminalLayoutNode | null
  ) => {
    if (!workspacePath) return
    updateTerminalLayout(workspacePath, updater)
  }
  const repoTabs = useMemo(
    () => terminalTabs.filter((tab) => tab.repoPath === workspacePath),
    [terminalTabs, workspacePath]
  )
  const limit = Math.max(1, Math.min(8, config?.settings.terminalLimit ?? 4))
  const activeTab =
    repoTabs.find((tab) => tab.id === terminalActiveByRepo[workspacePath]) ??
    repoTabs[repoTabs.length - 1]
  const effectiveLayout = useMemo(
    () => layout ?? (activeTab ? terminalLeaf(activeTab.id) : null),
    [activeTab, layout]
  )
  const layoutView = useMemo(
    () => (effectiveLayout ? computeTerminalLayout(effectiveLayout) : null),
    [effectiveLayout]
  )
  const leafIds = layoutView?.leaves.map((leaf) => leaf.tabId) ?? []
  const currentLeafCount = layout ? leafIds.length : activeTab ? 1 : 0
  const unassignedTabs = repoTabs.filter((tab) => !leafIds.includes(tab.id))
  const canSplit =
    !loading.terminal &&
    Boolean(activeTab) &&
    currentLeafCount + 1 <= limit &&
    (unassignedTabs.length > 0 || repoTabs.length < limit)

  useEffect(() => {
    if (terminalRestorePending || !active || !repo) return
    if (repoTabs.length > 0) return
    if (autoCreatedRepos.current.has(repo.path)) return
    autoCreatedRepos.current.add(repo.path)
    void createTerminal(repo.path, 100, 30, shell).then((created) => {
      if (!created) autoCreatedRepos.current.delete(repo.path)
    })
  }, [active, createTerminal, repo, repoTabs.length, shell, terminalRestorePending])

  useEffect(() => {
    setDragging(false)
    setDragSourceId(null)
    setDragHover(null)
    dragHoverRef.current = null
  }, [selectedRepoPath])

  useEffect(() => {
    if (repoTabs.length === 0) {
      if (workspacePath) setTerminalLayout(workspacePath, null)
      setDragging(false)
      setDragSourceId(null)
      setDragHover(null)
      dragHoverRef.current = null
    }
  }, [repoTabs.length, setTerminalLayout, workspacePath])

  useEffect(() => {
    if (!workspacePath || !activeTab) return
    updateTerminalLayout(workspacePath, (current) => current ?? terminalLeaf(activeTab.id))
  }, [activeTab?.id, layout, updateTerminalLayout, workspacePath])

  useEffect(() => {
    if (suppressAutoReplaceRef.current) return
    if (!workspacePath || !layout || !activeTab) return
    if (terminalLayoutContains(layout, activeTab.id)) return
    updateTerminalLayout(workspacePath, (current) => {
      if (!current || terminalLayoutContains(current, activeTab.id)) return current
      const leaves = collectTerminalLeafIds(current)
      const target = leaves[0]
      if (!target) return terminalLeaf(activeTab.id)
      const replaced = replaceTerminalLeaf(current, target, activeTab.id)
      return replaced === current ? current : replaced
    })
  }, [activeTab?.id, layout, updateTerminalLayout, workspacePath])

  useEffect(() => {
    if (!workspacePath) return
    const ids = new Set(repoTabs.map((tab) => tab.id))
    updateTerminalLayout(workspacePath, (current) => {
      if (!current) return current
      const leaves = collectTerminalLeafIds(current)
      if (leaves.every((id) => ids.has(id))) return current
      let next: TerminalLayoutNode | null = current
      for (const id of leaves) {
        if (!ids.has(id) && next) next = removeTerminalLeaf(next, id)
      }
      return next
    })
  }, [repoTabs, updateTerminalLayout, workspacePath])

  useEffect(
    () => () => {
      resizeCleanupRef.current?.()
    },
    []
  )

  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && terminalFullscreen) {
        // Escape belongs to the terminal program (vim, less, nested CLIs).
        // Only handle it when focus is outside the xterm surface.
        const target = event.target
        if (target instanceof Element && target.closest('.xterm')) return
        event.preventDefault()
        event.stopPropagation()
        toggleTerminalFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active, terminalFullscreen, toggleTerminalFullscreen])

  useEffect(() => {
    // Keep the fullscreen floating header collapsed on entry so it never covers
    // the top rows (shell prompt) of newly focused or split terminals.
    setChromeRevealed(false)
    chromeHoverRef.current = false
    chromeFocusRef.current = false
  }, [terminalFullscreen])

  const scheduleChromeHide = () => {
    window.setTimeout(() => {
      if (!chromeHoverRef.current && !chromeFocusRef.current) setChromeRevealed(false)
    }, 160)
  }

  const newTerminal = async () => {
    if (!workspacePath) return
    if (!activeTab) {
      await createTerminal(workspacePath, 100, 30, shell)
      if (terminalFullscreen) setChromeRevealed(false)
      return
    }
    if (repoTabs.length >= limit || loading.terminal) return
    const focused = activeTab.id
    suppressAutoReplaceRef.current = true
    try {
      const createdId = await createTerminal(workspacePath, 100, 30, shell)
      if (!createdId) return
      setLayout((current) => {
        if (!current) return terminalLeaf(createdId)
        const leaves = collectTerminalLeafIds(current)
        const target = leaves.includes(focused) ? focused : leaves[0]
        if (!target) return terminalLeaf(createdId)
        const replaced = replaceTerminalLeaf(current, target, createdId)
        return replaced === current ? current : replaced
      })
      if (terminalFullscreen) setChromeRevealed(false)
    } finally {
      suppressAutoReplaceRef.current = false
    }
  }

  const activateTerminal = (id: string) => {
    if (!workspacePath) return
    setLayout((current) => {
      if (!current) return terminalLeaf(id)
      if (terminalLayoutContains(current, id)) return current
      const state = useAppStore.getState()
      const activeId = state.terminalActiveByRepo[workspacePath]
      const leaves = collectTerminalLeafIds(current)
      const focused = activeId && leaves.includes(activeId) ? activeId : leaves[0]
      if (!focused) return terminalLeaf(id)
      const replaced = replaceTerminalLeaf(current, focused, id)
      return replaced === current ? current : replaced
    })
    setActiveTerminal(workspacePath, id)
  }

  const splitTerminal = async (direction: 'row' | 'column') => {
    if (!workspacePath || !activeTab) return
    if (currentLeafCount + 1 > limit) return
    const targetId = activeTab.id
    const available = repoTabs.find((tab) => !leafIds.includes(tab.id) && tab.id !== targetId)
    let newTabId = available?.id
    suppressAutoReplaceRef.current = true
    try {
      if (!newTabId) {
        if (repoTabs.length >= limit || loading.terminal) return
        newTabId = (await createTerminal(workspacePath, 100, 30, shell)) ?? undefined
        if (!newTabId) return
      }
      if (newTabId === targetId) return
      const splitId = nextTerminalSplitId()
      setLayout((current) => {
        if (current && terminalLayoutContains(current, targetId)) {
          return splitTerminalLeaf(current, targetId, newTabId!, direction, splitId)
        }
        return {
          type: 'split',
          id: splitId,
          direction,
          ratio: 0.5,
          first: terminalLeaf(targetId),
          second: terminalLeaf(newTabId!)
        }
      })
      setActiveTerminal(workspacePath, newTabId)
      if (terminalFullscreen) setChromeRevealed(false)
    } finally {
      suppressAutoReplaceRef.current = false
    }
  }

  const closeTerminalTab = async (id: string) => {
    if (!workspacePath) return
    await closeTerminal(id)
  }

  const requestClipboard = (action: 'copy' | 'paste') => {
    if (!activeTab) return
    window.dispatchEvent(
      new CustomEvent<TerminalClipboardDetail>(TERMINAL_CLIPBOARD_EVENT, {
        detail: {
          repoPath: workspacePath,
          tabId: activeTab.id,
          action,
          notify: true
        }
      })
    )
  }

  const moveTerminalPane = (sourceId: string, targetId: string, zone: TerminalDropZone) => {
    if (!workspacePath || sourceId === targetId) return
    setLayout((current) =>
      current ? moveTerminalLeaf(current, sourceId, targetId, zone, nextTerminalSplitId()) : current
    )
    setActiveTerminal(workspacePath, sourceId)
  }

  const startTabDrag = (event: React.PointerEvent<HTMLButtonElement>, tabId: string) => {
    if (event.button !== 0) return
    const startX = event.clientX
    const startY = event.clientY
    const pointerId = event.pointerId
    let active = false
    let frame = 0

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', cleanup)
      if (frame) window.cancelAnimationFrame(frame)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      setDragSourceId(null)
      setDragHover(null)
      dragHoverRef.current = null
      scheduleChromeHide()
    }

    const updateHover = (moveEvent: PointerEvent) => {
      const target = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)
      const pane =
        target instanceof Element ? target.closest<HTMLElement>('[data-terminal-pane-id]') : null
      const targetId = pane?.dataset.terminalPaneId
      if (!targetId || targetId === tabId) {
        if (dragHoverRef.current) {
          dragHoverRef.current = null
          setDragHover(null)
        }
        return
      }
      const rect = pane.getBoundingClientRect()
      const x = (moveEvent.clientX - rect.left) / Math.max(1, rect.width)
      const y = (moveEvent.clientY - rect.top) / Math.max(1, rect.height)
      const zone: TerminalDropZone =
        x < 0.25 ? 'left' : x > 0.75 ? 'right' : y < 0.25 ? 'top' : y > 0.75 ? 'bottom' : 'center'
      const next = { tabId: targetId, zone }
      dragHoverRef.current = next
      setDragHover(next)
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      if (!active) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 6) {
          return
        }
        active = true
        setDragSourceId(tabId)
        document.body.style.userSelect = 'none'
        document.body.style.cursor = 'grabbing'
        updateHover(moveEvent)
        return
      }
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        updateHover(moveEvent)
      })
    }

    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      const hover = dragHoverRef.current
      if (active) {
        dragClickGuardRef.current = Date.now()
        if (hover) moveTerminalPane(tabId, hover.tabId, hover.zone)
      }
      cleanup()
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', cleanup)
  }

  const startResize = (
    event: React.PointerEvent<HTMLDivElement>,
    divider: TerminalDividerPlacement
  ) => {
    const container = layoutRef.current
    if (!container) return
    event.preventDefault()
    event.stopPropagation()
    const rect = container.getBoundingClientRect()
    setDragging(true)
    let frame = 0

    const onMove = (moveEvent: PointerEvent) => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        const ratio =
          divider.direction === 'row'
            ? (moveEvent.clientX - rect.left - (divider.area.left / 100) * rect.width) /
              ((divider.area.width / 100) * rect.width)
            : (moveEvent.clientY - rect.top - (divider.area.top / 100) * rect.height) /
              ((divider.area.height / 100) * rect.height)
        setLayout((current) =>
          current ? updateTerminalSplitRatio(current, divider.id, ratio) : current
        )
      })
    }

    const cleanup = () => {
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', cleanup)
      document.body.style.cursor = ''
      setDragging(false)
      resizeCleanupRef.current = null
    }
    resizeCleanupRef.current?.()
    resizeCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', cleanup)
    document.body.style.cursor = divider.direction === 'row' ? 'col-resize' : 'row-resize'
  }

  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 't') {
        event.preventDefault()
        event.stopPropagation()
        void newTerminal()
        return
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'w') {
        event.preventDefault()
        event.stopPropagation()
        if (activeTab) void closeTerminalTab(activeTab.id)
        return
      }
      if (event.ctrlKey && event.key === 'Tab' && repoTabs.length > 1) {
        event.preventDefault()
        event.stopPropagation()
        const index = repoTabs.findIndex((tab) => tab.id === activeTab?.id)
        const nextIndex = (index + (event.shiftKey ? -1 : 1) + repoTabs.length) % repoTabs.length
        activateTerminal(repoTabs[nextIndex].id)
        return
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'd') {
        event.preventDefault()
        event.stopPropagation()
        void splitTerminal('row')
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    active,
    activeTab,
    closeTerminalTab,
    newTerminal,
    repoTabs,
    splitTerminal,
    workspacePath
  ])
  const chromeVisible = !terminalFullscreen || chromeRevealed || Boolean(dragSourceId)

  if (!repo && repoTabs.length === 0) {
    return (
      <div
        className="flex h-full items-center justify-center"
        style={{ ...terminalChrome, backgroundColor: terminalSurface }}
      >
        <EmptyState
          icon={<TerminalIcon className="h-5 w-5" />}
          title={t('terminalNoRepoTitle')}
          description={t('terminalNoRepoDesc')}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {workspacePath ? (
                <Button variant="secondary" onClick={() => void newTerminal()}>
                  <Plus className="h-3.5 w-3.5" />
                  {t('terminalNewGlobal')}
                </Button>
              ) : null}
              <Button variant="primary" onClick={() => setActivePage('repos')}>
                {t('navRepos')}
              </Button>
            </div>
          }
        />
      </div>
    )
  }

  return (
    <div
      data-terminal-repo={workspacePath}
      data-terminal-fullscreen={terminalFullscreen ? 'true' : undefined}
      className="relative flex h-full min-w-0 flex-col overflow-hidden"
      style={terminalChrome}
    >
      <div
        onMouseEnter={() => {
          chromeHoverRef.current = true
        }}
        onMouseLeave={() => {
          chromeHoverRef.current = false
          scheduleChromeHide()
        }}
        onFocusCapture={() => {
          chromeFocusRef.current = true
          setChromeRevealed(true)
        }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) {
            chromeFocusRef.current = false
            scheduleChromeHide()
          }
        }}
        aria-hidden={terminalFullscreen && !chromeVisible ? true : undefined}
        style={terminalFullscreen ? { boxShadow: 'var(--shadow-lg)' } : undefined}
        className={cn(
          'flex shrink-0 flex-col',
          terminalFullscreen &&
            'absolute inset-x-0 top-0 z-40 transition-[transform,opacity,visibility] duration-200 ease-out',
          terminalFullscreen && !chromeVisible && 'invisible -translate-y-2 opacity-0'
        )}
      >
      <RepoBar />
      <header className="flex h-14 shrink-0 flex-nowrap items-center justify-between gap-3 overflow-hidden border-b border-[var(--border)] bg-[var(--bg-elevated)] px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 gap-1.5 px-2"
            onClick={() => setActivePage('workspace')}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('terminalBackToWorkspace')}
          </Button>
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
            <SquareTerminal className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="text-sm font-semibold text-[var(--text-strong)]">
                {t('terminalPageTitle')}
              </h1>
              <Badge variant="outline">{repo?.name ?? t('terminalSystemEnv')}</Badge>
              <span
                className="code-font truncate text-[10px] text-[var(--faint)]"
                title={workspacePath}
              >
                {shortPath(workspacePath)}
              </span>
            </div>
            <p className="mt-0.5 truncate text-[11px] text-[var(--faint)]">
              {terminalFullscreen ? null : t('terminalPageDesc')}
            </p>
          </div>
        </div>
        <div className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto">
          <span className="text-[10px] tabular-nums text-[var(--faint)]">
            {repoTabs.length}/{limit}
          </span>
          <Select
            value={shell}
            onChange={(event) => setShell(event.target.value)}
            className="h-7 w-[116px] text-[10px]"
            aria-label={t('terminalShell')}
          >
            {SHELL_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.labelKey ? t(option.labelKey) : option.label}
              </option>
            ))}
          </Select>
          <Tooltip content={t('terminalCopySelection')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalCopySelection')}
              disabled={!activeTab}
              onClick={() => requestClipboard('copy')}
            >
              <ClipboardCopy className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalPasteFromClipboard')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalPasteFromClipboard')}
              disabled={!activeTab}
              onClick={() => requestClipboard('paste')}
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalSplitRight')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalSplitRight')}
              disabled={!canSplit}
              onClick={() => void splitTerminal('row')}
            >
              <Columns2 className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalSplitDown')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalSplitDown')}
              disabled={!canSplit}
              onClick={() => void splitTerminal('column')}
            >
              <Rows2 className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalRefreshRender')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalRefreshRender')}
              disabled={repoTabs.length === 0}
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent<TerminalRecoverDetail>(TERMINAL_RECOVER_EVENT, {
                    detail: {
                      repoPath: workspacePath,
                      tabId: activeTab?.id,
                      action: 'refresh'
                    }
                  })
                )
                toast('info', t('terminalRefreshedTitle'), t('terminalRefreshedDesc'))
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalResetDisplay')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalResetDisplay')}
              disabled={!activeTab}
              onClick={() => {
                if (!activeTab) return
                window.dispatchEvent(
                  new CustomEvent<TerminalRecoverDetail>(TERMINAL_RECOVER_EVENT, {
                    detail: { repoPath: workspacePath, tabId: activeTab.id, action: 'reset' }
                  })
                )
                toast('info', t('terminalResetDoneTitle'), t('terminalResetDoneDesc'))
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalExternal')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalExternal')}
              onClick={() => void window.api.openTerminal(workspacePath)}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip
            content={
              terminalFullscreen ? t('terminalExitFullscreen') : t('terminalEnterFullscreen')
            }
          >
            <Button
              size="icon"
              variant="ghost"
              aria-label={
                terminalFullscreen ? t('terminalExitFullscreen') : t('terminalEnterFullscreen')
              }
              onClick={toggleTerminalFullscreen}
            >
              {terminalFullscreen ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalCloseAll')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalCloseAll')}
              disabled={repoTabs.length === 0}
              onClick={() => void closeRepoTerminals(workspacePath)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Button
            size="sm"
            variant="primary"
            loading={Boolean(loading.terminal)}
            disabled={repoTabs.length >= limit}
            onClick={() => void newTerminal()}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('terminalNew')}
          </Button>
        </div>
      </header>

      <TerminalTabBar
        tabs={repoTabs}
        activeId={activeTab?.id}
        limit={limit}
        loading={Boolean(loading.terminal)}
        onActivate={(id) => {
          if (Date.now() - dragClickGuardRef.current < 250) return
          activateTerminal(id)
        }}
        onStartDrag={startTabDrag}
        onClose={(id) => void closeTerminalTab(id)}
        onNew={() => void newTerminal()}
      />
      </div>

      {terminalFullscreen && !chromeVisible ? (
        <>
          <div
            className="absolute inset-x-0 top-0 z-30 h-2"
            onMouseEnter={() => setChromeRevealed(true)}
          />
          <Tooltip content={t('terminalExitFullscreen')} side="bottom">
            <Button
              size="icon"
              variant="secondary"
              aria-label={t('terminalExitFullscreen')}
              onClick={toggleTerminalFullscreen}
              className="absolute right-3 top-3 z-30 h-7 w-7 opacity-40 shadow-[var(--shadow)] transition-opacity hover:opacity-100"
            >
              <Minimize2 className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
        </>
      ) : null}

      <div
        ref={layoutRef}
        className={cn('relative min-h-0 flex-1 overflow-hidden', dragging && 'select-none')}
        style={terminalBackgroundUrl ? undefined : { backgroundColor: terminalSurface }}
      >
        {terminalBackgroundUrl ? (
          <>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-cover bg-center bg-no-repeat"
              style={{ backgroundImage: `url("${terminalBackgroundUrl}")` }}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ backgroundColor: terminalSurface }}
            />
          </>
        ) : null}
        <TerminalSkinLayer
          skin={activeTerminalSkin.id}
          motion={terminalAppearance.skinMotion}
        />
        {terminalTabs.map((tab) => {
          const placement = layoutView?.leaves.find((leaf) => leaf.tabId === tab.id)
          const visible = Boolean(placement) && tab.repoPath === workspacePath
          return (
            <TerminalPane
              key={tab.id}
              tab={tab}
              active={active}
              visible={visible}
              focused={activeTab?.id === tab.id}
              rect={placement?.rect}
              onActivate={() => {
                if (tab.repoPath === workspacePath) setActiveTerminal(workspacePath, tab.id)
              }}
            />
          )
        })}

        {layoutView?.dividers.map((divider) => (
          <div
            key={divider.id}
            role="separator"
            aria-orientation={divider.direction === 'row' ? 'vertical' : 'horizontal'}
            onPointerDown={(event) => startResize(event, divider)}
            className={cn(
              'group absolute z-30 touch-none select-none',
              divider.direction === 'row' ? 'cursor-col-resize' : 'cursor-row-resize'
            )}
            style={
              divider.direction === 'row'
                ? {
                    left: `calc(${divider.boundary}% - 3px)`,
                    top: `${divider.area.top}%`,
                    width: 6,
                    height: `${divider.area.height}%`
                  }
                : {
                    top: `calc(${divider.boundary}% - 3px)`,
                    left: `${divider.area.left}%`,
                    height: 6,
                    width: `${divider.area.width}%`
                  }
            }
          >
            <div
              className={cn(
                'bg-[var(--border)] transition-colors group-hover:bg-[var(--accent)]',
                divider.direction === 'row' ? 'mx-auto h-full w-px' : 'my-auto h-px w-full'
              )}
            />
          </div>
        ))}

        {dragSourceId
          ? layoutView?.leaves.map((leaf) => {
              const sourceId = dragSourceId
              if (!sourceId || leaf.tabId === sourceId) return null
              return (
                <TerminalDropOverlay
                  key={`drop-${leaf.tabId}`}
                  rect={leaf.rect}
                  activeZone={dragHover?.tabId === leaf.tabId ? dragHover.zone : null}
                />
              )
            })
          : null}

        {repoTabs.length === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <EmptyState
              icon={<SquareTerminal className="h-5 w-5" />}
              title={t('terminalEmptyTitle')}
              description={t('terminalEmptyDesc')}
              action={
                <Button
                  variant="primary"
                  loading={Boolean(loading.terminal)}
                  onClick={() => void newTerminal()}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('terminalNew')}
                </Button>
              }
            />
          </div>
        ) : null}
      </div>

      <TerminalStatusBar
        activeTabId={activeTab?.id}
        activeTab={activeTab}
        workspacePath={workspacePath}
        repoBranch={repo?.branch}
        terminalBackground={terminalTheme.background}
        terminalForeground={terminalTheme.foreground}
        terminalOpacity={terminalAppearance.opacity}
        onRunCommand={(command) => {
          if (!activeTab) return
          window.dispatchEvent(
            new CustomEvent<TerminalCommandDetail>(TERMINAL_COMMAND_EVENT, {
              detail: { repoPath: workspacePath, tabId: activeTab.id, command }
            })
          )
        }}
      />
    </div>
  )
}
