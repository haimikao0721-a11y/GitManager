import type { CSSProperties } from 'react'
import type { MessageKey } from '@/lib/i18n'
import type { AppearanceSettings, BackgroundFit, Theme } from '@/types/api'

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  backgroundImage: '',
  backgroundOpacity: 45,
  backgroundBlur: 0,
  backgroundFit: 'cover',
  backgroundScale: 100,
  backgroundPositionX: 50,
  backgroundPositionY: 50,
  backgroundMuted: true,
  backgroundVolume: 50,
  backgroundOverlayOpacity: 35,
  panelOpacity: 84,
  panelBlur: 12,
  accentColor: '',
  customPaletteEnabled: false,
  bgColor: '',
  panelColor: '',
  textColor: '',
  borderColor: ''
}

interface BaseThemeTokens {
  scheme: 'dark' | 'light'
  bg: string
  bgElevated: string
  panel: string
  panelSolid: string
  panelSoft: string
  panelHover: string
  inputBg: string
  border: string
  borderStrong: string
  text: string
  textStrong: string
  muted: string
  faint: string
  accent: string
  accentStrong: string
  accentFg: string
}

const BASE_THEME_TOKENS: Record<Theme, BaseThemeTokens> = {
  dark: {
    scheme: 'dark',
    bg: '#0f1013',
    bgElevated: '#14161a',
    panel: '#191b20',
    panelSolid: '#1c1e24',
    panelSoft: '#212329',
    panelHover: '#272a32',
    inputBg: '#131519',
    border: '#2c2f37',
    borderStrong: '#3e424d',
    text: '#d4d7dd',
    textStrong: '#f3f4f6',
    muted: '#8b909a',
    faint: '#636872',
    accent: '#eceef2',
    accentStrong: '#ffffff',
    accentFg: '#111214'
  },
  light: {
    scheme: 'light',
    bg: '#f5f5f7',
    bgElevated: '#fbfbfc',
    panel: '#ffffff',
    panelSolid: '#ffffff',
    panelSoft: '#f1f2f5',
    panelHover: '#e7e9ee',
    inputBg: '#ffffff',
    border: '#e4e6eb',
    borderStrong: '#cfd3dc',
    text: '#2c3038',
    textStrong: '#111318',
    muted: '#646a76',
    faint: '#8e95a2',
    accent: '#18191c',
    accentStrong: '#09090b',
    accentFg: '#fafafa'
  },
  sepia: {
    scheme: 'light',
    bg: '#f1ece1',
    bgElevated: '#ebe4d5',
    panel: '#f8f4ec',
    panelSolid: '#faf7f0',
    panelSoft: '#ede6d7',
    panelHover: '#e4dccb',
    inputBg: '#fcf9f3',
    border: '#ddd4c1',
    borderStrong: '#c8bca4',
    text: '#383128',
    textStrong: '#231e18',
    muted: '#6c6254',
    faint: '#928776',
    accent: '#423528',
    accentStrong: '#2d241b',
    accentFg: '#faf7f0'
  }
}

export interface BackgroundPreset {
  id: string
  labelKey: MessageKey
  tone: 'dark' | 'light' | 'neutral'
  preview: string
  backgroundImage: string
  backgroundSize?: string
}

