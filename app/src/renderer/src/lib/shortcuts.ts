import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAppStore } from '@/store/app'
import type { MessageKey } from '@/lib/i18n'

export type ShortcutActionId =
  | 'commandPalette'
  | 'agentFloat'
  | 'toggleSidebar'
  | 'toggleInspector'
  | 'openTerminal'
  | 'prevRepoTab'
  | 'nextRepoTab'
  | 'navRepos'
  | 'navWorkspace'
  | 'navAccounts'
  | 'navTheme'
  | 'navSettings'
  | 'navTerminal'
  | 'terminalFullscreen'

export type ShortcutCategory = 'workspace' | 'layout' | 'navigation' | 'terminal'

export interface ShortcutDefinition {
  id: ShortcutActionId
  defaultCombo: string
  category: ShortcutCategory
  labelKey: MessageKey
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: 'commandPalette',
    defaultCombo: 'Ctrl+K',
    category: 'workspace',
    labelKey: 'shortcutActionCommandPalette'
  },
  {
    id: 'agentFloat',
    defaultCombo: 'Ctrl+J',
    category: 'workspace',
    labelKey: 'shortcutActionAgentFloat'
  },
  {
    id: 'toggleSidebar',
    defaultCombo: 'Ctrl+B',
    category: 'layout',
    labelKey: 'shortcutActionToggleSidebar'
  },
  {
    id: 'toggleInspector',
    defaultCombo: 'Ctrl+Shift+B',
    category: 'layout',
    labelKey: 'shortcutActionToggleInspector'
  },
  {
    id: 'prevRepoTab',
    defaultCombo: 'Alt+[',
    category: 'workspace',
    labelKey: 'shortcutActionPrevRepoTab'
  },
  {
    id: 'nextRepoTab',
    defaultCombo: 'Alt+]',
    category: 'workspace',
    labelKey: 'shortcutActionNextRepoTab'
  },
  {
    id: 'openTerminal',
    defaultCombo: 'Ctrl+`',
    category: 'terminal',
    labelKey: 'shortcutActionOpenTerminal'
  },
  {
    id: 'terminalFullscreen',
    defaultCombo: 'Ctrl+Shift+F',
    category: 'terminal',
    labelKey: 'shortcutActionTerminalFullscreen'
  },
  {
    id: 'navRepos',
    defaultCombo: 'Ctrl+1',
    category: 'navigation',
    labelKey: 'shortcutActionNavRepos'
  },
  {
    id: 'navWorkspace',
    defaultCombo: 'Ctrl+2',
    category: 'navigation',
    labelKey: 'shortcutActionNavWorkspace'
  },
  {
    id: 'navAccounts',
    defaultCombo: 'Ctrl+3',
    category: 'navigation',
    labelKey: 'shortcutActionNavAccounts'
  },
  {
    id: 'navTheme',
    defaultCombo: 'Ctrl+4',
    category: 'navigation',
    labelKey: 'shortcutActionNavTheme'
  },
  {
    id: 'navSettings',
    defaultCombo: 'Ctrl+5',
    category: 'navigation',
    labelKey: 'shortcutActionNavSettings'
  },
  {
    id: 'navTerminal',
    defaultCombo: 'Ctrl+6',
    category: 'navigation',
    labelKey: 'shortcutActionNavTerminal'
  }
] as const

export const DEFAULT_SHORTCUTS: Record<ShortcutActionId, string> = SHORTCUT_DEFINITIONS.reduce(
  (acc, item) => {
    acc[item.id] = item.defaultCombo
    return acc
  },
  {} as Record<ShortcutActionId, string>
)

const VALID_ACTION_IDS = new Set<string>(SHORTCUT_DEFINITIONS.map((item) => item.id))

export const SHORTCUTS_STORAGE_KEY = 'gitmanager.shortcuts.v1'
export const SHORTCUTS_CHANGE_EVENT = 'gitmgr:shortcuts-changed'

