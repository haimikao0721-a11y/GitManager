import { describe, expect, it } from 'vitest'
import {
  GRAPH_COLORS,
  basename,
  graphColor,
  initials,
  isImeComposing,
  maskSecret,
  parseDecorations,
  shortPath
} from '@/lib/utils'

describe('general utils', () => {
  it('detects IME composition', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposing({ keyCode: 229 })).toBe(true)
    expect(isImeComposing({ keyCode: 13 })).toBe(false)
    expect(isImeComposing({})).toBe(false)
  })

  it('builds initials for latin, CJK and symbol-only values', () => {
    expect(initials('Ada Lovelace')).toBe('AL')
    expect(initials('张三')).toBe('张三')
    expect(initials('!!!')).toBe('?')
    expect(initials('')).toBe('?')
  })

  it('masks secrets without exposing short values', () => {
    expect(maskSecret('')).toBe('')
    expect(maskSecret('short')).toBe('••••••••')
    expect(maskSecret('1234567890')).toBe('1234••••••••7890')
  })

  it('parses git decorations into typed chips', () => {
    expect(parseDecorations('(HEAD -> main, tag: v1.0, origin/main, feature/x)')).toEqual([
      { text: 'main', kind: 'head' },
      { text: 'v1.0', kind: 'tag' },
      { text: 'origin/main', kind: 'remote' },
      { text: 'feature/x', kind: 'branch' }
    ])
    expect(parseDecorations('')).toEqual([])
    expect(parseDecorations('()')).toEqual([])
  })

  it('normalizes paths and wraps graph colors', () => {
    expect(basename('C:\\repo\\src\\a.ts')).toBe('a.ts')
    expect(basename('/repo/src')).toBe('src')
    expect(shortPath('short', 10)).toBe('short')
    expect(shortPath('0123456789abcdef', 9)).toBe('012...def')
    expect(graphColor(0)).toBe(GRAPH_COLORS[0])
    expect(graphColor(GRAPH_COLORS.length)).toBe(GRAPH_COLORS[0])
    expect(graphColor(-1)).toBe(GRAPH_COLORS[GRAPH_COLORS.length - 1])
  })
})