export const BACKGROUND_PRESETS: BackgroundPreset[] = [
  {
    id: '',
    labelKey: 'bgPresetNone',
    tone: 'neutral',
    preview: 'linear-gradient(135deg, var(--panel-soft), var(--panel))',
    backgroundImage: 'none'
  },
  {
    id: 'preset:aurora',
    labelKey: 'bgPresetAurora',
    tone: 'dark',
    preview:
      'radial-gradient(circle at 18% 22%, rgba(56,189,248,0.65), transparent 52%), radial-gradient(circle at 82% 28%, rgba(168,85,247,0.62), transparent 54%), radial-gradient(circle at 50% 85%, rgba(16,185,129,0.48), transparent 55%), #0c1220',
    backgroundImage:
      'radial-gradient(circle at 18% 22%, rgba(56,189,248,0.58), transparent 48%), radial-gradient(circle at 82% 26%, rgba(168,85,247,0.55), transparent 52%), radial-gradient(circle at 52% 84%, rgba(16,185,129,0.42), transparent 54%), linear-gradient(135deg, #0b1120 0%, #151934 55%, #0d1b26 100%)'
  },
  {
    id: 'preset:ocean',
    labelKey: 'bgPresetOcean',
    tone: 'dark',
    preview:
      'radial-gradient(circle at 20% 80%, rgba(14,165,233,0.6), transparent 55%), radial-gradient(circle at 85% 20%, rgba(37,99,235,0.65), transparent 55%), #081224',
    backgroundImage:
      'radial-gradient(circle at 18% 82%, rgba(6,182,212,0.46), transparent 52%), radial-gradient(circle at 82% 18%, rgba(59,130,246,0.52), transparent 50%), linear-gradient(155deg, #070f1d 0%, #0d213d 52%, #081526 100%)'
  },
  {
    id: 'preset:sunset',
    labelKey: 'bgPresetSunset',
    tone: 'dark',
    preview:
      'radial-gradient(circle at 25% 25%, rgba(251,146,60,0.65), transparent 55%), radial-gradient(circle at 80% 75%, rgba(244,63,94,0.6), transparent 55%), #1e131a',
    backgroundImage:
      'radial-gradient(circle at 24% 24%, rgba(251,146,60,0.52), transparent 50%), radial-gradient(circle at 78% 76%, rgba(244,63,94,0.48), transparent 52%), linear-gradient(135deg, #1b1016 0%, #2a1822 50%, #1a131f 100%)'
  },
  {
    id: 'preset:sakura',
    labelKey: 'bgPresetSakura',
    tone: 'light',
    preview:
      'radial-gradient(circle at 22% 24%, rgba(244,114,182,0.55), transparent 52%), radial-gradient(circle at 80% 78%, rgba(251,191,36,0.42), transparent 54%), #fdf2f8',
    backgroundImage:
      'radial-gradient(circle at 20% 22%, rgba(244,114,182,0.42), transparent 50%), radial-gradient(circle at 80% 78%, rgba(253,186,116,0.38), transparent 52%), linear-gradient(135deg, #fdf4f7 0%, #f8eaf3 52%, #fcf6ee 100%)'
  },
  {
    id: 'preset:grid',
    labelKey: 'bgPresetGrid',
    tone: 'neutral',
    preview:
      'linear-gradient(rgba(148,163,184,0.22) 1px, transparent 1px), linear-gradient(90deg, rgba(148,163,184,0.22) 1px, transparent 1px), #111622',
    backgroundImage:
      'radial-gradient(circle at 50% 25%, rgba(99,102,241,0.28), transparent 60%), linear-gradient(rgba(148,163,184,0.12) 1px, transparent 1px), linear-gradient(90deg, rgba(148,163,184,0.12) 1px, transparent 1px)',
    backgroundSize: '100% 100%, 28px 28px, 28px 28px'
  }
]

export interface AccentPreset {
  labelKey: MessageKey
  color: string
}

export const ACCENT_PRESETS: AccentPreset[] = [
  { labelKey: 'accentDefault', color: '' },
  { labelKey: 'accentSky', color: '#3b82f6' },
  { labelKey: 'accentCyan', color: '#06b6d4' },
  { labelKey: 'accentEmerald', color: '#10b981' },
  { labelKey: 'accentAmber', color: '#f59e0b' },
  { labelKey: 'accentRose', color: '#f43f5e' },
  { labelKey: 'accentViolet', color: '#8b5cf6' },
  { labelKey: 'accentPink', color: '#ec4899' }
]

export interface ThemeSchemePreset {
  id: string
  nameKey: MessageKey
  descriptionKey: MessageKey
  theme: Theme
  appearance: Partial<AppearanceSettings>
}

export const THEME_SCHEMES: ThemeSchemePreset[] = [
  {
    id: 'default-dark',
    nameKey: 'schemeClassicName',
    descriptionKey: 'schemeClassicDesc',
    theme: 'dark',
    appearance: { ...DEFAULT_APPEARANCE }
  },
  {
    id: 'aurora-glass',
    nameKey: 'schemeAuroraName',
    descriptionKey: 'schemeAuroraDesc',
    theme: 'dark',
    appearance: {
      backgroundImage: 'preset:aurora',
      backgroundOpacity: 75,
      backgroundBlur: 4,
      backgroundFit: 'cover',
      backgroundOverlayOpacity: 25,
      panelOpacity: 74,
      panelBlur: 16,
      accentColor: '#38bdf8',
      customPaletteEnabled: true,
      bgColor: '#0b1020',
      panelColor: '#131b31',
      textColor: '#e2e8f0',
      borderColor: '#334155'
    }
  },
  {
    id: 'ocean-night',
    nameKey: 'schemeOceanName',
    descriptionKey: 'schemeOceanDesc',
    theme: 'dark',
    appearance: {
      backgroundImage: 'preset:ocean',
      backgroundOpacity: 80,
      backgroundBlur: 2,
      backgroundFit: 'cover',
      backgroundOverlayOpacity: 20,
      panelOpacity: 80,
      panelBlur: 14,
      accentColor: '#06b6d4',
      customPaletteEnabled: true,
      bgColor: '#07101f',
      panelColor: '#0e1b30',
      textColor: '#dbeafe',
      borderColor: '#1e3a5f'
    }
  },
  {
    id: 'amber-noir',
    nameKey: 'schemeAmberName',
    descriptionKey: 'schemeAmberDesc',
    theme: 'dark',
    appearance: {
      backgroundImage: 'preset:sunset',
      backgroundOpacity: 55,
      backgroundBlur: 6,
      backgroundFit: 'cover',
      backgroundOverlayOpacity: 40,
      panelOpacity: 86,
      panelBlur: 12,
      accentColor: '#f59e0b',
      customPaletteEnabled: true,
      bgColor: '#141112',
      panelColor: '#1e191a',
      textColor: '#f3ede7',
      borderColor: '#3d312d'
    }
  },
  {
    id: 'sakura-light',
    nameKey: 'schemeSakuraName',
    descriptionKey: 'schemeSakuraDesc',
    theme: 'light',
    appearance: {
      backgroundImage: 'preset:sakura',
      backgroundOpacity: 85,
      backgroundBlur: 2,
      backgroundFit: 'cover',
      backgroundOverlayOpacity: 10,
      panelOpacity: 78,
      panelBlur: 14,
      accentColor: '#ec4899',
      customPaletteEnabled: true,
      bgColor: '#fdf6f9',
      panelColor: '#ffffff',
      textColor: '#32262e',
      borderColor: '#ecd7e2'
    }
  },
  {
    id: 'sepia-warm',
    nameKey: 'schemeSepiaName',
    descriptionKey: 'schemeSepiaDesc',
    theme: 'sepia',
    appearance: {
      backgroundImage: '',
      backgroundOpacity: 45,
      backgroundBlur: 0,
      backgroundFit: 'cover',
      backgroundOverlayOpacity: 25,
      panelOpacity: 96,
      panelBlur: 0,
      accentColor: '#b45309',
      customPaletteEnabled: false,
      bgColor: '',
      panelColor: '',
      textColor: '',
      borderColor: ''
    }
  }
]

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

