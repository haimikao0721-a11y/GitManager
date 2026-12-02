import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { Image as ImageIcon, Info, RotateCcw, SquareTerminal, Trash2, Upload } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  DEFAULT_TERMINAL_APPEARANCE,
  colorWithAlpha,
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  terminalAppearanceIsDefault
} from '@/lib/terminalAppearance'
import { backgroundMediaUrl, normalizeHex } from '@/lib/appearance'
import { Button, Card, Field, Input, SectionTitle, Select, Tooltip } from '@/components/ui'
import { cn } from '@/lib/utils'

const FONT_OPTIONS = [
  {
    label: 'OpenMono Nerd',
    value: "'OpenMono Nerd', 'Microsoft YaHei UI', Consolas, monospace"
  },
  {
    label: 'Cascadia Code',
    value: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace"
  },
  {
    label: 'Cascadia Mono',
    value: "'Cascadia Mono', Consolas, monospace"
  },
  {
    label: 'JetBrains Mono',
    value: "'JetBrains Mono', Consolas, monospace"
  },
  {
    label: 'Fira Code',
    value: "'Fira Code', Consolas, monospace"
  },
  {
    label: 'Consolas',
    value: 'Consolas, monospace'
  },
  {
    label: 'Sarasa Mono SC',
    value: "'Sarasa Mono SC', 'Microsoft YaHei UI', monospace"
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

export function TerminalAppearanceSettings() {
  const { language } = useI18n()
  const en = language === 'en'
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
    const next = fontDraft.trim() || DEFAULT_TERMINAL_APPEARANCE.fontFamily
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
      toast(
        'success',
        en ? 'Terminal appearance reset' : '终端外观已恢复默认',
        en
          ? 'Colors follow the current theme again.'
          : '颜色重新跟随当前主题。'
      )
    })
  }

  const handleBackgroundFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      toast(
        'error',
        en ? 'Choose an image file' : '请选择图片文件',
        en ? 'Terminal backgrounds support PNG, JPG, WebP, GIF, BMP and AVIF.' : '终端底图支持 PNG、JPG、WebP、GIF、BMP、AVIF。'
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
      toast('success', en ? 'Terminal background cleared' : '终端底图已清除')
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
  const previewBackdrop = backgroundUrl
    ? {
        backgroundImage: `url("${backgroundUrl}")`,
        backgroundSize: 'cover',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat'
      }
    : {
        backgroundImage:
          'linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%), linear-gradient(45deg, rgba(127,127,127,0.16) 25%, transparent 25%, transparent 75%, rgba(127,127,127,0.16) 75%)',
        backgroundSize: '12px 12px',
        backgroundPosition: '0 0, 6px 6px'
      }

  return (
    <Card className="p-4">
      <SectionTitle
        title={en ? 'Terminal Appearance' : '终端外观'}
        action={
          <Button size="sm" variant="ghost" disabled={isDefault} onClick={resetAll}>
            <RotateCcw className="h-3.5 w-3.5" />
            {en ? 'Reset' : '恢复默认'}
          </Button>
        }
      />

      <div className="mb-3 flex items-start gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2 text-[11px] leading-4 text-[var(--muted)]">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
        <span>
          {en
            ? 'Global for every terminal session. Terminal background opacity is independent from global panel opacity and glass blur; the header and tab bar stay opaque.'
            : '对所有终端会话全局生效。终端背景透明度独立可调，不跟随全局面板透明度或毛玻璃；顶部栏和标签栏保持不透明。'}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_330px]">
        <div className="space-y-3.5">
          <Field label={en ? 'Font family' : '字体'}>
            <>
              <Select
                value={
                  customFont
                    ? CUSTOM_FONT_OPTION
                    : matchedFont?.value ?? CUSTOM_FONT_OPTION
                }
                onChange={(event) => selectFont(event.target.value)}
                className="text-[12px]"
                aria-label={en ? 'Font family' : '字体'}
              >
                {FONT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
                <option value={CUSTOM_FONT_OPTION}>
                  {en ? 'Custom…' : '自定义…'}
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
                    {en ? 'Apply' : '应用'}
                  </Button>
                </div>
              ) : null}
            </>
          </Field>

          <div className="space-y-3">
            <RangeRow
              label={en ? 'Global size' : '全局字号'}
              value={appearance.fontSize}
              min={12}
              max={48}
              step={1}
              unit="px"
              onChange={(fontSize) => void updateTerminalAppearance({ fontSize })}
            />
            <RangeRow
              label={en ? 'Line height' : '行高'}
              value={appearance.lineHeight}
              min={1}
              max={2}
              step={0.05}
              unit="×"
              onChange={(lineHeight) => void updateTerminalAppearance({ lineHeight })}
            />
            <RangeRow
              label={en ? 'Terminal opacity' : '终端不透明度'}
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
              label={en ? 'Text color' : '字体颜色'}
              value={appearance.foreground}
              fallback={resolvedTheme.foreground ?? '#d4d7dd'}
              followLabel={en ? 'Follow theme' : '跟随主题'}
              resetLabel={en ? 'Reset color' : '恢复主题颜色'}
              onChange={(foreground) => void updateTerminalAppearance({ foreground })}
            />
            <ColorControl
              label={en ? 'Background' : '终端背景'}
              value={appearance.background}
              fallback={resolvedTheme.background ?? '#0f1013'}
              followLabel={en ? 'Follow theme' : '跟随主题'}
              resetLabel={en ? 'Reset color' : '恢复主题颜色'}
              onChange={(background) => void updateTerminalAppearance({ background })}
            />
            <ColorControl
              label={en ? 'Cursor' : '光标颜色'}
              value={appearance.cursor}
              fallback={resolvedTheme.cursor ?? '#f3f4f6'}
              followLabel={en ? 'Follow theme' : '跟随主题'}
              resetLabel={en ? 'Reset color' : '恢复主题颜色'}
              onChange={(cursor) => void updateTerminalAppearance({ cursor })}
            />
            <ColorControl
              label={en ? 'Selection' : '选中背景'}
              value={appearance.selectionBackground}
              fallback={resolvedTheme.selectionBackground ?? '#3e424d'}
              followLabel={en ? 'Follow theme' : '跟随主题'}
              resetLabel={en ? 'Reset color' : '恢复主题颜色'}
              onChange={(selectionBackground) =>
                void updateTerminalAppearance({ selectionBackground })
              }
            />
          </div>

          <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
              <ImageIcon className="h-3 w-3" />
              {en ? 'Terminal background image' : '终端底图'}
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
                    : en
                      ? 'No custom image'
                      : '未设置底图'}
                </div>
                <div className="mt-0.5 text-[10px] leading-4 text-[var(--faint)]">
                  {en
                    ? 'The image sits under the terminal surface. Lower Terminal opacity to reveal it; 0% is fully transparent.'
                    : '底图位于终端背景色下方。调低“终端不透明度”即可看到底图；0% 为全透明。'}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={uploadingBackground}
                    onClick={() => backgroundInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {en ? 'Upload image' : '上传图片'}
                  </Button>
                  {appearance.backgroundImage ? (
                    <Button size="sm" variant="ghost" onClick={clearBackground}>
                      <Trash2 className="h-3.5 w-3.5" />
                      {en ? 'Clear' : '清除'}
                    </Button>
                  ) : null}
                </div>
                <div className="mt-1 text-[10px] text-[var(--faint)]">
                  {en
                    ? 'PNG, JPG, WebP, GIF, BMP, AVIF or SVG · up to 25 MB'
                    : 'PNG、JPG、WebP、GIF、BMP、AVIF 或 SVG · 最大 25 MB'}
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

        <div className="min-w-0">
          <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
            <SquareTerminal className="h-3 w-3" />
            {en ? 'Preview' : '预览'}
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
              {en ? 'Global · independent' : '全局 · 独立'}
            </span>
          </div>
        </div>
      </div>
    </Card>
  )
}
