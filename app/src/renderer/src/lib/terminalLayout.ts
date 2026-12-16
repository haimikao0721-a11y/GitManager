export type TerminalSplitDirection = 'row' | 'column'
export type TerminalDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

export type TerminalLayoutNode =
  | { type: 'leaf'; tabId: string }
  | {
      type: 'split'
      id: string
      direction: TerminalSplitDirection
      ratio: number
      first: TerminalLayoutNode
      second: TerminalLayoutNode
    }

export interface TerminalLayoutRect {
  left: number
  top: number
  width: number
  height: number
}

export interface TerminalLeafPlacement {
  tabId: string
  rect: TerminalLayoutRect
}

export interface TerminalDividerPlacement {
  id: string
  direction: TerminalSplitDirection
  area: TerminalLayoutRect
  boundary: number
}

let splitIdCounter = 0
const splitIdSession =
  typeof Date !== 'undefined' ? Date.now().toString(36) : 'session'
let splitIdNonce = 0

export function nextTerminalSplitId(): string {
  splitIdCounter += 1
  splitIdNonce += 1
  // Include a per-load nonce so restored layouts from an earlier session can
  // never collide with newly created split dividers (duplicate React keys
  // previously made dragging one divider resize a different pane).
  return `terminal-split-${splitIdSession}-${splitIdNonce.toString(36)}-${splitIdCounter}`
}

export function clampTerminalSplitRatio(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return 0.5
  return Math.max(0.15, Math.min(0.85, numeric))
}

/** Validate persisted layout JSON so a corrupt value cannot crash rendering. */
export function sanitizeTerminalLayout(
  raw: unknown,
  depth = 0,
  seenLeaves = new Set<string>(),
  seenSplits = new Set<string>()
): TerminalLayoutNode | null {
  if (!raw || typeof raw !== 'object' || depth > 64) return null
  const value = raw as Record<string, unknown>
  if (value.type === 'leaf') {
    const tabId = typeof value.tabId === 'string' ? value.tabId.trim() : ''
    if (!tabId || seenLeaves.has(tabId)) return null
    seenLeaves.add(tabId)
    return terminalLeaf(tabId)
  }
  if (value.type === 'split') {
    if (value.direction !== 'row' && value.direction !== 'column') return null
    const first = sanitizeTerminalLayout(value.first, depth + 1, seenLeaves, seenSplits)
    const second = sanitizeTerminalLayout(value.second, depth + 1, seenLeaves, seenSplits)
    if (!first && !second) return null
    if (!first) return second
    if (!second) return first
    let id = typeof value.id === 'string' ? value.id.trim() : ''
    if (!id || seenSplits.has(id)) id = nextTerminalSplitId()
    seenSplits.add(id)
    return {
      type: 'split',
      id,
      direction: value.direction,
      ratio: clampTerminalSplitRatio(value.ratio),
      first,
      second
    }
  }
  return null
}

export function terminalLeaf(tabId: string): TerminalLayoutNode {
  return { type: 'leaf', tabId }
}

export function terminalLayoutContains(node: TerminalLayoutNode, tabId: string): boolean {
  if (node.type === 'leaf') return node.tabId === tabId
  return (
    terminalLayoutContains(node.first, tabId) ||
    terminalLayoutContains(node.second, tabId)
  )
}

export function collectTerminalLeafIds(node: TerminalLayoutNode): string[] {
  if (node.type === 'leaf') return [node.tabId]
  return [
    ...collectTerminalLeafIds(node.first),
    ...collectTerminalLeafIds(node.second)
  ]
}

/**
 * Remap leaf tab ids after restoring sessions. Missing tabs are dropped and
 * their split collapses into the remaining child.
 */
export function remapTerminalLayout(
  node: TerminalLayoutNode,
  mapping: Map<string, string>
): TerminalLayoutNode | null {
  if (node.type === 'leaf') {
    const next = mapping.get(node.tabId)
    return next ? { type: 'leaf', tabId: next } : null
  }
  const first = remapTerminalLayout(node.first, mapping)
  const second = remapTerminalLayout(node.second, mapping)
  if (!first && !second) return null
  if (!first) return second
  if (!second) return first
  return {
    type: 'split',
    id: nextTerminalSplitId(),
    direction: node.direction,
    ratio: clampTerminalSplitRatio(node.ratio),
    first,
    second
  }
}

export function splitTerminalLeaf(
  node: TerminalLayoutNode,
  targetTabId: string,
  newTabId: string,
  direction: TerminalSplitDirection,
  splitId: string
): TerminalLayoutNode {
  return splitTerminalLeafAt(
    node,
    targetTabId,
    newTabId,
    direction,
    false,
    splitId
  )
}

