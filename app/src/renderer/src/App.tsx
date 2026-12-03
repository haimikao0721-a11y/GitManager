import { Component, Suspense, lazy, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, Loader2, RefreshCw, Terminal as TerminalIcon, Wrench, X } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { applyLanguage, getStoredLanguage, tStatic, useI18n } from '@/lib/i18n'
import { TitleBar } from '@/components/TitleBar'
import { Sidebar } from '@/components/Sidebar'
import { Toasts } from '@/components/Toasts'
import { CommandPalette } from '@/components/CommandPalette'
import { EnvSetupDialog } from '@/components/EnvSetupDialog'
import { BackgroundMedia } from '@/components/BackgroundMedia'
import { Button, Card } from '@/components/ui'
import { resolveBackgroundStyles } from '@/lib/appearance'
import { ENV_INSTALL_PRESETS } from '@/lib/envPresets'
import { subscribeRepoEvents } from '@/lib/api'
import { toggleFullscreen } from '@/lib/fullscreen'

const AccountsPage = lazy(() =>
  import('@/pages/AccountsPage').then((m) => ({ default: m.AccountsPage }))
)
const ReposPage = lazy(() => import('@/pages/ReposPage').then((m) => ({ default: m.ReposPage })))
const WorkspacePage = lazy(() =>
  import('@/pages/WorkspacePage').then((m) => ({ default: m.WorkspacePage }))
)
const ThemePage = lazy(() => import('@/pages/ThemePage').then((m) => ({ default: m.ThemePage })))
const TerminalPage = lazy(() =>
  import('@/pages/TerminalPage').then((m) => ({ default: m.TerminalPage }))
)
const SettingsPage = lazy(() =>
  import('@/pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
)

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
  const loading = useAppStore((state) => state.loading)
  const bootError = useAppStore((state) => state.bootError)
  const activePage = useAppStore((state) => state.activePage)
  const terminalFullscreen = useAppStore((state) => state.terminalFullscreen)
  const toggleTerminalFullscreen = useAppStore((state) => state.toggleTerminalFullscreen)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const switchRepoTabByOffset = useAppStore((state) => state.switchRepoTabByOffset)
  const paletteOpen = useAppStore((state) => state.paletteOpen)
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen)
  const bootstrap = useAppStore((state) => state.bootstrap)
  const scanRepos = useAppStore((state) => state.scanRepos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const terminalTabsCount = useAppStore((state) => state.terminalTabs.length)
  const refreshRepo = useAppStore((state) => state.refreshRepo)
  const envStatus = useAppStore((state) => state.envStatus)
  const envBannerDismissed = useAppStore((state) => state.envBannerDismissed)
  const setEnvSetupOpen = useAppStore((state) => state.setEnvSetupOpen)
  const dismissEnvBanner = useAppStore((state) => state.dismissEnvBanner)
  const runInTerminal = useAppStore((state) => state.runInTerminal)
  const didAutoScan = useRef(false)
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  )
  const [terminalMounted, setTerminalMounted] = useState(
    () => activePage === 'terminal' || terminalTabsCount > 0
  )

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
    scanRepos()
  }, [config, scanRepos])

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
    let pendingHistory = false

    const scheduleRefresh = (needsHistory: boolean) => {
      pendingHistory = pendingHistory || needsHistory
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (disposed) return
        const state = useAppStore.getState()
        if (state.selectedRepoPath !== selectedRepoPath) return
        if (state.loading.mutation || state.loading.repo) {
          scheduleRefresh(false)
          return
        }
        const history = pendingHistory && state.activePage === 'workspace'
        pendingHistory = false
        void state.refreshRepo({ history })
      }, 160)
    }

    const unsubscribe = subscribeRepoEvents(
      selectedRepoPath,
      (event) => {
        if (disposed || event.path !== selectedRepoPath) return
        const isGitOrHead =
          event.kind === 'git' || event.kind === 'head' || event.headChanged
        scheduleRefresh(isGitOrHead)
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
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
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
      if (event.key === 'F11') {
        event.preventDefault()
        void toggleFullscreen()
        return
      }
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault()
        toggleSidebar()
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'PageUp') {
        event.preventDefault()
        void switchRepoTabByOffset(-1)
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'PageDown') {
        event.preventDefault()
        void switchRepoTabByOffset(1)
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === '[') {
        event.preventDefault()
        void switchRepoTabByOffset(-1)
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === ']') {
        event.preventDefault()
        void switchRepoTabByOffset(1)
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPaletteOpen(true)
      }
      if (event.key === 'Escape' && paletteOpen) setPaletteOpen(false)
      if ((event.ctrlKey || event.metaKey) && event.code === 'Backquote') {
        event.preventDefault()
        setActivePage('terminal')
      }
      if ((event.ctrlKey || event.metaKey) && /^Digit[1-6]$/.test(event.code)) {
        event.preventDefault()
        const target = (
          ['repos', 'workspace', 'accounts', 'theme', 'settings', 'terminal'] as const
        )[Number(event.code.slice(-1)) - 1]
        setActivePage(target)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [
    paletteOpen,
    setActivePage,
    setPaletteOpen,
    switchRepoTabByOffset,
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
          <h1 className="text-base font-semibold text-[var(--text-strong)]">{t('bootErrorTitle')}</h1>
          <p className="mt-1.5 whitespace-pre-wrap text-xs leading-5 text-[var(--muted)]">{bootError}</p>
          <Button variant="primary" className="mt-4" onClick={() => bootstrap()}>
            <RefreshCw className="h-3.5 w-3.5" /> {t('retry')}
          </Button>
        </Card>
      </div>
    )
  }

  const Page = activePage === 'terminal' ? null : pages[activePage] ?? AccountsPage
  const immersiveTerminal =
    activePage === 'terminal' && terminalFullscreen && Boolean(selectedRepoPath)
  const selfScroll =
    activePage === 'settings' || activePage === 'workspace' || activePage === 'theme'
  const hasBackground = Boolean(
    config &&
      resolveBackgroundStyles(config.settings.theme, config.settings.appearance).active
  )
  const gitMissing = Boolean(envStatus && !envStatus.git.installed)
  const configuredAccounts = (config?.accounts ?? []).filter(
    (item) =>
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
      {hasBackground ? <BackgroundLayer /> : null}
      {immersiveTerminal ? null : <TitleBar />}
      <div className="relative z-10 flex min-h-0 flex-1">
        {immersiveTerminal ? null : <Sidebar />}
        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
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
                  <div className={activePage === 'terminal' ? 'h-full' : 'hidden'}>
                    <TerminalPage active={activePage === 'terminal'} />
                  </div>
                </Suspense>
              </PageErrorBoundary>
            ) : null}
          </div>
        </main>
      </div>
      <Toasts />
      <CommandPalette />
      <EnvSetupDialog />
    </div>
  )
}

function BackgroundLayer() {
  const config = useAppStore((state) => state.config)
  if (!config) return null
  const { active } = resolveBackgroundStyles(
    config.settings.theme,
    config.settings.appearance
  )
  if (!active) return null
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-[var(--bg)]"
    >
      <BackgroundMedia theme={config.settings.theme} appearance={config.settings.appearance} />
    </div>
  )
}

function BootScreen() {
  const { t } = useI18n()
  return (
    <div className="flex h-full items-center justify-center bg-[var(--bg)]">
      <div className="flex flex-col items-center">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-fg)]">
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.9">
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
