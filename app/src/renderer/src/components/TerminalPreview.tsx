import { useMemo } from 'react'
import { SquareTerminal } from 'lucide-react'
import type { TerminalAppearanceSettings, Theme } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { backgroundMediaUrl } from '@/lib/appearance'
import { colorWithAlpha, resolveTerminalTheme } from '@/lib/terminalAppearance'
import { resolveActiveTerminalSkin } from '@/lib/terminalSkins'
import { TerminalSkinLayer } from '@/components/TerminalSkinLayer'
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
  const activeSkin = useMemo(
    () => resolveActiveTerminalSkin(appearance.skin),
    [appearance.skin]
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
        <TerminalSkinLayer
          skin={activeSkin.id}
          motion={appearance.skinMotion}
          compact
        />

        <div
          className="relative z-10 h-full overflow-hidden p-3"
          style={{
            color: resolvedTheme.foreground,
            fontFamily: appearance.fontFamily,
            fontSize: appearance.fontSize,
            lineHeight: appearance.lineHeight,
            letterSpacing: appearance.letterSpacing
              ? `${appearance.letterSpacing}px`
              : undefined,
            fontVariantLigatures: 'none',
            fontFeatureSettings: '"liga" 0, "calt" 0, "dlig" 0'
          }}
        >
          <div className="whitespace-pre-wrap break-all">
            <span style={{ color: resolvedTheme.green }}>PS</span>{' '}
            <span style={{ color: resolvedTheme.blue }}>C:\repo</span>{' '}
            <span style={{ color: resolvedTheme.magenta }}>(main)</span>
            <span>&gt; </span>
            <span style={{ color: resolvedTheme.yellow }}>git</span>{' '}
            <span>status</span>{' '}
            <span style={{ color: resolvedTheme.cyan }}>-sb</span>
          </div>
          <div>
            <span style={{ color: resolvedTheme.green }}>## main</span>
            <span style={{ color: resolvedTheme.brightBlack }}>...origin/main</span>
          </div>
          <div>
            <span style={{ color: resolvedTheme.green }}> A </span>
            <span>src/theme.ts</span>{' '}
            <span style={{ color: resolvedTheme.yellow }}> M </span>
            <span>src/term.tsx</span>{' '}
            <span style={{ color: resolvedTheme.red }}> D </span>
            <span>old.css</span>
          </div>
          <div>
            <span style={{ color: resolvedTheme.green }}>PS</span>{' '}
            <span style={{ color: resolvedTheme.blue }}>C:\repo</span>
            <span>&gt; </span>
            <span
              className="inline-block h-[1em] w-[0.55em] align-text-bottom"
              style={{ backgroundColor: resolvedTheme.cursor }}
            />
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[10px] text-[var(--faint)]">
        <span className="font-mono">
          {appearance.fontSize}px · {appearance.lineHeight}×
          {appearance.letterSpacing
            ? ` · ${appearance.letterSpacing > 0 ? `+${appearance.letterSpacing}` : appearance.letterSpacing}px`
            : ''}
          {' '}· {appearance.opacity}%
        </span>
        <span>{t('terminalGlobalIndependent')}</span>
      </div>
    </div>
  )
}
