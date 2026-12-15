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
  const stepStates = new Map<string, string>()
  let unsubscribe: (() => void) | null = null

  const printHeader = (task: AgentTask) => {
    const shortId = task.id.replace(/^task_/, '').slice(-8)
    write(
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
    if (meta) write(`${DIM}  ${oneLine(meta, 180)}${RESET}\r\n`)
    const prompt = oneLine(task.prompt, 260)
    if (prompt) write(`${DIM}  > ${prompt}${RESET}\r\n`)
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
          write(`\r\n${DIM}── ${tStatic('terminalAgentOutputStream')} ──${RESET}\r\n`)
        }
        if (delta) {
          const rendered = outputStream.push(delta)
          if (rendered) write(rendered)
        }
      }
    }
    if (final) {
      const tail = outputStream.push('', true)
      if (tail) write(tail)
    }
  }

  const printSteps = (task: AgentTask) => {
    const steps = task.steps ?? []
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]
      const key = step.toolCallId || `${index}:${step.title}`
      if (stepStates.get(key) === step.status) continue
      stepStates.set(key, step.status)
      const suffix =
        step.status === 'failed'
          ? `${RED} · ${step.status}${RESET}`
          : `${DIM} · ${step.status}${RESET}`
      write(
        `${step.status === 'failed' ? RED : DIM}  ↳ ${oneLine(step.title, 140)}${RESET}${suffix}\r\n`
      )
    }
  }

  const printStatus = (task: AgentTask) => {
    if (task.status === lastStatus) {
      if (task.status !== 'waiting_permission') return
    }
    lastStatus = task.status
    if (task.status === 'running') {
      permissionKey = ''
      write(`${DIM}[${tStatic('terminalAgentStatusRunning')}]${RESET}\r\n`)
      return
    }
    if (task.status === 'waiting_permission' && task.pendingPermission) {
      const options = (task.pendingPermission.options ?? [])
        .map((option) => option.name || option.optionId)
        .join(' / ')
      const key = `${task.pendingPermission.title}:${options}`
      if (permissionKey === key) return
      permissionKey = key
      write(
        `\r\n${YELLOW}[${tStatic('terminalAgentStatusWaiting')}] ${oneLine(
          task.pendingPermission.title,
          160
        )}${RESET}\r\n`
      )
      if (options) {
        write(
          `${DIM}  ${tStatic('terminalAgentPermissionOptions', {
            options
          })}${RESET}\r\n`
        )
      }
      write(`${DIM}  ${tStatic('terminalAgentPermissionHint')}${RESET}\r\n`)
    }
  }

  const finish = (task: AgentTask) => {
    if (finished) return
    finished = true
    unsubscribe?.()
    unsubscribe = null

    if (task.status === 'completed' && !outputStarted) {
      write(`${DIM}${tStatic('terminalAgentNoOutput')}${RESET}\r\n`)
    }

    if (task.error && task.status !== 'paused') {
      const error = sanitizeTerminalText(task.error)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\r\n')
      write(`${RED}${error}${RESET}\r\n`)
    }

    if (hasVisibleText(task.thoughtText ?? '')) {
      write(
        `${DIM}${tStatic('terminalAgentThoughtCollapsed', {
          chars: String(task.thoughtText.length)
        })}${RESET}\r\n`
      )
    }

    const duration = formatDuration(task.durationMs)
    const usage = usageText(task)
    if (task.status === 'completed') {
      write(`${GREEN}✓ ${tStatic('terminalAgentStatusCompleted')} · ${duration}${RESET}\r\n`)
    } else if (task.status === 'paused') {
      write(`${YELLOW}⏸ ${tStatic('terminalAgentStatusPaused')} · ${duration}${RESET}\r\n`)
    } else if (task.status === 'cancelled') {
      write(`${YELLOW}■ ${tStatic('terminalAgentStatusCancelled')} · ${duration}${RESET}\r\n`)
    } else {
      write(`${RED}✗ ${tStatic('terminalAgentStatusFailed')} · ${duration}${RESET}\r\n`)
    }

    if (usage) write(`${DIM}  ${usage}${RESET}\r\n`)
    write(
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
    printSteps(task)
    printStatus(task)
    if (isTerminalStatus(task.status)) {
      feedOutput(task, true)
      finish(task)
    }
  }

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
