const STORAGE_KEY = 'gitmanager.terminalScreenReaderMode.v1'

export const TERMINAL_A11Y_EVENT = 'gitmgr:terminal-a11y'

export function readTerminalScreenReaderMode(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeTerminalScreenReaderMode(enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // Ignore storage restrictions.
  }
  window.dispatchEvent(new CustomEvent(TERMINAL_A11Y_EVENT, { detail: { enabled } }))
}
