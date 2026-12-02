import { useEffect, useRef, useState, type DragEvent } from 'react'
import {
  AlertTriangle,
  BookmarkPlus,
  Check,
  Eye,
  FolderGit2,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Leaf,
  Link2,
  Moon,
  Palette,
  RotateCcw,
  Settings2,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  Wand2
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import type { BackgroundFit, Theme } from '@/types/api'
import {
  ACCENT_PRESETS,
  BACKGROUND_PRESETS,
  THEME_SCHEMES,
  backgroundKind,
  backgroundThumbnailStyle,
  extractThemeSuggestionFromBackground,
  isRemoteBackground,
  isSocialStatusUrl,
  isTwitterUrl,
  normalizeAppearance,
  normalizeHex,
  resolveBackgroundEmbed,
  resolveBackgroundStyles,
  type BackgroundEmbedProvider
} from '@/lib/appearance'
import { BackgroundMedia } from '@/components/BackgroundMedia'
import { Button, Card, Field, Input, SectionTitle, Switch } from '@/components/ui'
import { TerminalAppearanceSettings } from '@/components/TerminalAppearanceSettings'
import { TerminalPreview } from '@/components/TerminalPreview'
import { normalizeTerminalAppearance } from '@/lib/terminalAppearance'
import { cn } from '@/lib/utils'

const PREVIEW_TABS = [
  { id: 'workspace', label: '工作区' },
  { id: 'dialog', label: '弹窗' },
  { id: 'terminal', label: '终端' }
] as const

type PreviewScene = (typeof PREVIEW_TABS)[number]['id']

const THEME_OPTIONS: Array<{ id: Theme; label: string; desc: string; icon: typeof Moon }> = [
  { id: 'dark', label: '深色', desc: '高对比中性暗色', icon: Moon },
  { id: 'light', label: '浅色', desc: '清爽高亮日间模式', icon: Sun },
  { id: 'sepia', label: '护眼', desc: '柔和暖米纸感', icon: Leaf }
]

const FIT_OPTIONS: Array<{ id: BackgroundFit; label: string }> = [
  { id: 'cover', label: '铺满裁剪' },
  { id: 'contain', label: '完整适应' },
  { id: 'fill', label: '拉伸填充' },
  { id: 'tile', label: '平铺纹理' }
]

const EMBED_PROVIDER_LABELS: Record<BackgroundEmbedProvider, string> = {
  instagram: 'Instagram',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  vimeo: 'Vimeo',
  bilibili: 'Bilibili'
}

interface SliderRowProps {
  label: string
  value: number
  min: number
  max: number
  unit: string
  disabled?: boolean
  hint?: string
  onChange: (value: number) => void
}

function SliderRow({ label, value, min, max, unit, disabled, hint, onChange }: SliderRowProps) {
  return (
    <div className={cn('space-y-1.5', disabled && 'pointer-events-none opacity-50')}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-[var(--text)]">
          {label}
          {hint ? <span className="ml-1.5 text-[10px] font-normal text-[var(--faint)]">{hint}</span> : null}
        </span>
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
          <Button size="sm" variant="ghost" title="恢复默认" onClick={() => onChange('', true)}>
            重置
          </Button>
        ) : null}
      </div>
    </Field>
  )
}

