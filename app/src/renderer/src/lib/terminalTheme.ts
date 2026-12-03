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

export interface TerminalColorScheme {
  id: string
  nameZh: string
  nameEn: string
  theme: ITheme
}

const ONE_DARK: ITheme = {
  background: '#1e222a',
  foreground: '#abb2bf',
  cursor: '#528bff',
  cursorAccent: '#1e222a',
  selectionBackground: '#3e4451',
  black: '#1e222a',
  red: '#e06c75',
  green: '#98c379',
  yellow: '#e5c07b',
  blue: '#61afef',
  magenta: '#c678dd',
  cyan: '#56b6c2',
  white: '#abb2bf',
  brightBlack: '#5c6370',
  brightRed: '#ff7b86',
  brightGreen: '#b5e890',
  brightYellow: '#ffd68a',
  brightBlue: '#79c3ff',
  brightMagenta: '#e091ff',
  brightCyan: '#70d6e3',
  brightWhite: '#ffffff'
}

const TOKYO_NIGHT: ITheme = {
  background: '#1a1b26',
  foreground: '#c0caf5',
  cursor: '#c0caf5',
  cursorAccent: '#1a1b26',
  selectionBackground: '#33467c',
  black: '#15161e',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#a9b1d6',
  brightBlack: '#565f89',
  brightRed: '#ff8da3',
  brightGreen: '#b9f27c',
  brightYellow: '#ffc777',
  brightBlue: '#89b4fa',
  brightMagenta: '#cfa9ff',
  brightCyan: '#9ae2ff',
  brightWhite: '#ffffff'
}

const DRACULA: ITheme = {
  background: '#21222c',
  foreground: '#f8f8f2',
  cursor: '#f8f8f2',
  cursorAccent: '#21222c',
  selectionBackground: '#44475a',
  black: '#21222c',
  red: '#ff5555',
  green: '#50fa7b',
  yellow: '#f1fa8c',
  blue: '#bd93f9',
  magenta: '#ff79c6',
  cyan: '#8be9fd',
  white: '#f8f8f2',
  brightBlack: '#6272a4',
  brightRed: '#ff6e6e',
  brightGreen: '#69ff94',
  brightYellow: '#ffffa5',
  brightBlue: '#d6acff',
  brightMagenta: '#ff92df',
  brightCyan: '#a4ffff',
  brightWhite: '#ffffff'
}

const MONOKAI: ITheme = {
  background: '#1e1f1c',
  foreground: '#f8f8f2',
  cursor: '#ffd866',
  cursorAccent: '#1e1f1c',
  selectionBackground: '#49483e',
  black: '#272822',
  red: '#ff6188',
  green: '#a9dc76',
  yellow: '#ffd866',
  blue: '#78dce8',
  magenta: '#ab9df2',
  cyan: '#66d9ef',
  white: '#f8f8f2',
  brightBlack: '#75715e',
  brightRed: '#ff7da0',
  brightGreen: '#bdf08b',
  brightYellow: '#ffe58f',
  brightBlue: '#9ceaf3',
  brightMagenta: '#c2b6ff',
  brightCyan: '#8be9fd',
  brightWhite: '#ffffff'
}

const CATPPUCCIN: ITheme = {
  background: '#1e1e2e',
  foreground: '#cdd6f4',
  cursor: '#f5e0dc',
  cursorAccent: '#1e1e2e',
  selectionBackground: '#45475a',
  black: '#45475a',
  red: '#f38ba8',
  green: '#a6e3a1',
  yellow: '#f9e2af',
  blue: '#89b4fa',
  magenta: '#cba6f7',
  cyan: '#94e2d5',
  white: '#bac2de',
  brightBlack: '#6c7086',
  brightRed: '#ffa3bc',
  brightGreen: '#baf2b6',
  brightYellow: '#ffefc7',
  brightBlue: '#a3c7ff',
  brightMagenta: '#ddbdff',
  brightCyan: '#b0f2e7',
  brightWhite: '#ffffff'
}

