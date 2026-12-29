import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SHORTCUTS,
  computeOverridesFromBindings,
  detectShortcutConflicts,
  eventToShortcutCombo,
  matchesShortcut,
  normalizeShortcutCombo,
  parseShortcutCombo,
  readStoredShortcutOverrides,
  resolveShortcuts,
  writeStoredShortcutOverrides
} from '@/lib/shortcuts'
import { MemoryStorage, createMockWindow } from '@/test/helpers'

function keyEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides
  } as KeyboardEvent
}

describe('shortcut combo parsing', () => {
  it('parses modifiers and normalizes canonical order', () => {
    expect(parseShortcutCombo('ctrl + shift + b')).toEqual({
      ctrl: true,
      alt: false,
      shift: true,
      key: 'B'
    })
    expect(normalizeShortcutCombo('shift+control+KeyB')).toBe('Ctrl+Shift+B')
    expect(normalizeShortcutCombo('alt+]')).toBe('Alt+]')
    expect(normalizeShortcutCombo('ctrl+Backquote')).toBe('Ctrl+`')
    expect(normalizeShortcutCombo('meta+Option+Digit1')).toBe('Ctrl+Alt+1')
  })

  it('rejects empty or modifier-only combos', () => {
    expect(parseShortcutCombo('')).toBeNull()
    expect(parseShortcutCombo('   ')).toBeNull()
    expect(parseShortcutCombo('Ctrl+Shift')).toBeNull()
    expect(normalizeShortcutCombo('Ctrl+Shift')).toBe('')
  })

  it('maps keyboard events to combos and matches them', () => {
    const ctrlK = keyEvent({ key: 'k', code: 'KeyK', ctrlKey: true })
    expect(eventToShortcutCombo(ctrlK)).toBe('Ctrl+K')
    expect(matchesShortcut(ctrlK, 'Ctrl+K')).toBe(true)
    expect(matchesShortcut(ctrlK, 'Ctrl+Shift+K')).toBe(false)
    expect(matchesShortcut(keyEvent({ key: 'k', code: 'KeyK', metaKey: true }), 'Ctrl+K')).toBe(
      true
    )
    expect(eventToShortcutCombo(keyEvent({ key: 'F5', code: 'F5' }))).toBe('F5')
    expect(eventToShortcutCombo(keyEvent({ key: 'k', code: 'KeyK' }))).toBeNull()
    expect(eventToShortcutCombo(keyEvent({ key: 'k', code: 'KeyK', shiftKey: true }))).toBeNull()
    expect(
      eventToShortcutCombo(keyEvent({ key: 'Control', code: 'ControlLeft', ctrlKey: true }))
    ).toBeNull()
    expect(
      eventToShortcutCombo(keyEvent({ key: 'Escape', code: 'Escape', ctrlKey: true }))
    ).toBeNull()
  })
})

describe('shortcut conflicts and overrides', () => {
  beforeEach(() => {
    vi.stubGlobal('window', createMockWindow())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reports conflicting actions symmetrically', () => {
    const conflicts = detectShortcutConflicts({
      ...DEFAULT_SHORTCUTS,
      toggleSidebar: 'Ctrl+K'
    })
    expect(conflicts.get('commandPalette')).toContain('toggleSidebar')
    expect(conflicts.get('toggleSidebar')).toContain('commandPalette')
    expect(conflicts.size).toBe(2)
  })

  it('round-trips stored overrides and filters invalid actions', () => {
    writeStoredShortcutOverrides({
      commandPalette: 'ctrl+shift+p',
      toggleSidebar: ''
    })
    expect(readStoredShortcutOverrides()).toEqual({
      commandPalette: 'Ctrl+Shift+P',
      toggleSidebar: ''
    })

    const storage = window.localStorage
    storage.setItem(
      'gitmanager.shortcuts.v1',
      JSON.stringify({
        commandPalette: 'ctrl+alt+k',
        notAnAction: 'Ctrl+L'
      })
    )
    expect(readStoredShortcutOverrides()).toEqual({
      commandPalette: 'Ctrl+Alt+K'
    })
  })

  it('resolves config overrides over defaults and computes differences', () => {
    const resolved = resolveShortcuts({
      commandPalette: 'Alt+P',
      toggleSidebar: '',
      bogus: 'Ctrl+L'
    })
    expect(resolved.commandPalette).toBe('Alt+P')
    expect(resolved.toggleSidebar).toBe('')
    expect(resolved.openTerminal).toBe(DEFAULT_SHORTCUTS.openTerminal)

    const overrides = computeOverridesFromBindings({
      ...DEFAULT_SHORTCUTS,
      commandPalette: 'alt+p',
      toggleSidebar: ''
    })
    expect(overrides).toEqual({
      commandPalette: 'Alt+P',
      toggleSidebar: ''
    })
    expect(new MemoryStorage().length).toBe(0)
  })
})