export function normalizeHex(raw: string | undefined): string {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return ''
  if (/^#[0-9a-f]{6}$/.test(value)) return value
  if (/^#[0-9a-f]{3}$/.test(value)) {
    return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`
  }
  return ''
}

export function normalizeAppearance(raw?: Partial<AppearanceSettings> | null): AppearanceSettings {
  const fit = raw?.backgroundFit
  const normalizedFit: BackgroundFit =
    fit === 'contain' || fit === 'fill' || fit === 'tile' ? fit : 'cover'
  return {
    backgroundImage: (raw?.backgroundImage ?? '').trim(),
    backgroundOpacity: clamp(
      Math.round(raw?.backgroundOpacity ?? DEFAULT_APPEARANCE.backgroundOpacity),
      0,
      100
    ),
    backgroundBlur: clamp(
      Math.round(raw?.backgroundBlur ?? DEFAULT_APPEARANCE.backgroundBlur),
      0,
      32
    ),
    backgroundFit: normalizedFit,
    backgroundScale: clamp(
      Math.round(raw?.backgroundScale ?? DEFAULT_APPEARANCE.backgroundScale),
      50,
      200
    ),
    backgroundPositionX: clamp(
      Math.round(raw?.backgroundPositionX ?? DEFAULT_APPEARANCE.backgroundPositionX),
      0,
      100
    ),
    backgroundPositionY: clamp(
      Math.round(raw?.backgroundPositionY ?? DEFAULT_APPEARANCE.backgroundPositionY),
      0,
      100
    ),
    backgroundMuted: raw?.backgroundMuted ?? DEFAULT_APPEARANCE.backgroundMuted,
    backgroundVolume: clamp(
      Math.round(raw?.backgroundVolume ?? DEFAULT_APPEARANCE.backgroundVolume),
      0,
      100
    ),
    backgroundOverlayOpacity: clamp(
      Math.round(raw?.backgroundOverlayOpacity ?? DEFAULT_APPEARANCE.backgroundOverlayOpacity),
      0,
      90
    ),
    panelOpacity: clamp(Math.round(raw?.panelOpacity ?? DEFAULT_APPEARANCE.panelOpacity), 0, 100),
    panelBlur: clamp(Math.round(raw?.panelBlur ?? DEFAULT_APPEARANCE.panelBlur), 0, 24),
    accentColor: normalizeHex(raw?.accentColor),
    customPaletteEnabled: Boolean(raw?.customPaletteEnabled),
    bgColor: normalizeHex(raw?.bgColor),
    panelColor: normalizeHex(raw?.panelColor),
    textColor: normalizeHex(raw?.textColor),
    borderColor: normalizeHex(raw?.borderColor)
  }
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const norm = normalizeHex(hex)
  if (!norm) return null
  return {
    r: parseInt(norm.slice(1, 3), 16),
    g: parseInt(norm.slice(3, 5), 16),
    b: parseInt(norm.slice(5, 7), 16)
  }
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0')
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`
}

function rgbaString(hex: string, alpha: number): string {
  const rgb = hexToRgb(hex)
  if (!rgb) return hex
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${clamp(alpha, 0, 1).toFixed(3)})`
}

function mixHex(a: string, b: string, weightB: number): string {
  const rgbA = hexToRgb(a)
  const rgbB = hexToRgb(b)
  if (!rgbA || !rgbB) return a
  const w = clamp(weightB, 0, 1)
  return rgbToHex(
    rgbA.r + (rgbB.r - rgbA.r) * w,
    rgbA.g + (rgbB.g - rgbA.g) * w,
    rgbA.b + (rgbB.b - rgbA.b) * w
  )
}

function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex)
  if (!rgb) return 0
  const channel = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b)
}

function contrastForeground(hex: string): string {
  return relativeLuminance(hex) > 0.42 ? '#111214' : '#ffffff'
}

const OVERRIDE_CSS_VARS = [
  '--bg',
  '--bg-elevated',
  '--panel',
  '--panel-solid',
  '--panel-soft',
  '--panel-hover',
  '--input-bg',
  '--border',
  '--border-strong',
  '--text',
  '--text-strong',
  '--muted',
  '--faint',
  '--accent',
  '--accent-strong',
  '--accent-fg',
  '--accent-soft',
  '--accent-border',
  '--panel-blur'
] as const

export function resolveBaseThemeSwitch(
  _targetTheme: Theme,
  rawAppearance?: Partial<AppearanceSettings> | null
): AppearanceSettings {
  const current = normalizeAppearance(rawAppearance)
  return {
    ...current,
    customPaletteEnabled: false
  }
}

export function applyThemeAndAppearance(
  theme: Theme,
  rawAppearance?: Partial<AppearanceSettings> | null
): void {
  const root = document.documentElement
  const base = BASE_THEME_TOKENS[theme] ?? BASE_THEME_TOKENS.dark
  const appearance = normalizeAppearance(rawAppearance)

  for (const key of OVERRIDE_CSS_VARS) {
    root.style.removeProperty(key)
  }

  const hasBackground = Boolean(appearance.backgroundImage)
  const paletteActive = appearance.customPaletteEnabled
  const effectiveBg = paletteActive && appearance.bgColor ? appearance.bgColor : base.bg
  const effectivePanel = paletteActive && appearance.panelColor ? appearance.panelColor : base.panel
  const effectiveText = paletteActive && appearance.textColor ? appearance.textColor : base.text
  const effectiveBorder =
    paletteActive && appearance.borderColor ? appearance.borderColor : base.border
  const isLightEffective = relativeLuminance(effectivePanel) > 0.45

  // Keep semantic tokens (--success/--danger/--diff/--shadow) synced with effective surface brightness
  const semanticTheme: Theme = paletteActive
    ? isLightEffective
      ? theme === 'sepia'
        ? 'sepia'
        : 'light'
      : 'dark'
    : theme
  root.classList.toggle('dark', semanticTheme === 'dark')
  root.classList.remove('sepia')
  root.dataset.theme = semanticTheme

  root.style.colorScheme = isLightEffective ? 'light' : 'dark'
  const themeMeta = document.querySelector('meta[name="theme-color"]')
  if (themeMeta) themeMeta.setAttribute('content', effectiveBg)

  const panelAlpha = hasBackground ? appearance.panelOpacity / 100 : 1
  const elevatedAlpha = panelAlpha
  const softAlpha = hasBackground
    ? panelAlpha === 0
      ? 0
      : Math.min(1, panelAlpha * 0.85 + 0.05)
    : 1
  const hoverAlpha = hasBackground
    ? panelAlpha === 0
      ? 0.08
      : Math.min(1, panelAlpha * 0.85 + 0.12)
    : 1
  const inputAlpha = hasBackground
    ? panelAlpha === 0
      ? 0.05
      : Math.min(1, panelAlpha * 0.9 + 0.06)
    : 1
  const solidAlpha = hasBackground ? Math.max(0.94, panelAlpha) : 1
  const blurActive = hasBackground && appearance.panelBlur > 0 && panelAlpha < 0.99

  root.style.setProperty('--panel-blur', blurActive ? `blur(${appearance.panelBlur}px)` : 'none')

  if (paletteActive || hasBackground || panelAlpha < 1) {
    const elevatedHex =
      paletteActive && appearance.panelColor
        ? mixHex(effectivePanel, effectiveBg, 0.35)
        : base.bgElevated
    const softHex =
      paletteActive && appearance.panelColor
        ? mixHex(
            effectivePanel,
            isLightEffective ? '#000000' : '#ffffff',
            isLightEffective ? 0.045 : 0.055
          )
        : base.panelSoft
    const hoverHex =
      paletteActive && appearance.panelColor
        ? mixHex(
            effectivePanel,
            isLightEffective ? '#000000' : '#ffffff',
            isLightEffective ? 0.085 : 0.1
          )
        : base.panelHover
    const inputHex =
      paletteActive && appearance.panelColor
        ? mixHex(effectivePanel, effectiveBg, 0.45)
        : base.inputBg

    root.style.setProperty('--bg', effectiveBg)
    root.style.setProperty('--bg-elevated', rgbaString(elevatedHex, elevatedAlpha))
    root.style.setProperty('--panel', rgbaString(effectivePanel, panelAlpha))
    root.style.setProperty('--panel-solid', rgbaString(effectivePanel, solidAlpha))
    root.style.setProperty('--panel-soft', rgbaString(softHex, softAlpha))
    root.style.setProperty('--panel-hover', rgbaString(hoverHex, hoverAlpha))
    root.style.setProperty('--input-bg', rgbaString(inputHex, inputAlpha))
  }

  if (paletteActive && appearance.textColor) {
    const strongText = mixHex(effectiveText, isLightEffective ? '#000000' : '#ffffff', 0.45)
    const mutedText = mixHex(effectiveText, effectivePanel, 0.34)
    const faintText = mixHex(effectiveText, effectivePanel, 0.52)
    root.style.setProperty('--text', effectiveText)
    root.style.setProperty('--text-strong', strongText)
    root.style.setProperty('--muted', mutedText)
    root.style.setProperty('--faint', faintText)
  }

  if (paletteActive && appearance.borderColor) {
    const strongBorder = mixHex(
      effectiveBorder,
      isLightEffective ? '#000000' : '#ffffff',
      isLightEffective ? 0.16 : 0.18
    )
    root.style.setProperty('--border', effectiveBorder)
    root.style.setProperty('--border-strong', strongBorder)
  }

  if (appearance.accentColor) {
    const accent = appearance.accentColor
    const strong = mixHex(accent, isLightEffective ? '#000000' : '#ffffff', 0.18)
    const fg = contrastForeground(accent)
    root.style.setProperty('--accent', accent)
    root.style.setProperty('--accent-strong', strong)
    root.style.setProperty('--accent-fg', fg)
    root.style.setProperty('--accent-soft', rgbaString(accent, isLightEffective ? 0.11 : 0.16))
    root.style.setProperty('--accent-border', rgbaString(accent, isLightEffective ? 0.32 : 0.38))
  }
}

export interface OpaqueTerminalChromeStyle extends CSSProperties {
  '--bg': string
  '--bg-elevated': string
  '--panel': string
  '--panel-solid': string
  '--panel-soft': string
  '--panel-hover': string
  '--input-bg': string
  '--border': string
  '--border-strong': string
  '--text': string
  '--text-strong': string
  '--muted': string
  '--faint': string
  '--accent': string
  '--accent-strong': string
  '--accent-fg': string
  '--accent-soft': string
  '--accent-border': string
  '--panel-blur': string
}

/**
 * Resolve the terminal chrome tokens to fully opaque colors so the header and
 * tab bar do not inherit global panel opacity, backdrop blur, or the background
 * image. The terminal content opacity is controlled separately.
 */
export function resolveOpaqueTerminalChrome(
  theme: Theme,
  rawAppearance?: Partial<AppearanceSettings> | null
): OpaqueTerminalChromeStyle {
  const base = BASE_THEME_TOKENS[theme] ?? BASE_THEME_TOKENS.dark
  const appearance = normalizeAppearance(rawAppearance)
  const paletteActive = appearance.customPaletteEnabled
  const background = paletteActive && appearance.bgColor ? appearance.bgColor : base.bg
  const panel = paletteActive && appearance.panelColor ? appearance.panelColor : base.panel
  const text = paletteActive && appearance.textColor ? appearance.textColor : base.text
  const border = paletteActive && appearance.borderColor ? appearance.borderColor : base.border
  const light = relativeLuminance(panel) > 0.45
  const shade = light ? '#000000' : '#ffffff'

  const elevated =
    paletteActive && appearance.panelColor ? mixHex(panel, background, 0.35) : base.bgElevated
  const soft =
    paletteActive && appearance.panelColor
      ? mixHex(panel, shade, light ? 0.045 : 0.055)
      : base.panelSoft
  const hover =
    paletteActive && appearance.panelColor
      ? mixHex(panel, shade, light ? 0.085 : 0.1)
      : base.panelHover
  const inputBg =
    paletteActive && appearance.panelColor ? mixHex(panel, background, 0.45) : base.inputBg
  const textStrong =
    paletteActive && appearance.textColor ? mixHex(text, shade, 0.45) : base.textStrong
  const muted = paletteActive && appearance.textColor ? mixHex(text, panel, 0.34) : base.muted
  const faint = paletteActive && appearance.textColor ? mixHex(text, panel, 0.52) : base.faint
  const borderStrong =
    paletteActive && appearance.borderColor
      ? mixHex(border, shade, light ? 0.16 : 0.18)
      : base.borderStrong
  const accent = appearance.accentColor || base.accent

  return {
    '--bg': background,
    '--bg-elevated': elevated,
    '--panel': panel,
    '--panel-solid': panel,
    '--panel-soft': soft,
    '--panel-hover': hover,
    '--input-bg': inputBg,
    '--border': border,
    '--border-strong': borderStrong,
    '--text': text,
    '--text-strong': textStrong,
    '--muted': muted,
    '--faint': faint,
    '--accent': accent,
    '--accent-strong': mixHex(accent, shade, 0.18),
    '--accent-fg': contrastForeground(accent),
    '--accent-soft': mixHex(panel, accent, light ? 0.12 : 0.16),
    '--accent-border': mixHex(panel, accent, light ? 0.32 : 0.38),
    '--panel-blur': 'none',
    colorScheme: light ? 'light' : 'dark'
  }
}

export type BackgroundKind = 'image' | 'video' | 'web'
export type BackgroundEmbedProvider = 'instagram' | 'tiktok' | 'youtube' | 'vimeo' | 'bilibili'

export interface BackgroundEmbedInfo {
  url: string
  provider?: BackgroundEmbedProvider
  allowSameOrigin?: boolean
  allow?: string
}

export interface ResolvedBackground {
  active: boolean
  kind: BackgroundKind
  url: string
  imageStyle: CSSProperties
  mediaStyle: CSSProperties
  overlayStyle: CSSProperties
  allowSameOrigin?: boolean
  allow?: string
  muted: boolean
  volume: number
}

const MEDIA_EMBED_ALLOW = 'autoplay; encrypted-media; picture-in-picture; fullscreen'

export function resolveBackgroundEmbed(source: string): BackgroundEmbedInfo {
  if (!isRemoteBackground(source)) return { url: source }
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return { url: source }
  }
  const host = url.hostname.toLowerCase()
  const path = url.pathname

  if (host === 'instagram.com' || host.endsWith('.instagram.com') || host === 'instagr.am') {
    const match = path.match(/^\/(p|reel|tv)\/([A-Za-z0-9_-]+)/)
    if (match) {
      return {
        url: `https://www.instagram.com/${match[1]}/${match[2]}/embed/`,
        provider: 'instagram',
        allowSameOrigin: true,
        allow: MEDIA_EMBED_ALLOW
      }
    }
  }

  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
    const match = path.match(/\/video\/(\d+)/)
    if (match) {
      return {
        url: `https://www.tiktok.com/embed/v2/${match[1]}`,
        provider: 'tiktok',
        allowSameOrigin: true,
        allow: MEDIA_EMBED_ALLOW
      }
    }
  }

  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
    let id: string
    if (host === 'youtu.be') {
      id = path.split('/').filter(Boolean)[0] ?? ''
    } else if (path === '/watch') {
      id = url.searchParams.get('v') ?? ''
    } else {
      const match = path.match(/^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]+)/)
      id = match?.[1] ?? ''
    }
    if (/^[A-Za-z0-9_-]{6,}$/.test(id)) {
      return {
        url: `https://www.youtube.com/embed/${id}?autoplay=1&mute=1&loop=1&playlist=${id}&controls=0&modestbranding=1&rel=0&playsinline=1`,
        provider: 'youtube',
        allowSameOrigin: true,
        allow: MEDIA_EMBED_ALLOW
      }
    }
  }

  if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
    const match = path.match(/\/(?:video\/)?(\d+)/)
    if (match) {
      return {
        url: `https://player.vimeo.com/video/${match[1]}?autoplay=1&muted=1&loop=1&background=1`,
        provider: 'vimeo',
        allowSameOrigin: true,
        allow: MEDIA_EMBED_ALLOW
      }
    }
  }

  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    const match = path.match(/\/video\/((?:BV[A-Za-z0-9]+)|(?:av\d+))/i)
    const videoId = match?.[1] ?? url.searchParams.get('bvid') ?? ''
    if (videoId) {
      const param = /^av/i.test(videoId) ? `aid=${videoId.slice(2)}` : `bvid=${videoId}`
      return {
        url: `https://player.bilibili.com/player.html?${param}&autoplay=1&danmaku=0&high_quality=1`,
        provider: 'bilibili',
        allowSameOrigin: true,
        allow: MEDIA_EMBED_ALLOW
      }
    }
  }

  return { url: source }
}

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.webm', '.ogv', '.ogg'])
const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.avif'
])

