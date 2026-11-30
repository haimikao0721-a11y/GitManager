import { useRef, useState, type DragEvent } from 'react'
import {
  Check,
  Image as ImageIcon,
  Leaf,
  Moon,
  Palette,
  RotateCcw,
  Sparkles,
  Sun,
  Trash2,
  Upload
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import type { BackgroundFit, Theme } from '@/types/api'
import {
  ACCENT_PRESETS,
  BACKGROUND_PRESETS,
  THEME_SCHEMES,
  normalizeAppearance,
  normalizeHex,
  resolveBackgroundStyles
} from '@/lib/appearance'
import { Button, Card, Field, Input, SectionTitle, Switch } from '@/components/ui'
import { cn } from '@/lib/utils'

const THEME_OPTIONS: Array<{ id: Theme; label: string; icon: typeof Moon }> = [
  { id: 'dark', label: '深色', icon: Moon },
  { id: 'light', label: '浅色', icon: Sun },
  { id: 'sepia', label: '护眼', icon: Leaf }
]

const FIT_OPTIONS: Array<{ id: BackgroundFit; label: string }> = [
  { id: 'cover', label: '铺满裁剪' },
  { id: 'contain', label: '完整适应' },
  { id: 'fill', label: '拉伸填充' },
  { id: 'tile', label: '平铺纹理' }
]

interface SliderRowProps {
  label: string
  value: number
  min: number
  max: number
  unit: string
  disabled?: boolean
  onChange: (value: number) => void
}

function SliderRow({ label, value, min, max, unit, disabled, onChange }: SliderRowProps) {
  return (
    <div className={cn('space-y-1.5', disabled && 'pointer-events-none opacity-50')}>
      <div className="flex items-center justify-between text-xs">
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
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-[var(--panel-hover)] accent-[var(--accent)]"
      />
    </div>
  )
}

interface ColorFieldRowProps {
  label: string
  value: string
  fallbackHex: string
  placeholder?: string
  onChange: (hex: string, saveNow?: boolean) => void
}

function ColorFieldRow({
  label,
  value,
  fallbackHex,
  placeholder = '跟随当前主题',
  onChange
}: ColorFieldRowProps) {
  const pickerValue = normalizeHex(value) || fallbackHex
  return (
    <Field label={label}>
      <div className="flex items-center gap-1.5">
        <label
          title="点击拾色器"
          className="relative flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-md border border-[var(--border)] bg-[var(--panel-soft)]"
        >
          <span
            className="h-5 w-5 rounded border border-black/15"
            style={{ backgroundColor: value ? pickerValue : fallbackHex }}
          />
          <input
            type="color"
            value={pickerValue}
            onChange={(event) => onChange(event.target.value, false)}
            onBlur={(event) => onChange(event.target.value, true)}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </label>
        <Input
          value={value}
          placeholder={placeholder}
          onChange={(event) => {
            const raw = event.target.value.trim()
            if (!raw) {
              onChange('', true)
              return
            }
            const normalized = normalizeHex(raw)
            onChange(normalized || raw, Boolean(normalized))
          }}
          className="code-font flex-1"
        />
        {value ? (
          <Button
            size="sm"
            variant="ghost"
            title="恢复默认"
            onClick={() => onChange('', true)}
          >
            重置
          </Button>
        ) : null}
      </div>
    </Field>
  )
}

export function AppearanceCard() {
  const config = useAppStore((state) => state.config)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const updateAppearance = useAppStore((state) => state.updateAppearance)
  const setBackgroundFromPath = useAppStore((state) => state.setBackgroundFromPath)
  const uploadBackgroundFile = useAppStore((state) => state.uploadBackgroundFile)
  const clearBackground = useAppStore((state) => state.clearBackground)
  const applyThemeScheme = useAppStore((state) => state.applyThemeScheme)
  const resetAppearance = useAppStore((state) => state.resetAppearance)
  const toast = useAppStore((state) => state.toast)

  const [dragging, setDragging] = useState(false)
  const [picking, setPicking] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const theme: Theme = config?.settings.theme ?? 'dark'
  const appearance = normalizeAppearance(config?.settings.appearance)
  const bgPreview = resolveBackgroundStyles(theme, appearance)
  const hasCustomImage = Boolean(
    appearance.backgroundImage && !appearance.backgroundImage.startsWith('preset:')
  )
  const hasAnyBackground = Boolean(appearance.backgroundImage)

  const fallbackTokens =
    theme === 'light'
      ? { bg: '#f5f5f7', panel: '#ffffff', text: '#2c3038', border: '#e4e6eb', accent: '#3b82f6' }
      : theme === 'sepia'
        ? { bg: '#f1ece1', panel: '#f8f4ec', text: '#383128', border: '#ddd4c1', accent: '#b45309' }
        : { bg: '#0f1013', panel: '#191b20', text: '#d4d7dd', border: '#2c2f37', accent: '#3b82f6' }

  const handleNativePick = async () => {
    setPicking(true)
    try {
      const picked = await window.api.pickFile([], true)
      if (picked) {
        await setBackgroundFromPath(picked)
      }
    } catch (error) {
      toast('error', '打开图片选择框失败', error instanceof Error ? error.message : String(error))
    } finally {
      setPicking(false)
    }
  }

  const handleUploadFile = async (file: File | undefined | null) => {
    if (!file) return
    if (file.type && !file.type.startsWith('image/')) {
      toast('error', '请选择图片文件', '支持 PNG、JPG、WebP、GIF、SVG、BMP 格式')
      return
    }
    await uploadBackgroundFile(file)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    void handleUploadFile(file)
  }

  return (
    <Card className="p-4">
      <SectionTitle
        title="外观与主题自定义"
        action={
          <Button size="sm" variant="ghost" onClick={() => void resetAppearance()}>
            <RotateCcw className="h-3.5 w-3.5" /> 恢复默认外观
          </Button>
        }
      />

      <div className="space-y-5">
        {/* 实时效果微缩预览 */}
        <div className="relative overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg)]">
          {bgPreview.active ? (
            <div className="pointer-events-none absolute inset-0 overflow-hidden">
              <div className="absolute inset-0" style={bgPreview.imageStyle} />
              <div className="absolute inset-0" style={bgPreview.overlayStyle} />
            </div>
          ) : null}
          <div className="relative z-10 p-3.5">
            <div className="mb-2.5 flex items-center justify-between border-b border-[var(--border)] pb-2">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--accent)]" />
                <span className="text-xs font-medium text-[var(--text-strong)]">界面效果实时预览</span>
              </div>
              <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                {hasAnyBackground
                  ? `底图 ${appearance.backgroundOpacity}% · 面板 ${appearance.panelOpacity}%`
                  : `纯色主题 · 强调色对比预览`}
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="panel p-3">
                <div className="text-xs font-semibold text-[var(--text-strong)]">毛玻璃面板示例</div>
                <div className="mt-1 text-[11px] text-[var(--muted)]">
                  拖动下方滑块或切换色板，可即时查看透底与文字可读性。
                </div>
              </div>
              <div className="panel flex items-center justify-between gap-2 p-3">
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-[var(--text)]">主按钮与高亮色</div>
                  <div className="truncate text-[11px] text-[var(--faint)]">自动计算对比前景色</div>
                </div>
                <span className="shrink-0 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-fg)]">
                  提交更改
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* 基础主题 & 一键搭配方案 */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="基础主题">
            <div className="grid grid-cols-3 gap-1.5">
              {THEME_OPTIONS.map((item) => {
                const Icon = item.icon
                const active = theme === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void updateSettings({ theme: item.id })}
                    className={cn(
                      'focus-ring flex h-9 items-center justify-center gap-1.5 rounded-md border text-xs font-medium transition-colors',
                      active
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {item.label}
                  </button>
                )
              })}
            </div>
          </Field>

          <Field label="一键主题方案">
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {THEME_SCHEMES.map((scheme) => {
                const presetBg = BACKGROUND_PRESETS.find(
                  (item) => item.id === (scheme.appearance.backgroundImage ?? '')
                )
                const accent = scheme.appearance.accentColor || '#64748b'
                const selected =
                  theme === scheme.theme &&
                  appearance.backgroundImage === (scheme.appearance.backgroundImage ?? '') &&
                  appearance.accentColor === (scheme.appearance.accentColor ?? '') &&
                  appearance.customPaletteEnabled === Boolean(scheme.appearance.customPaletteEnabled)
                return (
                  <button
                    key={scheme.id}
                    type="button"
                    title={scheme.description}
                    onClick={() => void applyThemeScheme(scheme.theme, scheme.appearance)}
                    className={cn(
                      'focus-ring flex items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors',
                      selected
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border)] bg-[var(--panel-soft)] hover:border-[var(--border-strong)]'
                    )}
                  >
                    <span
                      className="relative h-5 w-5 shrink-0 overflow-hidden rounded border border-[var(--border)]"
                      style={{ background: presetBg?.preview ?? 'var(--bg)' }}
                    >
                      <span
                        className="absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full border border-white/50"
                        style={{ backgroundColor: accent }}
                      />
                    </span>
                    <span className="truncate text-[11px] font-medium text-[var(--text)]">
                      {scheme.name}
                    </span>
                  </button>
                )
              })}
            </div>
          </Field>
        </div>

        {/* 背景底图与磨砂 */}
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3.5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <ImageIcon className="h-3.5 w-3.5 text-[var(--accent)]" />
              自定义背景底图
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="secondary" loading={picking} onClick={() => void handleNativePick()}>
                <ImageIcon className="h-3.5 w-3.5" /> 选择本地图片
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="h-3.5 w-3.5" /> 上传图片
              </Button>
              {hasAnyBackground ? (
                <Button size="sm" variant="ghost" onClick={() => void clearBackground()}>
                  <Trash2 className="h-3.5 w-3.5" /> 清除底图
                </Button>
              ) : null}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,.svg,.webp,.png,.jpg,.jpeg,.gif,.bmp"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  void handleUploadFile(file)
                }}
              />
            </div>
          </div>

          <div
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={cn(
              'mb-3 rounded-md border border-dashed px-3 py-2.5 text-center text-xs transition-colors',
              dragging
                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                : 'border-[var(--border-strong)] bg-[var(--panel)] text-[var(--muted)]'
            )}
          >
            {hasCustomImage
              ? `当前使用本地底图：${appearance.backgroundImage}（可拖放新图片替换）`
              : '支持将 PNG / JPG / WebP / GIF / SVG 图片直接拖放到此处设为背景底图'}
          </div>

          {/* 内置氛围预设 */}
          <div className="mb-3.5">
            <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">内置背景预设</div>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
              {BACKGROUND_PRESETS.map((preset) => {
                const active = appearance.backgroundImage === preset.id
                return (
                  <button
                    key={preset.id || 'none'}
                    type="button"
                    onClick={() => {
                      if (!preset.id) {
                        void clearBackground()
                      } else {
                        void updateAppearance({ backgroundImage: preset.id }, { saveNow: true })
                      }
                    }}
                    className={cn(
                      'focus-ring group overflow-hidden rounded-md border text-left transition-all',
                      active
                        ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]'
                        : 'border-[var(--border)] hover:border-[var(--border-strong)]'
                    )}
                  >
                    <div
                      className="relative h-10 w-full"
                      style={{ background: preset.preview }}
                    >
                      {active ? (
                        <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)]">
                          <Check className="h-2.5 w-2.5" />
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate bg-[var(--panel)] px-1.5 py-1 text-center text-[11px] text-[var(--text)]">
                      {preset.label}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 填充方式与滑块调节 */}
          <div className="mb-3.5">
            <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">底图填充方式</div>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {FIT_OPTIONS.map((fit) => {
                const active = appearance.backgroundFit === fit.id
                return (
                  <button
                    key={fit.id}
                    type="button"
                    onClick={() => void updateAppearance({ backgroundFit: fit.id }, { saveNow: true })}
                    className={cn(
                      'focus-ring h-8 rounded-md border text-xs font-medium transition-colors',
                      active
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                    )}
                  >
                    {fit.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
            <SliderRow
              label="底图不透明度"
              value={appearance.backgroundOpacity}
              min={0}
              max={100}
              unit="%"
              disabled={!hasAnyBackground}
              onChange={(val) => void updateAppearance({ backgroundOpacity: val })}
            />
            <SliderRow
              label="底图模糊度"
              value={appearance.backgroundBlur}
              min={0}
              max={32}
              unit="px"
              disabled={!hasAnyBackground}
              onChange={(val) => void updateAppearance({ backgroundBlur: val })}
            />
            <SliderRow
              label="背景遮罩浓度"
              value={appearance.backgroundOverlayOpacity}
              min={0}
              max={90}
              unit="%"
              disabled={!hasAnyBackground}
              onChange={(val) => void updateAppearance({ backgroundOverlayOpacity: val })}
            />
            <SliderRow
              label="面板不透明度"
              value={appearance.panelOpacity}
              min={35}
              max={100}
              unit="%"
              onChange={(val) => void updateAppearance({ panelOpacity: val })}
            />
            <SliderRow
              label="毛玻璃模糊度"
              value={appearance.panelBlur}
              min={0}
              max={24}
              unit="px"
              onChange={(val) => void updateAppearance({ panelBlur: val })}
            />
          </div>
        </div>

        {/* 强调色 & 自定义调色盘 */}
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3.5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <Palette className="h-3.5 w-3.5 text-[var(--accent)]" />
              主题配色自定义
            </div>
            <div className="flex items-center gap-2 text-xs text-[var(--muted)]">
              <Sparkles className="h-3.5 w-3.5" />
              <span>已同步全局按钮与高亮色</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
            <Field label="预设强调色">
              <div className="flex flex-wrap items-center gap-1.5">
                {ACCENT_PRESETS.map((preset) => {
                  const active = appearance.accentColor.toLowerCase() === preset.color.toLowerCase()
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      title={preset.label}
                      onClick={() => void updateAppearance({ accentColor: preset.color }, { saveNow: true })}
                      className={cn(
                        'focus-ring flex h-8 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors',
                        active
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                          : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                      )}
                    >
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-black/15"
                        style={{
                          backgroundColor: preset.color || fallbackTokens.accent,
                          opacity: preset.color ? 1 : 0.4
                        }}
                      />
                      {preset.label}
                    </button>
                  )
                })}
              </div>
            </Field>

            <ColorFieldRow
              label="自定义强调色（Hex）"
              value={appearance.accentColor}
              fallbackHex={fallbackTokens.accent}
              placeholder="默认（跟随主题）"
              onChange={(hex, saveNow) => void updateAppearance({ accentColor: hex }, { saveNow })}
            />
          </div>

          <div className="mt-3.5 flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel)] px-3.5 py-2.5">
            <div>
              <div className="text-xs font-medium text-[var(--text)]">自定义完整底色色板</div>
              <div className="text-[11px] text-[var(--muted)]">
                分别覆盖窗口背景、卡片底色、文字与边框颜色，自动推算柔和辅助色阶。
              </div>
            </div>
            <Switch
              checked={appearance.customPaletteEnabled}
              onCheckedChange={(checked) => {
                const patch = checked
                  ? {
                      customPaletteEnabled: true,
                      bgColor: appearance.bgColor || fallbackTokens.bg,
                      panelColor: appearance.panelColor || fallbackTokens.panel,
                      textColor: appearance.textColor || fallbackTokens.text,
                      borderColor: appearance.borderColor || fallbackTokens.border
                    }
                  : { customPaletteEnabled: false }
                void updateAppearance(patch, { saveNow: true })
              }}
            />
          </div>

          {appearance.customPaletteEnabled ? (
            <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
              <ColorFieldRow
                label="窗口背景色"
                value={appearance.bgColor}
                fallbackHex={fallbackTokens.bg}
                onChange={(hex, saveNow) => void updateAppearance({ bgColor: hex }, { saveNow })}
              />
              <ColorFieldRow
                label="卡片/面板底色"
                value={appearance.panelColor}
                fallbackHex={fallbackTokens.panel}
                onChange={(hex, saveNow) => void updateAppearance({ panelColor: hex }, { saveNow })}
              />
              <ColorFieldRow
                label="主文字颜色"
                value={appearance.textColor}
                fallbackHex={fallbackTokens.text}
                onChange={(hex, saveNow) => void updateAppearance({ textColor: hex }, { saveNow })}
              />
              <ColorFieldRow
                label="边框线颜色"
                value={appearance.borderColor}
                fallbackHex={fallbackTokens.border}
                onChange={(hex, saveNow) => void updateAppearance({ borderColor: hex }, { saveNow })}
              />
            </div>
          ) : null}
        </div>
      </div>
    </Card>
  )
}
