import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderGit2,
  GitBranch,
  HardDrive,
  Leaf,
  LayoutGrid,
  Moon,
  Palette,
  RefreshCw,
  Search,
  Settings2,
  SquareTerminal,
  Sun,
  Users,
  X
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { translate, useI18n } from '@/lib/i18n'
import type { Language, RepoInfo, Theme } from '@/types/api'
import { cn, initials } from '@/lib/utils'
import { Tooltip } from '@/components/ui'

const themeChoices: Array<{ id: Theme; labelKey: 'themeDark' | 'themeLight' | 'themeSepia'; icon: typeof Moon }> = [
  { id: 'dark', labelKey: 'themeDark', icon: Moon },
  { id: 'light', labelKey: 'themeLight', icon: Sun },
  { id: 'sepia', labelKey: 'themeSepia', icon: Leaf }
]

interface DriveGroup {
  key: string
  label: string
  pillLabel: string
  repos: RepoInfo[]
}

function getDriveKey(path: string, language: Language): { key: string; label: string; pillLabel: string } {
  const match = path.match(/^([A-Za-z]):[\\/]/)
  if (match) {
    const letter = match[1].toUpperCase()
    return {
      key: letter,
      label: translate(language, 'driveLabel', { letter }),
      pillLabel: translate(language, 'drivePillLabel', { letter })
    }
  }
  return {
    key: '_OTHER',
    label: translate(language, 'otherDirs'),
    pillLabel: translate(language, 'otherDirsShort')
  }
}

