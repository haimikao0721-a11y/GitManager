import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode
} from 'react'
import {
  AlertTriangle,
  Loader2,
  RefreshCw,
  Terminal as TerminalIcon,
  Wrench,
  X
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { applyLanguage, getStoredLanguage, tStatic, useI18n } from '@/lib/i18n'
import { TitleBar } from '@/components/TitleBar'
import { Sidebar } from '@/components/Sidebar'
import { Button, Card, Dialog } from '@/components/ui'
import { resolveBackgroundStyles } from '@/lib/appearance'
import { ENV_INSTALL_PRESETS } from '@/lib/envPresets'
import { subscribeAgentTaskEvents, subscribeRepoEvents } from '@/lib/api'
import { toggleFullscreen, isFullscreen } from '@/lib/fullscreen'
import { getActiveShortcuts, isShortcutRecording, matchesShortcut } from '@/lib/shortcuts'
import { parseTaskIdFromUrl } from '@/lib/fusionWorkers'

const loadWorkspacePage = () =>
  import('@/pages/WorkspacePage').then((m) => ({ default: m.WorkspacePage }))
const loadReposPage = () => import('@/pages/ReposPage').then((m) => ({ default: m.ReposPage }))

const AccountsPage = lazy(() =>
  import('@/pages/AccountsPage').then((m) => ({ default: m.AccountsPage }))
)
const ReposPage = lazy(loadReposPage)
const WorkspacePage = lazy(loadWorkspacePage)
const ThemePage = lazy(() => import('@/pages/ThemePage').then((m) => ({ default: m.ThemePage })))
const TerminalPage = lazy(() =>
  import('@/pages/TerminalPage').then((m) => ({ default: m.TerminalPage }))
)
const SettingsPage = lazy(() =>
  import('@/pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
)
const AgentHubPage = lazy(() =>
  import('@/pages/AgentHubPage').then((m) => ({ default: m.AgentHubPage }))
)
const AgentDispatchPanel = lazy(() =>
  import('@/components/AgentDispatchPanel').then((m) => ({
    default: m.AgentDispatchPanel
  }))
)
const AgentTaskDetailDialog = lazy(() =>
  import('@/components/AgentTaskDetailDialog').then((m) => ({
    default: m.AgentTaskDetailDialog
  }))
)
const WorkspaceAgentFloat = lazy(() =>
  import('@/components/WorkspaceAgentFloat').then((m) => ({
    default: m.WorkspaceAgentFloat
  }))
)
const Toasts = lazy(() => import('@/components/Toasts').then((m) => ({ default: m.Toasts })))
const CommandPalette = lazy(() =>
  import('@/components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
)
const EnvSetupDialog = lazy(() =>
  import('@/components/EnvSetupDialog').then((m) => ({ default: m.EnvSetupDialog }))
)
const ReviewPanel = lazy(() =>
  import('@/components/ReviewPanel').then((m) => ({ default: m.ReviewPanel }))
)
const RacePanel = lazy(() =>
  import('@/components/RacePanel').then((m) => ({ default: m.RacePanel }))
)
const BackgroundMedia = lazy(() =>
  import('@/components/BackgroundMedia').then((m) => ({ default: m.BackgroundMedia }))
)

// Warm up the initial active route chunk in parallel with bootstrap().
void loadWorkspacePage()

function PageFallback() {
  return (
    <div className="flex h-full items-center justify-center text-[var(--muted)]">
      <Loader2 className="h-4 w-4 animate-spin" />
    </div>
  )
}

const pages = {
  accounts: AccountsPage,
  repos: ReposPage,
  workspace: WorkspacePage,
  agent: AgentHubPage,
  theme: ThemePage,
  settings: SettingsPage
}

class PageErrorBoundary extends Component<
  { children: ReactNode; pageKey: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Page render failed', error, info)
  }

  componentDidUpdate(previous: { pageKey: string }) {
    if (previous.pageKey !== this.props.pageKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full items-center justify-center p-6">
          <Card className="max-w-lg p-6">
            <div className="mb-3 flex items-center gap-2 text-[var(--danger)]">
              <AlertTriangle className="h-5 w-5" />
              <span className="text-sm font-semibold">{tStatic('pageErrorTitle')}</span>
            </div>
            <p className="whitespace-pre-wrap text-xs leading-5 text-[var(--muted)]">
              {this.state.error.message}
            </p>
            <div className="mt-4 flex gap-2">
              <Button variant="secondary" onClick={() => this.setState({ error: null })}>
                {tStatic('retry')}
              </Button>
              <Button variant="primary" onClick={() => window.location.reload()}>
                <RefreshCw className="h-3.5 w-3.5" /> {tStatic('reload')}
              </Button>
            </div>
          </Card>
        </div>
      )
    }
    return this.props.children
  }
}

export default function App() {
  const { t } = useI18n()
  const config = useAppStore((state) => state.config)
  const system = useAppStore((state) => state.system)
  const loading = useAppStore((state) => state.loading)
  const bootError = useAppStore((state) => state.bootError)
  const activePage = useAppStore((state) => state.activePage)
  const terminalFullscreen = useAppStore((state) => state.terminalFullscreen)
  const toggleTerminalFullscreen = useAppStore((state) => state.toggleTerminalFullscreen)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const toggleInspector = useAppStore((state) => state.toggleInspector)
  const switchRepoTabByOffset = useAppStore((state) => state.switchRepoTabByOffset)
  const paletteOpen = useAppStore((state) => state.paletteOpen)
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen)
  const bootstrap = useAppStore((state) => state.bootstrap)
  const scanRepos = useAppStore((state) => state.scanRepos)
  const setAgentAutonomy = useAppStore((state) => state.setAgentAutonomy)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const terminalTabsCount = useAppStore((state) => state.terminalTabs.length)
  const refreshRepo = useAppStore((state) => state.refreshRepo)
  const envStatus = useAppStore((state) => state.envStatus)
  const envSetupOpen = useAppStore((state) => state.envSetupOpen)
  const reviewPanelOpen = useAppStore((state) => state.reviewPanelOpen)
  const racePanelOpen = useAppStore((state) => state.racePanelOpen)
  const envBannerDismissed = useAppStore((state) => state.envBannerDismissed)
  const setEnvSetupOpen = useAppStore((state) => state.setEnvSetupOpen)
  const dismissEnvBanner = useAppStore((state) => state.dismissEnvBanner)
  const hasToasts = useAppStore((state) => state.toasts.length > 0)
  const agentDispatchOpen = useAppStore((state) => state.agentDispatchOpen)
  const agentDrawerOpen = useAppStore((state) => state.agentDrawerOpen)
  const agentTaskDetailId = useAppStore((state) => state.agentTaskDetailId)
  const openAgentTaskDetail = useAppStore((state) => state.openAgentTaskDetail)
  const setAgentDispatchOpen = useAppStore((state) => state.setAgentDispatchOpen)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const setWorkspaceAgentFloatOpen = useAppStore((state) => state.setWorkspaceAgentFloatOpen)
  const handleAgentTaskEvent = useAppStore((state) => state.handleAgentTaskEvent)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const refreshAgentTasks = useAppStore((state) => state.refreshAgentTasks)
  const restoreTerminals = useAppStore((state) => state.restoreTerminals)
  const runInTerminal = useAppStore((state) => state.runInTerminal)
  const didAutoScan = useRef(false)
  const readySignaled = useRef(false)
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  )
  const [terminalMounted, setTerminalMounted] = useState(
    () => activePage === 'terminal' || terminalTabsCount > 0
  )
  const [welcomeOpen, setWelcomeOpen] = useState(() => {
    try {
      return window.localStorage.getItem('gitmanager.onboarded.v1') !== '1'
    } catch {
      return true
    }
  })

  const closeWelcome = () => {
    setWelcomeOpen(false)
    try {
      window.localStorage.setItem('gitmanager.onboarded.v1', '1')
    } catch {
      // Ignore storage restrictions.
    }
  }

  useEffect(() => {
    if ((activePage === 'terminal' || terminalTabsCount > 0) && !terminalMounted) {
      setTerminalMounted(true)
    }
  }, [activePage, terminalMounted, terminalTabsCount])

  useEffect(() => {
    applyLanguage(getStoredLanguage())
    bootstrap()
  }, [bootstrap])

  useEffect(() => {
    if (!config || didAutoScan.current) return
    didAutoScan.current = true
    const cachedCount = useAppStore.getState().repos.length
    if (cachedCount === 0) {
      void scanRepos()
      return
    }
    // Cached repos are already available; defer full disk Git scan until idle.
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    }
    const timer = window.setTimeout(() => {
      if (typeof win.requestIdleCallback === 'function') {
        win.requestIdleCallback(
          () => {
            void scanRepos(undefined, { silent: true })
          },
          { timeout: 1500 }
        )
      } else {
        void scanRepos(undefined, { silent: true })
      }
    }, 2200)
    return () => window.clearTimeout(timer)
  }, [config, scanRepos])

  useEffect(() => {
    return subscribeAgentTaskEvents((payload) => {
      handleAgentTaskEvent(payload)
    })
  }, [handleAgentTaskEvent])

  useEffect(() => {
    const syncTaskLink = () => {
      const taskId = parseTaskIdFromUrl(window.location.search, window.location.hash)
      if (taskId) openAgentTaskDetail(taskId)
    }
    syncTaskLink()
    window.addEventListener('hashchange', syncTaskLink)
    return () => window.removeEventListener('hashchange', syncTaskLink)
  }, [openAgentTaskDetail])

  useEffect(() => {
    void refreshAgentTasks()
  }, [refreshAgentTasks])

  useEffect(() => {
    if (config) void restoreTerminals()
  }, [config, restoreTerminals])

  const hasRunningAgentTasks = agentTasks.some(
    (task) =>
      task.status === 'queued' ||
      task.status === 'starting' ||
      task.status === 'running' ||
      task.status === 'waiting_permission'
  )

  useEffect(() => {
    if (!hasRunningAgentTasks) return
    if ((window as any).__GIT_NATIVE_WEBVIEW2__) return
    const timer = window.setInterval(() => {
      void refreshAgentTasks()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [hasRunningAgentTasks, refreshAgentTasks])

  useEffect(() => {
    if (readySignaled.current || loading.bootstrap) return
    if (!config && !bootError) return
    readySignaled.current = true
    if ((window as any).chrome?.webview && (window as any).__GIT_NATIVE_WEBVIEW2__) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          ;(window as any).chrome.webview.postMessage({ type: 'app.ready' })
        })
      })
    }
  }, [bootError, config, loading.bootstrap])

  useEffect(() => {
    if (activePage === 'workspace' && selectedRepoPath) {
      void refreshRepo({ history: true })
    }
  }, [activePage, refreshRepo, selectedRepoPath])

  useEffect(() => {
    const onVisibilityChange = () => {
      setPageVisible(document.visibilityState !== 'hidden')
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])

  useEffect(() => {
    if (!config || !selectedRepoPath || !pageVisible) return
    let disposed = false
    let timer = 0
    let pendingScope: 'status' | 'bundle' = 'status'

    const scheduleRefresh = (scope: 'status' | 'bundle') => {
      if (scope === 'bundle') pendingScope = 'bundle'
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (disposed) return
        const state = useAppStore.getState()
        if (state.selectedRepoPath !== selectedRepoPath) return
        if (state.loading.mutation || state.loading.repo) {
          scheduleRefresh('status')
          return
        }
        const scopeNow = pendingScope
        pendingScope = 'status'
        void state.refreshRepo({
          history: scopeNow === 'bundle' && state.activePage === 'workspace',
          scope: scopeNow
        })
      }, 160)
    }

    const unsubscribe = subscribeRepoEvents(
      selectedRepoPath,
      (event) => {
        if (disposed || event.path !== selectedRepoPath) return
        const isGitOrHead = event.kind === 'git' || event.kind === 'head' || event.headChanged
        scheduleRefresh(isGitOrHead ? 'bundle' : 'status')
      },
      () => {
        // EventSource automatically retries transient disconnects.
      }
    )

    return () => {
      disposed = true
      window.clearTimeout(timer)
      unsubscribe()
    }
  }, [config, pageVisible, selectedRepoPath])

  useEffect(() => {
    let timer = 0
    const refresh = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const state = useAppStore.getState()
        if (state.activePage !== 'workspace' || !state.selectedRepoPath) return
        if (state.loading.mutation) return
        void state.refreshRepo({ history: 'ifHeadChanged' })
      }, 450)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (activePage !== 'terminal') return
      if (event.isComposing || isShortcutRecording()) return
      const bindings = getActiveShortcuts()
      if (matchesShortcut(event, bindings.terminalFullscreen)) {
        event.preventDefault()
        event.stopPropagation()
        toggleTerminalFullscreen()
      }
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [activePage, toggleTerminalFullscreen])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const consume = () => {
        event.preventDefault()
        event.stopPropagation()
      }
      if (event.isComposing || isShortcutRecording()) return

      if (event.key === 'F11') {
        consume()
        void toggleFullscreen()
        return
      }
      if (event.key === 'Escape' && isFullscreen()) {
        consume()
        void toggleFullscreen()
        return
      }
      // When the xterm surface has focus, leave text-editing shortcuts to the
      // terminal program. Ctrl+B / Ctrl+K / Ctrl+J / Ctrl+1..6 / Alt+[/] are
      // real shell, readline, vim or nested-CLI inputs and must not be stolen
      // by global page navigation.
      const target = event.target
      if (
        activePage === 'terminal' &&
        target instanceof Element &&
        target.closest('.xterm')
      ) {
        return
      }
      if (event.key === 'Escape' && paletteOpen) {
        consume()
        setPaletteOpen(false)
        return
      }

      const bindings = getActiveShortcuts()

      if (matchesShortcut(event, bindings.toggleInspector)) {
        consume()
        if (useAppStore.getState().activePage !== 'workspace') {
          setActivePage('workspace')
        }
        toggleInspector()
        return
      }
      if (matchesShortcut(event, bindings.toggleSidebar)) {
        consume()
        toggleSidebar()
        return
      }
      if (
        matchesShortcut(event, bindings.prevRepoTab) ||
        ((event.ctrlKey || event.metaKey) && event.key === 'PageUp')
      ) {
        consume()
        void switchRepoTabByOffset(-1)
        return
      }
      if (
        matchesShortcut(event, bindings.nextRepoTab) ||
        ((event.ctrlKey || event.metaKey) && event.key === 'PageDown')
      ) {
        consume()
        void switchRepoTabByOffset(1)
        return
      }
      if (matchesShortcut(event, bindings.commandPalette)) {
        consume()
        setPaletteOpen(true)
        return
      }
      if (matchesShortcut(event, bindings.agentFloat)) {
        consume()
        setAgentDispatchOpen(false)
        if (useAppStore.getState().activePage === 'workspace') {
          setWorkspaceAgentFloatOpen(true)
          window.setTimeout(() => {
            window.dispatchEvent(new Event('gitmanager:focus-workspace-agent'))
          }, 20)
        } else {
          setActivePage('agent')
          setAgentHubTab('workbench')
          window.setTimeout(() => {
            window.dispatchEvent(new Event('gitmanager:focus-agent-composer'))
          }, 40)
        }
        return
      }
      if (matchesShortcut(event, bindings.openTerminal)) {
        consume()
        setActivePage('terminal')
        return
      }
      const navActions = [
        ['navRepos', 'repos'],
        ['navWorkspace', 'workspace'],
        ['navAccounts', 'accounts'],
        ['navTheme', 'theme'],
        ['navSettings', 'settings'],
        ['navTerminal', 'terminal']
      ] as const
      for (const [actionId, page] of navActions) {
        if (matchesShortcut(event, bindings[actionId])) {
          consume()
          setActivePage(page)
          return
        }
      }
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [
    activePage,
    paletteOpen,
    setActivePage,
    setAgentDispatchOpen,
    setAgentHubTab,
    setWorkspaceAgentFloatOpen,
    setPaletteOpen,
    switchRepoTabByOffset,
    toggleInspector,
    toggleSidebar
  ])

  if (!config && loading.bootstrap) {
    return <BootScreen />
  }

  if (!config && bootError) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Card className="max-w-md p-6 text-center">
          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--danger-soft)] text-[var(--danger)]">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold text-[var(--text-strong)]">
            {t('bootErrorTitle')}
          </h1>
          <p className="mt-1.5 whitespace-pre-wrap text-xs leading-5 text-[var(--muted)]">
            {bootError}
          </p>
          <Button variant="primary" className="mt-4" onClick={() => bootstrap()}>
            <RefreshCw className="h-3.5 w-3.5" /> {t('retry')}
          </Button>
        </Card>
      </div>
    )
  }

  const Page = activePage === 'terminal' ? null : (pages[activePage] ?? AccountsPage)
  const immersiveTerminal =
    activePage === 'terminal' && terminalFullscreen && Boolean(selectedRepoPath)
  const selfScroll =
    activePage === 'settings' ||
    activePage === 'workspace' ||
    activePage === 'theme' ||
    activePage === 'agent'
  const hasBackground = Boolean(
    config && resolveBackgroundStyles(config.settings.theme, config.settings.appearance).active
  )
  const gitMissing = Boolean(envStatus && !envStatus.git.installed)
  const configuredAccounts = (config?.accounts ?? []).filter((item) =>
    Boolean(
      item.githubUser.trim() ||
      item.gitName.trim() ||
      item.email.trim() ||
      item.httpsUser.trim() ||
      item.sshKey.trim()
    )
  )
  const needsAccountOnboarding = Boolean(
    envStatus &&
    envStatus.git.installed &&
    (configuredAccounts.length === 0 || !envStatus.summary.authReady)
  )
  const showEnvBanner =
    !immersiveTerminal &&
    Boolean(envStatus) &&
    (gitMissing || (needsAccountOnboarding && !envBannerDismissed))
  const gitInstallPreset = ENV_INSTALL_PRESETS.find((item) => item.id === 'git')

  return (
    <div
      data-terminal-immersive={immersiveTerminal ? 'true' : undefined}
      className={
        hasBackground
          ? 'relative flex h-full flex-col bg-transparent'
          : 'relative flex h-full flex-col bg-[var(--bg)]'
      }
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[200] focus:rounded-md focus:border focus:border-[var(--accent-border)] focus:bg-[var(--bg-elevated)] focus:px-3 focus:py-2 focus:text-xs focus:text-[var(--text)]"
      >
        {t('skipToContent')}
      </a>
      {hasBackground ? <BackgroundLayer /> : null}
      {immersiveTerminal ? null : <TitleBar />}
      <div className="relative z-10 flex min-h-0 flex-1">
        {immersiveTerminal ? null : <Sidebar />}
        <main
          id="main-content"
          tabIndex={-1}
          aria-label={t('appName')}
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
        >
          {showEnvBanner ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-elevated)] px-4 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle
                  className={
                    gitMissing
                      ? 'h-3.5 w-3.5 shrink-0 text-[var(--warning)]'
                      : 'h-3.5 w-3.5 shrink-0 text-[var(--accent)]'
                  }
                />
                <span className="truncate text-[var(--text)]">
                  {gitMissing ? t('envBannerMissingGit') : t('envBannerNoAccount')}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {gitMissing && envStatus?.winget.installed && gitInstallPreset ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void runInTerminal(gitInstallPreset.command)}
                  >
                    <TerminalIcon className="h-3.5 w-3.5" />
                    {t('envQuickInstallGitBtn')}
                  </Button>
                ) : null}
                <Button size="sm" variant="primary" onClick={() => setEnvSetupOpen(true)}>
                  <Wrench className="h-3.5 w-3.5" />
                  {t('envOpenWizardBtn')}
                </Button>
                {!gitMissing ? (
                  <button
                    type="button"
                    aria-label={t('close')}
                    onClick={dismissEnvBanner}
                    className="focus-ring flex h-6 w-6 items-center justify-center rounded text-[var(--faint)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {Page ? (
              <PageErrorBoundary pageKey={activePage}>
                <Suspense fallback={<PageFallback />}>
                  <div key={activePage} className="h-full">
                    {selfScroll ? (
                      <Page />
                    ) : (
                      <div className="h-full overflow-y-auto">
                        <Page />
                      </div>
                    )}
                  </div>
                </Suspense>
              </PageErrorBoundary>
            ) : null}
            {terminalMounted ? (
              <PageErrorBoundary pageKey="terminal">
                <Suspense fallback={<PageFallback />}>
                  <div
                    className={
                      activePage === 'terminal'
                        ? 'h-full'
                        : 'invisible pointer-events-none absolute inset-0'
                    }
                  >
                    <TerminalPage active={activePage === 'terminal'} />
                  </div>
                </Suspense>
              </PageErrorBoundary>
            ) : null}
          </div>
        </main>
      </div>
      {hasToasts ? (
        <Suspense fallback={null}>
          <Toasts />
        </Suspense>
      ) : null}
      {paletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
      ) : null}
      {envSetupOpen ? (
        <Suspense fallback={null}>
          <EnvSetupDialog />
        </Suspense>
      ) : null}
      {reviewPanelOpen ? (
        <Suspense fallback={null}>
          <ReviewPanel />
        </Suspense>
      ) : null}
      {racePanelOpen ? (
        <Suspense fallback={null}>
          <RacePanel />
        </Suspense>
      ) : null}
      <Dialog
        open={welcomeOpen && Boolean(config)}
        onOpenChange={(open) => {
          if (!open) closeWelcome()
        }}
        title={t('welcomeTitle')}
        description={t('welcomeDesc')}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setAgentAutonomy('collaborate')
                closeWelcome()
              }}
            >
              {t('welcomeUseCollaborate')}
            </Button>
            <Button variant="primary" onClick={closeWelcome}>
              {t('welcomeKeepAuto')}
            </Button>
          </div>
        }
      >
        <div className="space-y-3 text-xs leading-5 text-[var(--muted)]">
          <div>
            <div className="font-medium text-[var(--text)]">{t('welcomeDataDirTitle')}</div>
            <div className="code-font mt-0.5 break-all text-[11px]">{system?.dataDir || '-'}</div>
          </div>
          <div>
            <div className="font-medium text-[var(--text)]">{t('welcomeTerminalTitle')}</div>
            <div className="mt-0.5">{t('welcomeTerminalDesc')}</div>
          </div>
          <div>
            <div className="font-medium text-[var(--text)]">{t('welcomeAgentTitle')}</div>
            <div className="mt-0.5">{t('welcomeAgentDesc')}</div>
          </div>
          <div>
            <div className="font-medium text-[var(--text)]">{t('welcomeAutonomyTitle')}</div>
            <div className="mt-0.5">{t('welcomeAutonomyDesc')}</div>
          </div>
        </div>
      </Dialog>
      {agentDispatchOpen || agentDrawerOpen ? (
        <Suspense fallback={null}>
          <AgentDispatchPanel />
        </Suspense>
      ) : null}
      {agentTaskDetailId ? (
        <Suspense fallback={null}>
          <AgentTaskDetailDialog />
        </Suspense>
      ) : null}
      {activePage === 'workspace' && selectedRepoPath ? (
        <Suspense fallback={null}>
          <WorkspaceAgentFloat />
        </Suspense>
      ) : null}
    </div>
  )
}