let recordingActive = false

export function setShortcutRecording(active: boolean): void {
  recordingActive = active
}

export function isShortcutRecording(): boolean {
  return recordingActive
}

export interface ParsedShortcut {
  ctrl: boolean
  alt: boolean
  shift: boolean
  key: string
}

const SPECIAL_KEY_MAP: Record<string, string> = {
  backquote: '`',
  '`': '`',
  '~': '`',
  bracketleft: '[',
  '[': '[',
  '{': '[',
  bracketright: ']',
  ']': ']',
  '}': ']',
  minus: '-',
  '-': '-',
  equal: '=',
  '=': '=',
  slash: '/',
  '/': '/',
  backslash: '\\',
  '\\': '\\',
  comma: ',',
  ',': ',',
  period: '.',
  '.': '.',
  semicolon: ';',
  ';': ';',
  quote: "'",
  "'": "'",
  space: 'Space',
  ' ': 'Space',
  tab: 'Tab',
  enter: 'Enter',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  home: 'Home',
  end: 'End',
  insert: 'Insert',
  delete: 'Delete',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight'
}

function normalizeKeyToken(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (SPECIAL_KEY_MAP[lower]) return SPECIAL_KEY_MAP[lower]
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase()
  if (/^[a-z]$/.test(lower)) return lower.toUpperCase()
  if (/^[0-9]$/.test(lower)) return lower
  if (/^digit([0-9])$/.test(lower)) return lower.slice(5)
  if (/^numpad([0-9])$/.test(lower)) return lower.slice(6)
  if (/^key([a-z])$/.test(lower)) return lower.slice(3).toUpperCase()
  return trimmed.length === 1 ? trimmed.toUpperCase() : trimmed
}

export function parseShortcutCombo(combo: string): ParsedShortcut | null {
  const trimmed = combo.trim()
  if (!trimmed) return null
  const parts = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return null

  let ctrl = false
  let alt = false
  let shift = false
  let key = ''

  for (const part of parts) {
    const lower = part.toLowerCase()
    if (
      lower === 'ctrl' ||
      lower === 'control' ||
      lower === 'cmd' ||
      lower === 'command' ||
      lower === 'meta' ||
      lower === 'mod'
    ) {
      ctrl = true
      continue
    }
    if (lower === 'alt' || lower === 'option') {
      alt = true
      continue
    }
    if (lower === 'shift') {
      shift = true
      continue
    }
    key = normalizeKeyToken(part)
  }

  if (!key) return null
  return { ctrl, alt, shift, key }
}

export function normalizeShortcutCombo(combo: string): string {
  const parsed = parseShortcutCombo(combo)
  if (!parsed) return ''
  const tokens: string[] = []
  if (parsed.ctrl) tokens.push('Ctrl')
  if (parsed.alt) tokens.push('Alt')
  if (parsed.shift) tokens.push('Shift')
  tokens.push(parsed.key)
  return tokens.join('+')
}

const MODIFIER_ONLY_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'OS',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock'
])

function canonicalKeyFromEvent(event: KeyboardEvent): string {
  if (MODIFIER_ONLY_KEYS.has(event.key)) return ''
  const code = event.code || ''
  if (code === 'Backquote') return '`'
  if (code === 'BracketLeft') return '['
  if (code === 'BracketRight') return ']'
  if (code === 'Minus') return '-'
  if (code === 'Equal') return '='
  if (code === 'Slash') return '/'
  if (code === 'Backslash') return '\\'
  if (code === 'Comma') return ','
  if (code === 'Period') return '.'
  if (code === 'Semicolon') return ';'
  if (code === 'Quote') return "'"
  if (code === 'Space') return 'Space'
  const digitMatch = code.match(/^(?:Digit|Numpad)([0-9])$/)
  if (digitMatch) return digitMatch[1]
  const letterMatch = code.match(/^Key([A-Z])$/)
  if (letterMatch) return letterMatch[1]
  return normalizeKeyToken(event.key)
}

