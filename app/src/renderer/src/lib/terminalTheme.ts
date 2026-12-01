import type { ITheme } from '@xterm/xterm'
import type { Theme } from '@/types/api'

const DARK: ITheme = {
  background: '#0f1013',
  foreground: '#d4d7dd',
  cursor: '#f3f4f6',
  cursorAccent: '#0f1013',
  selectionBackground: '#3e424d',
  black: '#1c1e24',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e5e7eb',
  brightBlack: '#636872',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde68a',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#ffffff'
}

const LIGHT: ITheme = {
  background: '#ffffff',
  foreground: '#2c3038',
  cursor: '#18191c',
  cursorAccent: '#ffffff',
  selectionBackground: '#cfd3dc',
  black: '#111318',
  red: '#b91c1c',
  green: '#15803d',
  yellow: '#a16207',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#e5e7eb',
  brightBlack: '#646a76',
  brightRed: '#dc2626',
  brightGreen: '#16a34a',
  brightYellow: '#ca8a04',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#f8fafc'
}

const SEPIA: ITheme = {
  background: '#f8f4ec',
  foreground: '#383128',
  cursor: '#423528',
  cursorAccent: '#f8f4ec',
  selectionBackground: '#ddd4c1',
  black: '#231e18',
  red: '#9f2b2b',
  green: '#3f6b3a',
  yellow: '#8a641f',
  blue: '#335c81',
  magenta: '#6d4b7a',
  cyan: '#2f6f72',
  white: '#ede6d7',
  brightBlack: '#6c6254',
  brightRed: '#b33a3a',
  brightGreen: '#4f7f49',
  brightYellow: '#a77924',
  brightBlue: '#416f99',
  brightMagenta: '#815a90',
  brightCyan: '#3b8588',
  brightWhite: '#faf7f0'
}

export function terminalTheme(theme: Theme): ITheme {
  if (theme === 'light') return LIGHT
  if (theme === 'sepia') return SEPIA
  return DARK
}