export function isRemoteBackground(source: string): boolean {
  const lower = source.toLowerCase()
  return lower.startsWith('http://') || lower.startsWith('https://')
}

export function isTwitterUrl(source: string): boolean {
  if (!isRemoteBackground(source)) return false
  try {
    const host = new URL(source).hostname.toLowerCase()
    return (
      host === 'x.com' ||
      host.endsWith('.x.com') ||
      host === 'twitter.com' ||
      host.endsWith('.twitter.com')
    )
  } catch {
    return false
  }
}

export function isSocialStatusUrl(source: string): boolean {
  if (!isTwitterUrl(source)) return false
  try {
    return /\/status\/\d+/.test(new URL(source).pathname)
  } catch {
    return false
  }
}

function urlMediaExtension(url: URL): string {
  const path = url.pathname
  const dot = path.lastIndexOf('.')
  if (dot >= 0) return path.slice(dot).toLowerCase()

  // Twitter media URLs use query-based formats, e.g.
  // https://pbs.twimg.com/media/abc?format=jpg&name=4096x4096
  for (const key of ['format', 'fm', 'ext', 'mime', 'type']) {
    const value = url.searchParams.get(key)
    if (!value) continue
    const normalized = value.toLowerCase().split('/').pop()?.replace(/^\./, '') ?? ''
    if (normalized) return `.${normalized}`
  }
  return ''
}

