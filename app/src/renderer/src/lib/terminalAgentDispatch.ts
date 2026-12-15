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

function prevCodePointIndex(value: string, index: number): number {
  if (index <= 0) return 0
  let next = index - 1
  const code = value.charCodeAt(next)
  if (code >= 0xdc00 && code <= 0xdfff && next > 0) {
    const high = value.charCodeAt(next - 1)
    if (high >= 0xd800 && high <= 0xdbff) next -= 1
  }
  return next
}

function nextCodePointIndex(value: string, index: number): number {
  if (index >= value.length) return value.length
  let next = index + 1
  const code = value.charCodeAt(index)
  if (code >= 0xd800 && code <= 0xdbff) {
    const low = value.charCodeAt(index + 1)
    if (low >= 0xdc00 && low <= 0xdfff) next = index + 2
  }
  return next
}

function charWidthAt(value: string, index: number): number {
  const code = value.codePointAt(index) ?? 0
  const ch = String.fromCodePoint(code)
  return Math.max(1, codePointWidth(ch))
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

type EscapeAction =
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'left' }
  | { kind: 'right' }
  | { kind: 'home' }
  | { kind: 'end' }
  | { kind: 'delete' }
  | { kind: 'enter' }
  | { kind: 'other' }

/**
 * Recognize cursor/navigation keys emitted by both the main keyboard and the
 * numeric keypad. Numpad arrow keys arrive as regular CSI/SS3 sequences
 * (`ESC [ A` / `ESC O A`, optionally with modifiers such as `ESC [ 1 ; 5 A`),
 * so handling the parsed final byte makes NumLock-off numpad navigation work
 * in the local prompt editor as well as in the shell.
 */
export function classifyEscapeSequence(sequence: string): EscapeAction {
  if (sequence.startsWith('\x1bO') && sequence.length >= 3) {
    const final = sequence[sequence.length - 1]
    if (final === 'A') return { kind: 'up' }
    if (final === 'B') return { kind: 'down' }
    if (final === 'C') return { kind: 'right' }
    if (final === 'D') return { kind: 'left' }
    if (final === 'H') return { kind: 'home' }
    if (final === 'F') return { kind: 'end' }
    if (final === 'M') return { kind: 'enter' }
    return { kind: 'other' }
  }
  if (sequence.startsWith('\x1b[') && sequence.length >= 3) {
    const final = sequence[sequence.length - 1]
    const params = sequence.slice(2, -1)
    const numeric = params.split(';')[0] ?? ''
    if (final === 'A') return { kind: 'up' }
    if (final === 'B') return { kind: 'down' }
    if (final === 'C') return { kind: 'right' }
    if (final === 'D') return { kind: 'left' }
    if (final === 'H') return { kind: 'home' }
    if (final === 'F') return { kind: 'end' }
    if (final === '~') {
      if (numeric === '1' || numeric === '7') return { kind: 'home' }
      if (numeric === '4' || numeric === '8') return { kind: 'end' }
      if (numeric === '3') return { kind: 'delete' }
    }
    return { kind: 'other' }
  }
  return sequence === '\x1b' ? { kind: 'other' } : { kind: 'other' }
}

/**
 * Soft-intercept shell input that starts with `@alias …` or one of the
 * app's slash commands.
 *
 * Key invariants:
 * - While another program owns the terminal (alternate screen / mouse mode /
 *   foreground child process), every keystroke is forwarded untouched so
 *   nested CLIs keep their own `@file` and `/command` inputs.
 * - Unknown `@xxx` lines and non-app slash lines are handed back to the
 *   shell instead of being swallowed (PowerShell splats, here-strings,
 *   absolute POSIX paths and nested CLI commands keep working).
 * - The local prompt editor handles cursor movement, editing keys and
 *   Up/Down history, including numpad arrow keys.
 */
