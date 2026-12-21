import type { ITheme } from '@xterm/xterm'
import type { TerminalAppearanceSettings, Theme } from '@/types/api'
import { normalizeHex } from '@/lib/appearance'
import { terminalColorScheme, terminalTheme } from '@/lib/terminalTheme'
import { normalizeTerminalSkinSetting, resolveActiveTerminalSkin } from '@/lib/terminalSkins'

export const FONT_SIZE_MIN = 12
export const FONT_SIZE_MAX = 24
export const LETTER_SPACING_MIN = -2
export const LETTER_SPACING_MAX = 4

export const DEFAULT_TERMINAL_APPEARANCE: TerminalAppearanceSettings = {
  fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  fontSize: 13,
  lineHeight: 1.2,
  letterSpacing: 0,
  opacity: 100,
  scrollback: 8000,
  colorScheme: '',
  foreground: '',
  background: '',
  cursor: '',
  selectionBackground: '',
  ansiRed: '',
  ansiGreen: '',
  ansiYellow: '',
  ansiBlue: '',
  ansiMagenta: '',
  ansiCyan: '',
  backgroundImage: '',
  skin: 'auto',
  skinMotion: true
}

const GENERIC_FONT_FAMILIES = new Set([
  'monospace',
  'sans-serif',
  'serif',
  'ui-monospace',
  'system-ui'
])

