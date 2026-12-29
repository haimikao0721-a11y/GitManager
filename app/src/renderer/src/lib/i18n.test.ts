import { describe, expect, it } from 'vitest'
import { en } from '@/lib/i18n/en'
import { zhCN } from '@/lib/i18n/zh-CN'
import {
  applyLanguage,
  formatCommitFileLabel,
  formatStatusFileLabel,
  getActiveLanguage,
  normalizeLanguage,
  subscribeLanguage,
  tStatic,
  translate
} from '@/lib/i18n'

const placeholders = (value: string): string[] =>
  Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (match) => match[1]).sort()

describe('i18n dictionaries', () => {
  it('keeps zh-CN and en key sets in sync', () => {
    const zhKeys = Object.keys(zhCN).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)
    expect(zhKeys.length).toBeGreaterThan(500)
  })

  it('has no empty translations', () => {
    const emptyZh = Object.entries(zhCN).filter(([, value]) => !String(value).trim())
    const emptyEn = Object.entries(en).filter(([, value]) => !String(value).trim())
    expect(emptyZh).toEqual([])
    expect(emptyEn).toEqual([])
  })

  it('keeps interpolation placeholders identical between languages', () => {
    const mismatches: string[] = []
    for (const key of Object.keys(zhCN) as Array<keyof typeof zhCN>) {
      const zh = placeholders(String(zhCN[key]))
      const english = placeholders(String(en[key]))
      if (zh.join(',') !== english.join(',')) mismatches.push(key)
    }
    expect(mismatches).toEqual([])
  })

  it('translates and interpolates parameters', () => {
    expect(translate('zh-CN', 'terminalFusionRound', { round: 1, max: 2 })).toBe('第 1/2 轮')
    expect(translate('en', 'terminalFusionRound', { round: 1, max: 2 })).toBe('Round 1/2')
    expect(translate('en', 'terminalFusionUsage')).toContain('/fusion')
    expect(translate('zh-CN', 'terminalFusionUsage')).toContain('/fusion')
    expect(normalizeLanguage('en')).toBe('en')
    expect(normalizeLanguage('zh-CN')).toBe('zh-CN')
    expect(normalizeLanguage('fr')).toBe('zh-CN')
    expect(normalizeLanguage(undefined)).toBe('zh-CN')
  })

  it('formats status and commit file labels per language', () => {
    const untracked = {
      path: 'new.ts',
      label: '',
      xy: '??',
      staged: false,
      unstaged: false,
      untracked: true,
      conflicted: false
    } as never
    expect(formatStatusFileLabel(untracked, 'en')).toBe('Untracked')
    expect(formatStatusFileLabel(untracked, 'zh-CN')).toBe('未跟踪')
    const modified = {
      path: 'a.ts',
      label: '',
      xy: 'M ',
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false
    } as never
    expect(formatStatusFileLabel(modified, 'en')).toBe('Modified (Staged)')
    expect(formatStatusFileLabel(modified, 'zh-CN')).toBe('修改（已暂存）')
    expect(formatCommitFileLabel({ path: 'a.ts', status: 'M', label: '' } as never, 'en')).toBe(
      'Modified'
    )
  })

  it('tracks active language for tStatic without a store dependency', () => {
    let notifications = 0
    const unsubscribe = subscribeLanguage(() => {
      notifications += 1
    })
    applyLanguage('en')
    expect(getActiveLanguage()).toBe('en')
    expect(tStatic('terminalFusionCompleted')).toBe('Fusion completed')
    expect(notifications).toBe(1)
    applyLanguage('en')
    expect(notifications).toBe(1)
    applyLanguage('zh-CN')
    expect(getActiveLanguage()).toBe('zh-CN')
    expect(tStatic('terminalFusionCompleted')).toBe('Fusion 完成')
    expect(notifications).toBe(2)
    unsubscribe()
  })
})