export function createTerminalAtRouter(options: {
  getEnabledAliases: () => string[]
  getKnownAliases?: () => string[]
  writePty: (data: string) => void
  echoLocal: (data: string) => void
  onDispatch: (alias: string, prompt: string) => void
  onEmptyAlias: (alias: string) => void
  onDisabledAlias: (alias: string) => void
  onUnknownHint?: (line: string) => void
  /** True after a task finishes; plain lines then become follow-up prompts. */
  isFollowUpReady?: () => boolean
  /** True whenever the local agent UI owns input (prompt, running task, permissions). */
  isAgentMode?: () => boolean
  /** True when a nested TUI/foreground process should receive raw input. */
  isPassthrough?: () => boolean
  onFollowUp?: (line: string) => void
  onFollowUpCancel?: () => void
  /** True for exact managed shell slash commands (including arguments). */
  isSlashCommand?: (line: string) => boolean
  /** True while the typed slash line can still become a managed command. */
  isSlashPrefix?: (line: string) => boolean
  onSlashCommand?: (line: string) => void
  /** Current terminal cursor cell, used to preserve the shell prompt. */
  getCursorPosition?: () => { x: number; y: number }
}) {
  let capturing = false
  let captureKind: 'at' | 'followup' | 'slash' = 'at'
  let buffer = ''
  let cursor = 0
  let captureStart: { x: number; y: number } | null = null
  let shellTyped = ''
  // Set after cursor/history navigation or completion in shell mode: we no
  // longer know what text is on the shell line, so stop intercepting until
  // the next line boundary.
  let shellDirty = false
  let pendingEscape = ''

  const history: string[] = []
  let historyIndex = -1
  let historyDraft = ''

  const pushHistory = (line: string) => {
    const clean = line.trim()
    if (!clean) return
    if (history[history.length - 1] !== clean) history.push(clean)
    if (history.length > 200) history.splice(0, history.length - 200)
  }

  const knownAliasSet = (): Set<string> => {
    const source =
      options.getKnownAliases?.() ??
      options.getEnabledAliases()
    return new Set(
      source
        .map((item) => item.toLowerCase())
        .filter(Boolean)
    )
  }

  const enabledAliasSet = (): Set<string> =>
    new Set(
      options.getEnabledAliases()
        .map((item) => item.toLowerCase())
        .filter(Boolean)
    )

  const moveToCaptureStart = (): string => {
    const cursorPos = options.getCursorPosition?.()
    if (captureStart && cursorPos) {
      if (cursorPos.y === captureStart.y) {
        return `\x1b[${captureStart.x + 1}G`
      }
      if (cursorPos.y > captureStart.y) {
        const rows = cursorPos.y - captureStart.y
        return `\x1b[${rows}A\r\x1b[${captureStart.x + 1}G`
      }
    }
    return '\r'
  }

  const clearCapturedVisual = () => {
    const cursorPos = options.getCursorPosition?.()
    if (captureStart && cursorPos && cursorPos.y === captureStart.y) {
      // Same visual line: clear only the locally echoed text, keeping the
      // shell prompt intact.
      options.echoLocal(`${moveToCaptureStart()}\x1b[K`)
      return
    }
    if (captureStart) {
      // Wrapped line: clear from the recorded start cell to end of screen.
      options.echoLocal(`${moveToCaptureStart()}\x1b[J`)
      return
    }
    options.echoLocal('\r\x1b[2K')
  }

  const repaintCapture = () => {
    if (!capturing) return
    const before = buffer.slice(0, cursor)
    const after = buffer.slice(cursor)
    let seq = `${moveToCaptureStart()}\x1b[J`
    if (!after) {
      seq += buffer
    } else {
      // Save/restore cursor while writing the trailing text so the caret
      // stays at the logical edit position.
      seq += `${before}\x1b7${after}\x1b8`
    }
    options.echoLocal(seq)
  }

  const resetCapture = () => {
    capturing = false
    captureKind = 'at'
    buffer = ''
    cursor = 0
    captureStart = null
    historyIndex = -1
    historyDraft = ''
  }

  const resetShellLine = () => {
    shellTyped = ''
    shellDirty = false
  }

  const hardResetState = () => {
    capturing = false
    captureKind = 'at'
    buffer = ''
    cursor = 0
    captureStart = null
    historyIndex = -1
    historyDraft = ''
    shellTyped = ''
    shellDirty = false
    pendingEscape = ''
  }

  const beginCapture = (kind: 'at' | 'followup' | 'slash', initial = '') => {
    capturing = true
    captureKind = kind
    buffer = initial
    cursor = initial.length
    captureStart = options.getCursorPosition?.() ?? null
    historyIndex = -1
    historyDraft = ''
  }

  const insertText = (text: string) => {
    if (!text) return
    const atEnd = cursor >= buffer.length
    buffer = buffer.slice(0, cursor) + text + buffer.slice(cursor)
    cursor += text.length
    if (atEnd) {
      options.echoLocal(text)
    } else {
      repaintCapture()
    }
  }

  const deleteBackward = () => {
    if (cursor <= 0) return
    const start = prevCodePointIndex(buffer, cursor)
    const erased = buffer.slice(start, cursor)
    const atEnd = cursor >= buffer.length
    buffer = buffer.slice(0, start) + buffer.slice(cursor)
    cursor = start
    if (atEnd) {
      const width = charWidthAt(erased, 0)
      options.echoLocal(`${'\b'.repeat(width)}${' '.repeat(width)}${'\b'.repeat(width)}`)
    } else {
      repaintCapture()
    }
    if (buffer.length === 0) {
      const kind = captureKind
      // Keep the local prompt ready for follow-up input; for @/slash return
      // to the start of the shell line without forwarding DEL.
      resetCapture()
      if (kind === 'followup' && options.isFollowUpReady?.()) {
        // Nothing to print: the prompt prefix is still on screen.
      }
    }
  }

  const deleteForward = () => {
    if (cursor >= buffer.length) return
    const end = nextCodePointIndex(buffer, cursor)
    buffer = buffer.slice(0, cursor) + buffer.slice(end)
    repaintCapture()
    if (buffer.length === 0) resetCapture()
  }

  const eraseWordBeforeCursor = () => {
    if (cursor <= 0) return
    let index = cursor
    while (index > 0 && /\s/.test(buffer[index - 1])) index -= 1
    while (index > 0 && !/\s/.test(buffer[index - 1])) index -= 1
    buffer = buffer.slice(0, index) + buffer.slice(cursor)
    cursor = index
    repaintCapture()
    if (buffer.length === 0) resetCapture()
  }

  const moveCursorTo = (next: number) => {
    const clamped = Math.max(0, Math.min(buffer.length, next))
    if (clamped === cursor) return
    cursor = clamped
    repaintCapture()
  }

  const navigateHistory = (direction: -1 | 1) => {
    if (history.length === 0) return
    if (direction < 0) {
      if (historyIndex < 0) {
        historyDraft = buffer
        historyIndex = history.length - 1
      } else if (historyIndex > 0) {
        historyIndex -= 1
      } else {
        return
      }
    } else {
      if (historyIndex < 0) return
      if (historyIndex < history.length - 1) {
        historyIndex += 1
      } else {
        historyIndex = -1
        buffer = historyDraft
        cursor = buffer.length
        repaintCapture()
        return
      }
    }
    buffer = history[historyIndex] ?? ''
    cursor = buffer.length
    repaintCapture()
  }

  const handOffCaptureToPty = (appendEnter: boolean) => {
    const line = buffer
    clearCapturedVisual()
    resetCapture()
    if (appendEnter) {
      options.writePty(`${line}\r`)
      resetShellLine()
    } else {
      // The shell will echo the handed-off text itself. Keep typed state so
      // the rest of this chunk (or following keystrokes) goes straight to PTY.
      options.writePty(line)
      shellTyped = line
      shellDirty = false
    }
  }

  const atBufferIsPotentialCommand = (): boolean => {
    if (!buffer.startsWith('@')) return true
    const body = buffer.slice(1)
    if (!body) return true
    const match = /^([a-zA-Z0-9_-]*)([\s\S]*)$/.exec(body)
    if (!match) return false
    const token = (match[1] ?? '').toLowerCase()
    const rest = match[2] ?? ''
    if (!token) return rest.length === 0
    const known = knownAliasSet()
    if (!rest) {
      for (const alias of known) {
        if (alias.startsWith(token)) return true
      }
      return false
    }
    if (!/\s/.test(rest[0] ?? '')) return false
    return known.has(token)
  }

  const slashLineIsPotentialCommand = (): boolean =>
    options.isSlashPrefix ? options.isSlashPrefix(buffer) : true

  const finishCapture = (visuallyErase = true) => {
    const line = buffer
    if (visuallyErase) clearCapturedVisual()
    resetCapture()
    return line
  }

  const submitCapture = () => {
    if (!capturing) return
    const kind = captureKind
    if (kind === 'followup') {
      const line = finishCapture()
      pushHistory(line)
      options.echoLocal('\r\n')
      options.onFollowUp?.(line)
      return
    }
    if (kind === 'slash') {
      const line = buffer
      if (options.isSlashCommand?.(line)) {
        finishCapture()
        pushHistory(line)
        options.echoLocal('\r\n')
        options.onSlashCommand?.(line)
      } else {
        handOffCaptureToPty(true)
      }
      return
    }

    const line = buffer
    const matched = matchAgentAtLine(line)
    if (matched) {
      const enabled = enabledAliasSet()
      const known = knownAliasSet()
      if (enabled.has(matched.alias)) {
        if (matched.prompt) {
          finishCapture()
          pushHistory(line)
          options.echoLocal(
            `\r\n\x1b[38;2;120;180;120m→ @${matched.alias}\x1b[0m ${matched.prompt}\r\n`
          )
          options.onDispatch(matched.alias, matched.prompt)
        } else {
          finishCapture()
          pushHistory(line)
          options.echoLocal('\r\n')
          options.onEmptyAlias(matched.alias)
        }
        return
      }
      if (known.has(matched.alias)) {
        finishCapture()
        options.echoLocal('\r\n')
        options.onDisabledAlias(matched.alias)
        return
      }
    }
    if (line.trim() === '@' && options.onUnknownHint) {
      finishCapture()
      options.echoLocal('\r\n')
      options.onUnknownHint(line)
      return
    }
    // Not an app command: hand the complete line back to the shell untouched.
    handOffCaptureToPty(true)
  }

  const handleCaptureEscape = (sequence: string): boolean => {
    if (sequence === '\x1b') {
      // Escape cancels the in-progress local edit while preserving the prompt
      // prefix (and without sending Escape to the hidden shell).
      if (buffer.length > 0) clearCapturedVisual()
      resetCapture()
      return true
    }
    const action = classifyEscapeSequence(sequence)
    if (action.kind === 'other') return false
    if (action.kind === 'up') navigateHistory(-1)
    else if (action.kind === 'down') navigateHistory(1)
    else if (action.kind === 'left') moveCursorTo(prevCodePointIndex(buffer, cursor))
    else if (action.kind === 'right') moveCursorTo(nextCodePointIndex(buffer, cursor))
    else if (action.kind === 'home') moveCursorTo(0)
    else if (action.kind === 'end') moveCursorTo(buffer.length)
    else if (action.kind === 'delete') deleteForward()
    else if (action.kind === 'enter') submitCapture()
    return true
  }

  const splitEscapeSequence = (
    data: string,
    index: number
  ): { sequence: string; next: number; incomplete: boolean } => {
    if (index + 1 >= data.length) {
      return { sequence: '\x1b', next: index + 1, incomplete: false }
    }
    const next = data[index + 1]
    if (next === '[') {
      let end = index + 2
      while (end < data.length) {
        const code = data.charCodeAt(end)
        if (code >= 0x40 && code <= 0x7e) {
          return { sequence: data.slice(index, end + 1), next: end + 1, incomplete: false }
        }
        end += 1
      }
      return { sequence: '', next: data.length, incomplete: true }
    }
    if (next === 'O') {
      if (index + 2 >= data.length) {
        return { sequence: '', next: data.length, incomplete: true }
      }
      return { sequence: data.slice(index, index + 3), next: index + 3, incomplete: false }
    }
    return { sequence: data.slice(index, index + 2), next: index + 2, incomplete: false }
  }

  const appendToCapture = (ch: string): boolean => {
    const wasCapturing = capturing
    if (!wasCapturing) return true
    insertText(ch)
    if (captureKind === 'at' && !atBufferIsPotentialCommand()) {
      handOffCaptureToPty(false)
      return false
    }
    if (captureKind === 'slash' && !slashLineIsPotentialCommand()) {
      handOffCaptureToPty(false)
      return false
    }
    return true
  }

  const handleChunk = (data: string) => {
    if (!data) return
    if (pendingEscape) {
      data = pendingEscape + data
      pendingEscape = ''
    }
    const passthrough = options.isPassthrough?.() === true
    if (passthrough) {
      // A nested interactive program owns the terminal. Never locally echo,
      // intercept @alias, or swallow cursor keys while it is running.
      hardResetState()
      options.writePty(data.replace(/\r?\n/g, '\r'))
      return
    }

    for (let i = 0; i < data.length; ) {
      const code = data.charCodeAt(i)

      // Escape sequences: CSI / SS3 / Alt+key.
      if (code === 0x1b) {
        const parsed = splitEscapeSequence(data, i)
        if (parsed.incomplete) {
          pendingEscape = data.slice(i)
          return
        }
        const sequence = parsed.sequence
        i = parsed.next
        const isFocusReport = sequence === '\x1b[I' || sequence === '\x1b[O'
        if (isFocusReport) continue

        if (capturing) {
          handleCaptureEscape(sequence)
          continue
        }
        const agentActive =
          options.isAgentMode?.() === true || options.isFollowUpReady?.() === true
        if (agentActive) {
          const action = classifyEscapeSequence(sequence)
          if (action.kind === 'up' || action.kind === 'down') {
            beginCapture('followup')
            navigateHistory(action.kind === 'up' ? -1 : 1)
          }
          // Other escape keys in the local prompt are consumed rather than
          // sent to the hidden shell.
          continue
        }
        if (options.isFollowUpReady?.()) continue
        // Shell mode: keep raw sequences working (history recall, editing,
        // nested key modes) and mark the shell line as unknown until Enter.
        options.writePty(sequence)
        shellDirty = true
        continue
      }

      if (code === 3) {
        // Ctrl+C
        const agentActive =
          options.isAgentMode?.() === true || options.isFollowUpReady?.() === true
        if (capturing || agentActive) {
          const followUpContext =
            (capturing && captureKind === 'followup') ||
            options.isFollowUpReady?.() === true ||
            options.isAgentMode?.() === true
          if (!followUpContext && capturing) {
            // Shell @/slash capture: let the shell itself print ^C and a fresh
            // prompt so its cursor state stays in sync with the terminal.
            clearCapturedVisual()
            resetCapture()
            resetShellLine()
            options.writePty('\x03')
            i += 1
            continue
          }
          const wasFollowUp =
            (capturing && captureKind === 'followup') ||
            options.isFollowUpReady?.() === true
          if (capturing) clearCapturedVisual()
          if (capturing || options.isFollowUpReady?.() === true) {
            options.echoLocal('^C\r\n')
            resetCapture()
            resetShellLine()
            if (wasFollowUp) options.onFollowUpCancel?.()
          } else {
            // Running task: ignore Ctrl+C so it is not sent to the hidden shell.
            resetCapture()
          }
          i += 1
          continue
        }
        options.writePty('\x03')
        resetShellLine()
        i += 1
        continue
      }

      // Enter
      if (code === 13 || code === 10) {
        i += 1
        if (capturing) {
          submitCapture()
          continue
        }
        if (options.isAgentMode?.() === true || options.isFollowUpReady?.() === true) {
          if (options.isFollowUpReady?.()) {
            options.echoLocal('\r\n')
            options.onFollowUp?.('')
          }
          continue
        }
        options.writePty('\r')
        resetShellLine()
        continue
      }

      // Backspace / DEL
      if (code === 0x7f || code === 8) {
        i += 1
        if (capturing) {
          deleteBackward()
          continue
        }
        if (options.isAgentMode?.() === true || options.isFollowUpReady?.() === true) {
          if (options.isFollowUpReady?.()) continue
          continue
        }
        if (shellTyped.length > 0) {
          const chars = Array.from(shellTyped)
          chars.pop()
          shellTyped = chars.join('')
        }
        options.writePty('\x7f')
        continue
      }

      // Local prompt line editing shortcuts.
      if (capturing && code === 1) {
        moveCursorTo(0)
        i += 1
        continue
      }
      if (capturing && code === 5) {
        moveCursorTo(buffer.length)
        i += 1
        continue
      }
      if (capturing && code === 21) {
        buffer = buffer.slice(cursor)
        cursor = 0
        if (buffer.length === 0) {
          clearCapturedVisual()
          resetCapture()
        } else {
          repaintCapture()
        }
        i += 1
        continue
      }
      if (capturing && code === 23) {
        eraseWordBeforeCursor()
        i += 1
        continue
      }

      // Ignore other C0 controls except tab
      if (code < 32 && code !== 9) {
        if (
          !capturing &&
          options.isAgentMode?.() !== true &&
          options.isFollowUpReady?.() !== true
        ) {
          if (code === 16 || code === 14) shellDirty = true
          options.writePty(data[i])
        }
        i += 1
        continue
      }

      // Read one whole code point (CJK, emoji, surrogate pairs).
      let ch = data[i]
      let step = 1
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < data.length) {
        const low = data.charCodeAt(i + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          ch = data.slice(i, i + 2)
          step = 2
        }
      }
      i += step

      const agentActive =
        options.isAgentMode?.() === true || options.isFollowUpReady?.() === true

      if (agentActive) {
        if (!capturing) {
          // First printable character starts the local follow-up/permission line.
          if (ch === '\t') continue
          beginCapture('followup')
        }
        if (ch === '\t') continue
        insertText(ch)
        continue
      }

      if (capturing) {
        if (ch === '\t') continue
        appendToCapture(ch)
        continue
      }

      // Shell mode, still at a clean line start.
      if (ch === '\t') {
        options.writePty('\t')
        shellDirty = true
        continue
      }
      if (!shellDirty && shellTyped.length === 0) {
        if (ch === '@') {
          beginCapture('at', '@')
          options.echoLocal('@')
          continue
        }
        if (ch === '/' && (options.isSlashPrefix?.('/') ?? true)) {
          beginCapture('slash', '/')
          options.echoLocal('/')
          continue
        }
      }
      if (shellDirty) {
        shellTyped += ch
        options.writePty(ch)
        continue
      }
      shellTyped += ch
      options.writePty(ch)
    }
  }

  return {
    handleChunk,
    reset: resetCapture,
    /** Clear an in-progress local line without touching the hidden shell. */
    clearLine: (): boolean => {
      if (!capturing) {
        resetCapture()
        return false
      }
      const hadContent = buffer.length > 0
      if (hadContent) clearCapturedVisual()
      resetCapture()
      return hadContent
    },
    /** True when the local line has no typed text, so a notice can redraw the prompt. */
    isLineIdle: () => (capturing ? buffer.length === 0 : shellTyped.length === 0 && !shellDirty),
    /** For paste: feed as a single chunk through the same rules. */
    handlePaste: (text: string) => {
      const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      if (!normalized) return
      if (options.isPassthrough?.() === true) {
        options.writePty(normalized.replace(/\n/g, '\r'))
        return
      }
      const localPrompt =
        capturing ||
        options.isAgentMode?.() === true ||
        options.isFollowUpReady?.() === true
      if (localPrompt) {
        // Pasting a multi-line prompt into the local editor should not submit
        // each line as a separate task; flatten line breaks into spaces.
        handleChunk(normalized.replace(/\n+/g, ' '))
        return
      }
      handleChunk(normalized)
    }
  }
}
