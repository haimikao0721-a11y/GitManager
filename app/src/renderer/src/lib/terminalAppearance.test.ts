import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TERMINAL_APPEARANCE,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  colorWithAlpha,
  normalizeFontFamilyStack,
  normalizeTerminalAppearance,
  resolveTerminalTheme,
  terminalAppearanceIsDefault,
  transparentColorHex
} from '@/lib/terminalAppearance'
import type { TerminalAppearanceSettings } from '@/types/api'
import {
  normalizeTerminalSkinSetting,
  resolveActiveTerminalSkin,
  seasonalSkinForDate
} from '@/lib/terminalSkins'

describe('terminal appearance', () => {
  it('normalizes font stacks and clamps numeric settings', () => {
    expect(normalizeFontFamilyStack('')).toBe(DEFAULT_TERMINAL_APPEARANCE.fontFamily)
    expect(normalizeFontFamilyStack('JetBrains Mono, serif')).toBe(
      "'JetBrains Mono', serif, Consolas, monospace"
    )
    expect(normalizeFontFamilyStack('Consolas, monospace; color:red')).toContain('monospace')
    const normalized = normalizeTerminalAppearance({
      fontFamily: 'Fira Code',
      fontSize: 99,
      lineHeight: 9,
      letterSpacing: -9,
      opacity: 150,
      scrollback: 10,
      foreground: '#ABC',
      background: 'not-a-color',
      skin: 'not-a-skin',
      skinMotion: false
    } as unknown as Partial<TerminalAppearanceSettings>)
    expect(normalized.fontSize).toBe(FONT_SIZE_MAX)
    expect(normalized.lineHeight).toBe(2)
    expect(normalized.letterSpacing).toBe(-2)
    expect(normalized.opacity).toBe(100)
    expect(normalized.scrollback).toBe(1000)
    expect(normalized.foreground).toBe('#aabbcc')
    expect(normalized.background).toBe('')
    expect(normalized.skin).toBe('auto')
    expect(normalized.skinMotion).toBe(false)
    expect(normalized.fontFamily).toContain("'Fira Code'")
    expect(normalizeTerminalAppearance({ fontSize: 1 }).fontSize).toBe(FONT_SIZE_MIN)
  })

  it('detects default appearance', () => {
    expect(terminalAppearanceIsDefault(undefined)).toBe(true)
    expect(terminalAppearanceIsDefault({})).toBe(true)
    expect(terminalAppearanceIsDefault({ fontSize: 15 })).toBe(false)
  })

  it('builds transparent/alpha colors and resolves theme overrides', () => {
    expect(transparentColorHex('#abc')).toBe('#aabbcc00')
    expect(transparentColorHex('bad')).toBe('#0f101300')
    expect(colorWithAlpha('#ff0000', 0.5)).toBe('rgba(255, 0, 0, 0.5)')
    expect(colorWithAlpha('bad', 2)).toBe('rgba(0, 0, 0, 1)')
    const appearance = normalizeTerminalAppearance({
      background: '#ffffff',
      foreground: '#112233',
      ansiRed: '#ff0000',
      colorScheme: 'missing-scheme'
    })
    const theme = resolveTerminalTheme(appearance, 'dark')
    expect(theme.background).toBe('#ffffff')
    expect(theme.foreground).toBe('#112233')
    expect(theme.red).toBe('#ff0000')
    expect(theme.brightRed).not.toBe('#ff0000')
  })

  it('resolves seasonal skins deterministically', () => {
    expect(seasonalSkinForDate(new Date(2026, 11, 25))).toBe('christmas')
    expect(seasonalSkinForDate(new Date(2026, 1, 17))).toBe('spring')
    expect(seasonalSkinForDate(new Date(2026, 8, 25))).toBe('midautumn')
    expect(seasonalSkinForDate(new Date(2026, 9, 31))).toBe('halloween')
    expect(seasonalSkinForDate(new Date(2026, 3, 1))).toBe('sakura')
    expect(seasonalSkinForDate(new Date(2026, 6, 20))).toBe('starry')
    expect(seasonalSkinForDate(new Date(2026, 5, 1))).toBe('')
    expect(normalizeTerminalSkinSetting('')).toBe('')
    expect(normalizeTerminalSkinSetting('AUTO')).toBe('auto')
    expect(normalizeTerminalSkinSetting('sakura')).toBe('sakura')
    expect(normalizeTerminalSkinSetting('unknown')).toBe('auto')
    expect(normalizeTerminalSkinSetting(42)).toBe('auto')
    const auto = resolveActiveTerminalSkin('auto', new Date(2026, 11, 25))
    expect(auto).toMatchObject({ id: 'christmas', auto: true })
    expect(auto.definition?.nameEn).toBe('Christmas')
    const explicit = resolveActiveTerminalSkin('sakura', new Date(2026, 11, 25))
    expect(explicit).toMatchObject({ id: 'sakura', auto: false })
    expect(resolveActiveTerminalSkin('')).toEqual({ id: '', auto: false, definition: null })
  })
})
