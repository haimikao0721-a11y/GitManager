import type { ITheme } from '@xterm/xterm'
import type { TerminalSkinSetting } from '@/types/api'

export type ResolvedTerminalSkinId =
  | 'christmas'
  | 'spring'
  | 'midautumn'
  | 'halloween'
  | 'sakura'
  | 'starry'

export interface TerminalSkinDefinition {
  id: ResolvedTerminalSkinId
  nameZh: string
  nameEn: string
  tagZh: string
  tagEn: string
  /** Small representative colors for the picker card. */
  swatch: string[]
  theme: ITheme
}

const CHRISTMAS: ITheme = {
  background: '#0c1f17',
  foreground: '#e6f2ea',
  cursor: '#ffd166',
  cursorAccent: '#0c1f17',
  selectionBackground: '#244d3a',
  black: '#132a20',
  red: '#ff7b72',
  green: '#6ee7a8',
  yellow: '#ffd166',
  blue: '#7cc4fa',
  magenta: '#f4a6d7',
  cyan: '#7fe7f2',
  white: '#e6f2ea',
  brightBlack: '#6b8f7f',
  brightRed: '#ff9b94',
  brightGreen: '#93f2c0',
  brightYellow: '#ffe08a',
  brightBlue: '#a5d8ff',
  brightMagenta: '#fbc4e4',
  brightCyan: '#a8f3fa',
  brightWhite: '#ffffff'
}

const SPRING: ITheme = {
  background: '#260c0f',
  foreground: '#f8ebd7',
  cursor: '#ffcf5c',
  cursorAccent: '#260c0f',
  selectionBackground: '#64202a',
  black: '#3a1218',
  red: '#ff7a6b',
  green: '#7fd8a6',
  yellow: '#ffd166',
  blue: '#86b9ff',
  magenta: '#ff94b8',
  cyan: '#74e0e0',
  white: '#f8ebd7',
  brightBlack: '#9c727a',
  brightRed: '#ff9a8f',
  brightGreen: '#a3e8c0',
  brightYellow: '#ffe08f',
  brightBlue: '#a8cbff',
  brightMagenta: '#ffb4ce',
  brightCyan: '#9ceede',
  brightWhite: '#fffaf0'
}

const MIDAUTUMN: ITheme = {
  background: '#0b1326',
  foreground: '#e8edfb',
  cursor: '#ffe08a',
  cursorAccent: '#0b1326',
  selectionBackground: '#2c3f6b',
  black: '#151f38',
  red: '#ff8a8a',
  green: '#8fd9a8',
  yellow: '#ffd98a',
  blue: '#8fb8ff',
  magenta: '#d7b3ff',
  cyan: '#8fe3ef',
  white: '#e8edfb',
  brightBlack: '#6f7fa8',
  brightRed: '#ffa8a8',
  brightGreen: '#b0e8c0',
  brightYellow: '#ffe6a8',
  brightBlue: '#b0ceff',
  brightMagenta: '#e6caff',
  brightCyan: '#b0f0f8',
  brightWhite: '#ffffff'
}

const HALLOWEEN: ITheme = {
  background: '#150f20',
  foreground: '#efe7f7',
  cursor: '#ff9f43',
  cursorAccent: '#150f20',
  selectionBackground: '#3f2a5c',
  black: '#231834',
  red: '#ff6b6b',
  green: '#9be15d',
  yellow: '#ffb347',
  blue: '#8aa8ff',
  magenta: '#d183ff',
  cyan: '#62dbe0',
  white: '#efe7f7',
  brightBlack: '#86749e',
  brightRed: '#ff8f8f',
  brightGreen: '#b6ee84',
  brightYellow: '#ffca7a',
  brightBlue: '#a9beff',
  brightMagenta: '#e2a9ff',
  brightCyan: '#8ae8ec',
  brightWhite: '#ffffff'
}

const SAKURA: ITheme = {
  background: '#1e131a',
  foreground: '#fbeef2',
  cursor: '#ff9ec4',
  cursorAccent: '#1e131a',
  selectionBackground: '#5c2d43',
  black: '#321d29',
  red: '#ff7d9c',
  green: '#9fd8a0',
  yellow: '#ffe08a',
  blue: '#9bb8ff',
  magenta: '#ff9ecf',
  cyan: '#9fe3ea',
  white: '#fbeef2',
  brightBlack: '#9a7e8c',
  brightRed: '#ffa0b8',
  brightGreen: '#bde8be',
  brightYellow: '#ffebae',
  brightBlue: '#b8ceff',
  brightMagenta: '#ffb8dc',
  brightCyan: '#b8edf2',
  brightWhite: '#ffffff'
}

const STARRY: ITheme = {
  background: '#071120',
  foreground: '#e6eefc',
  cursor: '#7dd3fc',
  cursorAccent: '#071120',
  selectionBackground: '#1d3560',
  black: '#0f1b33',
  red: '#ff7a90',
  green: '#7ef0c0',
  yellow: '#ffe08a',
  blue: '#7aa2ff',
  magenta: '#c39bff',
  cyan: '#7de8ff',
  white: '#e6eefc',
  brightBlack: '#6d82ad',
  brightRed: '#ff9dae',
  brightGreen: '#a4f5d6',
  brightYellow: '#ffeba8',
  brightBlue: '#a3beff',
  brightMagenta: '#d9beff',
  brightCyan: '#a6f1ff',
  brightWhite: '#ffffff'
}