export function Sidebar() {
  const { language, t } = useI18n()
  const activePage = useAppStore((state) => state.activePage)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed)
  const config = useAppStore((state) => state.config)
  const version = useAppStore((state) => state.version)
  const switchBaseTheme = useAppStore((state) => state.switchBaseTheme)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const selectRepo = useAppStore((state) => state.selectRepo)
  const scanRepos = useAppStore((state) => state.scanRepos)
  const setDefaultAccount = useAppStore((state) => state.setDefaultAccount)
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen)
  const agentTasks = useAppStore((state) => state.agentTasks)
  const loading = useAppStore((state) => state.loading)
  const runningTasksCount = agentTasks.filter(
    (task) =>
      task.status === 'queued' || task.status === 'starting' ||
      task.status === 'running' ||
      task.status === 'waiting_permission'
  ).length

  const [driveFilter, setDriveFilter] = useState<string>('all')
  const [collapsedDrives, setCollapsedDrives] = useState<Record<string, boolean>>({})
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ left: number; bottom: number; width: number }>({
    left: 10,
    bottom: 60,
    width: 224
  })
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const theme = config?.settings.theme ?? 'dark'
  const themeIndex = Math.max(0, themeChoices.findIndex((item) => item.id === theme))
  const currentThemeChoice = themeChoices[themeIndex] ?? themeChoices[0]
  const nextThemeChoice = themeChoices[(themeIndex + 1) % themeChoices.length]
  const currentThemeLabel = t(currentThemeChoice.labelKey)
  const nextThemeLabel = t(nextThemeChoice.labelKey)
  const nextLanguage: Language = language === 'en' ? 'zh-CN' : 'en'
  const currentLangLabel = language === 'en' ? t('langEn') : t('langZh')
  const nextLangLabel = nextLanguage === 'en' ? t('langEn') : t('langZh')
  const ThemeIcon = currentThemeChoice.icon
  const defaultAccount = config?.accounts.find((account) => account.isDefault) ?? config?.accounts[0]
  const accountsActive = activePage === 'accounts'
  const themeActive = activePage === 'theme'
  const settingsActive = activePage === 'settings'
  const selectedRepo = repos.find((item) => item.path === selectedRepoPath)

  const allDriveGroups = useMemo<DriveGroup[]>(() => {
    const map = new Map<string, DriveGroup>()
    for (const repo of repos) {
      const { key, label, pillLabel } = getDriveKey(repo.path, language)
      let group = map.get(key)
      if (!group) {
        group = { key, label, pillLabel, repos: [] }
        map.set(key, group)
      }
      group.repos.push(repo)
    }
    return [...map.values()].sort((a, b) => {
      if (a.key === '_OTHER') return 1
      if (b.key === '_OTHER') return -1
      return a.key.localeCompare(b.key)
    })
  }, [language, repos])

  const activeDriveFilter =
    driveFilter !== 'all' && allDriveGroups.some((group) => group.key === driveFilter)
      ? driveFilter
      : 'all'

  const visibleDriveGroups = useMemo<DriveGroup[]>(() => {
    const q = query.trim().toLowerCase()
    return allDriveGroups
      .filter((group) => activeDriveFilter === 'all' || group.key === activeDriveFilter)
      .map((group) => ({
        ...group,
        repos: q
          ? group.repos.filter(
              (repo) =>
                repo.name.toLowerCase().includes(q) ||
                repo.branch.toLowerCase().includes(q) ||
                repo.path.toLowerCase().includes(q)
            )
          : group.repos
      }))
      .filter((group) => group.repos.length > 0)
  }, [activeDriveFilter, allDriveGroups, query])

  const handleSelectRepo = (path: string) => {
    void selectRepo(path)
    if (activePage !== 'workspace' && activePage !== 'terminal') {
      setActivePage('workspace')
    }
  }

  const toggleDrive = (key: string) => {
    setCollapsedDrives((previous) => ({ ...previous, [key]: !previous[key] }))
  }

  const toggleSearch = () => {
    setSearchOpen((previous) => {
      const next = !previous
      if (next) {
        window.setTimeout(() => searchInputRef.current?.focus(), 0)
      } else {
        setQuery('')
      }
      return next
    })
  }

  const updateMenuPosition = () => {
    const trigger = accountTriggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    if (sidebarCollapsed) {
      setMenuPos({
        left: rect.right + 8,
        bottom: Math.max(10, window.innerHeight - rect.bottom),
        width: 232
      })
    } else {
      setMenuPos({
        left: rect.left,
        bottom: window.innerHeight - rect.top + 6,
        width: Math.max(rect.width, 224)
      })
    }
  }

  const toggleMenu = () => {
    if (!menuOpen) {
      updateMenuPosition()
      setMenuOpen(true)
    } else {
      setMenuOpen(false)
    }
  }

  useEffect(() => {
    setMenuOpen(false)
  }, [sidebarCollapsed])

  useEffect(() => {
    if (!menuOpen) return
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || accountTriggerRef.current?.contains(target)) {
        return
      }
      setMenuOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const handleResize = () => updateMenuPosition()
    window.addEventListener('mousedown', handleMouseDown)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('mousedown', handleMouseDown)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleResize)
    }
  }, [menuOpen, sidebarCollapsed])

  const accounts = config?.accounts ?? []
  const menuHighlighted = menuOpen || accountsActive || settingsActive

  return (
    <aside
      className={cn(
        'glass-surface relative z-30 flex shrink-0 flex-col overflow-hidden border-r border-[var(--border)] bg-[var(--bg-elevated)] transition-[width] duration-150',
        sidebarCollapsed ? 'w-[56px]' : 'w-[232px]'
      )}
    >
      {sidebarCollapsed ? (
        <>
          <nav className="space-y-0.5 px-1.5 pt-2.5">
            <Tooltip
              content={selectedRepo ? t('navWorkspaceWithRepo', { name: selectedRepo.name }) : t('navWorkspace')}
              side="right"
            >
              <button
                type="button"
                aria-label={t('navWorkspace')}
                aria-current={activePage === 'workspace' ? 'page' : undefined}
                onClick={() => setActivePage('workspace')}
                className={cn(
                  'focus-ring relative flex h-9 w-full items-center justify-center rounded-md transition-colors',
                  activePage === 'workspace'
                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                )}
              >
                {activePage === 'workspace' ? (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}
                <GitBranch
                  className={cn(
                    'h-4 w-4 shrink-0',
                    activePage === 'workspace' ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                  )}
                />
              </button>
            </Tooltip>

            <Tooltip
              content={repos.length > 0 ? t('navReposWithCount', { count: repos.length }) : t('navRepos')}
              side="right"
            >
              <button
                type="button"
                aria-label={t('navRepos')}
                aria-current={activePage === 'repos' ? 'page' : undefined}
                onClick={() => setActivePage('repos')}
                className={cn(
                  'focus-ring relative flex h-9 w-full items-center justify-center rounded-md transition-colors',
                  activePage === 'repos'
                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                )}
              >
                {activePage === 'repos' ? (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}
                <LayoutGrid
                  className={cn(
                    'h-4 w-4 shrink-0',
                    activePage === 'repos' ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                  )}
                />
              </button>
            </Tooltip>

            <Tooltip content={t('terminalPageTitle')} side="right">
              <button
                type="button"
                aria-label={t('terminalPageTitle')}
                aria-current={activePage === 'terminal' ? 'page' : undefined}
                onClick={() => setActivePage('terminal')}
                className={cn(
                  'focus-ring relative flex h-9 w-full items-center justify-center rounded-md transition-colors',
                  activePage === 'terminal'
                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                )}
              >
                {activePage === 'terminal' ? (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}
                <SquareTerminal
                  className={cn(
                    'h-4 w-4 shrink-0',
                    activePage === 'terminal' ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                  )}
                />
              </button>
            </Tooltip>

            <Tooltip content={t('agentHubTitle')} side="right">
              <button
                type="button"
                aria-label={t('agentHubTitle')}
                aria-current={activePage === 'agent' ? 'page' : undefined}
                onClick={() => setActivePage('agent')}
                className={cn(
                  'focus-ring relative flex h-9 w-full items-center justify-center rounded-md transition-colors',
                  activePage === 'agent'
                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                )}
              >
                {activePage === 'agent' ? (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}
                <Bot
                  className={cn(
                    'h-4 w-4 shrink-0',
                    activePage === 'agent' ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                  )}
                />
                {runningTasksCount > 0 ? (
                  <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[var(--accent)]" />
                ) : null}
              </button>
            </Tooltip>

            <Tooltip
              content={t('appearanceAndPreview')}
              side="right"
            >
              <button
                type="button"
                aria-label={t('appearanceTitle')}
                aria-current={activePage === 'theme' ? 'page' : undefined}
                onClick={() => setActivePage('theme')}
                className={cn(
                  'focus-ring relative flex h-9 w-full items-center justify-center rounded-md transition-colors',
                  themeActive
                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                )}
              >
                {themeActive ? (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}
                <Palette
                  className={cn(
                    'h-4 w-4 shrink-0',
                    themeActive ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                  )}
                />
              </button>
            </Tooltip>
          </nav>

          <div className="mt-auto flex flex-col items-center gap-1.5 border-t border-[var(--border)] px-1.5 py-2.5">
            <Tooltip
              content={
                defaultAccount
                  ? t('accountsAndSettingsWithName', { name: defaultAccount.name })
                  : t('accountsAndSettings')
              }
              side="right"
            >
              <button
                ref={accountTriggerRef}
                type="button"
                aria-label={t('accountsAndSettingsMenuAria')}
                aria-expanded={menuOpen}
                onClick={toggleMenu}
                className={cn(
                  'focus-ring relative flex h-9 w-full items-center justify-center rounded-md border transition-colors',
                  menuHighlighted
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'border-[var(--border)] bg-[var(--panel)] text-[var(--text)] hover:border-[var(--border-strong)]'
                )}
              >
                {accountsActive || settingsActive ? (
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}
                {defaultAccount ? (
                  <span className="text-[11px] font-semibold text-[var(--accent)]">
                    {initials(defaultAccount.githubUser || defaultAccount.name)}
                  </span>
                ) : (
                  <Users className="h-4 w-4 text-[var(--faint)]" />
                )}
              </button>
            </Tooltip>

            <Tooltip
              content={t('themeTooltip', { current: currentThemeLabel, next: nextThemeLabel })}
              side="right"
            >
              <button
                type="button"
                aria-label={t('switchThemeAria', { current: currentThemeLabel })}
                onClick={() => void switchBaseTheme(nextThemeChoice.id)}
                className="focus-ring flex h-8 w-full items-center justify-center rounded-md border border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text)]"
              >
                <ThemeIcon className="h-3.5 w-3.5" />
              </button>
            </Tooltip>

            <Tooltip
              content={t('switchLanguageTooltip', { current: currentLangLabel, next: nextLangLabel })}
              side="right"
            >
              <button
                type="button"
                aria-label={t('switchLanguageAria', { current: currentLangLabel })}
                onClick={() => updateSettings({ language: nextLanguage })}
                className="focus-ring flex h-7 w-full items-center justify-center rounded-md border border-[var(--border)] bg-[var(--panel)] text-[10px] font-semibold text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-strong)]"
              >
                {t('langSwitchCompact')}
              </button>
            </Tooltip>
          </div>
        </>
      ) : (
        <>
          <div className="shrink-0 space-y-1.5 px-2.5 pt-2.5 pb-2">
            <div className="flex items-center justify-between gap-1">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
                <span className="truncate text-xs font-semibold text-[var(--text-strong)]">
                  {t('sidebarReposTitle')}
                </span>
                {repos.length > 0 ? (
                  <span className="shrink-0 text-[11px] tabular-nums text-[var(--faint)]">{repos.length}</span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Tooltip content={t('filterRepos')}>
                  <button
                    type="button"
                    aria-label={t('filterRepos')}
                    onClick={toggleSearch}
                    className={cn(
                      'focus-ring flex h-6 w-6 items-center justify-center rounded transition-colors',
                      searchOpen || query
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--faint)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                    )}
                  >
                    <Search className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
                <Tooltip content={t('rescan')}>
                  <button
                    type="button"
                    aria-label={t('rescan')}
                    disabled={loading.scan}
                    onClick={() => void scanRepos()}
                    className="focus-ring flex h-6 w-6 items-center justify-center rounded text-[var(--faint)] transition-colors hover:bg-[var(--panel-soft)] hover:text-[var(--text)] disabled:opacity-50"
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5', loading.scan && 'animate-spin')} />
                  </button>
                </Tooltip>
                <Tooltip content={t('reposOverview')}>
                  <button
                    type="button"
                    aria-label={t('navRepos')}
                    aria-current={activePage === 'repos' ? 'page' : undefined}
                onClick={() => setActivePage('repos')}
                    className={cn(
                      'focus-ring flex h-6 w-6 items-center justify-center rounded transition-colors',
                      activePage === 'repos'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--faint)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                    )}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
                <Tooltip content={t('terminalPageTitle')}>
                  <button
                    type="button"
                    aria-label={t('terminalPageTitle')}
                    aria-current={activePage === 'terminal' ? 'page' : undefined}
                onClick={() => setActivePage('terminal')}
                    className={cn(
                      'focus-ring flex h-6 w-6 items-center justify-center rounded transition-colors',
                      activePage === 'terminal'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--faint)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                    )}
                  >
                    <SquareTerminal className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              </div>
            </div>

            {searchOpen ? (
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--faint)]" />
                <input
                  ref={searchInputRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setQuery('')
                      setSearchOpen(false)
                    }
                  }}
                  placeholder={t('searchRepoOrBranchPlaceholder')}
                  className="focus-ring h-7 w-full rounded-md border border-[var(--border)] bg-[var(--input-bg)] pl-6 pr-6 text-[11.5px] text-[var(--text)] placeholder:text-[var(--faint)]"
                />
                {query ? (
                  <button
                    type="button"
                    aria-label={t('clearSearchAria')}
                    onClick={() => setQuery('')}
                    className="absolute right-1.5 text-[var(--faint)] hover:text-[var(--text)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            ) : null}

            {allDriveGroups.length > 1 ? (
              <div className="no-scrollbar flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-md bg-[var(--panel-soft)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setDriveFilter('all')}
                  className={cn(
                    'focus-ring min-w-0 flex-1 whitespace-nowrap rounded px-1.5 py-0.5 font-medium transition-colors',
                    activeDriveFilter === 'all'
                      ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                      : 'text-[var(--muted)] hover:text-[var(--text)]'
                  )}
                >
                  {t('all')}
                </button>
                {allDriveGroups.map((group) => (
                  <button
                    key={group.key}
                    type="button"
                    title={group.label}
                    onClick={() => setDriveFilter(group.key)}
                    className={cn(
                      'focus-ring min-w-0 flex-1 whitespace-nowrap rounded px-1.5 py-0.5 font-medium transition-colors',
                      activeDriveFilter === group.key
                        ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                        : 'text-[var(--muted)] hover:text-[var(--text)]'
                    )}
                  >
                    {group.pillLabel}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {repos.length === 0 ? (
              <div className="px-2 py-6 text-center">
                <div className="text-xs text-[var(--muted)]">
                  {loading.scan ? t('scanningRepos') : t('noScannedRepos')}
                </div>
                <button
                  type="button"
                  onClick={() => setActivePage('settings')}
                  className="mt-1.5 text-[11px] text-[var(--accent)] hover:underline"
                >
                  {t('goConfigScanRoots')}
                </button>
              </div>
            ) : visibleDriveGroups.length === 0 ? (
              <div className="px-2 py-6 text-center text-xs text-[var(--faint)]">
                {t('noMatchingRepos')}
              </div>
            ) : (
              <div className="space-y-2">
                {visibleDriveGroups.map((group) => {
                  const collapsed = Boolean(collapsedDrives[group.key]) && !query.trim()
                  return (
                    <div key={group.key}>
                      <button
                        type="button"
                        onClick={() => toggleDrive(group.key)}
                        className="focus-ring flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] font-medium text-[var(--muted)] transition-colors hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
                      >
                        {collapsed ? (
                          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--faint)]" />
                        ) : (
                          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--faint)]" />
                        )}
                        <HardDrive className="h-3 w-3 shrink-0 text-[var(--faint)]" />
                        <span className="min-w-0 flex-1 truncate">{group.label}</span>
                        <span className="text-[10px] tabular-nums text-[var(--faint)]">
                          {group.repos.length}
                        </span>
                      </button>

                      {!collapsed ? (
                        <div className="mt-0.5 space-y-0.5">
                          {group.repos.map((repo) => {
                            const isSelected = repo.path === selectedRepoPath
                            const isWorkspaceActive = isSelected && activePage === 'workspace'
                            const branchName = repo.detached ? t('detachedHead') : repo.branch || t('noBranch')
                            return (
                              <button
                                key={repo.path}
                                type="button"
                                onClick={() => handleSelectRepo(repo.path)}
                                title={t('sidebarRepoTitle', { name: repo.name, branch: branchName, path: repo.path })}
                                className={cn(
                                  'focus-ring relative flex h-8 w-full items-center gap-2 rounded-md px-2 text-left transition-colors',
                                  isWorkspaceActive
                                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                                    : isSelected
                                      ? 'bg-[var(--panel-soft)] text-[var(--text-strong)]'
                                      : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                                )}
                              >
                                {isWorkspaceActive ? (
                                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                                ) : null}
                                <FolderGit2
                                  className={cn(
                                    'h-3.5 w-3.5 shrink-0',
                                    isWorkspaceActive
                                      ? 'text-[var(--accent)]'
                                      : 'text-[var(--faint)]'
                                  )}
                                />
                                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">
                                  {repo.name}
                                </span>
                                {repo.hasConflicts ? (
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--danger)]"
                                    aria-label={t('conflictDotAria')}
                                  />
                                ) : repo.dirty || repo.identityMismatch ? (
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]"
                                    aria-label={t('dirtyDotAria')}
                                  />
                                ) : null}
                              </button>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div className="shrink-0 space-y-2 border-t border-[var(--border)] p-2.5">
            <button
              type="button"
              aria-current={activePage === 'agent' ? 'page' : undefined}
                onClick={() => setActivePage('agent')}
              className={cn(
                'focus-ring flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-left text-xs transition-colors',
                activePage === 'agent'
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
              )}
              title={t('agentHubTitle')}
            >
              <Bot className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('agentHubTitle')}</span>
              {runningTasksCount > 0 ? (
                <span className="rounded bg-[var(--accent-soft)] px-1 text-[10px] tabular-nums text-[var(--accent)]">
                  {runningTasksCount}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              aria-current={activePage === 'terminal' ? 'page' : undefined}
                onClick={() => setActivePage('terminal')}
              className={cn(
                'focus-ring flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-left text-xs transition-colors',
                activePage === 'terminal'
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
              )}
              title={t('terminalPageTitle')}
            >
              <SquareTerminal className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('terminalPageTitle')}</span>
              {selectedRepoPath ? (
                <span className="max-w-[90px] truncate text-[10px] text-[var(--faint)]">
                  {repos.find((item) => item.path === selectedRepoPath)?.name ?? ''}
                </span>
              ) : null}
            </button>
            <button
              ref={accountTriggerRef}
              type="button"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              onClick={toggleMenu}
              className={cn(
                'focus-ring relative flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left transition-colors',
                menuHighlighted
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                  : 'border-[var(--border)] bg-[var(--panel)] hover:border-[var(--border-strong)]'
              )}
            >
              {accountsActive || settingsActive ? (
                <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
              ) : null}
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-[var(--accent-soft)] text-[11px] font-semibold text-[var(--accent)]">
                {defaultAccount ? (
                  initials(defaultAccount.githubUser || defaultAccount.name)
                ) : (
                  <Users className="h-3.5 w-3.5" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-[var(--text-strong)]">
                  {defaultAccount ? defaultAccount.name : t('accountsAndSettings')}
                </div>
                <div className="truncate text-[11px] text-[var(--faint)]">
                  {defaultAccount
                    ? `${defaultAccount.authType === 'ssh' ? 'SSH' : 'HTTPS'}${t('menuAndSettingsSuffix')}`
                    : t('clickOpenCommonOptions')}
                </div>
              </div>
              <ChevronUp
                className={cn(
                  'h-3.5 w-3.5 shrink-0 text-[var(--faint)] transition-transform duration-150',
                  menuOpen && 'rotate-180 text-[var(--text)]'
                )}
              />
            </button>

            <div className="flex items-center justify-between gap-1.5 px-0.5">
              <div className="flex items-center gap-1">
                <div className="flex items-center rounded-md border border-[var(--border)] bg-[var(--panel)] p-0.5">
                  {themeChoices.map((item) => {
                    const Icon = item.icon
                    const active = theme === item.id
                    const label = t(item.labelKey)
                    return (
                      <Tooltip key={item.id} content={label}>
                        <button
                          type="button"
                          onClick={() => void switchBaseTheme(item.id)}
                          className={cn(
                            'focus-ring flex h-6 w-7 items-center justify-center rounded transition-colors',
                            active
                              ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                              : 'text-[var(--faint)] hover:text-[var(--text)]'
                          )}
                          aria-label={label}
                        >
                          <Icon className="h-3.5 w-3.5" />
                        </button>
                      </Tooltip>
                    )
                  })}
                </div>

                <Tooltip content={t('switchLanguageTooltip', { current: currentLangLabel, next: nextLangLabel })}>
                  <button
                    type="button"
                    aria-label={t('switchLanguageAria', { current: currentLangLabel })}
                    onClick={() => updateSettings({ language: nextLanguage })}
                    className="focus-ring flex h-7 shrink-0 items-center whitespace-nowrap rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-[10.5px] font-medium text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-strong)]"
                  >
                    {t('langSwitchShort')}
                  </button>
                </Tooltip>
              </div>

              <Tooltip content={t('openAppearanceAndPreview')}>
                <button
                  type="button"
                  aria-current={activePage === 'theme' ? 'page' : undefined}
                onClick={() => setActivePage('theme')}
                  className={cn(
                    'focus-ring flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition-colors',
                    themeActive
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                  )}
                >
                  <Palette className="h-3 w-3" />
                  <span>{t('appearanceShort')}</span>
                </button>
              </Tooltip>
            </div>
          </div>
        </>
      )}

      {menuOpen
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              style={{
                left: menuPos.left,
                bottom: menuPos.bottom,
                width: menuPos.width,
                boxShadow: 'var(--shadow-lg)'
              }}
              className="fixed z-[110] rounded-lg border border-[var(--border-strong)] bg-[var(--panel-solid)] p-1.5"
            >
              {accounts.length > 0 ? (
                <div className="mb-1 border-b border-[var(--border)] pb-1">
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                    {t('defaultAccountSection')}
                  </div>
                  <div className="max-h-36 space-y-0.5 overflow-y-auto">
                    {accounts.map((account) => {
                      const isCurrent = defaultAccount?.id === account.id
                      return (
                        <button
                          key={account.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            if (!isCurrent) void setDefaultAccount(account.id)
                            setMenuOpen(false)
                          }}
                          className={cn(
                            'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                            isCurrent
                              ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                              : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                          )}
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[var(--panel-soft)] text-[10px] font-semibold text-[var(--accent)]">
                            {initials(account.githubUser || account.name)}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{account.name}</span>
                          {isCurrent ? <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" /> : null}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : null}

              <div className="space-y-0.5">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActivePage('accounts')
                    setMenuOpen(false)
                  }}
                  className={cn(
                    'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                    accountsActive
                      ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-strong)]'
                      : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                  )}
                >
                  <Users className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('accountManagement')}</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActivePage('repos')
                    setMenuOpen(false)
                  }}
                  className={cn(
                    'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                    activePage === 'repos'
                      ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-strong)]'
                      : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                  )}
                >
                  <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('reposBatchManagement')}</span>
                  {repos.length > 0 ? (
                    <span className="text-[11px] tabular-nums text-[var(--faint)]">{repos.length}</span>
                  ) : null}
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    void scanRepos()
                    setMenuOpen(false)
                  }}
                  className="focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text)] transition-colors hover:bg-[var(--panel-soft)]"
                >
                  <RefreshCw className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('scanRepos')}</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPaletteOpen(true)
                    setMenuOpen(false)
                  }}
                  className="focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text)] transition-colors hover:bg-[var(--panel-soft)]"
                >
                  <Search className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('quickJump')}</span>
                  <span className="text-[10px] text-[var(--faint)]">Ctrl+K</span>
                </button>

                <div className="my-1 border-t border-[var(--border)]" />

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActivePage('agent')
                    setMenuOpen(false)
                  }}
                  className={cn(
                    'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                    activePage === 'agent'
                      ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-strong)]'
                      : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                  )}
                >
                  <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('agentHubTitle')}</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActivePage('theme')
                    setMenuOpen(false)
                  }}
                  className={cn(
                    'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                    themeActive
                      ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-strong)]'
                      : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                  )}
                >
                  <Palette className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('appearanceAndPreview')}</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActivePage('settings')
                    setMenuOpen(false)
                  }}
                  className={cn(
                    'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                    settingsActive
                      ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-strong)]'
                      : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                  )}
                >
                  <Settings2 className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">{t('settings')}</span>
                </button>
              </div>

              <div className="mt-1 border-t border-[var(--border)] px-2 pb-0.5 pt-1.5 text-right text-[10px] tabular-nums text-[var(--faint)]">
                v{version}
              </div>
            </div>,
            document.body
          )
        : null}
    </aside>
  )
}
