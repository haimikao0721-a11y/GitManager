import { useMemo } from 'react'
import { SquareTerminal } from 'lucide-react'
import type { TerminalAppearanceSettings, Theme } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { backgroundMediaUrl } from '@/lib/appearance'
import { colorWithAlpha, resolveTerminalTheme } from '@/lib/terminalAppearance'
import { cn } from '@/lib/utils'

const TRANSPARENCY_BACKDROP = {
  backgroundImage:
    'linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%), linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%)',
  backgroundSize: '12px 12px',
  backgroundPosition: '0 0, 6px 6px'
}

export function TerminalPreview({
  appearance,
  theme,
  className
}: {
  appearance: TerminalAppearanceSettings
  theme: Theme
  className?: string
}) {
  const { t } = useI18n()
  const resolvedTheme = useMemo(
    () => resolveTerminalTheme(appearance, theme),
    [appearance, theme]
  )
  const backgroundUrl = useMemo(
    () => backgroundMediaUrl(appearance.backgroundImage),
    [appearance.backgroundImage]
  )
  const surface = colorWithAlpha(
    resolvedTheme.background || '#0f1013',
    appearance.opacity / 100
  )

  return (
    <div
      className={cn(
        'flex min-h-[220px] flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg)] shadow-lg',
        className
      )}
    >
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 text-[10px] text-[var(--muted)]">
        <span className="h-2 w-2 rounded-full bg-[var(--danger)]/75" />
        <span className="h-2 w-2 rounded-full bg-[var(--warning)]/75" />
        <span className="h-2 w-2 rounded-full bg-[var(--success)]/75" />
        <span className="ml-auto flex items-center gap-1 rounded bg-[var(--panel-soft)] px-1.5 py-0.5">
          <SquareTerminal className="h-2.5 w-2.5 text-[var(--accent)]" />
          PowerShell
        </span>
      </div>

      <div className="relative min-h-0 flex-1" style={TRANSPARENCY_BACKDROP}>
        {backgroundUrl ? (
          <>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-cover bg-center bg-no-repeat"
              style={{ backgroundImage: `url("${backgroundUrl}")` }}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ backgroundColor: surface }}
            />
          </>
        ) : (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{ backgroundColor: surface }}
          />
        )}

        <div
          className="relative z-10 h-full overflow-hidden p-3"
          style={{
            color: resolvedTheme.foreground,
            fontFamily: appearance.fontFamily,
            fontSize: appearance.fontSize,
            lineHeight: appearance.lineHeight
          }}
        >
          <div className="whitespace-pre-wrap break-all">
            <span style={{ color: resolvedTheme.green }}>PS C:\repo&gt;</span> git status
          </div>
          <div>On branch main</div>
          <div>nothing to commit, working tree clean</div>
          <div>
            <span style={{ color: resolvedTheme.green }}>PS C:\repo&gt;</span>{' '}
            <span
              className="inline-block h-[1em] w-[0.55em] align-text-bottom"
              style={{ backgroundColor: resolvedTheme.cursor }}
            />
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[10px] text-[var(--faint)]">
        <span className="font-mono">
          {appearance.fontSize}px · {appearance.lineHeight}× · {appearance.opacity}%
        </span>
        <span>{t('terminalGlobalIndependent')}</span>
      </div>
    </div>
  )
}