export function ThemePage() {
  const config = useAppStore((state) => state.config)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const switchBaseTheme = useAppStore((state) => state.switchBaseTheme)
  const updateAppearance = useAppStore((state) => state.updateAppearance)
  const setBackgroundFromPath = useAppStore((state) => state.setBackgroundFromPath)
  const uploadBackgroundFile = useAppStore((state) => state.uploadBackgroundFile)
  const clearBackground = useAppStore((state) => state.clearBackground)
  const applyThemeScheme = useAppStore((state) => state.applyThemeScheme)
  const saveThemeCombo = useAppStore((state) => state.saveThemeCombo)
  const applyThemeCombo = useAppStore((state) => state.applyThemeCombo)
  const deleteThemeCombo = useAppStore((state) => state.deleteThemeCombo)
  const resetAppearance = useAppStore((state) => state.resetAppearance)
  const toast = useAppStore((state) => state.toast)

  const [dragging, setDragging] = useState(false)
  const [picking, setPicking] = useState(false)
  const [matching, setMatching] = useState(false)
  const [preserveBgOnScheme, setPreserveBgOnScheme] = useState(true)
  const [comboName, setComboName] = useState('')
  const [savingCombo, setSavingCombo] = useState(false)
  const [previewScene, setPreviewScene] = useState<PreviewScene>('workspace')
  const [backgroundUrlDraft, setBackgroundUrlDraft] = useState('')
  const [resolvingUrl, setResolvingUrl] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const theme: Theme = config?.settings.theme ?? 'dark'
  const appearance = normalizeAppearance(config?.settings.appearance)
  const terminalAppearance = normalizeTerminalAppearance(
    config?.settings.terminalAppearance
  )
  const savedCombos = config?.settings.themeCombos ?? []
  const bgPreview = resolveBackgroundStyles(theme, appearance)
  const currentBackgroundKind = backgroundKind(appearance.backgroundImage)
  const hasVideoBackground = currentBackgroundKind === 'video'
  const hasCustomBackground = Boolean(
    appearance.backgroundImage && !appearance.backgroundImage.startsWith('preset:')
  )
  const hasAnyBackground = Boolean(appearance.backgroundImage)
  const canMatchBackground = hasAnyBackground && currentBackgroundKind === 'image'

  useEffect(() => {
    setBackgroundUrlDraft(
      isRemoteBackground(appearance.backgroundImage) ? appearance.backgroundImage : ''
    )
  }, [appearance.backgroundImage])

  const currentBgLabel = !hasAnyBackground
    ? '无背景'
    : hasCustomBackground
      ? currentBackgroundKind === 'video'
        ? '自定义视频'
        : currentBackgroundKind === 'web'
          ? '网页动态壁纸'
          : '自定义底图'
      : BACKGROUND_PRESETS.find((item) => item.id === appearance.backgroundImage)?.label ?? '内置背景'

  const fallbackTokens =
    theme === 'light'
      ? { bg: '#f5f5f7', panel: '#ffffff', text: '#2c3038', border: '#e4e6eb', accent: '#3b82f6' }
      : theme === 'sepia'
        ? { bg: '#f1ece1', panel: '#f8f4ec', text: '#383128', border: '#ddd4c1', accent: '#b45309' }
        : { bg: '#0f1013', panel: '#191b20', text: '#d4d7dd', border: '#2c2f37', accent: '#3b82f6' }

  const activeScheme = THEME_SCHEMES.find(
    (scheme) =>
      theme === scheme.theme &&
      appearance.backgroundImage === (scheme.appearance.backgroundImage ?? '') &&
      appearance.accentColor === (scheme.appearance.accentColor ?? '') &&
      appearance.customPaletteEnabled === Boolean(scheme.appearance.customPaletteEnabled)
  )

  const themeLabel = THEME_OPTIONS.find((item) => item.id === theme)?.label ?? '深色'
  const modeSummary = activeScheme
    ? `方案 · ${activeScheme.name}`
    : appearance.customPaletteEnabled
      ? `${themeLabel} · 自定义色板`
      : `${themeLabel} · 标准模式`

  const handleNativePick = async () => {
    setPicking(true)
    try {
      const picked = await window.api.pickFile([], true)
      if (picked) {
        await setBackgroundFromPath(picked)
      }
    } catch (error) {
      toast('error', '打开媒体选择框失败', error instanceof Error ? error.message : String(error))
    } finally {
      setPicking(false)
    }
  }

  const handleUploadFile = async (file: File | undefined | null) => {
    if (!file) return
    const allowedFile =
      file.type.startsWith('image/') ||
      file.type.startsWith('video/') ||
      /\.(png|jpe?g|webp|avif|gif|bmp|svg|mp4|m4v|webm|ogv|ogg)$/i.test(file.name)
    if (!allowedFile) {
      toast(
        'error',
        '请选择图片或视频文件',
        '支持 PNG、JPG、WebP、AVIF、GIF、SVG、BMP、MP4、WebM、OGV 格式'
      )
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

  const applyBackgroundUrl = async () => {
    const value = backgroundUrlDraft.trim()
    if (!value || resolvingUrl) return
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      toast('error', '背景 URL 格式不正确')
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      toast('error', '背景 URL 仅支持 http / https')
      return
    }
    if (isTwitterUrl(value) && !isSocialStatusUrl(value)) {
      toast(
        'error',
        '请使用 X/Twitter 帖子链接',
        '链接需要包含 /status/<帖子 ID>，例如 https://x.com/user/status/123'
      )
      return
    }
    setResolvingUrl(true)
    try {
      const social = isSocialStatusUrl(value)
      let resolvedUrl = value
      let title = ''
      if (social) {
        const media = await window.api.resolveBackgroundUrl(value)
        resolvedUrl = media.url
        title = media.title ?? ''
      }
      await updateAppearance({ backgroundImage: resolvedUrl }, { saveNow: true })
      toast(
        'success',
        social ? '已解析并应用帖子媒体' : '动态壁纸已应用',
        social ? title.slice(0, 100) : undefined
      )
    } catch (error) {
      toast(
        'error',
        '无法导入该链接',
        error instanceof Error ? error.message : String(error)
      )
    } finally {
      setResolvingUrl(false)
    }
  }

  const backgroundEmbed = backgroundUrlDraft.trim()
    ? resolveBackgroundEmbed(backgroundUrlDraft)
    : null
  const backgroundUrlHint = !backgroundUrlDraft.trim()
    ? '支持图片/GIF、视频直链、X/Twitter 帖子、Instagram/TikTok/YouTube/Vimeo/Bilibili 链接和可嵌入网页'
    : isSocialStatusUrl(backgroundUrlDraft)
      ? 'X/Twitter 帖子：会自动解析为帖子内的 GIF/视频；解析服务由第三方提供'
      : isTwitterUrl(backgroundUrlDraft)
        ? '这是 X/Twitter 页面；请使用具体帖子链接（包含 /status/...）'
        : backgroundKind(backgroundUrlDraft) === 'video'
          ? '检测为视频直链，将静音循环播放'
          : backgroundKind(backgroundUrlDraft) === 'image'
            ? '检测为图片/GIF 直链'
            : backgroundEmbed?.provider
              ? `检测为 ${EMBED_PROVIDER_LABELS[backgroundEmbed.provider]} 链接，将使用内嵌播放器；部分内容可能要求登录`
              : '检测为网页壁纸；目标网站必须允许 iframe 嵌入，否则不会显示'

  const handleAutoMatchFromBackground = async () => {
    if (!appearance.backgroundImage) return
    setMatching(true)
    try {
      const suggestion = await extractThemeSuggestionFromBackground(appearance.backgroundImage)
      if (!suggestion) {
        toast('error', '无法分析当前底图配色')
        return
      }
      await applyThemeScheme(
        suggestion.theme,
        {
          accentColor: suggestion.accentColor,
          backgroundOverlayOpacity: suggestion.backgroundOverlayOpacity,
          panelOpacity: suggestion.panelOpacity,
          panelBlur: suggestion.panelBlur,
          customPaletteEnabled: false
        },
        { preserveBackground: true }
      )
    } finally {
      setMatching(false)
    }
  }

  const handleSaveCombo = async () => {
    const candidate = comboName.trim() || `${currentBgLabel} × ${themeLabel}`
    setSavingCombo(true)
    try {
      const ok = await saveThemeCombo(candidate)
      if (ok) setComboName('')
    } finally {
      setSavingCombo(false)
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-6xl px-6 py-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight text-[var(--text-strong)]">
                外观
              </h1>
              <span className="rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                {modeSummary}
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted)]">
              统一管理基础主题、预设视觉方案、动态背景、毛玻璃通透度与终端外观，支持实时预览。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => setActivePage('settings')}>
              <Settings2 className="h-3.5 w-3.5" /> 系统设置
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void resetAppearance()}>
              <RotateCcw className="h-3.5 w-3.5" /> 恢复默认主题
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
          {/* 左侧：独立主题配置 */}
          <div className="space-y-4">
            {/* 1. 基础主题与预设搭配（可自由与当前底图组合） */}
            <Card className="p-4">
              <SectionTitle
                title="背景 × 主题自由组合"
                action={
                  <span className="text-[11px] text-[var(--muted)]">
                    当前组合：<strong className="text-[var(--text-strong)]">{currentBgLabel}</strong> ×{' '}
                    <strong className="text-[var(--text-strong)]">{themeLabel}</strong>
                  </span>
                }
              />

              {appearance.customPaletteEnabled ? (
                <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 text-[var(--text-strong)]">
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    <span>
                      当前启用了自定义色板并覆盖了基础配色；点击下方「深色 / 浅色 / 护眼」将自动切回标准主题，且会保留你当前的背景底图。
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void updateAppearance({ customPaletteEnabled: false }, { saveNow: true })}
                  >
                    关闭自定义色板
                  </Button>
                </div>
              ) : null}

              <div className="space-y-4">
                <Field label="基础主题（保留当前背景，任意搭配）">
                  <div className="grid grid-cols-3 gap-2">
                    {THEME_OPTIONS.map((item) => {
                      const Icon = item.icon
                      const active = theme === item.id && !appearance.customPaletteEnabled
                      const isCurrentBase = theme === item.id
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => void switchBaseTheme(item.id)}
                          className={cn(
                            'focus-ring flex items-center gap-2 rounded-md border px-3 py-2 text-left transition-colors',
                            active
                              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                              : isCurrentBase
                                ? 'border-[var(--border-strong)] bg-[var(--panel-soft)] text-[var(--text)]'
                                : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                          )}
                        >
                          <Icon
                            className={cn(
                              'h-4 w-4 shrink-0',
                              active ? 'text-[var(--accent)]' : 'text-[var(--faint)]'
                            )}
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-semibold">{item.label}</div>
                            <div className="truncate text-[10.5px] text-[var(--faint)]">{item.desc}</div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </Field>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--text)]">主题配色与质感方案</span>
                    <div className="flex flex-wrap items-center gap-2">
                      {hasAnyBackground ? (
                        <>
                          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={preserveBgOnScheme}
                              onChange={(event) => setPreserveBgOnScheme(event.target.checked)}
                              className="h-3.5 w-3.5 accent-[var(--accent)]"
                            />
                            保留当前背景（仅套用配色）
                          </label>
                          {canMatchBackground ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={matching}
                              onClick={() => void handleAutoMatchFromBackground()}
                            >
                              <Wand2 className="h-3.5 w-3.5" /> 按底图自动配色
                            </Button>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {THEME_SCHEMES.map((scheme) => {
                      const presetBg = BACKGROUND_PRESETS.find(
                        (item) => item.id === (scheme.appearance.backgroundImage ?? '')
                      )
                      const accent = scheme.appearance.accentColor || '#64748b'
                      const selected = activeScheme?.id === scheme.id
                      return (
                        <button
                          key={scheme.id}
                          type="button"
                          onClick={() =>
                            void applyThemeScheme(scheme.theme, scheme.appearance, {
                              preserveBackground: hasAnyBackground && preserveBgOnScheme
                            })
                          }
                          className={cn(
                            'focus-ring flex items-center gap-2.5 rounded-md border p-2 text-left transition-colors',
                            selected
                              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                              : 'border-[var(--border)] bg-[var(--panel-soft)] hover:border-[var(--border-strong)]'
                          )}
                        >
                          <span
                            className="relative h-8 w-8 shrink-0 overflow-hidden rounded border border-[var(--border)]"
                            style={{ background: presetBg?.preview ?? 'var(--bg)' }}
                          >
                            <span
                              className="absolute bottom-1 right-1 h-2.5 w-2.5 rounded-full border border-white/60"
                              style={{ backgroundColor: accent }}
                            />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium text-[var(--text-strong)]">
                              {scheme.name}
                            </div>
                            <div className="truncate text-[10.5px] text-[var(--faint)]">
                              {scheme.description}
                            </div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* 我的组合收藏 */}
                <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-[var(--text-strong)]">
                      我的背景 + 主题组合（{savedCombos.length}）
                    </div>
                    <span className="text-[11px] text-[var(--muted)]">
                      收藏后切换其他壁纸或主题也不会丢失当前组合
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      value={comboName}
                      onChange={(event) => setComboName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void handleSaveCombo()
                      }}
                      placeholder={`组合名称（默认：${currentBgLabel} × ${themeLabel}）`}
                      className="min-w-[200px] flex-1"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      loading={savingCombo}
                      onClick={() => void handleSaveCombo()}
                    >
                      <BookmarkPlus className="h-3.5 w-3.5" /> 收藏当前组合
                    </Button>
                  </div>

                  {savedCombos.length > 0 ? (
                    <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {savedCombos.map((combo) => {
                        const comboBg = combo.appearance.backgroundImage
                        const comboPreset = BACKGROUND_PRESETS.find((item) => item.id === comboBg)
                        const swatchStyle = !comboBg
                          ? {
                              background:
                                combo.theme === 'light'
                                  ? '#f5f5f7'
                                  : combo.theme === 'sepia'
                                    ? '#f1ece1'
                                    : '#0f1013'
                            }
                          : comboPreset?.id
                            ? { background: comboPreset.preview }
                            : backgroundThumbnailStyle(comboBg, combo.theme)
                        const isActiveCombo =
                          theme === combo.theme &&
                          appearance.backgroundImage === combo.appearance.backgroundImage &&
                          appearance.panelOpacity === combo.appearance.panelOpacity &&
                          appearance.accentColor === combo.appearance.accentColor &&
                          appearance.customPaletteEnabled === combo.appearance.customPaletteEnabled
                        return (
                          <div
                            key={combo.id}
                            className={cn(
                              'flex items-center gap-2 rounded-md border p-1.5 transition-colors',
                              isActiveCombo
                                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                                : 'border-[var(--border)] bg-[var(--panel)] hover:border-[var(--border-strong)]'
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => void applyThemeCombo(combo)}
                              className="focus-ring flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              <span
                                className="relative h-8 w-10 shrink-0 overflow-hidden rounded border border-[var(--border)]"
                                style={swatchStyle}
                              >
                                <span
                                  className="absolute bottom-0.5 right-0.5 h-2.5 w-2.5 rounded-full border border-white/70"
                                  style={{ backgroundColor: combo.appearance.accentColor || '#64748b' }}
                                />
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium text-[var(--text-strong)]">
                                  {combo.name}
                                </div>
                                <div className="truncate text-[10.5px] text-[var(--faint)]">
                                  {combo.theme === 'dark' ? '深色' : combo.theme === 'light' ? '浅色' : '护眼'} · 面板 {combo.appearance.panelOpacity}%
                                </div>
                              </div>
                            </button>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 shrink-0 text-[var(--muted)] hover:text-[var(--danger)]"
                              aria-label={`删除组合 ${combo.name}`}
                              onClick={() => void deleteThemeCombo(combo.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              </div>
            </Card>

            {/* 2. 背景底图与毛玻璃 */}
            <Card className="p-4">
              <SectionTitle
                title="背景媒体与通透度"
                action={
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={picking}
                      onClick={() => void handleNativePick()}
                    >
                      <ImageIcon className="h-3.5 w-3.5" /> 选择本地媒体
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => fileInputRef.current?.click()}>
                      <Upload className="h-3.5 w-3.5" /> 上传媒体
                    </Button>
                    {hasAnyBackground ? (
                      <Button size="sm" variant="ghost" onClick={() => void clearBackground()}>
                        <Trash2 className="h-3.5 w-3.5" /> 清除背景
                      </Button>
                    ) : null}
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*,video/*,.svg,.webp,.avif,.png,.jpg,.jpeg,.gif,.bmp,.mp4,.m4v,.webm,.ogv,.ogg"
                      className="hidden"
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        void handleUploadFile(file)
                      }}
                    />
                  </div>
                }
              />

              <div className="space-y-4">
                <div
                  onDragOver={(event) => {
                    event.preventDefault()
                    setDragging(true)
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={handleDrop}
                  className={cn(
                    'break-all rounded-md border border-dashed px-3 py-2.5 text-center text-xs transition-colors',
                    dragging
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                      : 'border-[var(--border-strong)] bg-[var(--panel-soft)] text-[var(--muted)]'
                  )}
                >
                  {hasCustomBackground
                    ? `当前使用自定义背景：${appearance.backgroundImage}（可拖放图片或视频直接替换）`
                    : '支持拖放图片、GIF、MP4 / WebM 视频，或在下方粘贴动态壁纸 URL'}
                </div>

                <Field label="动态壁纸 URL">
                  <div className="flex items-center gap-2">
                    <Input
                      value={backgroundUrlDraft}
                      onChange={(event) => setBackgroundUrlDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void applyBackgroundUrl()
                      }}
                      placeholder="https://example.com/a.gif / a.mp4 / x.com/user/status/..."
                      className="code-font min-w-0 flex-1 text-[11px]"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={resolvingUrl}
                      onClick={() => void applyBackgroundUrl()}
                      disabled={
                        !backgroundUrlDraft.trim() ||
                        resolvingUrl ||
                        (isTwitterUrl(backgroundUrlDraft) &&
                          !isSocialStatusUrl(backgroundUrlDraft))
                      }
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      {isSocialStatusUrl(backgroundUrlDraft)
                        ? '解析并应用'
                        : isTwitterUrl(backgroundUrlDraft)
                          ? '需帖子链接'
                          : '应用'}
                    </Button>
                  </div>
                  <p className="mt-1 text-[10px] leading-4 text-[var(--faint)]">
                    {backgroundUrlHint}
                  </p>
                </Field>

                <div>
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
                            'focus-ring overflow-hidden rounded-md border text-left transition-all',
                            active
                              ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]'
                              : 'border-[var(--border)] hover:border-[var(--border-strong)]'
                          )}
                        >
                          <div className="relative h-10 w-full" style={{ background: preset.preview }}>
                            {active ? (
                              <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)]">
                                <Check className="h-2.5 w-2.5" />
                              </span>
                            ) : null}
                          </div>
                          <div className="truncate bg-[var(--panel-soft)] px-1.5 py-1 text-center text-[11px] text-[var(--text)]">
                            {preset.label}
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-[var(--muted)]">背景填充方式</div>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                    {FIT_OPTIONS.map((fit) => {
                      const active = appearance.backgroundFit === fit.id
                      return (
                        <button
                          key={fit.id}
                          type="button"
                          disabled={!hasAnyBackground}
                          onClick={() =>
                            void updateAppearance({ backgroundFit: fit.id }, { saveNow: true })
                          }
                          className={cn(
                            'focus-ring h-8 rounded-md border text-xs font-medium transition-colors disabled:opacity-50',
                            active
                              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                              : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                          )}
                        >
                          {fit.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-[11px] font-medium text-[var(--muted)]">背景大小与位置</div>
                  <div className="text-[10px] leading-4 text-[var(--faint)]">
                    覆盖 / 拉伸模式下移动位置会自动放大，避免边缘露底。
                  </div>
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
                    <SliderRow
                      label="背景缩放"
                      value={appearance.backgroundScale}
                      min={50}
                      max={200}
                      unit="%"
                      disabled={!hasAnyBackground}
                      onChange={(val) => void updateAppearance({ backgroundScale: val })}
                    />
                    <SliderRow
                      label="水平位置"
                      value={appearance.backgroundPositionX}
                      min={0}
                      max={100}
                      unit="%"
                      disabled={!hasAnyBackground}
                      onChange={(val) => void updateAppearance({ backgroundPositionX: val })}
                    />
                    <SliderRow
                      label="垂直位置"
                      value={appearance.backgroundPositionY}
                      min={0}
                      max={100}
                      unit="%"
                      disabled={!hasAnyBackground}
                      onChange={(val) => void updateAppearance({ backgroundPositionY: val })}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                  <SliderRow
                    label="背景不透明度"
                    value={appearance.backgroundOpacity}
                    min={0}
                    max={100}
                    unit="%"
                    disabled={!hasAnyBackground}
                    onChange={(val) => void updateAppearance({ backgroundOpacity: val })}
                  />
                  <SliderRow
                    label="背景模糊度"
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
                    hint={!hasAnyBackground ? '需先启用底图' : undefined}
                    value={appearance.panelOpacity}
                    min={0}
                    max={100}
                    unit="%"
                    disabled={!hasAnyBackground}
                    onChange={(val) => void updateAppearance({ panelOpacity: val })}
                  />
                  <SliderRow
                    label="毛玻璃模糊度"
                    hint={!hasAnyBackground ? '需先启用底图' : undefined}
                    value={appearance.panelBlur}
                    min={0}
                    max={24}
                    unit="px"
                    disabled={!hasAnyBackground}
                    onChange={(val) => void updateAppearance({ panelBlur: val })}
                  />
                </div>

                <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-xs font-medium text-[var(--text)]">背景声音</div>
                      <div className="text-[11px] text-[var(--muted)]">
                        仅对本地/远程视频背景生效；网页播放器声音由平台控制。
                      </div>
                    </div>
                    <Switch
                      checked={!appearance.backgroundMuted}
                      disabled={!hasVideoBackground}
                      onCheckedChange={(checked) =>
                        void updateAppearance({ backgroundMuted: !checked })
                      }
                    />
                  </div>
                  <div className="mt-3">
                    <SliderRow
                      label="音量"
                      value={appearance.backgroundVolume}
                      min={0}
                      max={100}
                      unit="%"
                      disabled={
                        appearance.backgroundMuted ||
                        !hasVideoBackground ||
                        !hasAnyBackground
                      }
                      onChange={(val) =>
                        void updateAppearance({ backgroundVolume: val })
                      }
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-[11px] text-[var(--muted)]">面板通透度快捷调节：</span>
                  {[
                    { label: '极透 20%', value: 20 },
                    { label: '通透 45%', value: 45 },
                    { label: '均衡 72%', value: 72 },
                    { label: '高可读 88%', value: 88 },
                    { label: '实底 100%', value: 100 }
                  ].map((item) => {
                    const active = appearance.panelOpacity === item.value
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={!hasAnyBackground}
                        onClick={() =>
                          void updateAppearance({ panelOpacity: item.value }, { saveNow: true })
                        }
                        className={cn(
                          'focus-ring rounded border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-45',
                          active
                            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                        )}
                      >
                        {item.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            </Card>

            {/* 3. 强调色与自定义调色盘 */}
            <Card className="p-4">
              <SectionTitle
                title="强调色与自定义色板"
                action={
                  <span className="inline-flex items-center gap-1 text-[11px] text-[var(--muted)]">
                    <Palette className="h-3.5 w-3.5 text-[var(--accent)]" /> 实时同步全局控件
                  </span>
                }
              />

              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                <Field label="预设强调色">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ACCENT_PRESETS.map((preset) => {
                      const active =
                        appearance.accentColor.toLowerCase() === preset.color.toLowerCase()
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          title={preset.label}
                          onClick={() =>
                            void updateAppearance({ accentColor: preset.color }, { saveNow: true })
                          }
                          className={cn(
                            'focus-ring flex h-8 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors',
                            active
                              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                              : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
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
                  onChange={(hex, saveNow) =>
                    void updateAppearance({ accentColor: hex }, { saveNow })
                  }
                />
              </div>

              <div className="mt-3.5 flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <div>
                  <div className="text-xs font-medium text-[var(--text)]">
                    自定义完整底色色板
                  </div>
                  <div className="text-[11px] text-[var(--muted)]">
                    独立覆盖窗口背景、卡片底色、文字与边框颜色，并自动推导语义与悬停色阶。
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
                    onChange={(hex, saveNow) =>
                      void updateAppearance({ panelColor: hex }, { saveNow })
                    }
                  />
                  <ColorFieldRow
                    label="主文字颜色"
                    value={appearance.textColor}
                    fallbackHex={fallbackTokens.text}
                    onChange={(hex, saveNow) =>
                      void updateAppearance({ textColor: hex }, { saveNow })
                    }
                  />
                  <ColorFieldRow
                    label="边框线颜色"
                    value={appearance.borderColor}
                    fallbackHex={fallbackTokens.border}
                    onChange={(hex, saveNow) =>
                      void updateAppearance({ borderColor: hex }, { saveNow })
                    }
                  />
                </div>
              ) : null}
            </Card>

            <TerminalAppearanceSettings onPreview={() => setPreviewScene('terminal')} />
          </div>

          {/* 右侧（窄屏顶部/宽屏吸顶）：实时主题预览 */}
          <div className="order-first xl:sticky xl:top-6 xl:order-none">
            <Card className="p-4">
              <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-[var(--text-strong)]">
                <Eye className="h-4 w-4 text-[var(--accent)]" />
                主题预览
              </div>
              <div className="mb-3 grid grid-cols-3 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-0.5 text-[11px]">
                {PREVIEW_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setPreviewScene(tab.id)}
                    className={cn(
                      'focus-ring rounded px-2 py-1 font-medium transition-colors',
                      previewScene === tab.id
                        ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                        : 'text-[var(--muted)] hover:text-[var(--text)]'
                    )}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {/* 模拟完整窗口微缩图 / 终端预览 */}
              {previewScene === 'terminal' ? (
                <TerminalPreview
                  appearance={terminalAppearance}
                  theme={theme}
                  className="h-[286px]"
                />
              ) : (
                <div className="relative overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg)] shadow-lg">
                {bgPreview.active ? (
                  <BackgroundMedia theme={theme} appearance={appearance} silent />
                ) : null}

                <div className="relative z-10 flex h-[286px] flex-col">
                  {/* Mini TitleBar */}
                  <div className="glass-surface flex h-8 shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--bg-elevated)] px-2.5">
                    <div className="flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-[var(--danger)]/75" />
                      <span className="h-2 w-2 rounded-full bg-[var(--warning)]/75" />
                      <span className="h-2 w-2 rounded-full bg-[var(--success)]/75" />
                      <span className="ml-1.5 flex items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-strong)]">
                        <GitBranch className="h-2.5 w-2.5 text-[var(--accent)]" />
                        git-switcher-v2
                      </span>
                    </div>
                    <span className="rounded bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                      main · HTTPS
                    </span>
                  </div>

                  {/* Mini Shell Body */}
                  <div className="flex min-h-0 flex-1">
                    {/* Mini Sidebar */}
                    <div className="glass-surface flex w-[104px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-elevated)] p-2">
                      <div className="mb-1.5 text-[10px] font-semibold text-[var(--faint)]">仓库</div>
                      <div className="space-y-1">
                        <div className="relative flex items-center gap-1.5 rounded bg-[var(--accent-soft)] px-1.5 py-1 text-[10.5px] font-medium text-[var(--text-strong)]">
                          <span className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r bg-[var(--accent)]" />
                          <FolderGit2 className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                          <span className="truncate">v2-core</span>
                        </div>
                        <div className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[10.5px] text-[var(--muted)]">
                          <FolderGit2 className="h-3 w-3 shrink-0 text-[var(--faint)]" />
                          <span className="truncate">docs-site</span>
                        </div>
                      </div>
                      <div className="mt-auto flex items-center justify-between border-t border-[var(--border)] pt-1.5 text-[9.5px] text-[var(--faint)]">
                        <span>默认账号</span>
                        <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                      </div>
                    </div>

                    {/* Mini Main */}
                    <div className="relative flex min-w-0 flex-1 flex-col gap-2 p-2.5">
                      {previewScene === 'workspace' ? (
                        <>
                          <div className="panel p-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-[var(--text-strong)]">
                                工作区变更
                              </span>
                              <span className="rounded border border-[var(--success-border)] bg-[var(--success-soft)] px-1.5 py-0.5 text-[9.5px] text-[var(--success)]">
                                身份一致
                              </span>
                            </div>
                            <div className="mt-2 space-y-1 text-[10px]">
                              <div className="rounded px-1.5 py-0.5 font-mono text-[var(--text)]" style={{ background: 'var(--diff-add-bg)' }}>
                                + appearance: glass &amp; palette
                              </div>
                              <div className="rounded px-1.5 py-0.5 font-mono text-[var(--muted)]" style={{ background: 'var(--diff-del-bg)' }}>
                                - static hardcoded theme
                              </div>
                            </div>
                          </div>

                          <div className="panel flex flex-1 flex-col justify-between p-2.5">
                            <div className="flex items-center gap-1.5 text-[10px]">
                              <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                              <span className="font-medium text-[var(--text-strong)]">feat/custom-theme</span>
                              <span className="ml-auto text-[var(--faint)]">刚刚</span>
                            </div>
                            <div className="flex items-center justify-between gap-1.5 pt-2">
                              <span className="rounded border border-[var(--border)] bg-[var(--panel-soft)] px-2 py-1 text-[10px] text-[var(--text)]">
                                暂存全部
                              </span>
                              <span className="rounded bg-[var(--accent)] px-2.5 py-1 text-[10px] font-medium text-[var(--accent-fg)]">
                                提交并推送
                              </span>
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="glass-surface my-auto rounded-lg border border-[var(--border-strong)] bg-[var(--panel-solid)] p-3 shadow-lg">
                          <div className="text-[11px] font-semibold text-[var(--text-strong)]">
                            切换仓库账号确认
                          </div>
                          <div className="mt-1 text-[10px] leading-4 text-[var(--muted)]">
                            检验弹窗实体背景、输入框对比度与状态提示色在当前主题下的可读性。
                          </div>
                          <div className="mt-2 rounded border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1 text-[10px] text-[var(--text)]">
                            git@github.com:owner/repo.git
                          </div>
                          <div className="mt-2.5 flex items-center justify-between">
                            <span className="inline-flex items-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-1.5 py-0.5 text-[9.5px] text-[var(--danger)]">
                              <AlertTriangle className="h-2.5 w-2.5" />
                              高危提示
                            </span>
                            <div className="flex gap-1.5">
                              <span className="rounded border border-[var(--border)] bg-[var(--panel-soft)] px-2 py-0.5 text-[10px] text-[var(--text)]">
                                取消
                              </span>
                              <span className="rounded bg-[var(--accent)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-fg)]">
                                确认
                              </span>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Mini Right Inspector */}
                    {previewScene === 'workspace' ? (
                      <div className="glass-surface flex w-[84px] shrink-0 flex-col border-l border-[var(--border)] bg-[var(--bg-elevated)] p-2">
                        <div className="text-[10px] font-semibold text-[var(--text-strong)]">详情</div>
                        <div className="mt-1.5 space-y-1 text-[9.5px] text-[var(--muted)]">
                          <div className="rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-1">
                            提交 3abd
                          </div>
                          <div className="truncate text-[var(--faint)]">文件树 265</div>
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
              )}

              {/* 实时参数摘要 */}
              <div className="mt-3 space-y-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--muted)]">基础模式</span>
                  <span className="font-medium text-[var(--text-strong)]">{themeLabel}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[var(--muted)]">自定义色板</span>
                  <span className="font-medium text-[var(--text-strong)]">
                    {appearance.customPaletteEnabled ? '已启用（覆盖基础色阶）' : '未启用'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[var(--muted)]">背景媒体</span>
                  <span className="max-w-[200px] truncate font-medium text-[var(--text-strong)]">
                    {hasAnyBackground
                      ? `${currentBgLabel} · ${appearance.backgroundOpacity}%`
                      : '无（纯色卡片 100% 不透明）'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[var(--muted)]">毛玻璃面板</span>
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--text-strong)]">
                    <Layers className="h-3 w-3 text-[var(--accent)]" />
                    {hasAnyBackground
                      ? `不透明度 ${appearance.panelOpacity}% · 模糊 ${appearance.panelBlur}px`
                      : '启用底图后自动激活'}
                  </span>
                </div>
              </div>
            </Card>
          </div>
        </div>
      </div>
    </div>
  )
}
