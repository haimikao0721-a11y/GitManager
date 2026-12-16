import type { AgentTask, AgentTaskStatus } from '@/types/api'
import { tStatic } from '@/lib/i18n'
import { useAppStore } from '@/store/app'
import { createTerminalMarkdownStream, sanitizeTerminalText } from '@/lib/terminalMarkdown'
import { resolveAgentModelInfo } from '@/lib/terminalMetrics'

const RESET = '\x1b[0m'
const DIM = '\x1b[2m'
const CYAN = '\x1b[36m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const RED = '\x1b[31m'

function isTerminalStatus(status: AgentTaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'paused'
  )
}

function formatDuration(ms: number): string {
  if (!ms || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

function formatCost(amount: number, currency: string): string {
  if (!amount || amount <= 0) return ''
  const value = amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)
  return `${value} ${currency || 'USD'}`
}

function oneLine(value: string, limit: number): string {
  const text = sanitizeTerminalText(value).replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function hasVisibleText(value: string): boolean {
  return sanitizeTerminalText(value).trim().length > 0
}

function isTerminalStepStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function usageText(task: AgentTask): string {
  const parts: string[] = []
  const used = Number(task.usage?.used ?? 0)
  const size = Number(task.usage?.size ?? 0)
  if (used > 0 || size > 0) {
    parts.push(`${used.toLocaleString()} / ${size.toLocaleString()} tokens`)
  }
  const cost = formatCost(
    Number(task.usage?.cost?.amount ?? 0),
    String(task.usage?.cost?.currency ?? '')
  )
  if (cost) parts.push(`$${cost}`)
  return parts.join(' · ')
}

export interface TerminalAgentStreamOptions {
  onFinished?: (task: AgentTask) => void
  isLineIdle?: () => boolean
  registerLiveLineClear?: (handler: () => void) => () => void
}

/**
 * Streams one ACP task into a terminal: status, tool steps, reasoning summary,
 * and Markdown-formatted output. Returns an unsubscribe function.
 */
export function attachTerminalAgentStream(
  initial: AgentTask,
  write: (data: string) => void,
  options: TerminalAgentStreamOptions = {}
): () => void {
  const outputStream = createTerminalMarkdownStream()

  let lastOutput = ''
  let outputStarted = false
  let lastStatus: AgentTaskStatus | '' = ''
  let permissionKey = ''
  let finished = false
  let lastTask: AgentTask | null = null
  let unsubscribe: (() => void) | null = null
  let unregisterLiveLine: (() => void) | null = null
  let liveLineActive = false
  let liveLineText = ''

  const terminalIdle = () => options.isLineIdle?.() !== false

  const clearLiveLine = () => {
    if (!liveLineActive) return
    liveLineActive = false
    liveLineText = ''
    if (terminalIdle()) {
      write('\x1b[1A\r\x1b[2K')
    } else {
      write('\x1b7\x1b[1A\r\x1b[2K\x1b8')
    }
  }

  const emit = (data: string) => {
    if (!data) return
    clearLiveLine()
    write(data)
  }

  const showLiveLine = (text: string) => {
    if (finished) return
    if (!text) {
      clearLiveLine()
      return
    }
    if (!terminalIdle()) return
    if (liveLineActive) {
      if (liveLineText === text) return
      write(`\x1b[1A\r\x1b[2K\x1b[?7l${text}\x1b[?7h\r\n`)
    } else {
      write(`\x1b[?7l${text}\x1b[?7h\r\n`)
      liveLineActive = true
    }
    liveLineText = text
  }

  const printHeader = (task: AgentTask) => {
    const shortId = task.id.replace(/^task_/, '').slice(-8)
    emit(
      `\r\n${CYAN}▸ ${tStatic('terminalAgentStreamTitle', {
        alias: task.alias,
        id: shortId
      })}${RESET}\r\n`
    )
    const autonomy =
      task.autonomy === 'unattended'
        ? tStatic('agentAutonomyUnattended')
        : task.autonomy === 'auto'
          ? tStatic('agentAutonomyAuto')
          : ''
    const state = useAppStore.getState()
    const ext = (state.config?.agentExtensions ?? []).find(
      (item) =>
        item.id === task.extensionId ||
        item.alias.toLowerCase() === task.alias.toLowerCase()
    )
    const modelInfo = resolveAgentModelInfo(
      ext,
      state.extensionModels[ext?.id || task.extensionId],
      task.configValues
    )
    const meta = Array.from(
      new Set(
        [
          modelInfo.modelLabel,
          modelInfo.effortLabel,
          task.configValues?.mode,
          autonomy
        ].filter((value) => Boolean(value && String(value).trim()))
      )
    ).join(' · ')
    if (meta) emit(`${DIM}  ${oneLine(meta, 180)}${RESET}\r\n`)
    const prompt = oneLine(task.prompt, 260)
    if (prompt) emit(`${DIM}  > ${prompt}${RESET}\r\n`)
  }

  const feedOutput = (task: AgentTask, final: boolean) => {
    const full = task.outputText ?? ''
    if (full !== lastOutput) {
      // A poll/event race can briefly deliver an older, shorter snapshot.
      // Treat that as stale instead of resetting and re-printing everything.
      if (full.length < lastOutput.length && lastOutput.startsWith(full)) {
        // Ignore stale snapshot.
      } else {
        let delta: string
        if (full.startsWith(lastOutput)) {
          delta = full.slice(lastOutput.length)
        } else {
          // Snapshot was rewritten/reordered. Find the longest common prefix
          // and continue from there instead of re-printing the whole answer
          // a second time (which used to duplicate long outputs).
          let common = 0
          const max = Math.min(full.length, lastOutput.length)
          while (common < max && full.charCodeAt(common) === lastOutput.charCodeAt(common)) {
            common += 1
          }
          const lastNewline = lastOutput.lastIndexOf('\n')
          if (common > lastNewline + 1) {
            // Divergence happened inside the not-yet-flushed trailing line;
            // Markdown stream had not emitted it yet, so re-feed that line.
            common = lastNewline + 1
          }
          outputStream.reset()
          delta = full.slice(common)
        }
        lastOutput = full
        if (!outputStarted && hasVisibleText(full)) {
          outputStarted = true
          emit(`\r\n${DIM}── ${tStatic('terminalAgentOutputStream')} ──${RESET}\r\n`)
        }
        if (delta) {
          const rendered = outputStream.push(delta)
          if (rendered) emit(rendered)
        }
      }
    }
    if (final) {
      const tail = outputStream.push('', true)
      if (tail) emit(tail)
    }
  }

  const failedStepsText = (failed: number): string =>
    failed > 0
      ? ` · ${tStatic('terminalAgentToolChainFailed', { count: failed })}`
      : ''

  const updateLiveToolLine = (task: AgentTask) => {
    if (isTerminalStatus(task.status)) {
      clearLiveLine()
      return
    }
    const steps = task.steps ?? []
    if (steps.length === 0) {
      clearLiveLine()
      return
    }
    const active =
      [...steps].reverse().find((step) => !isTerminalStepStatus(step.status)) ?? null
    if (!active) {
      clearLiveLine()
      return
    }
    const total = steps.length
    const failed = steps.filter((step) => step.status === 'failed').length
    const done = steps.filter((step) => isTerminalStepStatus(step.status)).length
    const title = oneLine(active.title, 80)
    let text = `${DIM}  ↳ ${tStatic('terminalAgentToolChainLive', {
      done,
      count: total,
      title
    })}`
    if (failed > 0) {
      text += `${RESET}${RED} · ${tStatic('terminalAgentToolChainFailed', { count: failed })}${RESET}${DIM}`
    }
    text += RESET
    showLiveLine(text)
  }

  const printStatus = (task: AgentTask) => {
    if (task.status === lastStatus) {
      if (task.status !== 'waiting_permission') return
    }
    lastStatus = task.status
    if (task.status === 'running') {
      permissionKey = ''
      emit(`${DIM}[${tStatic('terminalAgentStatusRunning')}]${RESET}\r\n`)
      return
    }
    if (task.status === 'waiting_permission' && task.pendingPermission) {
      const options = (task.pendingPermission.options ?? [])
        .map((option) => option.name || option.optionId)
        .join(' / ')
      const key = `${task.pendingPermission.title}:${options}`
      if (permissionKey === key) return
      permissionKey = key
      emit(
        `\r\n${YELLOW}[${tStatic('terminalAgentStatusWaiting')}] ${oneLine(
          task.pendingPermission.title,
          160
        )}${RESET}\r\n`
      )
      if (options) {
        emit(
          `${DIM}  ${tStatic('terminalAgentPermissionOptions', {
            options
          })}${RESET}\r\n`
        )
      }
      emit(`${DIM}  ${tStatic('terminalAgentPermissionHint')}${RESET}\r\n`)
    }
  }

  const finish = (task: AgentTask) => {
    if (finished) return
    finished = true
    unsubscribe?.()
    unsubscribe = null
    unregisterLiveLine?.()
    unregisterLiveLine = null
    clearLiveLine()

    const steps = task.steps ?? []
    if (steps.length > 0) {
      const failed = steps.filter((step) => step.status === 'failed').length
      const color = failed > 0 ? YELLOW : DIM
      emit(
        `${color}${tStatic('terminalAgentToolChainCollapsed', {
          count: steps.length,
          failed: failedStepsText(failed)
        })}${RESET}\r\n`
      )
    }

    if (task.status === 'completed' && !outputStarted) {
      emit(`${DIM}${tStatic('terminalAgentNoOutput')}${RESET}\r\n`)
    }

    if (task.error && task.status !== 'paused') {
      const error = sanitizeTerminalText(task.error)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\r\n')
      emit(`${RED}${error}${RESET}\r\n`)
    }

    if (hasVisibleText(task.thoughtText ?? '')) {
      emit(
        `${DIM}${tStatic('terminalAgentThoughtCollapsed', {
          chars: String(task.thoughtText.length)
        })}${RESET}\r\n`
      )
    }

    const duration = formatDuration(task.durationMs)
    const usage = usageText(task)
    if (task.status === 'completed') {
      emit(`${GREEN}✓ ${tStatic('terminalAgentStatusCompleted')} · ${duration}${RESET}\r\n`)
    } else if (task.status === 'paused') {
      emit(`${YELLOW}⏸ ${tStatic('terminalAgentStatusPaused')} · ${duration}${RESET}\r\n`)
    } else if (task.status === 'cancelled') {
      emit(`${YELLOW}■ ${tStatic('terminalAgentStatusCancelled')} · ${duration}${RESET}\r\n`)
    } else {
      emit(`${RED}✗ ${tStatic('terminalAgentStatusFailed')} · ${duration}${RESET}\r\n`)
    }

    if (usage) emit(`${DIM}  ${usage}${RESET}\r\n`)
    emit(
      `${DIM}${'─'.repeat(28)} ${tStatic('terminalAgentStreamEnded')} ${'─'.repeat(
        8
      )}${RESET}\r\n\r\n`
    )
    options.onFinished?.(task)
  }

  const handle = (task: AgentTask) => {
    if (finished) return
    if (task === lastTask) return
    lastTask = task
    feedOutput(task, false)
    printStatus(task)
    if (isTerminalStatus(task.status)) {
      feedOutput(task, true)
      finish(task)
    } else {
      updateLiveToolLine(task)
    }
  }

  unregisterLiveLine = options.registerLiveLineClear?.(clearLiveLine) ?? null
  printHeader(initial)
  handle(initial)

  if (!finished) {
    unsubscribe = useAppStore.subscribe((state) => {
      const task = state.agentTasks.find((item) => item.id === initial.id)
      if (task) handle(task)
    })
  }

  return () => {
    finished = true
    unregisterLiveLine?.()
    unregisterLiveLine = null
    clearLiveLine()
    unsubscribe?.()
    unsubscribe = null
  }
}

/** Expand the collapsed reasoning chain for `/think`. */
export function writeTerminalThought(task: AgentTask | null, write: (data: string) => void): void {
  const thought = task?.thoughtText ?? ''
  if (!hasVisibleText(thought)) {
    write(`${DIM}${tStatic('terminalAgentThoughtEmpty')}${RESET}\r\n`)
    return
  }
  write(`\r\n${DIM}── ${tStatic('terminalAgentThoughtStream')} ──${RESET}\r\n`)
  const stream = createTerminalMarkdownStream({
    dim: true,
    gutter: `${DIM}│${RESET} `
  })
  const rendered = stream.push(thought, true)
  if (rendered) write(rendered)
  write('\r\n')
}

/** Expand the collapsed tool chain for `/tools`. */
export function writeTerminalToolChain(
  task: AgentTask | null,
  write: (data: string) => void
): void {
  const steps = task?.steps ?? []
  if (steps.length === 0) {
    write(`${DIM}${tStatic('terminalAgentToolChainEmpty')}${RESET}\r\n`)
    return
  }
  write(`\r\n${DIM}── ${tStatic('terminalAgentToolChainStream')} ──${RESET}\r\n`)
  steps.forEach((step, index) => {
    const failed = step.status === 'failed'
    const color = failed ? RED : DIM
    const suffix = failed ? `${RED} · ${step.status}${RESET}` : `${DIM} · ${step.status}${RESET}`
    write(
      `${color}  ${index + 1}. ↳ ${oneLine(step.title, 160)}${RESET}${suffix}\r\n`
    )
  })
  write('\r\n')
}
