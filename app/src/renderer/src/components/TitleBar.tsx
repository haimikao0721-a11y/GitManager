import {
  LogOut,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Button, Kbd, Tooltip } from '@/components/ui'
import { toggleFullscreen, useFullscreenState } from '@/lib/fullscreen'

export function TitleBar() {
  const { language, t } = useI18n()
  const fullscreen = useFullscreenState()
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const setPaletteOpen = useAppStore((state) => state.setPaletteOpen)
  const scanRepos = useAppStore((state) => state.scanRepos)
  const loading = useAppStore((state) => state.loading)

  return (
    <header className="titlebar-drag glass-surface relative z-40 flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-elevated)] px-3.5">
      <Tooltip content={sidebarCollapsed ? t('expandSidebar') : t('collapseSidebar')} side="bottom">
        <Button
          variant="ghost"
          size="icon"
          aria-label={sidebarCollapsed ? t('expandSidebarAria') : t('collapseSidebarAria')}
          className="titlebar-no-drag h-7 w-7 shrink-0 text-[var(--muted)] hover:text-[var(--text-strong)]"
          onClick={toggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
        </Button>
      </Tooltip>

      <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
        <span className="truncate text-xs font-medium text-[var(--muted)]">{t('appName')}</span>
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="titlebar-no-drag hidden gap-2 text-[var(--muted)] sm:inline-flex"
          onClick={() => setPaletteOpen(true)}
        >
          <Search className="h-3.5 w-3.5" />
          <span>{t('quickJump')}</span>
          <Kbd>Ctrl+K</Kbd>
        </Button>
        <Tooltip content={t('scanRepos')}>
          <Button
            variant="ghost"
            size="icon"
            className="titlebar-no-drag"
            loading={loading.scan}
            onClick={() => scanRepos()}
          >
            {!loading.scan ? <RefreshCw className="h-3.5 w-3.5" /> : null}
          </Button>
        </Tooltip>
        <Tooltip content={fullscreen ? (language === 'en' ? 'Exit fullscreen (F11)' : '退出全屏 (F11)') : language === 'en' ? 'Fullscreen (F11)' : '全屏 (F11)'}>
          <Button
            variant="ghost"
            size="icon"
            className="titlebar-no-drag"
            aria-label={fullscreen ? (language === 'en' ? 'Exit fullscreen' : '退出全屏') : language === 'en' ? 'Fullscreen' : '全屏'}
            onClick={() => void toggleFullscreen()}
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </Button>
        </Tooltip>
        <Tooltip content={t('quit')}>
          <Button
            variant="ghost"
            size="icon"
            className="titlebar-no-drag text-[var(--muted)] hover:text-[var(--danger)]"
            onClick={() => window.api.quit()}
          >
            <LogOut className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
      </div>
    </header>
  )
}