export function backgroundKind(source: string): BackgroundKind {
  if (!source || source.startsWith('preset:')) return 'image'
  if (!isRemoteBackground(source)) {
    const dot = source.lastIndexOf('.')
    const ext = dot >= 0 ? source.slice(dot).toLowerCase() : ''
    if (VIDEO_EXTENSIONS.has(ext)) return 'video'
    if (IMAGE_EXTENSIONS.has(ext)) return 'image'
    return 'image'
  }

  let url: URL
  try {
    url = new URL(source)
  } catch {
    return 'web'
  }
  const ext = urlMediaExtension(url)
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (url.hostname.toLowerCase() === 'pbs.twimg.com' && url.pathname.startsWith('/media/')) {
    return 'image'
  }
  return 'web'
}

export function backgroundMediaUrl(source: string): string {
  if (!source || source.startsWith('preset:')) return ''
  if (isRemoteBackground(source)) return source
  if (typeof window !== 'undefined' && (window as any).__GIT_NATIVE_WEBVIEW2__) {
    return `https://media.local/${encodeURIComponent(source)}`
  }
  return `/api/background?file=${encodeURIComponent(source)}`
}

function cssUrl(url: string): string {
  return `url("${url.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`
}

export function resolveBackgroundStyles(
  theme: Theme,
  rawAppearance?: Partial<AppearanceSettings> | null
): ResolvedBackground {
  const appearance = normalizeAppearance(rawAppearance)
  const source = appearance.backgroundImage
  const inactive: ResolvedBackground = {
    active: false,
    kind: 'image',
    url: '',
    imageStyle: {},
    mediaStyle: {},
    overlayStyle: {},
    muted: true,
    volume: 50
  }
  if (!source) return inactive

  const preset = BACKGROUND_PRESETS.find((item) => item.id === source)
  const kind = backgroundKind(source)
  const embed = kind === 'web' ? resolveBackgroundEmbed(source) : null
  const url = embed ? embed.url : backgroundMediaUrl(source)
  let backgroundImage = ''
  let defaultSize = 'cover'
  if (preset && preset.id) {
    backgroundImage = preset.backgroundImage
    defaultSize = preset.backgroundSize ?? 'cover'
  } else if (kind === 'image') {
    backgroundImage = url ? cssUrl(url) : ''
  }

  if ((kind === 'image' && !backgroundImage) || (kind !== 'image' && !url)) {
    return inactive
  }

  let backgroundSize = defaultSize
  let backgroundRepeat = 'no-repeat'
  if (!preset?.backgroundSize) {
    if (appearance.backgroundFit === 'contain') backgroundSize = 'contain'
    else if (appearance.backgroundFit === 'fill') backgroundSize = '100% 100%'
    else if (appearance.backgroundFit === 'tile') {
      backgroundSize = 'auto'
      backgroundRepeat = 'repeat'
    } else {
      backgroundSize = 'cover'
    }
  } else if (appearance.backgroundFit === 'tile') {
    backgroundRepeat = 'repeat'
  }

  const base = BASE_THEME_TOKENS[theme] ?? BASE_THEME_TOKENS.dark
  const bgBase =
    appearance.customPaletteEnabled && appearance.bgColor ? appearance.bgColor : base.bg
  const blur = appearance.backgroundBlur
  const opacity = appearance.backgroundOpacity / 100
  const filter = blur > 0 ? `blur(${blur}px)` : undefined
  const zoom = appearance.backgroundScale / 100
  const offsetX = (appearance.backgroundPositionX - 50) / 100
  const offsetY = (appearance.backgroundPositionY - 50) / 100
  // Cover/fill are already cropped to the viewport, so background-position
  // can silently do nothing when the source aspect ratio matches the window.
  // Translate the layer instead and add enough overscan to avoid exposing gaps.
  const panMode = appearance.backgroundFit === 'cover' || appearance.backgroundFit === 'fill'
  const panScale = panMode ? 1 + 2 * Math.max(Math.abs(offsetX), Math.abs(offsetY)) : 1
  const effectiveScale = zoom * panScale * (blur > 0 ? 1.06 : 1)
  const panTranslate = panMode
    ? `translate(${(offsetX * 100).toFixed(3)}%, ${(offsetY * 100).toFixed(3)}%) `
    : ''
  const transform = `${panTranslate}scale(${effectiveScale.toFixed(3)})`
  const backgroundPosition = panMode
    ? 'center center'
    : `${appearance.backgroundPositionX}% ${appearance.backgroundPositionY}%`

  const imageStyle: CSSProperties =
    kind === 'image'
      ? {
          backgroundImage,
          backgroundSize,
          backgroundPosition,
          backgroundRepeat,
          opacity,
          filter,
          transform
        }
      : {}

  const mediaStyle: CSSProperties = {
    width: '100%',
    height: '100%',
    objectFit:
      appearance.backgroundFit === 'contain'
        ? 'contain'
        : appearance.backgroundFit === 'fill'
          ? 'fill'
          : 'cover',
    objectPosition: backgroundPosition,
    opacity,
    filter,
    transform,
    transformOrigin: 'center center'
  }

  const overlayStyle: CSSProperties = {
    backgroundColor: rgbaString(bgBase, appearance.backgroundOverlayOpacity / 100)
  }

  return {
    active: true,
    kind,
    url,
    imageStyle,
    mediaStyle,
    overlayStyle,
    allowSameOrigin: embed?.allowSameOrigin,
    allow: embed?.allow,
    muted: appearance.backgroundMuted,
    volume: appearance.backgroundVolume
  }
}

