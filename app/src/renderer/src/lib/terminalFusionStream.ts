import type { AgentCoordinatorRun, AgentTask } from '@/types/api'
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

function formatDuration(ms: number): string {
  if (!ms || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

function preview(value: string, limit: number): string {
  const text = sanitizeTerminalText(value).trim()
  return text.length > limit ? `…${text.slice(-limit)}` : text
}

function isLiveTaskStatus(status: AgentTask['status']): boolean {
  return (
    status === 'queued' ||
    status === 'starting' ||
    status === 'running' ||
    status === 'waiting_permission'
  )
}

/**
 * Streams a coordinator /fusion run into xterm: rounds, worker dispatches,
 * worker results and the final brain summary.
 */
export function attachTerminalFusionStream(
  runId: string,
  write: (data: string) => void,
  onFinished?: (run: AgentCoordinatorRun) => void
): () => void {
  const taskStates = new Map<string, string>()
  const mcpTaskStates = new Map<string, string>()
  const printedRoundKeys = new Set<string>()
  let lastMode = ''
  let lastStatus = ''
  let lastRun: AgentCoordinatorRun | null = null
  let finished = false
  let unsubscribe: (() => void) | null = null

  const printOutputBlock = (alias: string, output: string) => {
    const body = preview(output, 900)
    const md = createTerminalMarkdownStream({
      dim: true,
      gutter: `${DIM}│${RESET} `
    })
    write(`${DIM}┌─ @${alias}${RESET}\r\n`)
    const rendered = md.push(body, true)
    if (rendered) write(rendered)
    write(`${DIM}└─${RESET}\r\n`)
  }

  const printTaskResult = (run: AgentCoordinatorRun, roundIndex: number) => {
    const round = run.rounds.find((item) => item.index === roundIndex)
    if (!round) return
    for (const entry of round.tasks) {
      const previous = taskStates.get(entry.id)
      if (previous === entry.status) continue
      taskStates.set(entry.id, entry.status)
      if (entry.status === 'running' || entry.status === 'pending') {
        write(
          `${DIM}  → @${entry.alias} · ${preview(entry.prompt, 100)}${RESET}\r\n`
        )
        continue
      }
      const agentTask = useAppStore
        .getState()
        .agentTasks.find((task) => task.id === entry.taskId)
      const duration = agentTask?.durationMs
        ? ` · ${formatDuration(agentTask.durationMs)}`
        : ''
      if (entry.status === 'completed') {
        write(`${GREEN}  ✓ @${entry.alias}${duration}${RESET}\r\n`)
      } else if (entry.status === 'cancelled') {
        write(`${YELLOW}  ■ @${entry.alias}${duration}${RESET}\r\n`)
      } else {
        write(`${RED}  ✗ @${entry.alias}${duration}${RESET}\r\n`)
      }
      if (entry.error) {
        write(`${RED}${preview(entry.error, 600).replace(/\n/g, '\r\n')}${RESET}\r\n`)
      } else if (entry.output) {
        printOutputBlock(entry.alias, entry.output)
      }
    }
  }

  const printMcpTaskUpdate = (task: AgentTask) => {
    const previous = mcpTaskStates.get(task.id)
    if (previous === task.status) return
    if (isLiveTaskStatus(task.status)) {
      if (previous === undefined) {
        mcpTaskStates.set(task.id, task.status)
        write(`${DIM}  → @${task.alias} · ${preview(task.prompt, 100)}${RESET}\r\n`)
      } else {
        mcpTaskStates.set(task.id, task.status)
      }
      return
    }
    if (previous && !isLiveTaskStatus(previous as AgentTask['status'])) return
    mcpTaskStates.set(task.id, task.status)
    const duration = task.durationMs ? ` · ${formatDuration(task.durationMs)}` : ''
    if (task.status === 'completed') {
      write(`${GREEN}  ✓ @${task.alias}${duration}${RESET}\r\n`)
    } else if (task.status === 'cancelled') {
      write(`${YELLOW}  ■ @${task.alias}${duration}${RESET}\r\n`)
    } else {
      write(`${RED}  ✗ @${task.alias}${duration}${RESET}\r\n`)
    }
    if (task.error) {
      write(`${RED}${preview(task.error, 600).replace(/\n/g, '\r\n')}${RESET}\r\n`)
    } else if (task.outputText) {
      printOutputBlock(task.alias, task.outputText)
    }
  }

  const syncMcpTasks = (run: AgentCoordinatorRun | null, tasks: AgentTask[]) => {
    if (!run || run.id !== runId || run.mode !== 'mcp') return
    const brainIds = new Set(
      (run.rounds ?? []).map((round) => round.brainTaskId).filter(Boolean)
    )
    const workerTasks = tasks
      .filter(
        (task) =>
          task.threadId === runId &&
          !brainIds.has(task.id) &&
          task.alias.toLowerCase() !== run.brainAlias.toLowerCase()
      )
      .slice()
      .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))
    for (const task of workerTasks) printMcpTaskUpdate(task)
  }

  const handle = (run: AgentCoordinatorRun) => {
    if (finished || run.id !== runId) return
    if (run !== lastRun) {
      lastRun = run
      if (lastMode === 'mcp' && run.mode === 'json') {
        write(`\r\n${YELLOW}${tStatic('terminalFusionFallback')}${RESET}\r\n`)
      }
      lastMode = run.mode
    }

    if (run.mode !== 'mcp') {
      for (const round of run.rounds) {
        const roundKey = `${run.mode}:${round.index}`
        if (!printedRoundKeys.has(roundKey)) {
          printedRoundKeys.add(roundKey)
          write(
            `\r\n${CYAN}── ${tStatic('terminalFusionRound', {
              round: String(round.index),
              max: String(run.maxRounds)
            })} ──${RESET}\r\n`
          )
        }
        printTaskResult(run, round.index)
      }
    }

    if (run.status !== lastStatus) {
      lastStatus = run.status
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        if (run.mode === 'mcp') syncMcpTasks(run, useAppStore.getState().agentTasks)
        finished = true
        unsubscribe?.()
        unsubscribe = null
        if (run.summary) {
          write(
            `\r\n${DIM}── ${tStatic('terminalFusionSummary')} ──${RESET}\r\n`
          )
          const md = createTerminalMarkdownStream()
          const rendered = md.push(run.summary, true)
          if (rendered) write(rendered)
        }
        const duration = formatDuration(Date.now() - run.createdAt)
        if (run.status === 'completed') {
          write(
            `${GREEN}✓ ${tStatic('terminalFusionCompleted')} · ${duration}${RESET}\r\n`
          )
        } else if (run.status === 'cancelled') {
          write(
            `${YELLOW}■ ${tStatic('terminalFusionCancelled')} · ${duration}${RESET}\r\n`
          )
        } else {
          write(
            `${RED}✗ ${tStatic('terminalFusionFailed')} · ${duration}${RESET}\r\n`
          )
        }
        write(`${DIM}${'─'.repeat(52)}${RESET}\r\n\r\n`)
        onFinished?.(run)
      }
    }
  }

  const store = useAppStore.getState()
  const current = store.agentCoordinator
  if (current?.id === runId) {
    handle(current)
    if (!finished) syncMcpTasks(current, store.agentTasks)
  }
  if (!finished) {
    unsubscribe = useAppStore.subscribe((state) => {
      const run = state.agentCoordinator
      if (!run || run.id !== runId) return
      handle(run)
      if (!finished) syncMcpTasks(run, state.agentTasks)
    })
  }

  return () => {
    finished = true
    unsubscribe?.()
    unsubscribe = null
  }
}
