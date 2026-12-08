/** Match `@alias rest…` only at the start of a shell line. */
const AT_LINE = /^@([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/

export function parseAgentAtCommand(
  line: string,
  enabledAliases: Iterable<string>
): { alias: string; prompt: string } | null {
  const trimmed = line.replace(/\r/g, '').trimEnd()
  const match = trimmed.match(AT_LINE)
  if (!match) return null
  const alias = match[1].toLowerCase()
  const allowed = new Set(
    [...enabledAliases].map((item) => item.toLowerCase()).filter(Boolean)
  )
  if (!allowed.has(alias)) return null
  const prompt = (match[2] ?? '').trim()
  if (!prompt) return null
  return { alias, prompt }
}

/**
 * Soft-intercept shell input that starts with `@enabledAlias …`.
 * Non-@ lines pass through to the PTY immediately so vim/REPL stay intact.
 */
export function createTerminalAtRouter(options: {
  getEnabledAliases: () => string[]
  writePty: (data: string) => void
  echoLocal: (data: string) => void
  onDispatch: (alias: string, prompt: string) => void
  onEmptyAlias: (alias: string) => void
  onUnknownHint?: (line: string) => void
}) {
  let lineStart = true
  let capturing = false
  let buffer = ''

  const resetLine = () => {
    lineStart = true
    capturing = false
    buffer = ''
  }

  const eraseCaptureVisual = () => {
    if (!capturing || buffer.length === 0) return
    options.echoLocal(`\r\x1b[2K`)
  }

  const handleChunk = (data: string) => {
    for (let i = 0; i < data.length; i++) {
      const ch = data[i]
      const code = ch.charCodeAt(0)

      // Ctrl+C
      if (code === 3) {
        if (capturing) {
          eraseCaptureVisual()
          options.echoLocal('^C\r\n')
          resetLine()
          continue
        }
        options.writePty(ch)
        resetLine()
        continue
      }

      // Enter
      if (ch === '\r' || ch === '\n') {
        if (capturing) {
          const parsed = parseAgentAtCommand(buffer, options.getEnabledAliases())
          eraseCaptureVisual()
          if (parsed) {
            options.echoLocal(
              `\r\n\x1b[38;2;120;180;120m→ @${parsed.alias}\x1b[0m ${parsed.prompt}\r\n`
            )
            options.onDispatch(parsed.alias, parsed.prompt)
          } else {
            const bare = buffer.match(/^@([a-zA-Z0-9_-]+)\s*$/)
            if (bare) {
              options.echoLocal(`\r\n`)
              options.onEmptyAlias(bare[1].toLowerCase())
            } else {
              // Unknown @… — fall through to the real shell.
              options.writePty(`${buffer}\r`)
            }
          }
          resetLine()
          continue
        }
        options.writePty(ch === '\n' ? '\r' : ch)
        resetLine()
        continue
      }

      // Backspace / DEL
      if (ch === '\x7f' || ch === '\b') {
        if (capturing) {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1)
            options.echoLocal('\b \b')
            if (buffer.length === 0) {
              capturing = false
              lineStart = true
            }
          }
          continue
        }
        options.writePty(ch)
        continue
      }

      // Ignore other C0 controls except tab
      if (code < 32 && ch !== '\t') {
        if (!capturing) options.writePty(ch)
        continue
      }

      if (lineStart && !capturing) {
        if (ch === '@') {
          capturing = true
          buffer = '@'
          options.echoLocal(ch)
          lineStart = false
          continue
        }
        lineStart = false
        options.writePty(ch)
        continue
      }

      if (capturing) {
        buffer += ch
        options.echoLocal(ch)
        continue
      }

      options.writePty(ch)
    }
  }

  return {
    handleChunk,
    reset: resetLine,
    /** For paste: feed as a single chunk through the same rules. */
    handlePaste: (text: string) => handleChunk(text)
  }
}
