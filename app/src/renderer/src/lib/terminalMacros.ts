export interface TerminalMacro {
  id: string
  name: string
  commands: string[]
  createdAt: number
  updatedAt: number
  runCount: number
  lastRunAt: number
}

const STORAGE_KEY = 'gitmgr.terminalMacros.v1'
export const MAX_MACROS = 40
export const MAX_MACRO_COMMANDS = 30

export function normalizeMacroName(raw: string): string {
  const printable = Array.from(raw)
    .map((ch) => {
      const code = ch.charCodeAt(0)
      return code < 0x20 || code === 0x7f ? ' ' : ch
    })
    .join('')
  return printable.replace(/\s+/g, ' ').trim().slice(0, 40)
}

function normalizeCommands(commands: string[]): string[] {
  const cleaned: string[] = []
  for (const raw of commands) {
    const command = raw.replace(/[\r\n]+/g, ' ').trim()
    if (!command) continue
    if (/^\/macro(?:\s|$)/i.test(command)) continue
    cleaned.push(command)
    if (cleaned.length >= MAX_MACRO_COMMANDS) break
  }
  return cleaned
}

function isTerminalMacro(value: unknown): value is TerminalMacro {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<TerminalMacro>
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.name === 'string' &&
    item.name.trim().length > 0 &&
    Array.isArray(item.commands) &&
    item.commands.every((entry) => typeof entry === 'string')
  )
}

export function loadTerminalMacros(): TerminalMacro[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isTerminalMacro).slice(0, MAX_MACROS).map((item) => ({
      id: item.id,
      name: normalizeMacroName(item.name),
      commands: normalizeCommands(item.commands),
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
      runCount: Number.isFinite(item.runCount) ? Math.max(0, Math.floor(item.runCount)) : 0,
      lastRunAt: Number.isFinite(item.lastRunAt) ? item.lastRunAt : 0
    }))
  } catch {
    return []
  }
}

export function persistTerminalMacros(macros: TerminalMacro[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(macros.slice(0, MAX_MACROS)))
  } catch {
    // Ignore storage restrictions.
  }
}

export function findTerminalMacro(
  target: string,
  macros: TerminalMacro[] = loadTerminalMacros()
): TerminalMacro | null {
  const text = target.trim()
  if (!text) return null
  if (/^\d+$/.test(text)) {
    const index = Number(text)
    return index >= 1 && index <= macros.length ? macros[index - 1] : null
  }
  const lower = text.toLowerCase()
  return (
    macros.find((item) => item.name.toLowerCase() === lower) ??
    macros.find((item) => item.id.toLowerCase() === lower) ??
    null
  )
}

export interface UpsertMacroInput {
  name: string
  commands: string[]
}

export function upsertTerminalMacro(input: UpsertMacroInput): TerminalMacro | null {
  const name = normalizeMacroName(input.name)
  const commands = normalizeCommands(input.commands)
  if (!name || commands.length === 0) return null
  const macros = loadTerminalMacros()
  const now = Date.now()
  const existing = macros.find((item) => item.name.toLowerCase() === name.toLowerCase())
  let saved: TerminalMacro
  let next: TerminalMacro[]
  if (existing) {
    saved = {
      ...existing,
      name,
      commands,
      updatedAt: now
    }
    next = macros.map((item) => (item.id === existing.id ? saved : item))
  } else {
    saved = {
      id: `macro-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      commands,
      createdAt: now,
      updatedAt: now,
      runCount: 0,
      lastRunAt: 0
    }
    next = [saved, ...macros].slice(0, MAX_MACROS)
  }
  persistTerminalMacros(next)
  return saved
}

export function deleteTerminalMacro(target: string): TerminalMacro | null {
  const macros = loadTerminalMacros()
  const found = findTerminalMacro(target, macros)
  if (!found) return null
  persistTerminalMacros(macros.filter((item) => item.id !== found.id))
  return found
}

export function markTerminalMacroRun(id: string): void {
  const macros = loadTerminalMacros()
  const now = Date.now()
  const next = macros.map((item) =>
    item.id === id ? { ...item, runCount: item.runCount + 1, lastRunAt: now } : item
  )
  persistTerminalMacros(next)
}
