import { useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, Plus, SquareTerminal, Terminal as TerminalIcon, X } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { TerminalPane } from '@/components/TerminalPane'
import { Badge, Button, EmptyState, Select, Spinner, Tooltip } from '@/components/ui'
import { resolveOpaqueTerminalChrome } from '@/lib/appearance'
import {
  colorWithAlpha,
  normalizeTerminalAppearance,
  resolveTerminalTheme
} from '@/lib/terminalAppearance'
import { cn, shortPath } from '@/lib/utils'

const SHELL_OPTIONS: Array<{ value: string; label: string; labelKey?: 'terminalAutoShell' }> = [
  { value: 'auto', label: 'Auto', labelKey: 'terminalAutoShell' },
  { value: 'pwsh', label: 'PowerShell 7' },
  { value: 'powershell', label: 'Windows PowerShell' },
  { value: 'cmd', label: 'cmd.exe' }
]

export function TerminalPage({ active }: { active: boolean }) {
  const { language, t } = useI18n()
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const config = useAppStore((state) => state.config)
  const terminalTabs = useAppStore((state) => state.terminalTabs)
  const terminalActiveByRepo = useAppStore((state) => state.terminalActiveByRepo)
  const createTerminal = useAppStore((state) => state.createTerminal)
  const closeTerminal = useAppStore((state) => state.closeTerminal)
  const closeRepoTerminals = useAppStore((state) => state.closeRepoTerminals)
  const setActiveTerminal = useAppStore((state) => state.setActiveTerminal)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const loading = useAppStore((state) => state.loading)

  const [shell, setShell] = useState('auto')
  const autoCreatedRepos = useRef<Set<string>>(new Set())
  const cleanupDone = useRef(false)
  const terminalChrome = useMemo(
    () =>
      resolveOpaqueTerminalChrome(
        config?.settings.theme ?? 'dark',
        config?.settings.appearance
      ),
    [config?.settings.appearance, config?.settings.theme]
  )
  const terminalAppearance = useMemo(
    () => normalizeTerminalAppearance(config?.settings.terminalAppearance),
    [config?.settings.terminalAppearance]
  )
  const terminalTheme = useMemo(
    () =>
      resolveTerminalTheme(
        terminalAppearance,
        config?.settings.theme ?? 'dark'
      ),
    [config?.settings.theme, terminalAppearance]
  )
  const terminalSurface = useMemo(
    () =>
      colorWithAlpha(
        terminalTheme.background || '#0f1013',
        terminalAppearance.opacity / 100
      ),
    [terminalAppearance.opacity, terminalTheme.background]
  )

  const repo = repos.find((item) => item.path === selectedRepoPath)
  const repoTabs = useMemo(
    () => terminalTabs.filter((tab) => tab.repoPath === selectedRepoPath),
    [selectedRepoPath, terminalTabs]
  )
  const limit = Math.max(1, Math.min(8, config?.settings.terminalLimit ?? 4))
  const activeTab =
    repoTabs.find((tab) => tab.id === terminalActiveByRepo[selectedRepoPath]) ??
    repoTabs[repoTabs.length - 1]

  useEffect(() => {
    if (cleanupDone.current) return
    cleanupDone.current = true
    void window.api.terminal
      .list()
      .then((terminals) =>
        Promise.allSettled(terminals.map((terminal) => window.api.terminal.close(terminal.id)))
      )
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!active || !repo) return
    if (repoTabs.length > 0) return
    if (autoCreatedRepos.current.has(repo.path)) return
    autoCreatedRepos.current.add(repo.path)
    void createTerminal(repo.path, 100, 30, shell)
  }, [active, createTerminal, repo, repoTabs.length, shell])

  const newTerminal = () => {
    if (!repo) return
    void createTerminal(repo.path, 100, 30, shell)
  }

  if (!repo) {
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
            <Button variant="primary" onClick={() => setActivePage('repos')}>
              {t('navRepos')}
            </Button>
          }
        />
      </div>
    )
  }

  return (
    <div
      className="flex h-full min-w-0 flex-col overflow-hidden"
      style={terminalChrome}
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg-elevated)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
            <SquareTerminal className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="text-sm font-semibold text-[var(--text-strong)]">
                {t('terminalPageTitle')}
              </h1>
              <Badge variant="outline">{repo.name}</Badge>
              <span className="code-font truncate text-[10px] text-[var(--faint)]" title={repo.path}>
                {shortPath(repo.path)}
              </span>
            </div>
            <p className="mt-0.5 truncate text-[11px] text-[var(--faint)]">
              {t('terminalPageDesc')}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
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
          <Tooltip content={t('terminalExternal')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalExternal')}
              onClick={() => void window.api.openTerminal(repo.path)}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalCloseAll')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('terminalCloseAll')}
              disabled={repoTabs.length === 0}
              onClick={() => void closeRepoTerminals(repo.path)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Button
            size="sm"
            variant="primary"
            loading={Boolean(loading.terminal)}
            disabled={repoTabs.length >= limit}
            onClick={newTerminal}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('terminalNew')}
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border)] bg-[var(--bg-elevated)] px-2 py-1.5">
        {repoTabs.map((tab) => {
          const selected = tab.id === activeTab?.id
          return (
            <div
              key={tab.id}
              className={cn(
                'flex shrink-0 items-center rounded-md border transition-colors',
                selected
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                  : 'border-transparent hover:bg-[var(--panel-soft)]'
              )}
            >
              <button
                type="button"
                onClick={() => setActiveTerminal(repo.path, tab.id)}
                className="focus-ring flex h-7 min-w-0 items-center gap-1.5 rounded-l-md px-2 text-[11px]"
                title={`${tab.title} · ${tab.shell} · ${tab.cwd}`}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    tab.running ? 'bg-[var(--success)]' : 'bg-[var(--faint)]'
                  )}
                />
                <span className={cn('truncate', selected ? 'text-[var(--text-strong)]' : 'text-[var(--muted)]')}>
                  {tab.title}
                </span>
                {!tab.running ? (
                  <span className="text-[9px] text-[var(--faint)]">{t('terminalExited')}</span>
                ) : null}
              </button>
              <button
                type="button"
                aria-label={t('terminalClose')}
                title={t('terminalClose')}
                onClick={() => void closeTerminal(tab.id)}
                className="focus-ring mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--faint)] transition-colors hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )
        })}
        <Tooltip content={t('terminalNew')}>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('terminalNew')}
            disabled={repoTabs.length >= limit || Boolean(loading.terminal)}
            onClick={newTerminal}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        {loading.terminal ? <Spinner className="ml-1" /> : null}
      </div>

      <div
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{ backgroundColor: terminalSurface }}
      >
        {terminalTabs.map((tab) => (
          <TerminalPane
            key={tab.id}
            tab={tab}
            active={active}
            visible={tab.repoPath === repo.path && tab.id === activeTab?.id}
          />
        ))}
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
                  onClick={newTerminal}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('terminalNew')}
                </Button>
              }
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}