export function backgroundThumbnailStyle(source: string, theme: Theme): CSSProperties {
  if (!source) return { background: 'var(--panel-soft)' }
  const resolved = resolveBackgroundStyles(theme, {
    ...DEFAULT_APPEARANCE,
    backgroundImage: source,
    backgroundOpacity: 100,
    backgroundBlur: 0,
    backgroundOverlayOpacity: 0,
    backgroundFit: 'cover'
  })
  if (!resolved.active) return { background: 'var(--panel-soft)' }
  if (resolved.kind === 'image') return resolved.imageStyle
  return { background: 'linear-gradient(135deg, #111827, #334155)' }
}

export interface ImageThemeSuggestion {
  theme: Theme
  accentColor: string
  backgroundOverlayOpacity: number
  panelOpacity: number
  panelBlur: number
}

export async function extractThemeSuggestionFromBackground(
  source: string
): Promise<ImageThemeSuggestion | null> {
  if (!source) return null
  if (source === 'preset:aurora') {
    return {
      theme: 'dark',
      accentColor: '#38bdf8',
      backgroundOverlayOpacity: 24,
      panelOpacity: 74,
      panelBlur: 14
    }
  }
  if (source === 'preset:ocean') {
    return {
      theme: 'dark',
      accentColor: '#06b6d4',
      backgroundOverlayOpacity: 22,
      panelOpacity: 76,
      panelBlur: 14
    }
  }
  if (source === 'preset:sunset') {
    return {
      theme: 'dark',
      accentColor: '#f59e0b',
      backgroundOverlayOpacity: 32,
      panelOpacity: 78,
      panelBlur: 12
    }
  }
  if (source === 'preset:sakura') {
    return {
      theme: 'light',
      accentColor: '#ec4899',
      backgroundOverlayOpacity: 16,
      panelOpacity: 78,
      panelBlur: 14
    }
  }
  if (source === 'preset:grid') {
    return {
      theme: 'dark',
      accentColor: '#8b5cf6',
      backgroundOverlayOpacity: 28,
      panelOpacity: 78,
      panelBlur: 10
    }
  }
  if (backgroundKind(source) !== 'image') return null
  const imageUrl = backgroundMediaUrl(source)
  if (!imageUrl) return null

  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        const size = 36
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }
        ctx.drawImage(img, 0, 0, size, size)
        const data = ctx.getImageData(0, 0, size, size).data
        let lumSum = 0
        let count = 0
        let bestScore = -1
        let bestR = 59
        let bestG = 130
        let bestB = 246

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3]
          if (a < 40) continue
          const r = data[i]
          const g = data[i + 1]
          const b = data[i + 2]
          const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
          lumSum += lum
          count++
          const maxC = Math.max(r, g, b)
          const minC = Math.min(r, g, b)
          const sat = maxC === 0 ? 0 : (maxC - minC) / maxC
          const midLumBonus = 1 - Math.abs(lum - 0.52) * 1.4
          const score = sat * 1.6 + Math.max(0, midLumBonus) * 0.5
          if (score > bestScore && sat > 0.18) {
            bestScore = score
            bestR = r
            bestG = g
            bestB = b
          }
        }

        const avgLum = count > 0 ? lumSum / count : 0.4
        const theme: Theme = avgLum > 0.54 ? 'light' : 'dark'
        resolve({
          theme,
          accentColor: rgbToHex(bestR, bestG, bestB),
          backgroundOverlayOpacity: theme === 'light' ? 24 : 32,
          panelOpacity: 76,
          panelBlur: 14
        })
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = imageUrl
  })
}