function BackgroundLayer() {
  const config = useAppStore((state) => state.config)
  if (!config) return null
  const { active } = resolveBackgroundStyles(config.settings.theme, config.settings.appearance)
  if (!active) return null
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-[var(--bg)]"
    >
      <Suspense fallback={null}>
        <BackgroundMedia theme={config.settings.theme} appearance={config.settings.appearance} />
      </Suspense>
    </div>
  )
}

function BootScreen() {
  const { t } = useI18n()
  return (
    <div className="flex h-full items-center justify-center bg-[var(--bg)]">
      <div className="flex flex-col items-center">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-fg)]">
          <svg
            viewBox="0 0 24 24"
            className="h-6 w-6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
          >
            <circle cx="7" cy="6" r="2.2" fill="currentColor" stroke="none" />
            <circle cx="17" cy="12" r="2.2" fill="currentColor" stroke="none" />
            <circle cx="7" cy="18" r="2.2" fill="currentColor" stroke="none" />
            <path d="M7 8.2v7.6" />
            <path d="M7 12h5.5a4.5 4.5 0 0 0 4.5-4.5V9" />
          </svg>
        </div>
        <div className="text-sm font-semibold text-[var(--text-strong)]">{t('appName')}</div>
        <div className="mt-2 flex items-center gap-1.5 text-xs text-[var(--muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('booting')}
        </div>
      </div>
    </div>
  )
}
