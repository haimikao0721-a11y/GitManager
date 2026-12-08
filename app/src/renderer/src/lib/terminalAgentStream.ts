import type { AgentTask, AgentTaskStatus } from '@/types/api'
import { tStatic } from '@/lib/i18n'
import { useAppStore } from '@/store/app'
import {
  createTerminalMarkdownStream,
  sanitizeTerminalText
} from '@/lib/terminalMarkdown'

const RESET = '\x1b[0m'
const DIM = '\x1b[2m'
const CYAN = '\x1b[36m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const RED = '\x1b[31m'

function isTerminalStatus(status: AgentTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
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

/**
 * Streams one ACP task into a terminal: status, tool steps, reasoning,
 * and Markdown-formatted output. Returns an unsubscribe function.
 */
export function attachTerminalAgentStream(
  initial: AgentTask,
  write: (data: string) => void
): () => void {
  const outputStream = createTerminalMarkdownStream()
  const thoughtStream = createTerminalMarkdownStream({
    dim: true,
    gutter: `${DIM}│${RESET} `
  })

  let lastOutput = ''
  let lastThought = ''
  let outputStarted = false
  let thoughtStarted = false
  let lastStatus: AgentTaskStatus | '' = ''
  let permissionKey = ''
  let finished = false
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
    const meta = [task.configValues?.model, task.configValues?.mode]
      .filter((value) => Boolean(value && String(value).trim()))
      .join(' · ')
    if (meta) write(`${DIM}  ${oneLine(meta, 180)}${RESET}\r\n`)
    const prompt = oneLine(task.prompt, 260)
    if (prompt) write(`${DIM}  > ${prompt}${RESET}\r\n`)
  }

  const feedThought = (task: AgentTask, final: boolean) => {
    const full = task.thoughtText ?? ''
    if (full !== lastThought) {
      let delta = ''
      if (full.startsWith(lastThought)) delta = full.slice(lastThought.length)
      else {
        thoughtStream.reset()
        delta = full
      }
      lastThought = full
      if (!thoughtStarted && hasVisibleText(full)) {
        thoughtStarted = true
        write(
          `\r\n${DIM}── ${tStatic('terminalAgentThoughtStream')} ──${RESET}\r\n`
        )
      }
      if (delta) {
        const rendered = thoughtStream.push(delta)
        if (rendered) write(rendered)
      }
    }
    if (final) {
      const tail = thoughtStream.push('', true)
      if (tail) write(tail)
    }
  }

  const feedOutput = (task: AgentTask, final: boolean) => {
    const full = task.outputText ?? ''
    if (full !== lastOutput) {
      let delta = ''
      if (full.startsWith(lastOutput)) delta = full.slice(lastOutput.length)
      else {
        outputStream.reset()
        delta = full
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

    if (task.error) {
      const error = sanitizeTerminalText(task.error)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\r\n')
      write(`${RED}${error}${RESET}\r\n`)
    }

    const duration = formatDuration(task.durationMs)
    const usage = usageText(task)
    if (task.status === 'completed') {
      write(
        `${GREEN}✓ ${tStatic('terminalAgentStatusCompleted')} · ${duration}${RESET}\r\n`
      )
    } else if (task.status === 'cancelled') {
      write(
        `${YELLOW}■ ${tStatic('terminalAgentStatusCancelled')} · ${duration}${RESET}\r\n`
      )
    } else {
      write(`${RED}✗ ${tStatic('terminalAgentStatusFailed')} · ${duration}${RESET}\r\n`)
    }

    if (usage) write(`${DIM}  ${usage}${RESET}\r\n`)
    write(
      `${DIM}${'─'.repeat(28)} ${tStatic('terminalAgentStreamEnded')} ${'─'.repeat(
        8
      )}${RESET}\r\n\r\n`
    )
  }

  const handle = (task: AgentTask) => {
    if (finished) return
    feedThought(task, false)
    feedOutput(task, false)
    printSteps(task)
    printStatus(task)
    if (isTerminalStatus(task.status)) {
      feedThought(task, true)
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
