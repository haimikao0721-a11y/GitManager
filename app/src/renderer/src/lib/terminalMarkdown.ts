const RESET = '\x1b[0m'
const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const ITALIC = '\x1b[3m'
const UNDERLINE = '\x1b[4m'
const STRIKE = '\x1b[9m'
const CYAN = '\x1b[36m'
const NL = '\r\n'

// eslint-disable-next-line no-control-regex -- ANSI escapes are control characters by design
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex -- control bytes must be stripped from agent output
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

export function sanitizeTerminalText(input: string): string {
  return String(input ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(CONTROL_CHARS, '')
}

function inlineMarkdown(text: string): string {
  const codes: string[] = []
  let value = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codes.push(code)
    return `\uE000${codes.length - 1}\uE000`
  })

  value = value.replace(
    /!\[([^\]]*)\]\(([^)]+)\)/g,
    (_match, alt: string, url: string) => `${DIM}[image${alt ? `: ${alt}` : ''}] ${url}${RESET}`
  )
  value = value.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_match, label: string, url: string) => `${UNDERLINE}${label}${RESET} ${DIM}(${url})${RESET}`
  )
  value = value.replace(/\*\*([^*\n]+)\*\*/g, `${BOLD}$1${RESET}`)
  value = value.replace(/__([^_\n]+)__/g, `${BOLD}$1${RESET}`)
  value = value.replace(/~~([^~\n]+)~~/g, `${STRIKE}$1${RESET}`)
  value = value.replace(/(^|[\s(])\*([^*\n]+)\*/g, `$1${ITALIC}$2${RESET}`)
  value = value.replace(/(^|[\s(])_([^_\n]+)_/g, `$1${ITALIC}$2${RESET}`)
  value = value.replace(
    /\uE000(\d+)\uE000/g,
    (_match, index: string) => `${CYAN}${codes[Number(index)] ?? ''}${RESET}`
  )
  return value
}

export interface TerminalMarkdownOptions {
  dim?: boolean
  gutter?: string
}

export interface TerminalMarkdownStream {
  push: (chunk: string, final?: boolean) => string
  reset: () => void
}

/**
 * Line-buffered Markdown -> ANSI renderer for xterm.
 * It only prints complete lines so streaming output never shows broken markup.
 */
export function createTerminalMarkdownStream(
  options: TerminalMarkdownOptions = {}
): TerminalMarkdownStream {
  let pending = ''
  let fence: { marker: string; language: string } | null = null

  const decorate = (line: string) => {
    let body = line
    if (options.dim) body = `${DIM}${body}${RESET}`
    if (options.gutter) body = `${options.gutter}${body}`
    return body + NL
  }

  const formatLine = (raw: string): string | null => {
    const line = raw.replace(/\r$/, '')
    const trimmedStart = line.trimStart()

    const fenceMatch = trimmedStart.match(/^(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence.marker[0] &&
        fenceMatch[1].length >= fence.marker.length &&
        !fenceMatch[2].trim()
      ) {
        fence = null
        return `${DIM}└${'─'.repeat(18)}${RESET}`
      }
      return `${DIM}│${RESET} ${line}`
    }
    if (fenceMatch) {
      fence = {
        marker: fenceMatch[1],
        language: fenceMatch[2].trim()
      }
      return `${DIM}┌─${fence.language ? ` ${fence.language} ` : ''}${'─'.repeat(16)}${RESET}`
    }

    if (!line.trim()) return ''

    const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/)
    if (heading) {
      const level = heading[1].length
      return `${BOLD}${level <= 2 ? UNDERLINE : ''}${CYAN}${inlineMarkdown(heading[2])}${RESET}`
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      return `${DIM}${'─'.repeat(30)}${RESET}`
    }

    const quote = line.match(/^\s*>\s?(.*)$/)
    if (quote) {
      return `${DIM}│${RESET} ${inlineMarkdown(quote[1])}`
    }

    const taskItem = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/)
    if (taskItem) {
      const checked = taskItem[2].toLowerCase() === 'x'
      return `${taskItem[1]}${checked ? '☑' : '☐'} ${inlineMarkdown(taskItem[3])}`
    }

    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/)
    if (bullet) {
      return `${bullet[1]}• ${inlineMarkdown(bullet[2])}`
    }

    const numbered = line.match(/^(\s*)(\d{1,3}[.)])\s+(.*)$/)
    if (numbered) {
      return `${numbered[1]}${numbered[2]} ${inlineMarkdown(numbered[3])}`
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim())
      if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return null
      if (cells.length >= 2) {
        return cells.map(inlineMarkdown).join(`${DIM} │ ${RESET}`)
      }
    }

    return inlineMarkdown(line)
  }

  const push = (chunk: string, final = false) => {
    pending += sanitizeTerminalText(chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n')

    let out = ''
    let newline = pending.indexOf('\n')
    while (newline >= 0) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      const formatted = formatLine(line)
      if (formatted !== null) out += decorate(formatted)
      newline = pending.indexOf('\n')
    }

    if (final) {
      if (pending) {
        const formatted = formatLine(pending)
        if (formatted !== null) out += decorate(formatted)
        pending = ''
      }
      if (fence) {
        fence = null
        out += decorate(`${DIM}└${'─'.repeat(18)}${RESET}`)
      }
    }
    return out
  }

  return {
    push,
    reset: () => {
      pending = ''
      fence = null
    }
  }
}
