import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_MACRO_COMMANDS,
  MAX_MACROS,
  deleteTerminalMacro,
  findTerminalMacro,
  loadTerminalMacros,
  markTerminalMacroRun,
  normalizeMacroName,
  persistTerminalMacros,
  upsertTerminalMacro
} from '@/lib/terminalMacros'
import { MemoryStorage, createMockWindow } from '@/test/helpers'

const STORAGE_KEY = 'gitmgr.terminalMacros.v1'

describe('terminal macros', () => {
  let storage: MemoryStorage

  beforeEach(() => {
    storage = new MemoryStorage()
    vi.stubGlobal('window', createMockWindow(storage))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('normalizes names and filters unsafe command lines', () => {
    expect(normalizeMacroName('  build\n\tproject \u0007now  ')).toBe('build project now')
    expect(normalizeMacroName('x'.repeat(80))).toHaveLength(40)
  })

  it('loads only valid entries and normalizes commands', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        {
          id: 'm1',
          name: '  build  ',
          commands: ['pnpm build\n--watch', '', '/macro run build', '/macro', 'pnpm test'],
          createdAt: 1,
          updatedAt: 2,
          runCount: 3,
          lastRunAt: 4
        },
        { id: '', name: 'bad', commands: ['x'] },
        { id: 'm2', name: 'bad2', commands: 'not-an-array' },
        null
      ])
    )
    const macros = loadTerminalMacros()
    expect(macros).toHaveLength(1)
    expect(macros[0].name).toBe('build')
    expect(macros[0].commands).toEqual(['pnpm build --watch', 'pnpm test'])
  })

  it('returns an empty list for corrupt storage', () => {
    storage.setItem(STORAGE_KEY, '{not json')
    expect(loadTerminalMacros()).toEqual([])
    storage.setItem(STORAGE_KEY, JSON.stringify({ macros: [] }))
    expect(loadTerminalMacros()).toEqual([])
  })

  it('caps commands per macro and total macros', () => {
    const manyCommands = Array.from({ length: MAX_MACRO_COMMANDS + 5 }, (_, i) => `echo ${i}`)
    const saved = upsertTerminalMacro({ name: 'long', commands: manyCommands })
    expect(saved?.commands).toHaveLength(MAX_MACRO_COMMANDS)

    for (let i = 0; i < MAX_MACROS + 4; i += 1) {
      upsertTerminalMacro({ name: `macro-${i}`, commands: ['echo ok'] })
    }
    expect(loadTerminalMacros()).toHaveLength(MAX_MACROS)
  })

  it('upserts by name, finds by index/name/id, runs and deletes', () => {
    const first = upsertTerminalMacro({ name: 'Build', commands: ['pnpm build'] })
    expect(first).not.toBeNull()
    expect(first?.runCount).toBe(0)

    const updated = upsertTerminalMacro({ name: 'build', commands: ['pnpm build', 'pnpm test'] })
    expect(updated?.id).toBe(first?.id)
    expect(updated?.commands).toEqual(['pnpm build', 'pnpm test'])
    expect(loadTerminalMacros()).toHaveLength(1)

    upsertTerminalMacro({ name: 'lint', commands: ['pnpm lint'] })
    const macros = loadTerminalMacros()
    expect(findTerminalMacro('1', macros)?.name).toBe('lint')
    expect(findTerminalMacro('BUILD', macros)?.id).toBe(first?.id)
    expect(findTerminalMacro(first!.id, macros)?.name).toBe('build')
    expect(findTerminalMacro('missing', macros)).toBeNull()

    markTerminalMacroRun(first!.id)
    const afterRun = findTerminalMacro(first!.id)
    expect(afterRun?.runCount).toBe(1)
    expect(afterRun?.lastRunAt).toBeGreaterThan(0)

    const deleted = deleteTerminalMacro('build')
    expect(deleted?.id).toBe(first?.id)
    expect(loadTerminalMacros()).toHaveLength(1)
    expect(deleteTerminalMacro('missing')).toBeNull()
  })

  it('persists at most MAX_MACROS entries', () => {
    const macros = Array.from({ length: MAX_MACROS + 3 }, (_, i) => ({
      id: `m-${i}`,
      name: `m-${i}`,
      commands: ['echo ok'],
      createdAt: i,
      updatedAt: i,
      runCount: 0,
      lastRunAt: 0
    }))
    persistTerminalMacros(macros)
    expect(loadTerminalMacros()).toHaveLength(MAX_MACROS)
  })
})
