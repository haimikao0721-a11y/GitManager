import type { Language } from '@/types/api'

export type ShortcutAction =
  | 'commandPalette'
  | 'toggleSidebar'
  | 'toggleInspector'
  | 'openTerminal'
  | 'prevRepo'
  | 'nextRepo'
  | 'prevRepoAlt'
  | 'nextRepoAlt'
  | 'goRepos'
  | 'goWorkspace'
  | 'goAccounts'
  | 'goTheme'
  | 'goSettings'
  | 'goTerminal'
  | 'commit'
  | 'saveConflict'

export type ShortcutMap = Record<ShortcutAction, string>

export interface ShortcutDefinition {
  action: ShortcutAction
  group: 'global' | 'repos' | 'pages' | 'workflow'
  label: { zh: string; en: string }
  description: { zh: string; en: string }
}

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  commandPalette: 'Ctrl+KeyK',
  toggleSidebar: 'Ctrl+KeyB',
  toggleInspector: 'Ctrl+Shift+KeyB',
  openTerminal: 'Ctrl+Backquote',
  prevRepo: 'Alt+BracketLeft',
  nextRepo: 'Alt+BracketRight',
  prevRepoAlt: 'Ctrl+PageUp',
  nextRepoAlt: 'Ctrl+PageDown',
  goRepos: 'Ctrl+Digit1',
  goWorkspace: 'Ctrl+Digit2',
  goAccounts: 'Ctrl+Digit3',
  goTheme: 'Ctrl+Digit4',
  goSettings: 'Ctrl+Digit5',
  goTerminal: 'Ctrl+Digit6',
  commit: 'Ctrl+Enter',
  saveConflict: 'Ctrl+KeyS'
}

export const SHORTCUT_DEFINITIONS: ShortcutDefinition[] = [
  {
    action: 'commandPalette',
    group: 'global',
    label: { zh: '快速跳转命令面板', en: 'Command palette' },
    description: { zh: '打开全局搜索与命令列表', en: 'Open global search and commands' }
  },
  {
    action: 'toggleSidebar',
    group: 'global',
    label: { zh: '收起 / 展开左侧栏', en: 'Toggle sidebar' },
    description: { zh: '显示或隐藏仓库导航栏', en: 'Show or hide repository navigation' }
  },
  {
    action: 'toggleInspector',
    group: 'global',
    label: { zh: '收起 / 展开右侧栏', en: 'Toggle inspector' },
    description: { zh: '显示或隐藏提交/变更详情栏', en: 'Show or hide commit and change details' }
  },
  {
    action: 'openTerminal',
    group: 'global',
    label: { zh: '打开内嵌终端', en: 'Open terminal' },
    description: { zh: '打开当前仓库的终端页面', en: 'Open the terminal for the current repository' }
  },
  {
    action: 'prevRepo',
    group: 'repos',
    label: { zh: '上一个仓库视窗', en: 'Previous repository tab' },
    description: { zh: '在已打开的仓库页签间向前切换', en: 'Switch to the previous repository tab' }
  },
  {
    action: 'nextRepo',
    group: 'repos',
    label: { zh: '下一个仓库视窗', en: 'Next repository tab' },
    description: { zh: '在已打开的仓库页签间向后切换', en: 'Switch to the next repository tab' }
  },
  {
    action: 'prevRepoAlt',
    group: 'repos',
    label: { zh: '上一个仓库视窗（备用）', en: 'Previous repository tab (alt)' },
    description: { zh: '另一组仓库页签切换快捷键', en: 'Alternate shortcut for the previous tab' }
  },
  {
    action: 'nextRepoAlt',
    group: 'repos',
    label: { zh: '下一个仓库视窗（备用）', en: 'Next repository tab (alt)' },
    description: { zh: '另一组仓库页签切换快捷键', en: 'Alternate shortcut for the next tab' }
  },
  {
    action: 'goRepos',
    group: 'pages',
    label: { zh: '打开仓库管理', en: 'Go to repositories' },
    description: { zh: '切换到仓库管理页面', en: 'Navigate to the repositories page' }
  },
  {
    action: 'goWorkspace',
    group: 'pages',
    label: { zh: '打开工作区', en: 'Go to workspace' },
    description: { zh: '切换到当前仓库工作区', en: 'Navigate to the current workspace' }
  },
  {
    action: 'goAccounts',
    group: 'pages',
    label: { zh: '打开账户管理', en: 'Go to accounts' },
    description: { zh: '切换到账户管理页面', en: 'Navigate to the accounts page' }
  },
  {
    action: 'goTheme',
    group: 'pages',
    label: { zh: '打开主题设置', en: 'Go to theme' },
    description: { zh: '切换到主题与外观页面', en: 'Navigate to the theme page' }
  },
  {
    action: 'goSettings',
    group: 'pages',
    label: { zh: '打开设置', en: 'Go to settings' },
    description: { zh: '切换到设置页面', en: 'Navigate to the settings page' }
  },
  {
    action: 'goTerminal',
    group: 'pages',
    label: { zh: '打开终端页面', en: 'Go to terminal' },
    description: { zh: '切换到当前仓库终端页面', en: 'Navigate to the terminal page' }
  },
  {
    action: 'commit',
    group: 'workflow',
    label: { zh: '提交当前暂存', en: 'Commit staged changes' },
    description: { zh: '在提交说明输入框中直接提交', en: 'Commit from the message box in the workspace' }
  },
  {
    action: 'saveConflict',
    group: 'workflow',
    label: { zh: '保存冲突解决结果', en: 'Save conflict resolution' },
    description: { zh: '在冲突解决窗口中保存并暂存', en: 'Save and stage from the conflict dialog' }
  }
]

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight'
])