export function normalizeFontFamilyStack(raw?: string | null): string {
  const cleaned = (raw ?? '').replace(/[;{}<>\r\n]/g, '').trim()
  if (!cleaned) return DEFAULT_TERMINAL_APPEARANCE.fontFamily
  const parts = cleaned
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const lower = item.toLowerCase()
      if (GENERIC_FONT_FAMILIES.has(lower)) return lower
      if (
        (item.startsWith("'") && item.endsWith("'")) ||
        (item.startsWith('"') && item.endsWith('"'))
      ) {
        return item
      }
      return /\s/.test(item) ? `'${item.replace(/'/g, '')}'` : item
    })
  if (parts.length === 0) return DEFAULT_TERMINAL_APPEARANCE.fontFamily
  const normalizedSet = new Set(
    parts.map((item) => item.replace(/^['"]|['"]$/g, '').toLowerCase())
  )
  if (!normalizedSet.has('monospace') && !normalizedSet.has('ui-monospace')) {
    if (!normalizedSet.has('consolas')) {
      parts.push('Consolas')
    }
    parts.push('monospace')
  }
  return parts.join(', ').slice(0, 160)
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function isLightColor(hex: string): boolean {
  const normalized = normalizeHex(hex)
  if (!normalized) return false
  const r = parseInt(normalized.slice(1, 3), 16) / 255
  const g = parseInt(normalized.slice(3, 5), 16) / 255
  const b = parseInt(normalized.slice(5, 7), 16) / 255
  const channel = (value: number) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b) > 0.42
}

export function normalizeTerminalAppearance(
  raw?: Partial<TerminalAppearanceSettings> | null
): TerminalAppearanceSettings {
  const fontFamily = normalizeFontFamilyStack(raw?.fontFamily)
  return {
    fontFamily,
    fontSize: clamp(
      Math.round(raw?.fontSize ?? DEFAULT_TERMINAL_APPEARANCE.fontSize),
      FONT_SIZE_MIN,
      FONT_SIZE_MAX
    ),
    lineHeight:
      Math.round(
        clamp(raw?.lineHeight ?? DEFAULT_TERMINAL_APPEARANCE.lineHeight, 1, 2) * 100
      ) / 100,
    letterSpacing: clamp(
      Math.round(raw?.letterSpacing ?? DEFAULT_TERMINAL_APPEARANCE.letterSpacing),
      LETTER_SPACING_MIN,
      LETTER_SPACING_MAX
    ),
    opacity: clamp(
      Math.round(raw?.opacity ?? DEFAULT_TERMINAL_APPEARANCE.opacity),
      0,
      100
    ),
    scrollback: clamp(
      Math.round(raw?.scrollback ?? DEFAULT_TERMINAL_APPEARANCE.scrollback),
      1000,
      100000
    ),
    colorScheme: (raw?.colorScheme ?? '').trim().toLowerCase(),
    foreground: normalizeHex(raw?.foreground),
    background: normalizeHex(raw?.background),
    cursor: normalizeHex(raw?.cursor),
    selectionBackground: normalizeHex(raw?.selectionBackground),
    ansiRed: normalizeHex(raw?.ansiRed),
    ansiGreen: normalizeHex(raw?.ansiGreen),
    ansiYellow: normalizeHex(raw?.ansiYellow),
    ansiBlue: normalizeHex(raw?.ansiBlue),
    ansiMagenta: normalizeHex(raw?.ansiMagenta),
    ansiCyan: normalizeHex(raw?.ansiCyan),
    backgroundImage: (raw?.backgroundImage ?? '').trim(),
    skin: normalizeTerminalSkinSetting(raw?.skin),
    skinMotion: raw?.skinMotion !== false
  }
}

export function transparentColorHex(hex: string): string {
  const normalized = normalizeHex(hex) || '#0f1013'
  return `${normalized}00`
}

function brightenHex(hex: string, amount = 0.2): string {
  const normalized = normalizeHex(hex)
  if (!normalized) return hex
  const r = parseInt(normalized.slice(1, 3), 16)
  const g = parseInt(normalized.slice(3, 5), 16)
  const b = parseInt(normalized.slice(5, 7), 16)
  const lift = (channel: number) =>
    Math.min(255, Math.round(channel + (255 - channel) * amount))
      .toString(16)
      .padStart(2, '0')
  return `#${lift(r)}${lift(g)}${lift(b)}`
}

export function colorWithAlpha(hex: string, alpha: number): string {
  const normalized = normalizeHex(hex)
  if (!normalized) return `rgba(0, 0, 0, ${clamp(alpha, 0, 1)})`
  const r = parseInt(normalized.slice(1, 3), 16)
  const g = parseInt(normalized.slice(3, 5), 16)
  const b = parseInt(normalized.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`
}

export function terminalAppearanceIsDefault(
  appearance?: Partial<TerminalAppearanceSettings> | null
): boolean {
  const normalized = normalizeTerminalAppearance(appearance)
  return (Object.keys(DEFAULT_TERMINAL_APPEARANCE) as Array<keyof TerminalAppearanceSettings>).every(
    (key) => normalized[key] === DEFAULT_TERMINAL_APPEARANCE[key]
  )
}

export function resolveTerminalTheme(
  appearance: TerminalAppearanceSettings,
  theme: Theme
): ITheme {
  // A seasonal skin temporarily takes over the base palette. Explicit
  // per-color overrides on the appearance settings still win below.
  const skin = resolveActiveTerminalSkin(appearance.skin).definition
  const skinPalette = skin?.theme ?? null
  const schemePalette = terminalColorScheme(appearance.colorScheme)
  const base = skinPalette ?? schemePalette ?? terminalTheme(theme)
  const background = appearance.background || base.background || '#0f1013'
  const palette = skinPalette
    ? skinPalette
    : schemePalette
      ? schemePalette
      : appearance.background
        ? terminalTheme(isLightColor(background) ? 'light' : 'dark')
        : base
  const red = appearance.ansiRed || palette.red
  const green = appearance.ansiGreen || palette.green
  const yellow = appearance.ansiYellow || palette.yellow
  const blue = appearance.ansiBlue || palette.blue
  const magenta = appearance.ansiMagenta || palette.magenta
  const cyan = appearance.ansiCyan || palette.cyan

  return {
    ...palette,
    background,
    foreground: appearance.foreground || palette.foreground || '#d4d7dd',
    cursor: appearance.cursor || palette.cursor || '#ffffff',
    cursorAccent: background,
    selectionBackground:
      appearance.selectionBackground || palette.selectionBackground || '#3e424d',
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    brightRed: appearance.ansiRed ? brightenHex(appearance.ansiRed) : palette.brightRed,
    brightGreen: appearance.ansiGreen ? brightenHex(appearance.ansiGreen) : palette.brightGreen,
    brightYellow: appearance.ansiYellow ? brightenHex(appearance.ansiYellow) : palette.brightYellow,
    brightBlue: appearance.ansiBlue ? brightenHex(appearance.ansiBlue) : palette.brightBlue,
    brightMagenta: appearance.ansiMagenta ? brightenHex(appearance.ansiMagenta) : palette.brightMagenta,
    brightCyan: appearance.ansiCyan ? brightenHex(appearance.ansiCyan) : palette.brightCyan
  }
}
