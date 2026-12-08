/** Match `@alias rest…` only at the start of a shell line. */
const AT_LINE = /^@([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/

export function matchAgentAtLine(
  line: string
): { alias: string; prompt: string } | null {
  const trimmed = line.replace(/\r/g, '').trimEnd()
  const match = trimmed.match(AT_LINE)
  if (!match) return null
  return {
    alias: match[1].toLowerCase(),
    prompt: (match[2] ?? '').trim()
  }
}

export function parseAgentAtCommand(
  line: string,
  enabledAliases: Iterable<string>
): { alias: string; prompt: string } | null {
  const matched = matchAgentAtLine(line)
  if (!matched) return null
  const allowed = new Set(
    [...enabledAliases].map((item) => item.toLowerCase()).filter(Boolean)
  )
  if (!allowed.has(matched.alias)) return null
  if (!matched.prompt) return null
  return matched
}

/**
 * Soft-intercept shell input that starts with `@alias …`.
 * Non-@ lines pass through to the PTY immediately so vim/REPL stay intact.
 * Matched `@alias` lines are NEVER forwarded to the shell (PowerShell would
 * treat `@` as splat and throw ParserError).
 */
export function createTerminalAtRouter(options: {
  getEnabledAliases: () => string[]
  writePty: (data: string) => void
  echoLocal: (data: string) => void
  onDispatch: (alias: string, prompt: string) => void
  onEmptyAlias: (alias: string) => void
  onDisabledAlias: (alias: string) => void
  onUnknownHint?: (line: string) => void
  /** True after a task finishes; plain lines then become follow-up prompts. */
  isFollowUpReady?: () => boolean
  onFollowUp?: (line: string) => void
  onFollowUpCancel?: () => void
  /** Shell-level slash commands such as /fusion or /session. */
  isSlashCommand?: (line: string) => boolean
  onSlashCommand?: (line: string) => void
}) {
  let lineStart = true
  let capturing = false
  let captureKind: 'at' | 'followup' | 'slash' = 'at'
  let buffer = ''

  const resetLine = () => {
    lineStart = true
    capturing = false
    captureKind = 'at'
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

      // Escape sequences (arrows, function keys, Alt combos, mouse reports)
      // are terminal control input. Forward them as a whole without touching
      // the shell line-start state, otherwise a single F11/arrow press makes
      // the next "@alias" look mid-line and gets sent to PowerShell.
      if (ch === '\x1b') {
        let end = i + 1
        if (data[end] === '[') {
          end += 1
          while (end < data.length) {
            const sequenceCode = data.charCodeAt(end)
            end += 1
            if (sequenceCode >= 0x40 && sequenceCode <= 0x7e) break
          }
        } else if (data[end] === 'O' && end + 1 < data.length) {
          end += 2
        } else if (end < data.length) {
          end += 1
        }
        const sequence = data.slice(i, end)
        const isFocusReport = sequence === '\x1b[I' || sequence === '\x1b[O'
        if (
          !capturing &&
          !options.isFollowUpReady?.() &&
          !isFocusReport
        ) {
          options.writePty(sequence)
        }
        i = end - 1
        continue
      }

      // Ctrl+C
      if (code === 3) {
        if (capturing || options.isFollowUpReady?.()) {
          const followUp =
            capturing ? captureKind === 'followup' : Boolean(options.isFollowUpReady?.())
          eraseCaptureVisual()
          options.echoLocal('^C\r\n')
          resetLine()
          if (followUp) options.onFollowUpCancel?.()
          continue
        }
        options.writePty(ch)
        resetLine()
        continue
      }

      // Enter
      if (ch === '\r' || ch === '\n') {
        if (capturing) {
          if (captureKind === 'slash') {
            const line = buffer
            eraseCaptureVisual()
            options.echoLocal('\r\n')
            resetLine()
            if (options.isSlashCommand?.(line)) options.onSlashCommand?.(line)
            else options.writePty(`${line}\r`)
            continue
          }
          if (captureKind === 'followup') {
            const line = buffer
            eraseCaptureVisual()
            options.echoLocal('\r\n')
            resetLine()
            options.onFollowUp?.(line)
            continue
          }
          const matched = matchAgentAtLine(buffer)
          const enabled = new Set(
            options.getEnabledAliases().map((item) => item.toLowerCase()).filter(Boolean)
          )
          eraseCaptureVisual()
          if (matched) {
            if (!enabled.has(matched.alias)) {
              options.echoLocal(`\r\n`)
              options.onDisabledAlias(matched.alias)
            } else if (!matched.prompt) {
              options.echoLocal(`\r\n`)
              options.onEmptyAlias(matched.alias)
            } else {
              options.echoLocal(
                `\r\n\x1b[38;2;120;180;120m→ @${matched.alias}\x1b[0m ${matched.prompt}\r\n`
              )
              options.onDispatch(matched.alias, matched.prompt)
            }
          } else {
            // `@` alone / incomplete — never feed splat syntax to PowerShell.
            options.echoLocal(`\r\n`)
            options.onUnknownHint?.(buffer)
          }
          resetLine()
          continue
        }
        if (options.isFollowUpReady?.()) {
          options.echoLocal('\r\n')
          resetLine()
          options.onFollowUp?.('')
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
        if (options.isFollowUpReady?.()) continue
        options.writePty(ch)
        continue
      }

      // Ignore other C0 controls except tab
      if (code < 32 && ch !== '\t') {
        if (!capturing && !options.isFollowUpReady?.()) options.writePty(ch)
        continue
      }

      if (lineStart && !capturing) {
        if (options.isFollowUpReady?.()) {
          capturing = true
          captureKind = 'followup'
          buffer = ''
        } else if (ch === '@') {
          capturing = true
          captureKind = 'at'
          buffer = '@'
          options.echoLocal(ch)
          lineStart = false
          continue
        } else if (ch === '/' && options.isSlashCommand?.('/')) {
          capturing = true
          captureKind = 'slash'
          buffer = '/'
          options.echoLocal(ch)
          lineStart = false
          continue
        } else {
          lineStart = false
          options.writePty(ch)
          continue
        }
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
    handlePaste: (text: string) =>
      handleChunk(text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
  }
}
