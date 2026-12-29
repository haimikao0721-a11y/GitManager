import { describe, expect, it } from 'vitest'
import {
  MAX_TERMINAL_BLOCKS,
  buildAgentDebugPrompt,
  createTerminalBlockTracker,
  parseOscShellIntegration,
  type TerminalCommandBlock
} from '@/lib/terminalBlocks'

function fakeTerm(lines: string[]) {
  const parser = {
    handlers: new Map<number, (data: string) => boolean>(),
    registerOscHandler(code: number, handler: (data: string) => boolean) {
      this.handlers.set(code, handler)
      return { dispose: () => this.handlers.delete(code) }
    }
  }
  return {
    parser,
    buffer: {
      active: { baseY: 0, cursorY: lines.length - 1 },
      normal: {
        length: lines.length,
        getLine: (index: number) => ({
          translateToString: () => lines[index] ?? ''
        })
      }
    },
    emit: (code: number, data: string) => parser.handlers.get(code)?.(data) ?? false
  }
}

describe('OSC shell integration parsing', () => {
  it('parses OSC 133 lifecycle markers', () => {
    expect(parseOscShellIntegration(133, 'A')).toEqual({ kind: 'prompt_start' })
    expect(parseOscShellIntegration(133, 'B')).toEqual({ kind: 'command_start' })
    expect(parseOscShellIntegration(133, 'C')).toEqual({ kind: 'output_start' })
    expect(parseOscShellIntegration(133, 'D;0')).toEqual({
      kind: 'command_end',
      exitCode: 0
    })
    expect(parseOscShellIntegration(133, 'D;127')).toEqual({
      kind: 'command_end',
      exitCode: 127
    })
    expect(parseOscShellIntegration(133, 'D;')).toEqual({
      kind: 'command_end',
      exitCode: 0
    })
    expect(parseOscShellIntegration(133, 'D;nope')).toEqual({
      kind: 'command_end',
      exitCode: null
    })
    expect(parseOscShellIntegration(133, 'Z')).toBeNull()
  })

  it('parses VS Code OSC 633 command lines with escapes', () => {
    expect(parseOscShellIntegration(633, 'E;echo\\x20hi')).toEqual({
      kind: 'command_line',
      command: 'echo hi'
    })
    expect(parseOscShellIntegration(633, 'E;C:\\\\repo\\\\a.ps1')).toEqual({
      kind: 'command_line',
      command: 'C:\\repo\\a.ps1'
    })
    expect(parseOscShellIntegration(633, 'E;')).toBeNull()
    expect(parseOscShellIntegration(133, 'E;echo hi')).toBeNull()
  })
})

describe('terminal command blocks', () => {
  it('tracks a command block from OSC 133/633 markers', () => {
    const term = fakeTerm(['PS E:\\repo> echo hi', 'hi'])
    const changes: TerminalCommandBlock[][] = []
    const tracker = createTerminalBlockTracker({
      tabId: 'tab-1',
      term: term as never,
      isIgnored: () => false,
      onChange: (blocks) => changes.push(blocks)
    })

    term.emit(133, 'A')
    term.emit(633, 'E;echo hi')
    term.emit(133, 'C')
    let blocks = tracker.getBlocks()
    expect(blocks).toHaveLength(1)
    expect(blocks[0].id).toBe('tab-1-blk-1')
    expect(blocks[0].command).toBe('echo hi')
    expect(blocks[0].status).toBe('running')
    expect(blocks[0].finishedAt).toBeNull()

    term.buffer.active.cursorY = 1
    term.emit(133, 'D;0')
    blocks = tracker.getBlocks()
    expect(blocks).toHaveLength(1)
    expect(blocks[0].status).toBe('success')
    expect(blocks[0].exitCode).toBe(0)
    expect(blocks[0].finishedAt).not.toBeNull()
    expect(changes.length).toBeGreaterThanOrEqual(2)
    tracker.dispose()
  })

  it('keeps only the most recent blocks', () => {
    const term = fakeTerm(['> true'])
    const tracker = createTerminalBlockTracker({
      tabId: 'tab-cap',
      term: term as never,
      isIgnored: () => false,
      onChange: () => {}
    })
    for (let i = 0; i < MAX_TERMINAL_BLOCKS + 5; i += 1) {
      term.emit(133, 'C')
      term.emit(133, 'D;0')
    }
    expect(tracker.getBlocks()).toHaveLength(MAX_TERMINAL_BLOCKS)
    expect(tracker.getBlocks()[0].id).toBe('tab-cap-blk-6')
  })

  it('builds localized debug prompts with exit code and output', () => {
    const block: TerminalCommandBlock = {
      id: 'tab-1-blk-1',
      tabId: 'tab-1',
      command: 'pnpm test',
      exitCode: 1,
      status: 'error',
      promptLine: 0,
      commandLine: 0,
      outputStartLine: 1,
      endLine: 4,
      startedAt: 0,
      finishedAt: 10,
      durationMs: 10
    }
    const zh = buildAgentDebugPrompt(block, 'Test failed', 'zh-CN', 'evidence-1')
    expect(zh).toContain('pnpm test')
    expect(zh).toContain('退出码 1')
    expect(zh).toContain('Test failed')
    expect(zh).toContain('evidence-1')
    const en = buildAgentDebugPrompt({ ...block, command: '' }, 'boom', 'en')
    expect(en).toContain('(unknown command)')
    expect(en).toContain('exit code 1')
    expect(en).toContain('boom')
  })
})