/**
 * Convert a KeyboardEvent (during shortcut recording) into a normalized combo
 * string. Returns null for modifier-only presses or bare non-function keys
 * that would interfere with normal text input.
 */
export function eventToShortcutCombo(event: KeyboardEvent): string | null {
  const key = canonicalKeyFromEvent(event)
  if (!key) return null
  if (key === 'Escape' || key === 'Backspace' || key === 'Delete') return null
  const ctrl = event.ctrlKey || event.metaKey
  const alt = event.altKey
  const shift = event.shiftKey
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(key)
  if (!ctrl && !alt && !isFunctionKey) return null
  const tokens: string[] = []
  if (ctrl) tokens.push('Ctrl')
  if (alt) tokens.push('Alt')
  if (shift) tokens.push('Shift')
  tokens.push(key)
  return tokens.join('+')
}

export function matchesShortcut(event: KeyboardEvent, combo: string): boolean {
  const parsed = parseShortcutCombo(combo)
  if (!parsed) return false
  const ctrl = event.ctrlKey || event.metaKey
  if (ctrl !== parsed.ctrl) return false
  if (event.altKey !== parsed.alt) return false
  if (event.shiftKey !== parsed.shift) return false
  const eventKey = canonicalKeyFromEvent(event)
  if (!eventKey) return false
  return eventKey.toLowerCase() === parsed.key.toLowerCase()
}

export function detectShortcutConflicts(
  bindings: Record<ShortcutActionId, string>
): Map<ShortcutActionId, ShortcutActionId[]> {
  const byCombo = new Map<string, ShortcutActionId[]>()
  for (const def of SHORTCUT_DEFINITIONS) {
    const normalized = normalizeShortcutCombo(bindings[def.id] ?? '')
    if (!normalized) continue
    const list = byCombo.get(normalized) ?? []
    list.push(def.id)
    byCombo.set(normalized, list)
  }
  const conflicts = new Map<ShortcutActionId, ShortcutActionId[]>()
  for (const actions of byCombo.values()) {
    if (actions.length < 2) continue
    for (const id of actions) {
      conflicts.set(
        id,
        actions.filter((other) => other !== id)
      )
    }
  }
  return conflicts
}

export function readStoredShortcutOverrides(): Partial<Record<ShortcutActionId, string>> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(SHORTCUTS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return {}
    const result: Partial<Record<ShortcutActionId, string>> = {}
    for (const [key, val] of Object.entries(parsed)) {
      if (!VALID_ACTION_IDS.has(key) || typeof val !== 'string') continue
      result[key as ShortcutActionId] = val === '' ? '' : normalizeShortcutCombo(val)
    }
    return result
  } catch {
    return {}
  }
}

export function writeStoredShortcutOverrides(
  overrides: Partial<Record<ShortcutActionId, string>>
): void {
  if (typeof window === 'undefined') return
  try {
    const entries = Object.entries(overrides).filter(([key]) => VALID_ACTION_IDS.has(key))
    if (entries.length === 0) {
      window.localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
    }
  } catch {
    // Ignore storage restrictions.
  }
  window.dispatchEvent(new CustomEvent(SHORTCUTS_CHANGE_EVENT))
}

function sanitizeConfigOverrides(
  configShortcuts?: Record<string, string> | null
): Partial<Record<ShortcutActionId, string>> {
  if (!configShortcuts || typeof configShortcuts !== 'object') return {}
  const result: Partial<Record<ShortcutActionId, string>> = {}
  for (const [key, val] of Object.entries(configShortcuts)) {
    if (!VALID_ACTION_IDS.has(key) || typeof val !== 'string') continue
    result[key as ShortcutActionId] = val === '' ? '' : normalizeShortcutCombo(val)
  }
  return result
}

