import type { TerminalCommandBlock } from '@/lib/terminalBlocks'
import { saveTextAttachment } from '@/lib/terminalMedia'

export const TERMINAL_EVIDENCE_EVENT = 'gitmgr:terminal-evidence-changed'
export const TERMINAL_EVIDENCE_ACTION_EVENT = 'gitmgr:terminal-evidence-action'

const STORAGE_KEY = 'gitmgr.terminalEvidencePacks.v1'
export const MAX_EVIDENCE_PACKS = 30

export interface TerminalEvidencePack {
  id: string
  /** Absolute path of the uploaded .md attachment. */
  path: string
  /** File name of the uploaded attachment. */
  name: string
  command: string
  exitCode: number | null
  durationMs: number | null
  status: TerminalCommandBlock['status']
  branch: string
  repoPath: string
  cwd: string
  shell: string
  capturedAt: number
  markdown: string
  blockId: string
  tabId: string
  source: 'failure' | 'manual'
}

export interface TerminalEvidenceActionDetail {
  tabId?: string
  packId: string
  action: 'stage' | 'copy'
}

export interface BuildEvidenceInput {
  block: TerminalCommandBlock
  output: string
  repoPath: string
  branch: string
  cwd: string
  shell: string
  source: 'failure' | 'manual'
  capturedAt: number
  id: string
}

function fenceFor(content: string): string {
  let longest = 0
  let run = 0
  for (const ch of content) {
    if (ch === '`') {
      run += 1
      if (run > longest) longest = run
    } else {
      run = 0
    }
  }
  return '`'.repeat(Math.max(3, longest + 1))
}

function codeBlock(content: string, language = ''): string {
  const body = content.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  const fence = fenceFor(body)
  return `${fence}${language}\n${body}\n${fence}`
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'unknown'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

function slugForCommand(command: string): string {
  const ascii = command
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  return ascii || 'terminal'
}

export function buildEvidenceMarkdown(input: BuildEvidenceInput): string {
  const { block, output, repoPath, branch, cwd, shell, source, capturedAt, id } = input
  const command = block.command.trim() || '(unknown command)'
  const lines: string[] = [
    '# Terminal Evidence Pack',
    '',
    '## Context',
    '',
    `- **Evidence ID**: \`${id}\``,
    `- **Captured**: ${new Date(capturedAt).toISOString()}`,
    `- **Source**: ${source === 'failure' ? 'failed command debug request' : 'manual pack'}`,
    `- **Repository**: ${repoPath ? `\`${repoPath}\`` : '(unknown)'}`,
    `- **Branch**: ${branch ? `\`${branch}\`` : '(unknown)'}`,
    `- **Working directory**: ${cwd ? `\`${cwd}\`` : '(unknown)'}`,
    `- **Shell**: ${shell || '(unknown)'}`,
    `- **Command**: \`${command.replace(/`/g, '\\`')}\``,
    `- **Exit code**: ${block.exitCode === null ? 'unknown' : block.exitCode}`,
    `- **Status**: ${block.status}`,
    `- **Duration**: ${formatDuration(block.durationMs)}`,
    `- **Block**: \`${block.tabId}/${block.id}\``,
    '',
    '## Command',
    '',
    codeBlock(command, 'powershell'),
    '',
    '## Output (tail)',
    '',
    output.trim() ? codeBlock(output, 'text') : '_(no output captured)_',
    ''
  ]
  return lines.join('\n')
}

function isEvidencePack(value: unknown): value is TerminalEvidencePack {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<TerminalEvidencePack>
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.path === 'string' &&
    item.path.length > 0 &&
    typeof item.name === 'string' &&
    typeof item.command === 'string' &&
    typeof item.markdown === 'string' &&
    typeof item.capturedAt === 'number'
  )
}

export function loadEvidencePacks(): TerminalEvidencePack[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isEvidencePack).slice(0, MAX_EVIDENCE_PACKS)
  } catch {
    return []
  }
}

export function persistEvidencePacks(packs: TerminalEvidencePack[]): void {
  const stored = packs.slice(0, MAX_EVIDENCE_PACKS)
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored))
  } catch {
    // Ignore storage quota / restrictions; the uploaded attachment still works.
  }
  try {
    window.dispatchEvent(new CustomEvent(TERMINAL_EVIDENCE_EVENT))
  } catch {
    // Ignore non-browser environments.
  }
  try {
    if (typeof window !== 'undefined' && typeof window.api?.invoke === 'function') {
      void window.api.invoke('terminal.evidence.sync', { packs: stored }).catch(() => {})
    }
  } catch {
    // Sync to core is best-effort; the local list remains authoritative.
  }
}

export function removeEvidencePack(id: string): TerminalEvidencePack[] {
  const next = loadEvidencePacks().filter((item) => item.id !== id)
  persistEvidencePacks(next)
  return next
}

export function clearEvidencePacks(): void {
  persistEvidencePacks([])
}

export function findEvidencePack(
  target: string,
  packs: TerminalEvidencePack[] = loadEvidencePacks()
): TerminalEvidencePack | null {
  if (packs.length === 0) return null
  const text = target.trim().toLowerCase()
  if (!text || text === 'last' || text === 'latest') return packs[0] ?? null
  if (/^\d+$/.test(text)) {
    const index = Number(text)
    return index >= 1 && index <= packs.length ? packs[index - 1] : null
  }
  return (
    packs.find((item) => item.id.toLowerCase() === text) ??
    packs.find((item) => item.id.toLowerCase().startsWith(text)) ??
    null
  )
}

export interface CreateEvidencePackInput {
  block: TerminalCommandBlock
  output: string
  repoPath: string
  branch: string
  cwd: string
  shell: string
  source: 'failure' | 'manual'
}

export async function createTerminalEvidencePack(
  input: CreateEvidencePackInput
): Promise<TerminalEvidencePack> {
  const capturedAt = Date.now()
  const id = `ev-${capturedAt.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const markdown = buildEvidenceMarkdown({ ...input, capturedAt, id })
  const fileName = `evidence-${input.block.exitCode ?? 'run'}-${slugForCommand(input.block.command)}.md`
  const path = await saveTextAttachment(fileName, markdown)
  const name = path.split(/[\\/]/).pop() || fileName
  const pack: TerminalEvidencePack = {
    id,
    path,
    name,
    command: input.block.command,
    exitCode: input.block.exitCode,
    durationMs: input.block.durationMs,
    status: input.block.status,
    branch: input.branch,
    repoPath: input.repoPath,
    cwd: input.cwd,
    shell: input.shell,
    capturedAt,
    markdown,
    blockId: input.block.id,
    tabId: input.block.tabId,
    source: input.source
  }
  const next = [pack, ...loadEvidencePacks().filter((item) => item.id !== pack.id)].slice(
    0,
    MAX_EVIDENCE_PACKS
  )
  persistEvidencePacks(next)
  return pack
}
