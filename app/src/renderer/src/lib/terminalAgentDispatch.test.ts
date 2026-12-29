import { describe, expect, it } from 'vitest'
import {
  classifyEscapeSequence,
  createTerminalAtRouter,
  matchAgentAtLine,
  parseAgentAtCommand
} from '@/lib/terminalAgentDispatch'

interface RouterHarness {
  pty: string[]
  local: string[]
  dispatched: Array<[string, string]>
  emptyAlias: string[]
  disabledAlias: string[]
  followUps: string[]
  handle: (chunk: string) => void
}

function createHarness(
  overrides: {
    enabled?: string[]
    known?: string[]
    passthrough?: boolean
    agentMode?: boolean
    followUpReady?: boolean
  } = {}
): RouterHarness & { router: ReturnType<typeof createTerminalAtRouter> } {
  const pty: string[] = []
  const local: string[] = []
  const dispatched: Array<[string, string]> = []
  const emptyAlias: string[] = []
  const disabledAlias: string[] = []
  const followUps: string[] = []
  const router = createTerminalAtRouter({
    getEnabledAliases: () => overrides.enabled ?? ['cursor', 'opencode'],
    getKnownAliases: () => overrides.known ?? ['cursor', 'opencode', 'disabled'],
    writePty: (data) => pty.push(data),
    echoLocal: (data) => local.push(data),
    onDispatch: (alias, prompt) => dispatched.push([alias, prompt]),
    onEmptyAlias: (alias) => emptyAlias.push(alias),
    onDisabledAlias: (alias) => disabledAlias.push(alias),
    onFollowUp: (line) => followUps.push(line),
    isPassthrough: () => overrides.passthrough === true,
    isAgentMode: () => overrides.agentMode === true,
    isFollowUpReady: () => overrides.followUpReady === true,
    isSlashPrefix: () => true
  })
  return {
    pty,
    local,
    dispatched,
    emptyAlias,
    disabledAlias,
    followUps,
    router,
    handle: (chunk: string) => router.handleChunk(chunk)
  }
}

describe('agent @-mention parsing', () => {
  it('matches only a leading @alias line', () => {
    expect(matchAgentAtLine('@Cursor fix the bug')).toEqual({
      alias: 'cursor',
      prompt: 'fix the bug'
    })
    expect(matchAgentAtLine('@cursor')).toEqual({ alias: 'cursor', prompt: '' })
    expect(matchAgentAtLine('@cursor   trailing  ')).toEqual({
      alias: 'cursor',
      prompt: 'trailing'
    })
    expect(matchAgentAtLine('  @cursor')).toBeNull()
    expect(matchAgentAtLine('echo @cursor')).toBeNull()
    expect(matchAgentAtLine('plain text')).toBeNull()
  })

  it('requires an enabled alias and a non-empty prompt', () => {
    expect(parseAgentAtCommand('@cursor fix', ['cursor'])).toEqual({
      alias: 'cursor',
      prompt: 'fix'
    })
    expect(parseAgentAtCommand('@cursor fix', ['cursor', 'opencode'])).toEqual({
      alias: 'cursor',
      prompt: 'fix'
    })
    expect(parseAgentAtCommand('@cursor', ['cursor'])).toBeNull()
    expect(parseAgentAtCommand('@codex fix', ['cursor'])).toBeNull()
  })

  it('classifies navigation escape sequences from both cursor and numpad forms', () => {
    expect(classifyEscapeSequence('\x1b[A')).toEqual({ kind: 'up' })
    expect(classifyEscapeSequence('\x1bOB')).toEqual({ kind: 'down' })
    expect(classifyEscapeSequence('\x1b[1;5C')).toEqual({ kind: 'right' })
    expect(classifyEscapeSequence('\x1b[3~')).toEqual({ kind: 'delete' })
    expect(classifyEscapeSequence('\x1b[H')).toEqual({ kind: 'home' })
    expect(classifyEscapeSequence('\x1b[F')).toEqual({ kind: 'end' })
    expect(classifyEscapeSequence('\x1b[1~')).toEqual({ kind: 'home' })
    expect(classifyEscapeSequence('\x1bO')).toEqual({ kind: 'other' })
  })
})

describe('terminal input router', () => {
  it('dispatches a complete @alias line to the agent', () => {
    const harness = createHarness()
    harness.handle('@cursor fix the bug\r')
    expect(harness.dispatched).toEqual([['cursor', 'fix the bug']])
    expect(harness.pty.join('')).toBe('')
  })

  it('hands unknown @ lines back to the shell unchanged', () => {
    const harness = createHarness()
    harness.handle('@unknown hi\r')
    expect(harness.dispatched).toEqual([])
    expect(harness.pty.join('')).toBe('@unknown hi\r')
  })

  it('reports disabled aliases instead of dispatching', () => {
    const harness = createHarness()
    harness.handle('@disabled do it\r')
    expect(harness.dispatched).toEqual([])
    expect(harness.disabledAlias).toEqual(['disabled'])
  })

  it('leaves ordinary shell lines untouched', () => {
    const harness = createHarness()
    harness.handle('echo @cursor\r')
    expect(harness.dispatched).toEqual([])
    expect(harness.pty.join('')).toBe('echo @cursor\r')
  })

  it('forwards everything untouched while a nested program owns the terminal', () => {
    const harness = createHarness({ passthrough: true })
    harness.handle('@cursor fix\n')
    expect(harness.dispatched).toEqual([])
    expect(harness.local).toEqual([])
    expect(harness.pty).toEqual(['@cursor fix\r'])
  })

  it('routes follow-up prompts in agent mode through the local editor', () => {
    const harness = createHarness({ followUpReady: true })
    harness.handle('please continue\r')
    expect(harness.followUps).toEqual(['please continue'])
    expect(harness.pty).toEqual([])
  })
})