const NORD: ITheme = {
  background: '#242933',
  foreground: '#eceff4',
  cursor: '#d8dee9',
  cursorAccent: '#242933',
  selectionBackground: '#434c5e',
  black: '#3b4252',
  red: '#bf616a',
  green: '#a3be8c',
  yellow: '#ebcb8b',
  blue: '#81a1c1',
  magenta: '#b48ead',
  cyan: '#88c0d0',
  white: '#e5e9f0',
  brightBlack: '#616e88',
  brightRed: '#d0777f',
  brightGreen: '#b7d1a0',
  brightYellow: '#f7dba1',
  brightBlue: '#93b6d8',
  brightMagenta: '#c9a4c2',
  brightCyan: '#9fd7e6',
  brightWhite: '#ffffff'
}

const SOLARIZED_DARK: ITheme = {
  background: '#002b36',
  foreground: '#93a1a1',
  cursor: '#93a1a1',
  cursorAccent: '#002b36',
  selectionBackground: '#073642',
  black: '#073642',
  red: '#dc322f',
  green: '#859900',
  yellow: '#b58900',
  blue: '#268bd2',
  magenta: '#d33682',
  cyan: '#2aa198',
  white: '#eee8d5',
  brightBlack: '#586e75',
  brightRed: '#cb4b16',
  brightGreen: '#9fb400',
  brightYellow: '#d6a400',
  brightBlue: '#4ea7e8',
  brightMagenta: '#ea599e',
  brightCyan: '#41c4ba',
  brightWhite: '#fdf6e3'
}

const GITHUB_LIGHT: ITheme = {
  background: '#ffffff',
  foreground: '#24292f',
  cursor: '#0969da',
  cursorAccent: '#ffffff',
  selectionBackground: '#dbeafe',
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#e13b47',
  brightGreen: '#1a7f37',
  brightYellow: '#bf8700',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f'
}

const VIBRANT_RAINBOW: ITheme = {
  background: '#0d1117',
  foreground: '#e6edf3',
  cursor: '#58a6ff',
  cursorAccent: '#0d1117',
  selectionBackground: '#264f78',
  black: '#21262d',
  red: '#ff5c7c',
  green: '#3ef095',
  yellow: '#ffd84d',
  blue: '#4da6ff',
  magenta: '#d27dff',
  cyan: '#36e6f5',
  white: '#e6edf3',
  brightBlack: '#7d8590',
  brightRed: '#ff809a',
  brightGreen: '#6effb3',
  brightYellow: '#ffe580',
  brightBlue: '#79c0ff',
  brightMagenta: '#e3a6ff',
  brightCyan: '#73f2ff',
  brightWhite: '#ffffff'
}

export const TERMINAL_COLOR_SCHEMES: TerminalColorScheme[] = [
  { id: 'one-dark', nameZh: 'One Dark', nameEn: 'One Dark', theme: ONE_DARK },
  { id: 'tokyo-night', nameZh: 'Tokyo Night', nameEn: 'Tokyo Night', theme: TOKYO_NIGHT },
  { id: 'dracula', nameZh: 'Dracula', nameEn: 'Dracula', theme: DRACULA },
  { id: 'monokai', nameZh: 'Monokai Pro', nameEn: 'Monokai Pro', theme: MONOKAI },
  { id: 'catppuccin', nameZh: 'Catppuccin', nameEn: 'Catppuccin', theme: CATPPUCCIN },
  { id: 'nord', nameZh: 'Nord', nameEn: 'Nord', theme: NORD },
  { id: 'solarized-dark', nameZh: 'Solarized 暗色', nameEn: 'Solarized Dark', theme: SOLARIZED_DARK },
  { id: 'github-light', nameZh: 'GitHub 浅色', nameEn: 'GitHub Light', theme: GITHUB_LIGHT },
  { id: 'vibrant', nameZh: '绚彩霓虹', nameEn: 'Vibrant Rainbow', theme: VIBRANT_RAINBOW }
]

export function terminalColorScheme(id: string | undefined): ITheme | null {
  if (!id) return null
  return TERMINAL_COLOR_SCHEMES.find((item) => item.id === id)?.theme ?? null
}

export function terminalTheme(theme: Theme): ITheme {
  if (theme === 'light') return LIGHT
  if (theme === 'sepia') return SEPIA
  return DARK
}
