import { describe, expect, it } from 'vitest'
import {
  createTerminalAgentCommands,
  isManagedSlashCommand,
  isSlashCommandPrefix,
  type TerminalAgentCommandContext
} from '@/lib/terminalAgentCommands'

function createBrainHarness() {
  const brainCalls: string[] = []
  const ptyWrites: string[] = []
  const ctx = {
    t: (key: string) => key,
    writeLocal: () => {},
    writePty: (data: string) => ptyWrites.push(data),
    getPendingAlias: () => null,
    getFollowUpTask: () => null,
    getFusionLevel: () => null,
    isFollowUpReady: () => true,
    findPendingPermissionTask: () => null,
    handleBrainCommand: (arg: string) => brainCalls.push(arg)
  } as unknown as TerminalAgentCommandContext
  return { commands: createTerminalAgentCommands(ctx), brainCalls, ptyWrites }
}

describe('/brain terminal command routing', () => {
  it('recognizes /brain as a managed slash command and prefix', () => {
    expect(isManagedSlashCommand('/brain')).toBe(true)
    expect(isManagedSlashCommand('/brain @codex')).toBe(true)
    expect(isManagedSlashCommand('/brainfart')).toBe(false)
    expect(isSlashCommandPrefix('/bra')).toBe(true)
    expect(isSlashCommandPrefix('/brain ')).toBe(true)
  })

  it('routes /brain from the Fusion/follow-up editor to the brain handler', () => {
    const harness = createBrainHarness()
    harness.commands.handleFollowUpLine('/brain @codex')
    harness.commands.handleFollowUpLine('/brain heavy')
    expect(harness.brainCalls).toEqual(['@codex', 'heavy'])
  })

  it('routes /brain from the shell slash handler to the brain handler', () => {
    const harness = createBrainHarness()
    harness.commands.handleShellSlashCommand('/brain')
    harness.commands.handleShellSlashCommand('/brain @cursor')
    harness.commands.handleShellSlashCommand('/brain light @opencode')
    expect(harness.brainCalls).toEqual(['', '@cursor', 'light @opencode'])
  })
})
