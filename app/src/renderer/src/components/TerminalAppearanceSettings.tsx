import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { Image as ImageIcon, Info, Palette, RotateCcw, Trash2, Upload } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  DEFAULT_TERMINAL_APPEARANCE,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  LETTER_SPACING_MAX,
  LETTER_SPACING_MIN,
  normalizeFontFamilyStack,
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  terminalAppearanceIsDefault
} from '@/lib/terminalAppearance'
import { TERMINAL_COLOR_SCHEMES, terminalTheme } from '@/lib/terminalTheme'
import { normalizeHex, backgroundMediaUrl } from '@/lib/appearance'
import { Button, Card, Field, Input, SectionTitle, Select, Tooltip } from '@/components/ui'
import { TerminalSkinSettings } from '@/components/TerminalSkinSettings'
import { cn } from '@/lib/utils'

const FONT_OPTIONS = [
  {
    label: 'OpenMono Nerd',
    value: "'OpenMono Nerd', Consolas, 'Sarasa Mono SC', 'Microsoft YaHei UI', monospace"
  },
  {
    label: 'Cascadia Code',
    value: "'Cascadia Code', 'JetBrains Mono', Consolas, 'Sarasa Mono SC', monospace"
  },
  {
    label: 'Cascadia Mono',
    value: "'Cascadia Mono', Consolas, 'Sarasa Mono SC', monospace"
  },
  {
    label: 'JetBrains Mono',
    value: "'JetBrains Mono', Consolas, 'Sarasa Mono SC', monospace"
  },
  {
    label: 'Fira Code',
    value: "'Fira Code', Consolas, 'Sarasa Mono SC', monospace"
  },
  {
    label: 'Consolas',
    value: "Consolas, 'Sarasa Mono SC', monospace"
  },
  {
    label: 'Sarasa Mono SC',
    value: "'Sarasa Mono SC', Consolas, 'Microsoft YaHei UI', monospace"
  }
]

const CUSTOM_FONT_OPTION = '__custom__'

