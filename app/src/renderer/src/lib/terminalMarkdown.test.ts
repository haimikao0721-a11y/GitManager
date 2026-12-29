import { describe, expect, it } from 'vitest'
import { createTerminalMarkdownStream, sanitizeTerminalText } from '@/lib/terminalMarkdown'

describe('terminal markdown', () => {
  it('strips ANSI escapes and unsafe control characters', () => {
    expect(sanitizeTerminalText('\x1b[31mred\x1b[0m\x07')).toBe('red')
    expect(sanitizeTerminalText('a\u0000b\u000bc')).toBe('abc')
    expect(sanitizeTerminalText('plain text')).toBe('plain text')
    expect(sanitizeTerminalText(undefined as unknown as string)).toBe('')
  })

  it('buffers partial lines until a newline arrives', () => {
    const stream = createTerminalMarkdownStream()
    expect(stream.push('hello')).toBe('')
    expect(stream.push('\n')).toContain('hello')
    expect(stream.push('tail', true)).toContain('tail')
  })

  it('renders headings, lists, tasks, quotes and code fences', () => {
    const stream = createTerminalMarkdownStream()
    const out = stream.push(
      [
        '# Title',
        '',
        '- item one',
        '- [x] done item',
        '1. first',
        '> quote',
        '```ts',
        'const x = 1',
        '```',
        ''
      ].join('\n')
    )
    expect(out).toContain('Title')
    expect(out).toContain('• item one')
    expect(out).toContain('☑ done item')
    expect(out).toContain('1. first')
    expect(out).toContain('quote')
    expect(out).toContain('ts')
    expect(out).toContain('const x = 1')
    expect(out).toContain('└')
  })

  it('closes an unclosed fence when flushed', () => {
    const stream = createTerminalMarkdownStream()
    const opened = stream.push('```\ncode\n')
    expect(opened).toContain('┌')
    const flushed = stream.push('', true)
    expect(flushed).toContain('└')
  })

  it('skips table separator rows and joins table cells', () => {
    const stream = createTerminalMarkdownStream()
    const out = stream.push(['| a | b |', '| --- | --- |', '| 1 | 2 |', ''].join('\n'))
    expect(out).not.toContain('---')
    expect(out).toContain('a')
    expect(out).toContain('1')
    expect(out).toContain('2')
  })
})
