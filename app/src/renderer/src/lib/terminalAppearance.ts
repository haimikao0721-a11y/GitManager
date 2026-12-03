import type { ITheme } from '@xterm/xterm'
import type { TerminalAppearanceSettings, Theme } from '@/types/api'
import { normalizeHex } from '@/lib/appearance'
import { terminalColorScheme, terminalTheme } from '@/lib/terminalTheme'

export const DEFAULT_TERMINAL_APPEARANCE: TerminalAppearanceSettings = {
  fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  fontSize: 13,
  lineHeight: 1.2,
  opacity: 100,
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
  backgroundImage: ''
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
  const fontFamily = (raw?.fontFamily ?? '').trim() || DEFAULT_TERMINAL_APPEARANCE.fontFamily
  return {
    fontFamily,
    fontSize: clamp(
      Math.round(raw?.fontSize ?? DEFAULT_TERMINAL_APPEARANCE.fontSize),
      12,
      48
    ),
    lineHeight:
      Math.round(
        clamp(raw?.lineHeight ?? DEFAULT_TERMINAL_APPEARANCE.lineHeight, 1, 2) * 100
      ) / 100,
    opacity: clamp(
      Math.round(raw?.opacity ?? DEFAULT_TERMINAL_APPEARANCE.opacity),
      0,
      100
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
    backgroundImage: (raw?.backgroundImage ?? '').trim()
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
  const schemePalette = terminalColorScheme(appearance.colorScheme)
  const base = schemePalette ?? terminalTheme(theme)
  const background = appearance.background || base.background || '#0f1013'
  const palette = schemePalette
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
