import type { Terminal } from '@xterm/xterm'
import type { Language } from '@/types/api'

export const TERMINAL_BLOCK_ACTION_EVENT = 'gitmgr:terminal-block-action'
export const MAX_TERMINAL_BLOCKS = 30

export interface TerminalCommandBlock {
  id: string
  tabId: string
  command: string
  exitCode: number | null
  status: 'running' | 'success' | 'error'
  promptLine: number
  commandLine: number
  outputStartLine: number
  endLine: number
  startedAt: number
  finishedAt: number | null
  durationMs: number | null
}

export interface TerminalBlockActionDetail {
  tabId: string
  blockId: string
  action: 'scroll' | 'copy' | 'ask-agent' | 'pack'
}

export type OscShellIntegrationEvent =
  | { kind: 'prompt_start' }
  | { kind: 'command_start' }
  | { kind: 'output_start' }
  | { kind: 'command_end'; exitCode: number | null }
  | { kind: 'command_line'; command: string }

function unescapeOsc633Command(raw: string): string {
  // VS Code OSC 633;E encodes control chars / semicolons as \xHH and literal backslashes as \\.
  return raw.replace(/\\x([0-9a-fA-F]{2})|\\\\/g, (match, hex?: string) => {
    if (match === '\\\\') return '\\'
    if (hex) return String.fromCharCode(parseInt(hex, 16))
    return match
  })
}

export function parseOscShellIntegration(
  oscCode: 133 | 633,
  data: string
): OscShellIntegrationEvent | null {
  if (!data) return null
  const semi = data.indexOf(';')
  const tag = (semi >= 0 ? data.slice(0, semi) : data).trim()
  const rest = semi >= 0 ? data.slice(semi + 1) : ''

  switch (tag) {
    case 'A':
      return { kind: 'prompt_start' }
    case 'B':
      return { kind: 'command_start' }
    case 'C':
      return { kind: 'output_start' }
    case 'D': {
      const firstArg = (rest.split(';')[0] ?? '').trim()
      if (!firstArg) return { kind: 'command_end', exitCode: 0 }
      const parsed = Number.parseInt(firstArg, 10)
      return {
        kind: 'command_end',
        exitCode: Number.isFinite(parsed) ? parsed : null
      }
    }
    case 'E': {
      if (oscCode !== 633) return null
      // Format: 633;E;<command>[;<nonce>]
      const commandRaw = rest.split(';')[0] ?? ''
      const command = unescapeOsc633Command(commandRaw).trim()
      return command ? { kind: 'command_line', command } : null
    }
    default:
      return null
  }
}

function getAbsoluteCursorLine(term: Terminal): number {
  const buf = term.buffer.active
  return Math.max(0, buf.baseY + buf.cursorY)
}

function readBufferLines(term: Terminal, startLine: number, endLine: number): string[] {
  const buf = term.buffer.normal
  const maxIndex = Math.max(0, buf.length - 1)
  const from = Math.max(0, Math.min(startLine, maxIndex))
  const to = Math.max(from, Math.min(endLine, maxIndex))
  const lines: string[] = []
  for (let i = from; i <= to; i += 1) {
    const line = buf.getLine(i)
    if (!line) continue
    lines.push(line.translateToString(true))
  }
  return lines
}

