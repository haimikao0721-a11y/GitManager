import { describe, expect, it } from 'vitest'
import {
  clampTerminalSplitRatio,
  collectTerminalLeafIds,
  computeTerminalLayout,
  moveTerminalLeaf,
  nextTerminalSplitId,
  remapTerminalLayout,
  removeTerminalLeaf,
  sanitizeTerminalLayout,
  splitTerminalLeaf,
  terminalLayoutContains,
  updateTerminalSplitRatio,
  type TerminalLayoutNode
} from '@/lib/terminalLayout'

describe('terminal layout model', () => {
  it('clamps split ratios and generates unique split ids', () => {
    expect(clampTerminalSplitRatio(undefined)).toBe(0.5)
    expect(clampTerminalSplitRatio(Number.NaN)).toBe(0.5)
    expect(clampTerminalSplitRatio(0)).toBe(0.15)
    expect(clampTerminalSplitRatio(0.4)).toBe(0.4)
    expect(clampTerminalSplitRatio(1)).toBe(0.85)
    expect(nextTerminalSplitId()).not.toBe(nextTerminalSplitId())
  })

  it('sanitizes persisted layouts and drops duplicates/invalid nodes', () => {
    expect(sanitizeTerminalLayout(null)).toBeNull()
    expect(sanitizeTerminalLayout({ type: 'split', direction: 'diagonal' })).toBeNull()
    const sanitized = sanitizeTerminalLayout({
      type: 'split',
      id: 'outer',
      direction: 'row',
      ratio: 99,
      first: { type: 'leaf', tabId: 'a' },
      second: {
        type: 'split',
        id: 'outer',
        direction: 'column',
        ratio: 0.1,
        first: { type: 'leaf', tabId: 'a' },
        second: { type: 'leaf', tabId: 'b' }
      }
    })
    expect(sanitized).not.toBeNull()
    expect(sanitized && collectTerminalLeafIds(sanitized)).toEqual(['a', 'b'])
    expect(sanitized?.type).toBe('split')
    if (sanitized?.type === 'split') {
      expect(sanitized.ratio).toBe(0.85)
      expect(sanitized.second.type).toBe('leaf')
    }
  })

  it('splits, contains, updates ratios and removes leaves', () => {
    const base: TerminalLayoutNode = { type: 'leaf', tabId: 'a' }
    const split = splitTerminalLeaf(base, 'a', 'b', 'row', 'split-1')
    expect(terminalLayoutContains(split, 'a')).toBe(true)
    expect(terminalLayoutContains(split, 'b')).toBe(true)
    expect(collectTerminalLeafIds(split)).toEqual(['a', 'b'])
    expect(split.type).toBe('split')
    if (split.type === 'split') {
      expect(split.ratio).toBe(0.5)
      const updated = updateTerminalSplitRatio(split, 'split-1', 0.7)
      expect(updated.type === 'split' && updated.ratio).toBe(0.7)
      const clamped = updateTerminalSplitRatio(split, 'split-1', 99)
      expect(clamped.type === 'split' && clamped.ratio).toBe(0.85)
    }
    expect(removeTerminalLeaf(split, 'b')).toEqual(base)
    expect(removeTerminalLeaf(split, 'missing')).toEqual(split)
    expect(splitTerminalLeaf(split, 'a', 'a', 'row', 'x')).toEqual(split)
  })

  it('remaps restored leaves and collapses missing children', () => {
    const tree: TerminalLayoutNode = {
      type: 'split',
      id: 's1',
      direction: 'row',
      ratio: 0.4,
      first: { type: 'leaf', tabId: 'old-a' },
      second: { type: 'leaf', tabId: 'old-b' }
    }
    expect(remapTerminalLayout(tree, new Map())).toBeNull()
    expect(remapTerminalLayout(tree, new Map([['old-b', 'new-b']]))).toEqual({
      type: 'leaf',
      tabId: 'new-b'
    })
    const remapped = remapTerminalLayout(
      tree,
      new Map([
        ['old-a', 'new-a'],
        ['old-b', 'new-b']
      ])
    )
    expect(remapped && collectTerminalLeafIds(remapped)).toEqual(['new-a', 'new-b'])
  })

  it('moves leaves into split zones and swaps on center drops', () => {
    const tree: TerminalLayoutNode = {
      type: 'split',
      id: 's1',
      direction: 'row',
      ratio: 0.5,
      first: { type: 'leaf', tabId: 'a' },
      second: { type: 'leaf', tabId: 'b' }
    }
    const swapped = moveTerminalLeaf(tree, 'a', 'b', 'center', 's2')
    expect(collectTerminalLeafIds(swapped)).toEqual(['b', 'a'])
    const moved = moveTerminalLeaf(tree, 'a', 'b', 'left', 's2')
    expect(collectTerminalLeafIds(moved)).toEqual(['a', 'b'])
    if (moved.type === 'split') {
      expect(moved.direction).toBe('row')
      expect(moved.first.type).toBe('leaf')
    }
    expect(collectTerminalLeafIds(moveTerminalLeaf(tree, 'a', 'b', 'bottom', 's2'))).toEqual([
      'b',
      'a'
    ])
    expect(moveTerminalLeaf(tree, 'a', 'a', 'left', 's2')).toEqual(tree)
  })

  it('computes leaf rectangles and divider boundaries', () => {
    const tree: TerminalLayoutNode = {
      type: 'split',
      id: 'outer',
      direction: 'row',
      ratio: 0.25,
      first: { type: 'leaf', tabId: 'a' },
      second: {
        type: 'split',
        id: 'inner',
        direction: 'column',
        ratio: 0.5,
        first: { type: 'leaf', tabId: 'b' },
        second: { type: 'leaf', tabId: 'c' }
      }
    }
    const { leaves, dividers } = computeTerminalLayout(tree)
    expect(leaves.map((item) => item.tabId)).toEqual(['a', 'b', 'c'])
    expect(leaves[0].rect).toEqual({ left: 0, top: 0, width: 25, height: 100 })
    expect(leaves[1].rect).toEqual({ left: 25, top: 0, width: 75, height: 50 })
    expect(leaves[2].rect).toEqual({ left: 25, top: 50, width: 75, height: 50 })
    expect(dividers.find((item) => item.id === 'outer')?.boundary).toBe(25)
    expect(dividers.find((item) => item.id === 'inner')?.boundary).toBe(50)
  })
})
