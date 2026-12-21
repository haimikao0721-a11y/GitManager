import type { TerminalCommandBlock } from '@/lib/terminalBlocks'

const SYNC_DELAY_MS = 250

interface PendingBlocksSync {
  repoPath: string
  tabId: string
  blocks: TerminalCommandBlock[]
  timer: number
}

const pendingSyncs = new Map<string, PendingBlocksSync>()

function syncPayloadBlock(block: TerminalCommandBlock) {
  return {
    id: block.id,
    tabId: block.tabId,
    command: block.command,
    exitCode: block.exitCode,
    status: block.status,
    promptLine: block.promptLine,
    commandLine: block.commandLine,
    outputStartLine: block.outputStartLine,
    endLine: block.endLine,
    startedAt: block.startedAt,
    finishedAt: block.finishedAt,
    durationMs: block.durationMs
  }
}

/**
 * Mirror recent terminal command blocks into the core data directory so the
 * external MCP server (gitcore --mcp-server) can expose them as a tool.
 * Debounced per repo+tab; failures are ignored (sync is best-effort).
 */
export function syncTerminalBlocksToCore(
  repoPath: string,
  tabId: string,
  blocks: TerminalCommandBlock[]
): void {
  const repo = repoPath.trim()
  const tab = tabId.trim()
  if (!repo || !tab) return
  if (typeof window === 'undefined' || typeof window.api?.invoke !== 'function') return
  const key = `${repo.toLowerCase()}|${tab}`
  const existing = pendingSyncs.get(key)
  if (existing) window.clearTimeout(existing.timer)
  const timer = window.setTimeout(() => {
    const entry = pendingSyncs.get(key)
    if (!entry) return
    pendingSyncs.delete(key)
    void window.api
      .invoke('terminal.blocks.sync', {
        repoPath: entry.repoPath,
        tabId: entry.tabId,
        blocks: entry.blocks.slice(-20).map(syncPayloadBlock)
      })
      .catch(() => {})
  }, SYNC_DELAY_MS)
  pendingSyncs.set(key, {
    repoPath: repo,
    tabId: tab,
    blocks: blocks.slice(-20),
    timer
  })
}
