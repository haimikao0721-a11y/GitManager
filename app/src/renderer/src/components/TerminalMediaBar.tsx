import type { AgentAttachment } from '@/types/api'
import { useI18n } from '@/lib/i18n'

export function TerminalMediaBar({
  items,
  target,
  dragOver,
  onRemove
}: {
  items: AgentAttachment[]
  target: 'agent' | 'shell'
  dragOver: boolean
  onRemove: (path: string) => void
}) {
  const { t } = useI18n()
  return (
    <>
      <div className="mt-1 flex h-7 shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden">
        {items.map((item) => (
          <span
            key={item.path}
            className="inline-flex max-w-[240px] shrink-0 items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-0.5 text-[11px] text-[var(--text)]"
          >
            <span className="truncate">{item.name || item.path}</span>
            <button
              type="button"
              className="text-[var(--muted)] hover:text-[var(--text)]"
              aria-label={t('terminalMediaRemove', { name: item.name || item.path })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onRemove(item.path)}
            >
              ×
            </button>
          </span>
        ))}
        {items.length > 0 ? (
          <span className="shrink-0 text-[11px] text-[var(--muted)]">
            {target === 'agent' ? t('terminalMediaReady') : t('terminalMediaQueued')}
          </span>
        ) : null}
      </div>
      {dragOver ? (
        <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-md border border-dashed border-[var(--accent)] bg-[var(--panel-soft)] px-4 text-center text-[12px] text-[var(--text)]">
          {t('terminalMediaDropHint')}
        </div>
      ) : null}
    </>
  )
}