function primaryFontFamily(stack: string): string {
  const first = (stack.split(',')[0] ?? '').trim()
  return first.replace(/^['"]|['"]$/g, '').trim().toLowerCase()
}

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

export function TerminalAppearanceSettings({ onPreview }: { onPreview?: () => void }) {
  const { t, language } = useI18n()
  const config = useAppStore((state) => state.config)
  const updateTerminalAppearance = useAppStore((state) => state.updateTerminalAppearance)
  const uploadTerminalBackground = useAppStore((state) => state.uploadTerminalBackground)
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
  const matchedFont = FONT_OPTIONS.find(
    (option) =>
      primaryFontFamily(option.value) === primaryFontFamily(appearance.fontFamily)
  )
  const [fontDraft, setFontDraft] = useState(appearance.fontFamily)
  const [customFont, setCustomFont] = useState(!matchedFont)
  const [uploadingBackground, setUploadingBackground] = useState(false)
  const backgroundInputRef = useRef<HTMLInputElement | null>(null)
  const backgroundUrl = useMemo(
    () => backgroundMediaUrl(appearance.backgroundImage),
    [appearance.backgroundImage]
  )

  useEffect(() => {
    setFontDraft(appearance.fontFamily)
    setCustomFont(
      !FONT_OPTIONS.some(
        (option) =>
          primaryFontFamily(option.value) === primaryFontFamily(appearance.fontFamily)
      )
    )
  }, [appearance.fontFamily])

  const commitFont = () => {
    const next = normalizeFontFamilyStack(fontDraft)
    setFontDraft(next)
    if (next !== appearance.fontFamily) {
      void updateTerminalAppearance({ fontFamily: next })
    }
  }

  const selectFont = (value: string) => {
    if (value === CUSTOM_FONT_OPTION) {
      setCustomFont(true)
      setFontDraft(appearance.fontFamily)
      return
    }
    const option = FONT_OPTIONS.find((item) => item.value === value)
    if (!option) return
    setCustomFont(false)
    setFontDraft(option.value)
    if (option.value !== appearance.fontFamily) {
      void updateTerminalAppearance({ fontFamily: option.value })
    }
  }

  const resetAll = () => {
    void updateTerminalAppearance(DEFAULT_TERMINAL_APPEARANCE, { saveNow: true }).then(() => {
      toast('success', t('terminalAppearanceResetTitle'), t('terminalAppearanceResetDesc'))
    })
  }

  const handleBackgroundFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      toast(
        'error',
        t('terminalBgChooseImageTitle'),
        t('terminalBgChooseImageDesc')
      )
      return
    }
    setUploadingBackground(true)
    try {
      await uploadTerminalBackground(file)
    } finally {
      setUploadingBackground(false)
    }
  }

  const clearBackground = () => {
    void updateTerminalAppearance({ backgroundImage: '' }, { saveNow: true }).then(() => {
      toast('success', t('terminalBgCleared'))
    })
  }

  return (
    <Card className="p-4">
      <div onPointerDown={onPreview} onFocusCapture={onPreview}>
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

        <div className="space-y-3.5">
          <Field label={t('terminalFontFamily')}>
            <>
              <Select
                value={
                  customFont
                    ? CUSTOM_FONT_OPTION
                    : matchedFont?.value ?? CUSTOM_FONT_OPTION
                }
                onChange={(event) => selectFont(event.target.value)}
                className="text-[12px]"
                aria-label={t('terminalFontFamilyAria')}
              >
                {FONT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
                <option value={CUSTOM_FONT_OPTION}>
                  {t('terminalFontCustom')}
                </option>
              </Select>
              {customFont ? (
                <div className="mt-2 flex items-center gap-1.5">
                  <Input
                    value={fontDraft}
                    onChange={(event) => setFontDraft(event.target.value)}
                    onBlur={commitFont}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur()
                    }}
                    placeholder={DEFAULT_TERMINAL_APPEARANCE.fontFamily}
                    className="code-font h-9 min-w-0 flex-1 text-[11px]"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-9 shrink-0"
                    onClick={commitFont}
                  >
                    {t('apply')}
                  </Button>
                </div>
              ) : null}
            </>
          </Field>

          <div className="space-y-3">
            <RangeRow
              label={t('terminalFontSize')}
              value={appearance.fontSize}
              min={FONT_SIZE_MIN}
              max={FONT_SIZE_MAX}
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
              label={t('terminalLetterSpacing')}
              value={appearance.letterSpacing}
              min={LETTER_SPACING_MIN}
              max={LETTER_SPACING_MAX}
              step={1}
              unit="px"
              onChange={(letterSpacing) => void updateTerminalAppearance({ letterSpacing })}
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
            <RangeRow
              label={t('terminalScrollback')}
              value={appearance.scrollback}
              min={1000}
              max={50000}
              step={1000}
              unit=""
              onChange={(scrollback) => void updateTerminalAppearance({ scrollback })}
            />
          </div>

          <Field label={t('terminalColorScheme')}>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {[
                {
                  id: '',
                  label: t('terminalColorSchemeAuto'),
                  palette: terminalTheme(theme)
                },
                ...TERMINAL_COLOR_SCHEMES.map((scheme) => ({
                  id: scheme.id,
                  label: language === 'en' ? scheme.nameEn : scheme.nameZh,
                  palette: scheme.theme
                }))
              ].map((option) => {
                const active = appearance.colorScheme === option.id
                const swatches = [
                  option.palette.red,
                  option.palette.green,
                  option.palette.yellow,
                  option.palette.blue,
                  option.palette.magenta,
                  option.palette.cyan
                ]
                return (
                  <button
                    key={option.id || '__auto'}
                    type="button"
                    onClick={() =>
                      void updateTerminalAppearance({ colorScheme: option.id }, { saveNow: true })
                    }
                    className={cn(
                      'focus-ring flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-[11px] font-medium transition-colors',
                      active
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                        : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                    )}
                  >
                    <span className="truncate">{option.label}</span>
                    <span className="flex shrink-0 items-center gap-0.5">
                      {swatches.map((hex, index) => (
                        <span
                          key={index}
                          className="h-2 w-2 rounded-full border border-black/15"
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </span>
                  </button>
                )
              })}
            </div>
          </Field>

          <TerminalSkinSettings />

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

          <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                <Palette className="h-3 w-3 text-[var(--accent)]" />
                {t('terminalAnsiPaletteTitle')}
              </div>
              {appearance.ansiRed ||
              appearance.ansiGreen ||
              appearance.ansiYellow ||
              appearance.ansiBlue ||
              appearance.ansiMagenta ||
              appearance.ansiCyan ? (
                <button
                  type="button"
                  onClick={() =>
                    void updateTerminalAppearance(
                      {
                        ansiRed: '',
                        ansiGreen: '',
                        ansiYellow: '',
                        ansiBlue: '',
                        ansiMagenta: '',
                        ansiCyan: ''
                      },
                      { saveNow: true }
                    )
                  }
                  className="text-[10px] text-[var(--muted)] hover:text-[var(--text-strong)]"
                >
                  {t('terminalAnsiResetAll')}
                </button>
              ) : null}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <ColorControl
                label={t('terminalAnsiRed')}
                value={appearance.ansiRed}
                fallback={resolvedTheme.red ?? '#f87171'}
                followLabel={t('terminalFollowTheme')}
                resetLabel={t('terminalResetColor')}
                onChange={(ansiRed) => void updateTerminalAppearance({ ansiRed })}
              />
              <ColorControl
                label={t('terminalAnsiGreen')}
                value={appearance.ansiGreen}
                fallback={resolvedTheme.green ?? '#4ade80'}
                followLabel={t('terminalFollowTheme')}
                resetLabel={t('terminalResetColor')}
                onChange={(ansiGreen) => void updateTerminalAppearance({ ansiGreen })}
              />
              <ColorControl
                label={t('terminalAnsiYellow')}
                value={appearance.ansiYellow}
                fallback={resolvedTheme.yellow ?? '#facc15'}
                followLabel={t('terminalFollowTheme')}
                resetLabel={t('terminalResetColor')}
                onChange={(ansiYellow) => void updateTerminalAppearance({ ansiYellow })}
              />
              <ColorControl
                label={t('terminalAnsiBlue')}
                value={appearance.ansiBlue}
                fallback={resolvedTheme.blue ?? '#60a5fa'}
                followLabel={t('terminalFollowTheme')}
                resetLabel={t('terminalResetColor')}
                onChange={(ansiBlue) => void updateTerminalAppearance({ ansiBlue })}
              />
              <ColorControl
                label={t('terminalAnsiMagenta')}
                value={appearance.ansiMagenta}
                fallback={resolvedTheme.magenta ?? '#c084fc'}
                followLabel={t('terminalFollowTheme')}
                resetLabel={t('terminalResetColor')}
                onChange={(ansiMagenta) => void updateTerminalAppearance({ ansiMagenta })}
              />
              <ColorControl
                label={t('terminalAnsiCyan')}
                value={appearance.ansiCyan}
                fallback={resolvedTheme.cyan ?? '#22d3ee'}
                followLabel={t('terminalFollowTheme')}
                resetLabel={t('terminalResetColor')}
                onChange={(ansiCyan) => void updateTerminalAppearance({ ansiCyan })}
              />
            </div>
          </div>

          <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
              <ImageIcon className="h-3 w-3" />
              {t('terminalBgSectionTitle')}
            </div>
            <div className="flex items-start gap-2.5">
              <div
                className="h-14 w-20 shrink-0 rounded border border-[var(--border)] bg-[var(--panel)] bg-cover bg-center bg-no-repeat"
                style={backgroundUrl ? { backgroundImage: `url("${backgroundUrl}")` } : undefined}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11px] text-[var(--muted)]" title={appearance.backgroundImage}>
                  {appearance.backgroundImage
                    ? appearance.backgroundImage
                    : t('terminalBgNone')}
                </div>
                <div className="mt-0.5 text-[10px] leading-4 text-[var(--faint)]">
                  {t('terminalBgHint')}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={uploadingBackground}
                    onClick={() => backgroundInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {t('terminalBgUploadBtn')}
                  </Button>
                  {appearance.backgroundImage ? (
                    <Button size="sm" variant="ghost" onClick={clearBackground}>
                      <Trash2 className="h-3.5 w-3.5" />
                      {t('clear')}
                    </Button>
                  ) : null}
                </div>
                <div className="mt-1 text-[10px] text-[var(--faint)]">
                  {t('terminalBgFormatsHint')}
                </div>
              </div>
            </div>
            <input
              ref={backgroundInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif,image/svg+xml"
              className="hidden"
              onChange={(event) => void handleBackgroundFile(event)}
            />
          </div>
        </div>
      </div>
    </Card>
  )
}
