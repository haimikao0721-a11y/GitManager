import { useEffect, useMemo, useState } from 'react'
import { Info, RotateCcw, SquareTerminal } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  DEFAULT_TERMINAL_APPEARANCE,
  colorWithAlpha,
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  terminalAppearanceIsDefault
} from '@/lib/terminalAppearance'
import { normalizeHex } from '@/lib/appearance'
import { Button, Card, Field, Input, SectionTitle, Tooltip } from '@/components/ui'
import { cn } from '@/lib/utils'

const FONT_OPTIONS = [
  "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  "'JetBrains Mono', Consolas, monospace",
  'Consolas, monospace',
  "'Fira Code', Consolas, monospace",
  "'Sarasa Mono SC', 'Microsoft YaHei UI', monospace",
  "'Cascadia Mono', Consolas, monospace"
]

function RangeRow({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  unit: string
  onChange: (value: number) => void
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-[var(--text)]">{label}</span>
        <span className="code-font tabular-nums text-[var(--muted)]">
          {value}
          {unit}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-[var(--panel-hover)] accent-[var(--accent)]"
      />
    </div>
  )
}

function ColorControl({
  label,
  value,
  fallback,
  followLabel,
  resetLabel,
  onChange
}: {
  label: string
  value: string
  fallback: string
  followLabel: string
  resetLabel: string
  onChange: (hex: string) => void
}) {
  const [draft, setDraft] = useState(value)

  useEffect(() => {
    setDraft(value)
  }, [value])

  const pickerValue = normalizeHex(value) || normalizeHex(fallback) || '#000000'

  const commit = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) {
      setDraft('')
      onChange('')
      return
    }
    const hex = normalizeHex(trimmed)
    if (!hex) {
      setDraft(value)
      return
    }
    setDraft(hex)
    if (hex !== value) onChange(hex)
  }

  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
        {label}
      </div>
      <div className="flex items-center gap-1.5">
        <label
          title={label}
          className="relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded border border-[var(--border)] bg-[var(--panel)]"
        >
          <span
            className="h-5 w-5 rounded border border-black/15"
            style={{ backgroundColor: value || fallback }}
          />
          <input
            type="color"
            value={pickerValue}
            onChange={(event) => {
              setDraft(event.target.value)
              onChange(event.target.value)
            }}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </label>
        <Input
          value={draft}
          placeholder={value ? '#rrggbb' : followLabel}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => commit(draft)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
          }}
          className="code-font h-8 flex-1 text-[11px]"
        />
        {value ? (
          <Tooltip content={resetLabel}>
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8 shrink-0"
              aria-label={resetLabel}
              onClick={() => {
                setDraft('')
                onChange('')
              }}
            >
              <RotateCcw className="h-3 w-3" />
            </Button>
          </Tooltip>
        ) : null}
      </div>
    </div>
  )
}

