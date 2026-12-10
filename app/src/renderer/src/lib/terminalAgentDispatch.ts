/** Match `@alias rest…` only at the start of a shell line. */
const AT_LINE = /^@([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/

/**
 * Approximate the number of terminal cells a code point occupies. Locally
 * echoed input (agent / slash capture) must erase the full width on
 * backspace; otherwise deleting a CJK glyph leaves a stray space behind.
 */
function codePointWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code === 0) return 0
  if (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0x200d
  ) {
    return 0
  }
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

function eraseLastCaptured(buffer: string): { buffer: string; erased: string } {
  if (buffer.length === 0) return { buffer, erased: '' }
  const chars = Array.from(buffer)
  const erased = chars.pop() ?? ''
  return { buffer: chars.join(''), erased }
}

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
  /** Current terminal cursor cell, used to preserve the shell prompt. */
  getCursorPosition?: () => { x: number; y: number }
}) {
  let capturing = false
  let captureKind: 'at' | 'followup' | 'slash' = 'at'
  let buffer = ''
  let typedLine = ''
  let captureStart: { x: number; y: number } | null = null

  const beginCapture = (kind: 'at' | 'followup' | 'slash', initial: string) => {
    capturing = true
    captureKind = kind
    buffer = initial
    captureStart = options.getCursorPosition?.() ?? null
  }

  const resetLine = () => {
    capturing = false
    captureKind = 'at'
    buffer = ''
    typedLine = ''
    captureStart = null
  }

  const eraseCaptureVisual = () => {
    if (!capturing || buffer.length === 0) return
    const cursor = options.getCursorPosition?.()
    if (captureStart && cursor && cursor.y === captureStart.y) {
      // Clear only the locally echoed text, keeping the shell prompt intact.
      options.echoLocal(`\x1b[${captureStart.x + 1}G\x1b[K`)
      return
    }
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
            const { buffer: nextBuffer, erased } = eraseLastCaptured(buffer)
            buffer = nextBuffer
            const width = Math.max(1, codePointWidth(erased))
            options.echoLocal(
              `${'\b'.repeat(width)}${' '.repeat(width)}${'\b'.repeat(width)}`
            )
            if (buffer.length === 0) {
              capturing = false
            }
          }
          continue
        }
        if (options.isFollowUpReady?.()) continue
        typedLine = typedLine.slice(0, -1)
        options.writePty(ch)
        continue
      }

      // Ignore other C0 controls except tab
      if (code < 32 && ch !== '\t') {
        if (!capturing && !options.isFollowUpReady?.()) options.writePty(ch)
        continue
      }

      if (typedLine.length === 0 && !capturing) {
        if (options.isFollowUpReady?.()) {
          beginCapture('followup', '')
          options.echoLocal(ch)
          buffer = ch
          continue
        } else if (ch === '@') {
          beginCapture('at', '@')
          options.echoLocal(ch)
          continue
        } else if (ch === '/' && options.isSlashCommand?.('/')) {
          beginCapture('slash', '/')
          options.echoLocal(ch)
          continue
        } else {
          typedLine += ch
          options.writePty(ch)
          continue
        }
      }

      if (capturing) {
        buffer += ch
        options.echoLocal(ch)
        continue
      }

      typedLine += ch
      options.writePty(ch)
    }
  }

  return {
    handleChunk,
    reset: resetLine,
    /** True when the local line has no typed text, so a notice can redraw the prompt. */
    isLineIdle: () => (capturing ? buffer.length === 0 : typedLine.length === 0),
    /** For paste: feed as a single chunk through the same rules. */
    handlePaste: (text: string) =>
      handleChunk(text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
  }
}
