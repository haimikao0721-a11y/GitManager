import { describe, expect, it } from 'vitest'
import {
  buildEvidenceMarkdown,
  findEvidencePack,
  type TerminalEvidencePack
} from '@/lib/terminalEvidence'
import type { TerminalCommandBlock } from '@/lib/terminalBlocks'

const block: TerminalCommandBlock = {
  id: 'tab-1-blk-1',
  tabId: 'tab-1',
  command: 'pnpm test',
  exitCode: 1,
  status: 'error',
  promptLine: 0,
  commandLine: 0,
  outputStartLine: 1,
  endLine: 5,
  startedAt: 0,
  finishedAt: 1250,
  durationMs: 1250
}

function pack(id: string): TerminalEvidencePack {
  return {
    id,
    path: `C:\\data\\${id}.md`,
    name: `${id}.md`,
    command: 'pnpm test',
    exitCode: 1,
    durationMs: 1250,
    status: 'error',
    branch: 'main',
    repoPath: 'E:\\repo',
    cwd: 'E:\\repo',
    shell: 'pwsh',
    capturedAt: 1,
    markdown: '# pack',
    blockId: 'tab-1-blk-1',
    tabId: 'tab-1',
    source: 'failure'
  }
}

describe('terminal evidence packs', () => {
  it('builds markdown with dynamic code fences', () => {
    const md = buildEvidenceMarkdown({
      block,
      output: 'error line\n```ts\ncode\n```\n',
      repoPath: 'E:\\repo',
      branch: 'main',
      cwd: 'E:\\repo',
      shell: 'pwsh',
      source: 'failure',
      capturedAt: 1735689600000,
      id: 'ev-1'
    })
    expect(md).toContain('# Terminal Evidence Pack')
    expect(md).toContain('- **Evidence ID**: `ev-1`')
    expect(md).toContain('- **Source**: failed command debug request')
    expect(md).toContain('- **Exit code**: 1')
    expect(md).toContain('- **Duration**: 1.25s')
    expect(md).toContain('- **Command**: `pnpm test`')
    expect(md).toContain('````text')
    expect(md).toContain('error line')
  })

  it('adds an evidence note for manual packs', () => {
    const md = buildEvidenceMarkdown({
      block: { ...block, command: '', exitCode: null, status: 'running', durationMs: null },
      output: '',
      repoPath: '',
      branch: '',
      cwd: '',
      shell: '',
      source: 'manual',
      capturedAt: 0,
      id: 'ev-2'
    })
    expect(md).toContain('(unknown command)')
    expect(md).toContain('manual pack')
    expect(md).toContain('_(no output captured)_')
    expect(md).toContain('(unknown)')
  })

  it('finds evidence packs by latest, index, id and prefix', () => {
    const packs = [pack('ev-b'), pack('ev-a'), pack('ev-c')]
    expect(findEvidencePack('last', packs)?.id).toBe('ev-b')
    expect(findEvidencePack('latest', packs)?.id).toBe('ev-b')
    expect(findEvidencePack('2', packs)?.id).toBe('ev-a')
    expect(findEvidencePack('0', packs)).toBeNull()
    expect(findEvidencePack('ev-c', packs)?.id).toBe('ev-c')
    expect(findEvidencePack('ev-a', packs)?.id).toBe('ev-a')
    expect(findEvidencePack('ev-', packs)?.id).toBe('ev-b')
    expect(findEvidencePack('missing', packs)).toBeNull()
    expect(findEvidencePack('1', [])).toBeNull()
  })
})
