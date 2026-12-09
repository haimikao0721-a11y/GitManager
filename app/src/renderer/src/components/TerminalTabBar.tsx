import type { PointerEvent as ReactPointerEvent } from 'react'
import { GripVertical, Plus, X } from 'lucide-react'
import type { TerminalTab } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Button, Spinner, Tooltip } from '@/components/ui'

export function TerminalTabBar({
  tabs,
  activeId,
  limit,
  loading,
  onActivate,
  onStartDrag,
  onClose,
  onNew
}: {
  tabs: TerminalTab[]
  activeId?: string
  limit: number
  loading: boolean
  onActivate: (id: string) => void
  onStartDrag: (event: ReactPointerEvent<HTMLButtonElement>, id: string) => void
  onClose: (id: string) => void
  onNew: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex min-h-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border)] bg-[var(--bg-elevated)] px-2 py-1.5">
      {tabs.map((tab) => {
        const selected = tab.id === activeId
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
              onClick={() => onActivate(tab.id)}
              onPointerDown={(event) => onStartDrag(event, tab.id)}
              className="focus-ring group flex h-7 min-w-0 cursor-grab items-center gap-1.5 rounded-l-md px-2 text-[11px] active:cursor-grabbing"
              title={`${tab.title} · ${tab.shell} · ${tab.cwd}\n${t('terminalDragHint')}`}
            >
              <GripVertical className="h-3 w-3 shrink-0 text-[var(--faint)] opacity-50 transition-opacity group-hover:opacity-100" />
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  tab.running ? 'bg-[var(--success)]' : 'bg-[var(--faint)]'
                )}
              />
              <span
                className={cn(
                  'truncate',
                  selected ? 'text-[var(--text-strong)]' : 'text-[var(--muted)]'
                )}
              >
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
              onClick={() => onClose(tab.id)}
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
          disabled={tabs.length >= limit || loading}
          onClick={onNew}
        >
          <Plus className="h-3.5 w-3.5" />
        </Button>
      </Tooltip>
      {loading ? <Spinner className="ml-1" /> : null}
    </div>
  )
}