function stripLeadingPrompt(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // Strip common Windows/POSIX prompt prefixes when commandLine shares the prompt line.
  const stripped = trimmed
    .replace(/^PS\s+[^>]+>\s*/i, '')
    .replace(/^[A-Za-z]:\\[^>]*>\s*/, '')
    .replace(/^[^$#%>]*[$#%>]\s+/, '')
  return stripped.trim() || trimmed
}

function extractCommandFromBuffer(
  term: Terminal,
  commandLine: number,
  currentLine: number
): string {
  const to = Math.max(commandLine, Math.min(currentLine, commandLine + 4))
  const lines = readBufferLines(term, commandLine, to)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return ''
  const first = stripLeadingPrompt(lines[0])
  if (lines.length === 1) return first
  return [first, ...lines.slice(1).map((line) => line.trim())].join(' ').trim()
}

export function extractBlockOutput(
  term: Terminal,
  block: TerminalCommandBlock,
  maxLines = 120,
  maxChars = 6000
): string {
  const end = block.finishedAt !== null ? block.endLine : getAbsoluteCursorLine(term)
  const start = Math.max(0, block.outputStartLine)
  const rawLines = readBufferLines(term, start, end)
  // When OSC 133;C fires before the shell's newline, outputStartLine equals commandLine;
  // drop the echoed prompt+command line so copy and Ask Agent contain only command output.
  if (
    rawLines.length > 0 &&
    block.outputStartLine === block.commandLine &&
    block.command &&
    stripLeadingPrompt(rawLines[0]) === block.command
  ) {
    rawLines.shift()
  }
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') {
    rawLines.pop()
  }
  while (rawLines.length > 0 && rawLines[0].trim() === '') {
    rawLines.shift()
  }
  const sliced = rawLines.length > maxLines ? rawLines.slice(-maxLines) : rawLines
  let joined = sliced.join('\n')
  if (joined.length > maxChars) {
    joined = `…\n${joined.slice(-maxChars)}`
  }
  return joined
}

export function extractBlockCopyText(term: Terminal, block: TerminalCommandBlock): string {
  const output = extractBlockOutput(term, block, 400, 32000)
  if (block.command && output) return `$ ${block.command}\n${output}`
  if (block.command) return `$ ${block.command}`
  return output
}

export function buildAgentDebugPrompt(
  block: TerminalCommandBlock,
  outputTail: string,
  language: Language,
  evidenceName?: string
): string {
  const cmd = block.command || (language === 'zh-CN' ? '（未知命令）' : '(unknown command)')
  const code = block.exitCode ?? 1
  const evidenceLine = evidenceName
    ? language === 'zh-CN'
      ? `\n\n已附上证物袋 \`${evidenceName}\`，包含完整命令、退出码、工作目录、分支与输出片段。`
      : `\n\nEvidence pack attached: \`${evidenceName}\` (full command, exit code, working directory, branch and output tail).`
    : ''
  if (language === 'zh-CN') {
    return [
      `我在终端执行以下命令失败了（退出码 ${code}），请帮我分析原因并给出修复方案：`,
      '',
      `命令：\`${cmd}\``,
      outputTail ? `\n终端输出（末尾片段）：\n\`\`\`\n${outputTail}\n\`\`\`` : ''
    ]
      .filter(Boolean)
      .join('\n') + evidenceLine
  }
  return (
    [
      `The following terminal command failed with exit code ${code}. Please diagnose the root cause and suggest a fix:`,
      '',
      `Command: \`${cmd}\``,
      outputTail ? `\nTerminal output (tail):\n\`\`\`\n${outputTail}\n\`\`\`` : ''
    ]
      .filter(Boolean)
      .join('\n') + evidenceLine
  )
}

export interface TerminalBlockTracker {
  getBlocks: () => TerminalCommandBlock[]
  findBlock: (blockId: string) => TerminalCommandBlock | undefined
  clear: () => void
  dispose: () => void
}

export function createTerminalBlockTracker(deps: {
  tabId: string
  term: Terminal
  isIgnored: () => boolean
  onChange: (blocks: TerminalCommandBlock[]) => void
  onBlockFinished?: (block: TerminalCommandBlock) => void
}): TerminalBlockTracker {
  const { tabId, term, isIgnored, onChange, onBlockFinished } = deps
  let blocks: TerminalCommandBlock[] = []
  let activeBlock: TerminalCommandBlock | null = null
  let promptLine = 0
  let commandLine = 0
  let explicitCommand = ''
  let seq = 0

  const emit = () => {
    onChange(blocks.slice())
  }

  const handleOsc = (oscCode: 133 | 633, data: string): boolean => {
    const evt = parseOscShellIntegration(oscCode, data)
    if (!evt) return false
    if (isIgnored()) return true

    const line = getAbsoluteCursorLine(term)

    switch (evt.kind) {
      case 'prompt_start': {
        promptLine = line
        commandLine = line
        explicitCommand = ''
        break
      }
      case 'command_start': {
        commandLine = line
        break
      }
      case 'command_line': {
        explicitCommand = evt.command
        if (activeBlock && !activeBlock.command) {
          activeBlock = { ...activeBlock, command: evt.command }
          blocks = blocks.map((item) => (item.id === activeBlock!.id ? activeBlock! : item))
          emit()
        }
        break
      }
      case 'output_start': {
        const now = Date.now()
        // Finalize any lingering running block if the shell omitted OSC 133;D.
        if (activeBlock && activeBlock.finishedAt === null) {
          const prevCompleted: TerminalCommandBlock = {
            ...activeBlock,
            exitCode: 0,
            status: 'success',
            endLine: Math.max(activeBlock.outputStartLine, line - 1),
            finishedAt: now,
            durationMs: Math.max(0, now - activeBlock.startedAt)
          }
          blocks = blocks.map((item) => (item.id === prevCompleted.id ? prevCompleted : item))
          onBlockFinished?.(prevCompleted)
        }
        const command =
          explicitCommand || extractCommandFromBuffer(term, commandLine, line)
        const nextBlock: TerminalCommandBlock = {
          id: `${tabId}-blk-${++seq}`,
          tabId,
          command,
          exitCode: null,
          status: 'running',
          promptLine,
          commandLine,
          outputStartLine: line,
          endLine: line,
          startedAt: now,
          finishedAt: null,
          durationMs: null
        }
        activeBlock = nextBlock
        blocks = [...blocks.slice(-(MAX_TERMINAL_BLOCKS - 1)), nextBlock]
        explicitCommand = ''
        emit()
        break
      }
      case 'command_end': {
        if (!activeBlock) break
        const finishedAt = Date.now()
        const exitCode = evt.exitCode ?? 0
        const completed: TerminalCommandBlock = {
          ...activeBlock,
          exitCode,
          status: exitCode === 0 ? 'success' : 'error',
          endLine: Math.max(activeBlock.outputStartLine, line),
          finishedAt,
          durationMs: Math.max(0, finishedAt - activeBlock.startedAt)
        }
        blocks = blocks.map((item) => (item.id === completed.id ? completed : item))
        activeBlock = null
        emit()
        onBlockFinished?.(completed)
        break
      }
    }
    return true
  }

  const osc133 = term.parser.registerOscHandler(133, (data) => handleOsc(133, data))
  const osc633 = term.parser.registerOscHandler(633, (data) => handleOsc(633, data))

  return {
    getBlocks: () => blocks.slice(),
    findBlock: (blockId: string) => blocks.find((item) => item.id === blockId),
    clear: () => {
      blocks = []
      activeBlock = null
      explicitCommand = ''
      emit()
    },
    dispose: () => {
      osc133.dispose()
      osc633.dispose()
    }
  }
}