export function resolveShortcuts(
  configShortcuts?: Record<string, string> | null
): Record<ShortcutActionId, string> {
  const hasRemoteConfig = configShortcuts !== undefined && configShortcuts !== null
  const activeOverrides = hasRemoteConfig
    ? sanitizeConfigOverrides(configShortcuts)
    : readStoredShortcutOverrides()
  const resolved: Record<ShortcutActionId, string> = { ...DEFAULT_SHORTCUTS }
  for (const def of SHORTCUT_DEFINITIONS) {
    const override = activeOverrides[def.id]
    if (override !== undefined) {
      resolved[def.id] = override
    }
  }
  return resolved
}

export function getActiveShortcuts(): Record<ShortcutActionId, string> {
  const configShortcuts = useAppStore.getState().config?.settings.shortcuts
  return resolveShortcuts(configShortcuts)
}

export function computeOverridesFromBindings(
  bindings: Record<ShortcutActionId, string>
): Record<string, string> {
  const overrides: Record<string, string> = {}
  for (const def of SHORTCUT_DEFINITIONS) {
    const raw = bindings[def.id]
    const normalized = raw === '' ? '' : normalizeShortcutCombo(raw ?? def.defaultCombo)
    if (normalized !== def.defaultCombo) {
      overrides[def.id] = normalized
    }
  }
  return overrides
}

export function useShortcuts() {
  const configShortcuts = useAppStore((state) => state.config?.settings.shortcuts)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const bump = () => setRevision((value) => value + 1)
    const onStorage = (event: StorageEvent) => {
      if (event.key === SHORTCUTS_STORAGE_KEY || event.key === null) bump()
    }
    window.addEventListener(SHORTCUTS_CHANGE_EVENT, bump)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(SHORTCUTS_CHANGE_EVENT, bump)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  // Keep localStorage mirrored when config.json delivers persisted overrides
  // from another host (WebView2 / browser / portable data dir), including resets.
  useEffect(() => {
    if (configShortcuts === undefined || configShortcuts === null) return
    const remote = sanitizeConfigOverrides(configShortcuts)
    const local = readStoredShortcutOverrides()
    const remoteKeys = Object.keys(remote)
    const localKeys = Object.keys(local)
    const changed =
      remoteKeys.length !== localKeys.length ||
      remoteKeys.some((k) => local[k as ShortcutActionId] !== remote[k as ShortcutActionId])
    if (changed) {
      writeStoredShortcutOverrides(remote)
    }
  }, [configShortcuts])

  const bindings = useMemo(
    () => resolveShortcuts(configShortcuts),
    // revision tracks localStorage updates dispatched in the same window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [configShortcuts, revision]
  )

  const conflicts = useMemo(() => detectShortcutConflicts(bindings), [bindings])

  const persistBindings = useCallback(
    (nextBindings: Record<ShortcutActionId, string>) => {
      const overrides = computeOverridesFromBindings(nextBindings)
      writeStoredShortcutOverrides(overrides)
      void updateSettings({ shortcuts: overrides })
    },
    [updateSettings]
  )

  const setShortcut = useCallback(
    (actionId: ShortcutActionId, combo: string) => {
      const normalized = combo === '' ? '' : normalizeShortcutCombo(combo)
      const next = { ...bindings, [actionId]: normalized }
      persistBindings(next)
    },
    [bindings, persistBindings]
  )

  const resetShortcut = useCallback(
    (actionId: ShortcutActionId) => {
      const next = { ...bindings, [actionId]: DEFAULT_SHORTCUTS[actionId] }
      persistBindings(next)
    },
    [bindings, persistBindings]
  )

  const resetAllShortcuts = useCallback(() => {
    writeStoredShortcutOverrides({})
    void updateSettings({ shortcuts: {} })
  }, [updateSettings])

  return {
    bindings,
    conflicts,
    setShortcut,
    resetShortcut,
    resetAllShortcuts
  }
}
