import { useEffect, useMemo, useState } from 'react'
import {
  FolderGit2,
  GitBranch,
  Languages,
  Leaf,
  Maximize2,
  Minimize2,
  Moon,
  Palette,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Search,
  Settings2,
  SquareTerminal,
  Sun,
  Users
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { toggleFullscreen, useFullscreenState } from '@/lib/fullscreen'
import { useShortcuts } from '@/lib/shortcuts'
import { Dialog, Input, Kbd } from '@/components/ui'
import { cn, isImeComposing } from '@/lib/utils'
import type { PageId } from '@/types/api'

interface Command {
  id: string
  label: string
  meta?: string
  shortcut?: string
  icon: typeof Users
  run: () => void
}

export function CommandPalette() {
  const { language, t } = useI18n()
  const fullscreen = useFullscreenState()
  const { bindings } = useShortcuts()
  const open = useAppStore((state) => state.paletteOpen)
  const setOpen = useAppStore((state) => state.setPaletteOpen)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const inspectorOpen = useAppStore((state) => state.inspectorOpen)
  const toggleInspector = useAppStore((state) => state.toggleInspector)
  const scanRepos = useAppStore((state) => state.scanRepos)
  const refreshRepo = useAppStore((state) => state.refreshRepo)
  const fetchRepo = useAppStore((state) => state.fetchRepo)
  const switchBaseTheme = useAppStore((state) => state.switchBaseTheme)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const config = useAppStore((state) => state.config)
  const repos = useAppStore((state) => state.repos)
  const selectRepo = useAppStore((state) => state.selectRepo)
  const activePage = useAppStore((state) => state.activePage)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIndex(0)
    }
  }, [open])

  const commands = useMemo<Command[]>(() => {
    const navigate = (page: PageId) => () => {
      setActivePage(page)
      setOpen(false)
    }
    const theme = config?.settings.theme ?? 'dark'
    const nextTheme = theme === 'dark' ? 'light' : theme === 'light' ? 'sepia' : 'dark'
    const nextThemeLabel =
      nextTheme === 'dark'
        ? t('themeDark')
        : nextTheme === 'light'
          ? t('themeLight')
          : t('themeSepia')
    const nextLanguage = language === 'en' ? 'zh-CN' : 'en'
    const nextLanguageLabel = nextLanguage === 'en' ? t('langEn') : t('langZh')

    const base: Command[] = [
      {
        id: 'repos',
        label: t('palettePageRepos'),
        shortcut: bindings.navRepos || undefined,
        icon: FolderGit2,
        run: navigate('repos')
      },
      {
        id: 'workspace',
        label: t('palettePageWorkspace'),
        shortcut: bindings.navWorkspace || undefined,
        icon: GitBranch,
        run: navigate('workspace')
      },
      {
        id: 'accounts',
        label: t('palettePageAccounts'),
        shortcut: bindings.navAccounts || undefined,
        icon: Users,
        run: navigate('accounts')
      },
      {
        id: 'theme-page',
        label: t('appearanceAndPreview'),
        shortcut: bindings.navTheme || undefined,
        icon: Palette,
        run: navigate('theme')
      },
      {
        id: 'terminal',
        label: t('terminalPageTitle'),
        shortcut: bindings.openTerminal || bindings.navTerminal || undefined,
        icon: SquareTerminal,
        run: navigate('terminal')
      },
      {
        id: 'settings',
        label: t('palettePageSettings'),
        shortcut: bindings.navSettings || undefined,
        icon: Settings2,
        run: navigate('settings')
      },
      {
        id: 'toggle-sidebar',
        label: sidebarCollapsed ? t('paletteExpandSidebar') : t('paletteCollapseSidebar'),
        shortcut: bindings.toggleSidebar || undefined,
        icon: PanelLeft,
        run: () => {
          toggleSidebar()
          setOpen(false)
        }
      },
      {
        id: 'toggle-inspector',
        label: inspectorOpen ? t('paletteCloseInspector') : t('paletteOpenInspector'),
        shortcut: bindings.toggleInspector || undefined,
        icon: PanelRight,
        run: () => {
          setActivePage('workspace')
          toggleInspector()
          setOpen(false)
        }
      },
      {
        id: 'fullscreen',
        label: fullscreen ? t('exitFullscreen') : t('fullscreen'),
        shortcut: 'F11',
        icon: fullscreen ? Minimize2 : Maximize2,
        run: () => {
          void toggleFullscreen()
          setOpen(false)
        }
      },
      {
        id: 'scan',
        label: t('scanRepos'),
        icon: RefreshCw,
        run: () => {
          scanRepos()
          setOpen(false)
        }
      },
      {
        id: 'refresh',
        label: t('paletteRefreshData'),
        icon: RefreshCw,
        run: () => {
          refreshRepo({ history: activePage === 'workspace' })
          setOpen(false)
        }
      },
      {
        id: 'fetch',
        label: t('paletteFetchRemote'),
        icon: GitBranch,
        run: () => {
          fetchRepo()
          setOpen(false)
        }
      },
      {
        id: 'theme',
        label: t('paletteSwitchTheme', { theme: nextThemeLabel }),
        icon: nextTheme === 'dark' ? Moon : nextTheme === 'light' ? Sun : Leaf,
        run: () => {
          void switchBaseTheme(nextTheme)
          setOpen(false)
        }
      },
      {
        id: 'language',
        label: t('paletteSwitchLanguage', { language: nextLanguageLabel }),
        icon: Languages,
        run: () => {
          updateSettings({ language: nextLanguage })
          setOpen(false)
        }
      }
    ]

    const repoCommands: Command[] = repos.slice(0, 30).map((repo) => ({
      id: `repo:${repo.path}`,
      label: repo.name,
      meta: repo.path,
      icon: FolderGit2,
      run: () => {
        selectRepo(repo.path)
        setActivePage('workspace')
        setOpen(false)
      }
    }))
    return [...base, ...repoCommands]
  }, [
    activePage,
    bindings,
    config?.settings.theme,
    fetchRepo,
    fullscreen,
    inspectorOpen,
    language,
    refreshRepo,
    scanRepos,
    selectRepo,
    setActivePage,
    sidebarCollapsed,
    setOpen,
    switchBaseTheme,
    t,
    toggleInspector,
    toggleSidebar,
    updateSettings,
    repos
  ])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return commands
    return commands.filter(
      (command) =>
        command.label.toLowerCase().includes(q) ||
        (command.meta ?? '').toLowerCase().includes(q) ||
        (command.shortcut ?? '').toLowerCase().includes(q)
    )
  }, [commands, query])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  return (
    <Dialog open={open} onOpenChange={setOpen} title={t('paletteTitle')} width="max-w-lg">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--faint)]" />
        <Input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setActiveIndex((index) => Math.min(index + 1, Math.max(0, filtered.length - 1)))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setActiveIndex((index) => Math.max(0, index - 1))
            } else if (event.key === 'Enter' && filtered[activeIndex] && !isImeComposing(event)) {
              event.preventDefault()
              filtered[activeIndex].run()
            }
          }}
          placeholder={t('paletteSearchPlaceholder')}
          className="h-10 pl-9 pr-12"
        />
        <Kbd className="absolute right-3 top-1/2 -translate-y-1/2">Esc</Kbd>
      </div>

      <div className="max-h-[340px] space-y-0.5 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="py-10 text-center text-xs text-[var(--muted)]">
            {t('paletteNoMatches')}
          </div>
        ) : (
          filtered.map((command, index) => {
            const Icon = command.icon
            const active = index === activeIndex
            return (
              <button
                key={command.id}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => command.run()}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors',
                  active
                    ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                    : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                )}
              >
                <Icon
                  className={cn(
                    'h-4 w-4 shrink-0',
                    active ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                  )}
                />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                  {command.label}
                </span>
                {command.shortcut ? (
                  <Kbd className="shrink-0">{command.shortcut}</Kbd>
                ) : command.meta ? (
                  <span className="code-font max-w-[210px] truncate text-[11px] text-[var(--faint)]">
                    {command.meta}
                  </span>
                ) : null}
              </button>
            )
          })
        )}
      </div>
    </Dialog>
  )
}