export function splitTerminalLeafAt(
  node: TerminalLayoutNode,
  targetTabId: string,
  newTabId: string,
  direction: TerminalSplitDirection,
  newFirst: boolean,
  splitId: string
): TerminalLayoutNode {
  if (!targetTabId || !newTabId || targetTabId === newTabId) return node
  if (node.type === 'leaf') {
    if (node.tabId !== targetTabId) return node
    return {
      type: 'split',
      id: splitId,
      direction,
      ratio: 0.5,
      first: newFirst ? terminalLeaf(newTabId) : node,
      second: newFirst ? node : terminalLeaf(newTabId)
    }
  }

  const first = splitTerminalLeafAt(
    node.first,
    targetTabId,
    newTabId,
    direction,
    newFirst,
    splitId
  )
  if (first !== node.first) return { ...node, first }

  const second = splitTerminalLeafAt(
    node.second,
    targetTabId,
    newTabId,
    direction,
    newFirst,
    splitId
  )
  if (second !== node.second) return { ...node, second }

  return node
}

export function swapTerminalLeaves(
  node: TerminalLayoutNode,
  firstTabId: string,
  secondTabId: string
): TerminalLayoutNode {
  if (node.type === 'leaf') {
    if (node.tabId === firstTabId) return terminalLeaf(secondTabId)
    if (node.tabId === secondTabId) return terminalLeaf(firstTabId)
    return node
  }

  const first = swapTerminalLeaves(node.first, firstTabId, secondTabId)
  const second = swapTerminalLeaves(node.second, firstTabId, secondTabId)
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

export function moveTerminalLeaf(
  node: TerminalLayoutNode,
  sourceTabId: string,
  targetTabId: string,
  zone: TerminalDropZone,
  splitId: string
): TerminalLayoutNode {
  if (sourceTabId === targetTabId) return node

  const sourceVisible = terminalLayoutContains(node, sourceTabId)
  if (zone === 'center') {
    return sourceVisible
      ? swapTerminalLeaves(node, sourceTabId, targetTabId)
      : replaceTerminalLeaf(node, targetTabId, sourceTabId)
  }

  const direction: TerminalSplitDirection =
    zone === 'left' || zone === 'right' ? 'row' : 'column'
  const newFirst = zone === 'left' || zone === 'top'
  const base = sourceVisible ? removeTerminalLeaf(node, sourceTabId) : node
  if (!base) return node

  return splitTerminalLeafAt(
    base,
    targetTabId,
    sourceTabId,
    direction,
    newFirst,
    splitId
  )
}

export function replaceTerminalLeaf(
  node: TerminalLayoutNode,
  targetTabId: string,
  newTabId: string
): TerminalLayoutNode {
  if (node.type === 'leaf') {
    return node.tabId === targetTabId ? terminalLeaf(newTabId) : node
  }

  const first = replaceTerminalLeaf(node.first, targetTabId, newTabId)
  if (first !== node.first) return { ...node, first }

  const second = replaceTerminalLeaf(node.second, targetTabId, newTabId)
  if (second !== node.second) return { ...node, second }

  return node
}

export function removeTerminalLeaf(
  node: TerminalLayoutNode,
  tabId: string
): TerminalLayoutNode | null {
  if (node.type === 'leaf') return node.tabId === tabId ? null : node

  const first = removeTerminalLeaf(node.first, tabId)
  const second = removeTerminalLeaf(node.second, tabId)
  if (!first) return second
  if (!second) return first
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

export function updateTerminalSplitRatio(
  node: TerminalLayoutNode,
  splitId: string,
  ratio: number
): TerminalLayoutNode {
  const nextRatio = clampTerminalSplitRatio(ratio)
  if (node.type === 'leaf') return node
  if (node.id === splitId) return { ...node, ratio: nextRatio }

  const first = updateTerminalSplitRatio(node.first, splitId, nextRatio)
  if (first !== node.first) return { ...node, first }

  const second = updateTerminalSplitRatio(node.second, splitId, nextRatio)
  if (second !== node.second) return { ...node, second }

  return node
}

export function computeTerminalLayout(node: TerminalLayoutNode): {
  leaves: TerminalLeafPlacement[]
  dividers: TerminalDividerPlacement[]
} {
  const leaves: TerminalLeafPlacement[] = []
  const dividers: TerminalDividerPlacement[] = []

  const visit = (current: TerminalLayoutNode, rect: TerminalLayoutRect): void => {
    if (current.type === 'leaf') {
      leaves.push({ tabId: current.tabId, rect })
      return
    }

    if (current.direction === 'row') {
      const firstWidth = rect.width * current.ratio
      visit(current.first, { ...rect, width: firstWidth })
      visit(current.second, {
        ...rect,
        left: rect.left + firstWidth,
        width: rect.width - firstWidth
      })
      dividers.push({
        id: current.id,
        direction: 'row',
        area: rect,
        boundary: rect.left + firstWidth
      })
    } else {
      const firstHeight = rect.height * current.ratio
      visit(current.first, { ...rect, height: firstHeight })
      visit(current.second, {
        ...rect,
        top: rect.top + firstHeight,
        height: rect.height - firstHeight
      })
      dividers.push({
        id: current.id,
        direction: 'column',
        area: rect,
        boundary: rect.top + firstHeight
      })
    }
  }

  visit(node, { left: 0, top: 0, width: 100, height: 100 })
  return { leaves, dividers }
}