const CODE_LABELS: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Enter: 'Enter',
  Escape: 'Esc',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→'
}

export function eventToShortcut(event: KeyboardEvent): string | null {
  const code = event.code
  if (!code || MODIFIER_CODES.has(code)) return null
  const modifiers: string[] = []
  if (event.ctrlKey || event.metaKey) modifiers.push('Ctrl')
  if (event.altKey) modifiers.push('Alt')
  if (event.shiftKey) modifiers.push('Shift')
  return [...modifiers, code].join('+')
}

export function isValidShortcut(binding: string): boolean {
  if (!binding.trim()) return false
  const parts = binding.split('+')
  const code = parts[parts.length - 1]
  if (!code || MODIFIER_CODES.has(code)) return false
  const hasControl = parts.includes('Ctrl') || parts.includes('Alt')
  if (hasControl) return true
  return /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)
}

export function formatShortcut(binding: string): string {
  if (!binding) return '—'
  return binding
    .split('+')
    .map((part) => {
      if (part === 'Ctrl') return 'Ctrl'
      if (part === 'Alt') return 'Alt'
      if (part === 'Shift') return 'Shift'
      if (part.startsWith('Key')) return part.slice(3)
      if (part.startsWith('Digit')) return part.slice(5)
      return CODE_LABELS[part] ?? part
    })
    .join(' + ')
}

export interface ShortcutEventLike {
  code: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export function matchesShortcut(event: ShortcutEventLike, binding: string): boolean {
  if (!binding) return false
  const parts = binding.split('+')
  if (parts.length === 0) return false
  const code = parts[parts.length - 1]
  if (event.code !== code) return false
  const ctrl = parts.includes('Ctrl')
  const alt = parts.includes('Alt')
  const shift = parts.includes('Shift')
  return (event.ctrlKey || event.metaKey) === ctrl && event.altKey === alt && event.shiftKey === shift
}

export function normalizeShortcuts(raw?: Record<string, string> | null): ShortcutMap {
  const result: ShortcutMap = { ...DEFAULT_SHORTCUTS }
  if (!raw || typeof raw !== 'object') return result
  for (const definition of SHORTCUT_DEFINITIONS) {
    const value = raw[definition.action]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) {
      result[definition.action] = ''
    } else if (isValidShortcut(trimmed)) {
      result[definition.action] = trimmed
    }
  }

  const used = new Set<string>()
  for (const definition of SHORTCUT_DEFINITIONS) {
    const value = result[definition.action]
    if (!value) continue
    if (!used.has(value)) {
      used.add(value)
      continue
    }
    const fallback = DEFAULT_SHORTCUTS[definition.action]
    if (fallback && !used.has(fallback)) {
      result[definition.action] = fallback
      used.add(fallback)
    } else {
      result[definition.action] = ''
    }
  }
  return result
}

export function findShortcutConflict(
  shortcuts: ShortcutMap,
  action: ShortcutAction,
  binding: string
): ShortcutDefinition | null {
  if (!binding) return null
  return (
    SHORTCUT_DEFINITIONS.find(
      (definition) => definition.action !== action && shortcuts[definition.action] === binding
    ) ?? null
  )
}

export function shortcutLabel(action: ShortcutAction, language: Language): string {
  const definition = SHORTCUT_DEFINITIONS.find((item) => item.action === action)
  return definition ? definition.label[language === 'en' ? 'en' : 'zh'] : action
}