export const TERMINAL_SKINS: TerminalSkinDefinition[] = [
  {
    id: 'christmas',
    nameZh: '圣诞',
    nameEn: 'Christmas',
    tagZh: '雪夜松林',
    tagEn: 'Snowy pines',
    swatch: ['#0c1f17', '#6ee7a8', '#ff6b6b', '#ffd166'],
    theme: CHRISTMAS
  },
  {
    id: 'spring',
    nameZh: '春节',
    nameEn: 'Spring Festival',
    tagZh: '朱砂灯笼',
    tagEn: 'Crimson lanterns',
    swatch: ['#260c0f', '#d92b2b', '#ffd166', '#ff7a6b'],
    theme: SPRING
  },
  {
    id: 'midautumn',
    nameZh: '中秋',
    nameEn: 'Mid-Autumn',
    tagZh: '月夜天灯',
    tagEn: 'Moonlit lanterns',
    swatch: ['#0b1326', '#ffe08a', '#8fb8ff', '#d7b3ff'],
    theme: MIDAUTUMN
  },
  {
    id: 'halloween',
    nameZh: '万圣夜',
    nameEn: 'Halloween',
    tagZh: '南瓜蝙蝠',
    tagEn: 'Pumpkins & bats',
    swatch: ['#150f20', '#ff9f43', '#d183ff', '#9be15d'],
    theme: HALLOWEEN
  },
  {
    id: 'sakura',
    nameZh: '樱花',
    nameEn: 'Sakura',
    tagZh: '落樱纷飞',
    tagEn: 'Falling petals',
    swatch: ['#1e131a', '#ff9ec4', '#ffd0e0', '#9bb8ff'],
    theme: SAKURA
  },
  {
    id: 'starry',
    nameZh: '星夜',
    nameEn: 'Starry night',
    tagZh: '极光流星',
    tagEn: 'Aurora & meteors',
    swatch: ['#071120', '#7de8ff', '#7ef0c0', '#c39bff'],
    theme: STARRY
  }
]

const SKIN_BY_ID = new Map<string, TerminalSkinDefinition>(
  TERMINAL_SKINS.map((skin) => [skin.id, skin])
)

export function terminalSkinDefinition(
  id: string | null | undefined
): TerminalSkinDefinition | null {
  if (!id) return null
  return SKIN_BY_ID.get(id) ?? null
}

export function isResolvedTerminalSkinId(value: string): value is ResolvedTerminalSkinId {
  return SKIN_BY_ID.has(value)
}

export function normalizeTerminalSkinSetting(raw: unknown): TerminalSkinSetting {
  if (typeof raw !== 'string') return 'auto'
  const value = raw.trim().toLowerCase()
  if (!value) return ''
  if (value === 'auto') return 'auto'
  if (SKIN_BY_ID.has(value)) return value as ResolvedTerminalSkinId
  return 'auto'
}

// Lunar festival dates (month, day) used by the automatic skin picker.
// Covers 2025-2035; outside this range "auto" simply falls back to seasonal ranges.
const SPRING_FESTIVAL_DATES: Record<number, [number, number]> = {
  2025: [1, 29],
  2026: [2, 17],
  2027: [2, 6],
  2028: [1, 26],
  2029: [2, 13],
  2030: [2, 3],
  2031: [1, 23],
  2032: [2, 11],
  2033: [1, 31],
  2034: [2, 19],
  2035: [2, 8]
}

const MID_AUTUMN_DATES: Record<number, [number, number]> = {
  2025: [10, 6],
  2026: [9, 25],
  2027: [9, 15],
  2028: [10, 3],
  2029: [9, 22],
  2030: [9, 12],
  2031: [10, 1],
  2032: [9, 19],
  2033: [9, 8],
  2034: [9, 27],
  2035: [9, 16]
}

function dayOffset(date: Date, year: number, month: number, day: number): number {
  const current = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const target = new Date(year, month - 1, day).getTime()
  return Math.round((current - target) / 86_400_000)
}

export function seasonalSkinForDate(date: Date = new Date()): ResolvedTerminalSkinId | '' {
  const month = date.getMonth() + 1
  const day = date.getDate()
  const year = date.getFullYear()

  if ((month === 12 && day >= 10) || (month === 1 && day <= 3)) return 'christmas'

  for (const candidateYear of [year, year - 1]) {
    const spring = SPRING_FESTIVAL_DATES[candidateYear]
    if (!spring) continue
    const offset = dayOffset(date, candidateYear, spring[0], spring[1])
    if (offset >= -7 && offset <= 15) return 'spring'
  }

  for (const candidateYear of [year, year - 1]) {
    const midautumn = MID_AUTUMN_DATES[candidateYear]
    if (!midautumn) continue
    const offset = dayOffset(date, candidateYear, midautumn[0], midautumn[1])
    if (offset >= -2 && offset <= 2) return 'midautumn'
  }

  if ((month === 10 && day >= 24) || (month === 11 && day === 1)) return 'halloween'
  if ((month === 3 && day >= 20) || (month === 4 && day <= 20)) return 'sakura'
  if ((month === 7 && day >= 10) || (month === 8 && day <= 25)) return 'starry'
  return ''
}

export interface ActiveTerminalSkin {
  id: ResolvedTerminalSkinId | ''
  auto: boolean
  definition: TerminalSkinDefinition | null
}

export function resolveActiveTerminalSkin(
  setting: TerminalSkinSetting | string | null | undefined,
  date: Date = new Date()
): ActiveTerminalSkin {
  const normalized = normalizeTerminalSkinSetting(setting ?? 'auto')
  if (normalized === '') return { id: '', auto: false, definition: null }
  if (normalized === 'auto') {
    const id = seasonalSkinForDate(date)
    return { id, auto: true, definition: terminalSkinDefinition(id) }
  }
  return { id: normalized, auto: false, definition: terminalSkinDefinition(normalized) }
}
