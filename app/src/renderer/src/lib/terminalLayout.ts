export type TerminalSplitDirection = 'row' | 'column'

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

export function nextTerminalSplitId(): string {
  splitIdCounter += 1
  return `terminal-split-${splitIdCounter}`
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

export function splitTerminalLeaf(
  node: TerminalLayoutNode,
  targetTabId: string,
  newTabId: string,
  direction: TerminalSplitDirection,
  splitId: string
): TerminalLayoutNode {
  if (node.type === 'leaf') {
    if (node.tabId !== targetTabId) return node
    return {
      type: 'split',
      id: splitId,
      direction,
      ratio: 0.5,
      first: node,
      second: terminalLeaf(newTabId)
    }
  }

  const first = splitTerminalLeaf(node.first, targetTabId, newTabId, direction, splitId)
  if (first !== node.first) return { ...node, first }

  const second = splitTerminalLeaf(node.second, targetTabId, newTabId, direction, splitId)
  if (second !== node.second) return { ...node, second }

  return node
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
  const nextRatio = Math.max(0.15, Math.min(0.85, ratio))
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