export function TerminalAppearanceSettings() {
  const { t } = useI18n()
  const config = useAppStore((state) => state.config)
  const updateTerminalAppearance = useAppStore((state) => state.updateTerminalAppearance)
  const toast = useAppStore((state) => state.toast)
  const theme = config?.settings.theme ?? 'dark'
  const appearance = useMemo(
    () => normalizeTerminalAppearance(config?.settings.terminalAppearance),
    [config?.settings.terminalAppearance]
  )
  const resolvedTheme = useMemo(
    () => resolveTerminalTheme(appearance, theme),
    [appearance, theme]
  )
  const isDefault = terminalAppearanceIsDefault(appearance)
  const [fontDraft, setFontDraft] = useState(appearance.fontFamily)

  useEffect(() => {
    setFontDraft(appearance.fontFamily)
  }, [appearance.fontFamily])

  const commitFont = () => {
    const next = fontDraft.trim() || DEFAULT_TERMINAL_APPEARANCE.fontFamily
    setFontDraft(next)
    if (next !== appearance.fontFamily) {
      void updateTerminalAppearance({ fontFamily: next })
    }
  }

  const resetAll = () => {
    void updateTerminalAppearance(DEFAULT_TERMINAL_APPEARANCE, { saveNow: true }).then(() => {
      toast('success', t('terminalAppearanceResetTitle'), t('terminalAppearanceResetDesc'))
    })
  }

  const previewStyle = {
    backgroundColor: colorWithAlpha(
      resolvedTheme.background || '#0f1013',
      appearance.opacity / 100
    ),
    color: resolvedTheme.foreground,
    fontFamily: appearance.fontFamily,
    fontSize: appearance.fontSize,
    lineHeight: appearance.lineHeight
  }
  const previewBackdrop = {
    backgroundImage:
      'linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%), linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%)',
    backgroundSize: '12px 12px',
    backgroundPosition: '0 0, 6px 6px'
  }

  return (
    <Card className="p-4">
      <SectionTitle
        title={t('terminalAppearanceTitle')}
        action={
          <Button size="sm" variant="ghost" disabled={isDefault} onClick={resetAll}>
            <RotateCcw className="h-3.5 w-3.5" />
            {t('resetToDefault')}
          </Button>
        }
      />

      <div className="mb-3 flex items-start gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2 text-[11px] leading-4 text-[var(--muted)]">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
        <span>{t('terminalAppearanceNote')}</span>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_330px]">
        <div className="space-y-3.5">
          <Field label={t('terminalFontFamily')}>
            <>
              <Input
                list="terminal-font-family-options"
                value={fontDraft}
                onChange={(event) => setFontDraft(event.target.value)}
                onBlur={commitFont}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                }}
                placeholder={DEFAULT_TERMINAL_APPEARANCE.fontFamily}
                className="code-font text-[11px]"
              />
              <datalist id="terminal-font-family-options">
                {FONT_OPTIONS.map((font) => (
                  <option key={font} value={font} />
                ))}
              </datalist>
            </>
          </Field>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <RangeRow
              label={t('terminalFontSize')}
              value={appearance.fontSize}
              min={12}
              max={48}
              step={1}
              unit="px"
              onChange={(fontSize) => void updateTerminalAppearance({ fontSize })}
            />
            <RangeRow
              label={t('terminalLineHeight')}
              value={appearance.lineHeight}
              min={1}
              max={2}
              step={0.05}
              unit="×"
              onChange={(lineHeight) => void updateTerminalAppearance({ lineHeight })}
            />
            <RangeRow
              label={t('terminalOpacity')}
              value={appearance.opacity}
              min={0}
              max={100}
              step={5}
              unit="%"
              onChange={(opacity) => void updateTerminalAppearance({ opacity })}
            />
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <ColorControl
              label={t('terminalTextColor')}
              value={appearance.foreground}
              fallback={resolvedTheme.foreground ?? '#d4d7dd'}
              followLabel={t('terminalFollowTheme')}
              resetLabel={t('terminalResetColor')}
              onChange={(foreground) => void updateTerminalAppearance({ foreground })}
            />
            <ColorControl
              label={t('terminalBgColor')}
              value={appearance.background}
              fallback={resolvedTheme.background ?? '#0f1013'}
              followLabel={t('terminalFollowTheme')}
              resetLabel={t('terminalResetColor')}
              onChange={(background) => void updateTerminalAppearance({ background })}
            />
            <ColorControl
              label={t('terminalCursorColor')}
              value={appearance.cursor}
              fallback={resolvedTheme.cursor ?? '#f3f4f6'}
              followLabel={t('terminalFollowTheme')}
              resetLabel={t('terminalResetColor')}
              onChange={(cursor) => void updateTerminalAppearance({ cursor })}
            />
            <ColorControl
              label={t('terminalSelectionColor')}
              value={appearance.selectionBackground}
              fallback={resolvedTheme.selectionBackground ?? '#3e424d'}
              followLabel={t('terminalFollowTheme')}
              resetLabel={t('terminalResetColor')}
              onChange={(selectionBackground) =>
                void updateTerminalAppearance({ selectionBackground })
              }
            />
          </div>
        </div>

        <div className="min-w-0">
          <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
            <SquareTerminal className="h-3 w-3" />
            {t('terminalPreviewLabel')}
          </div>
          <div className="overflow-hidden rounded-md border border-[var(--border)]">
            <div className="flex h-6 items-center gap-2 border-b border-white/10 bg-black/20 px-2.5 text-[10px] text-white/60">
              <span className="h-1.5 w-1.5 rounded-full bg-white/25" />
              <span className="h-1.5 w-1.5 rounded-full bg-white/25" />
              <span className="h-1.5 w-1.5 rounded-full bg-white/25" />
              <span className="ml-auto truncate">PowerShell</span>
            </div>
            <div style={previewBackdrop}>
              <div className="max-h-[164px] min-h-[132px] overflow-hidden p-3" style={previewStyle}>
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
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[var(--faint)]">
            <span className="code-font truncate">
              {appearance.fontSize}px · {appearance.lineHeight}× · {appearance.opacity}%
            </span>
            <span className={cn('shrink-0', isDefault && 'text-[var(--muted)]')}>
              {t('terminalGlobalIndependent')}
            </span>
          </div>
        </div>
      </div>
    </Card>
  )
}
