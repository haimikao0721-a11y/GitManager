import type { AgentAttachment, AgentTask } from '@/types/api'
import type { MessageKey } from '@/lib/i18n'
import type { FusionLevel } from '@/lib/agentFusion'
import { useAppStore } from '@/store/app'

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string

export interface TerminalAgentCommandContext {
  t: Translate
  writeLocal: (data: string) => void
  writePty: (data: string) => void
  getPendingAlias: () => string | null
  setPendingAlias: (value: string | null) => void
  getFollowUpTask: () => AgentTask | null
  getFusionLevel: () => FusionLevel | null
  getHandoffContext: () => string
  clearHandoffContext: () => void
  isFollowUpReady: () => boolean
  setFollowUpReady: (value: boolean) => void
  getPendingAttachments: () => AgentAttachment[]
  assignPending: (next: AgentAttachment[]) => void
  mediaOnlyPrompt: () => string
  printAliasPrompt: (alias: string, withHint?: boolean) => void
  printFollowUpPrompt: (task: AgentTask, withHint?: boolean) => void
  printFusionPrompt: (
    level: FusionLevel,
    runId?: string | null,
    keepWorkers?: boolean
  ) => void
  reprintAgentPrompt: () => void
  startTask: (alias: string, prompt: string, fromFollowUp?: boolean, displayPrompt?: string) => void
  startTaskAt: (alias: string, prompt: string) => void
  openAliasPrompt: (alias: string) => void
  pauseActiveTask: () => boolean
  resumePausedTask: () => boolean
  cancelActiveTask: () => boolean
  rollbackActiveTask: (steps: number) => void
  exitFollowUp: () => void
  findPendingPermissionTask: () => AgentTask | null
  runFusion: (level: FusionLevel, goal: string) => Promise<void> | void
  handleFusionCommand: (argText: string) => void
  handleBrainCommand: (argText: string) => void
  handleSessionCommand: (argText: string) => void
  handleCompactCommand: (argText: string) => void
  handleConfigCommand: (kind: 'model' | 'effort', argText: string) => Promise<void> | void
  handleAttachCommand: (argText: string) => Promise<void> | void
  handleMacroCommand: (argText: string) => Promise<void> | void
  handleEvidenceCommand: (argText: string) => Promise<void> | void
  handleReviewCommand: (argText: string) => Promise<void> | void
  handleRedTeamCommand: (argText: string) => Promise<void> | void
  handleRaceCommand: (argText: string) => Promise<void> | void
  printTerminalDocs: () => void
  printPendingAttachments: () => void
  writeThought: (task: AgentTask | null) => void
  writeToolChain: (task: AgentTask | null) => void
}

const PERMISSION_COMMAND = /^\/(?:approve|allow|yes|auto|takeover|deny|reject|no)(?:\s|$)/i

const MANAGED_COMMAND =
  /^\/(?:fusion|brain|sessions?|compact|models|effort|effo|attach|attachments?|detach|macro|evidence|review|redteam|race|docs|help|pause|resume|continue|rollback|rewind|stop|cancel)(?:\s|$)/i

const ALL_SLASH_NAMES = [
  'fusion',
  'brain',
  'session',
  'sessions',
  'compact',
  'models',
  'effort',
  'effo',
  'attach',
  'attachments',
  'detach',
  'macro',
  'evidence',
  'review',
  'redteam',
  'race',
  'docs',
  'help',
  'pause',
  'resume',
  'continue',
  'rollback',
  'rewind',
  'stop',
  'cancel',
  'approve',
  'allow',
  'yes',
  'auto',
  'takeover',
  'deny',
  'reject',
  'no'
]

const SLASH_COMMAND_PATTERN =
  /^\/(?:fusion|brain|sessions?|compact|models|effort|effo|attach|attachments?|detach|macro|evidence|review|redteam|race|docs|help|pause|resume|continue|rollback|rewind|stop|cancel)(?:\s|$)/i

export function isManagedSlashCommand(line: string): boolean {
  return SLASH_COMMAND_PATTERN.test(line) || PERMISSION_COMMAND.test(line)
}

/**
 * True while a partially typed slash line can still become one of the app's
 * commands. The input router hands the line to the shell as soon as this
 * returns false, so `/usr/bin/...` or `/model something` typed for a nested
 * CLI are never swallowed locally.
 */
export function isSlashCommandPrefix(line: string): boolean {
  if (!line.startsWith('/')) return false
  if (isManagedSlashCommand(line)) return true
  const match = /^\/([a-zA-Z-]*)([\s\S]*)$/.exec(line)
  if (!match) return false
  const token = (match[1] ?? '').toLowerCase()
  const rest = match[2] ?? ''
  if (!token) return rest.length === 0
  if (!rest) return ALL_SLASH_NAMES.some((name) => name.startsWith(token))
  if (!/^\s/.test(rest)) return false
  return ALL_SLASH_NAMES.includes(token)
}

export function createTerminalAgentCommands(ctx: TerminalAgentCommandContext) {
  const isPermissionCommand = (line: string) => PERMISSION_COMMAND.test(line)

  const handleFollowUpLine = (line: string) => {
    const text = line.trim()
    const ready = ctx.isFollowUpReady()
    if (!text) {
      if (!ready) return
      const followUpTask = ctx.getFollowUpTask()
      const fusionLevel = ctx.getFusionLevel()
      const pendingAlias = ctx.getPendingAlias()
      if (
        ctx.getPendingAttachments().length > 0 &&
        !ctx.findPendingPermissionTask() &&
        (pendingAlias || followUpTask || fusionLevel)
      ) {
        const prompt = ctx.mediaOnlyPrompt()
        if (fusionLevel) {
          void ctx.runFusion(fusionLevel, prompt)
          return
        }
        if (pendingAlias) {
          const alias = pendingAlias
          const context = ctx.getHandoffContext()
          ctx.setPendingAlias(null)
          ctx.clearHandoffContext()
          ctx.setFollowUpReady(false)
          const full = context ? `${context}\n\nNew user request:\n${prompt}` : prompt
          ctx.writeLocal(`\r\n\x1b[38;2;120;180;120m→ @${alias}\x1b[0m ${prompt}\r\n`)
          ctx.startTask(alias, full, false, prompt)
          return
        }
        if (followUpTask) {
          ctx.writeLocal(`\r\n\x1b[38;2;120;180;120m→ @${followUpTask.alias}\x1b[0m ${prompt}\r\n`)
          ctx.startTask(followUpTask.alias, prompt, true)
          return
        }
      }
      if (pendingAlias) ctx.printAliasPrompt(pendingAlias, false)
      else if (followUpTask) ctx.printFollowUpPrompt(followUpTask, false)
      else if (fusionLevel) ctx.printFusionPrompt(fusionLevel, null, true)
      return
    }
    if (text === '/exit' || text === '/shell') {
      ctx.exitFollowUp()
      return
    }
    if (/^\/pause$/i.test(text)) {
      if (ctx.pauseActiveTask()) {
        ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalAgentTaskPausing')}]\x1b[0m\r\n`)
      } else {
        ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalAgentNoRunningTask')}]\x1b[0m\r\n`)
        ctx.reprintAgentPrompt()
      }
      return
    }
    if (/^\/(?:resume|continue)$/i.test(text)) {
      if (!ctx.resumePausedTask()) {
        ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalAgentNoPausedTask')}]\x1b[0m\r\n`)
        ctx.reprintAgentPrompt()
      }
      return
    }
    if (/^\/(?:stop|cancel)$/i.test(text)) {
      if (ctx.cancelActiveTask()) {
        ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalAgentTaskCancelling')}]\x1b[0m\r\n`)
      } else {
        ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalAgentNoRunningTask')}]\x1b[0m\r\n`)
        ctx.reprintAgentPrompt()
      }
      return
    }
    const rollbackMatch = text.match(/^\/(?:rollback|rewind)(?:\s+(\d+))?$/i)
    if (rollbackMatch) {
      ctx.rollbackActiveTask(Math.max(1, Number(rollbackMatch[1] ?? '1') || 1))
      return
    }
    // `@alias <instruction>` always dispatches a new task to that ACP, even
    // from inside another Agent prompt (/follow-up) — it must never be
    // swallowed as ordinary prompt text of the current ACP. The Fusion prompt
    // is the exception: mentions there select/narrow Fusion workers and stay
    // inside the pending Fusion goal input.
    const atTarget = text.match(/^@([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/)
    if (atTarget && !ctx.getFusionLevel()) {
      const targetAlias = atTarget[1].toLowerCase()
      const targetPrompt = (atTarget[2] ?? '').trim()
      const extensions = useAppStore.getState().config?.agentExtensions ?? []
      const enabledAliases = new Set(
        extensions
          .filter((ext) => ext.enabled)
          .map((ext) => ext.alias.toLowerCase())
          .filter(Boolean)
      )
      const knownAliases = new Set(
        extensions.map((ext) => ext.alias.toLowerCase()).filter(Boolean)
      )
      if (enabledAliases.has(targetAlias)) {
        if (targetPrompt) {
          ctx.startTaskAt(targetAlias, targetPrompt)
          return
        }
        if (ready || ctx.getPendingAlias()) {
          ctx.openAliasPrompt(targetAlias)
          return
        }
        ctx.writeLocal(
          `\r\n\x1b[2m[${ctx.t('terminalAgentNeedPrompt', { alias: targetAlias })}]\x1b[0m\r\n`
        )
        return
      }
      if (knownAliases.has(targetAlias)) {
        ctx.writeLocal(
          `\r\n\x1b[33m[${ctx.t('terminalAgentDisabled', { alias: targetAlias })}]\x1b[0m\r\n`
        )
        ctx.reprintAgentPrompt()
        return
      }
    }
    const pendingTask = ctx.findPendingPermissionTask()
    if (pendingTask) {
      const options = pendingTask.pendingPermission?.options ?? []
      const approveMatch = text.match(/^\/(?:approve|allow|yes)(?:\s+(\d+))?$/i)
      if (approveMatch || /^\d+$/.test(text)) {
        const raw = approveMatch?.[1] ?? (/^\d+$/.test(text) ? text : '')
        const index = raw ? Number(raw) - 1 : -1
        const chosen =
          index >= 0
            ? options[index]
            : (options.find((opt) => opt.kind.startsWith('allow')) ?? options[0])
        if (!chosen) {
          ctx.writeLocal(
            `\r\n\x1b[33m[${ctx.t('terminalAgentPermissionBadOption', {
              index: raw || '1'
            })}]\x1b[0m\r\n`
          )
          ctx.reprintAgentPrompt()
          return
        }
        void useAppStore
          .getState()
          .respondAgentPermission(pendingTask.id, 'selected', chosen.optionId)
        ctx.writeLocal(
          `\r\n\x1b[32m[${ctx.t('terminalAgentPermissionApproved', {
            option: chosen.name || chosen.optionId
          })}]\x1b[0m\r\n`
        )
        ctx.reprintAgentPrompt()
        return
      }
      if (/^\/(?:auto|takeover)$/i.test(text)) {
        void useAppStore.getState().respondAgentPermission(pendingTask.id, 'auto')
        ctx.writeLocal(`\r\n\x1b[32m[${ctx.t('terminalAgentPermissionAuto')}]\x1b[0m\r\n`)
        ctx.reprintAgentPrompt()
        return
      }
      if (/^\/(?:deny|reject|no)$/i.test(text)) {
        void useAppStore.getState().respondAgentPermission(pendingTask.id, 'cancelled')
        ctx.writeLocal(`\r\n\x1b[33m[${ctx.t('terminalAgentPermissionDenied')}]\x1b[0m\r\n`)
        ctx.reprintAgentPrompt()
        return
      }
    } else if (isPermissionCommand(text)) {
      ctx.writeLocal(`\r\n\x1b[33m[${ctx.t('terminalAgentPermissionNotFound')}]\x1b[0m\r\n`)
      ctx.reprintAgentPrompt()
      return
    }
    if (pendingTask) {
      ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalAgentPermissionHint')}]\x1b[0m\r\n`)
      ctx.reprintAgentPrompt()
      return
    }
    if (!ready) {
      // A task is still running or starting. Consume the line locally instead
      // of letting it leak into the hidden shell prompt.
      ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('agentTaskBusy')}]\x1b[0m\r\n`)
      return
    }
    const fusionMatch = text.match(/^\/fusion(?:\s+(.*))?$/i)
    if (fusionMatch) {
      ctx.handleFusionCommand(fusionMatch[1] ?? '')
      return
    }
    const brainMatch = text.match(/^\/brain(?:\s+(.*))?$/i)
    if (brainMatch) {
      ctx.handleBrainCommand(brainMatch[1] ?? '')
      return
    }
    const sessionMatch = text.match(/^\/sessions?(?:\s+(.*))?$/i)
    if (sessionMatch) {
      ctx.handleSessionCommand(sessionMatch[1] ?? '')
      return
    }
    const compactMatch = text.match(/^\/compact(?:\s+(.*))?$/i)
    if (compactMatch) {
      ctx.handleCompactCommand(compactMatch[1] ?? '')
      return
    }
    const modelsMatch = text.match(/^\/models(?:\s+(.*))?$/i)
    if (modelsMatch) {
      void ctx.handleConfigCommand('model', modelsMatch[1] ?? '')
      return
    }
    const effortMatch = text.match(/^\/(?:effort|effo)(?:\s+(.*))?$/i)
    if (effortMatch) {
      void ctx.handleConfigCommand('effort', effortMatch[1] ?? '')
      return
    }
    if (/^\/(?:docs|help)(?:\s|$)/i.test(text)) {
      ctx.printTerminalDocs()
      ctx.reprintAgentPrompt()
      return
    }
    const attachMatch = text.match(/^\/attach(?:\s+(.*))?$/i)
    if (attachMatch) {
      void ctx.handleAttachCommand(attachMatch[1] ?? '')
      return
    }
    if (/^\/attachments?(?:\s|$)/i.test(text)) {
      ctx.printPendingAttachments()
      ctx.reprintAgentPrompt()
      return
    }
    if (/^\/detach(?:\s|$)/i.test(text)) {
      ctx.assignPending([])
      ctx.writeLocal(`\r\n\x1b[32m[${ctx.t('terminalAgentAttachCleared')}]\x1b[0m\r\n`)
      ctx.reprintAgentPrompt()
      return
    }
    const pendingAlias = ctx.getPendingAlias()
    if (pendingAlias) {
      const followUpTask = ctx.getFollowUpTask()
      if (text === '/think' && followUpTask) {
        ctx.writeThought(followUpTask)
        ctx.reprintAgentPrompt()
        return
      }
      if (text === '/tools' && followUpTask) {
        ctx.writeToolChain(followUpTask)
        ctx.reprintAgentPrompt()
        return
      }
      if (text.startsWith('/')) {
        // Unknown terminal command: let the ACP agent handle its own
        // slash commands (for example /compact) as a new prompt.
        ctx.setPendingAlias(null)
        ctx.setFollowUpReady(false)
        ctx.startTask(pendingAlias, text, false)
        return
      }
      const context = ctx.getHandoffContext()
      ctx.setPendingAlias(null)
      ctx.clearHandoffContext()
      ctx.setFollowUpReady(false)
      const prompt = context ? `${context}\n\nNew user request:\n${text}` : text
      ctx.startTask(pendingAlias, prompt, false, text)
      return
    }
    const followUpTask = ctx.getFollowUpTask()
    if (text === '/think') {
      ctx.writeThought(followUpTask)
      ctx.reprintAgentPrompt()
      return
    }
    if (text === '/tools') {
      ctx.writeToolChain(followUpTask)
      ctx.reprintAgentPrompt()
      return
    }
    const fusionLevel = ctx.getFusionLevel()
    if (fusionLevel) {
      void ctx.runFusion(fusionLevel, text)
      return
    }
    if (text.startsWith('/')) {
      // Pass unknown slash commands through to the agent; this preserves
      // agent-native commands such as /compact or /model.
      if (!followUpTask) {
        ctx.writeLocal(`\r\n\x1b[31m[${ctx.t('terminalAgentFollowUpFailed')}]\x1b[0m\r\n`)
        return
      }
      ctx.writeLocal(`\r\n\x1b[38;2;120;180;120m→ @${followUpTask.alias}\x1b[0m ${text}\r\n`)
      ctx.startTask(followUpTask.alias, text, true)
      return
    }

    if (!followUpTask) {
      ctx.writeLocal(`\r\n\x1b[31m[${ctx.t('terminalAgentFollowUpFailed')}]\x1b[0m\r\n`)
      return
    }
    ctx.writeLocal(`\r\n\x1b[38;2;120;180;120m→ @${followUpTask.alias}\x1b[0m ${text}\r\n`)
    ctx.startTask(followUpTask.alias, text, true)
  }

  const handleShellSlashCommand = (line: string) => {
    if (isPermissionCommand(line)) {
      handleFollowUpLine(line)
      if (!ctx.getPendingAlias() && !ctx.getFollowUpTask() && !ctx.getFusionLevel()) {
        ctx.writePty('\r')
      }
      return
    }
    const isManaged = MANAGED_COMMAND.test(line)
    if (ctx.findPendingPermissionTask() && !isManaged) {
      ctx.writeLocal(`\r\n\x1b[33m[${ctx.t('terminalAgentPermissionHint')}]\x1b[0m\r\n`)
      ctx.reprintAgentPrompt()
      return
    }
    const isClear = /^\/sessions?\s+(clear|reset)\b/i.test(line)
    const fusion = line.match(/^\/fusion(?:\s+(.*))?$/i)
    const brain = line.match(/^\/brain(?:\s+(.*))?$/i)
    const session = line.match(/^\/sessions?(?:\s+(.*))?$/i)
    const compact = line.match(/^\/compact(?:\s+(.*))?$/i)
    const models = line.match(/^\/models(?:\s+(.*))?$/i)
    const effort = line.match(/^\/(?:effort|effo)(?:\s+(.*))?$/i)
    const attach = line.match(/^\/attach(?:\s+(.*))?$/i)
    const macro = line.match(/^\/macro(?:\s+(.*))?$/i)
    const evidence = line.match(/^\/evidence(?:\s+(.*))?$/i)
    const review = line.match(/^\/review(?:\s+(.*))?$/i)
    const redteam = line.match(/^\/redteam(?:\s+(.*))?$/i)
    const race = line.match(/^\/race(?:\s+(.*))?$/i)
    let asyncHandled = false
    if (fusion) {
      ctx.handleFusionCommand(fusion[1] ?? '')
    } else if (brain) {
      ctx.handleBrainCommand(brain[1] ?? '')
    } else if (session) {
      ctx.handleSessionCommand(session[1] ?? '')
    } else if (compact) {
      ctx.handleCompactCommand(compact[1] ?? '')
    } else if (models) {
      asyncHandled = true
      void ctx.handleConfigCommand('model', models[1] ?? '')
    } else if (effort) {
      asyncHandled = true
      void ctx.handleConfigCommand('effort', effort[1] ?? '')
    } else if (attach) {
      asyncHandled = true
      void ctx.handleAttachCommand(attach[1] ?? '')
    } else if (macro) {
      asyncHandled = true
      void ctx.handleMacroCommand(macro[1] ?? '')
    } else if (evidence) {
      asyncHandled = true
      void ctx.handleEvidenceCommand(evidence[1] ?? '')
    } else if (review) {
      asyncHandled = true
      void ctx.handleReviewCommand(review[1] ?? '')
    } else if (redteam) {
      asyncHandled = true
      void ctx.handleRedTeamCommand(redteam[1] ?? '')
    } else if (race) {
      asyncHandled = true
      void ctx.handleRaceCommand(race[1] ?? '')
    } else if (/^\/attachments?(?:\s|$)/i.test(line)) {
      ctx.printPendingAttachments()
    } else if (/^\/detach(?:\s|$)/i.test(line)) {
      ctx.assignPending([])
      ctx.writeLocal(`\r\n\x1b[32m[${ctx.t('terminalAgentAttachCleared')}]\x1b[0m\r\n`)
    } else if (/^\/(?:docs|help)(?:\s|$)/i.test(line)) {
      ctx.printTerminalDocs()
    } else if (
      /^\/(?:pause|resume|continue|rollback|rewind|stop|cancel)(?:\s|$)/i.test(line)
    ) {
      ctx.writeLocal(`\r\n\x1b[2m[${ctx.t('terminalQuickCommandAgentOnly')}]\x1b[0m\r\n`)
    } else {
      return
    }
    if (
      !asyncHandled &&
      !isClear &&
      !ctx.getPendingAlias() &&
      !ctx.getFollowUpTask() &&
      !ctx.getFusionLevel()
    ) {
      // The command printed plain output at the shell prompt; ask the shell
      // for a fresh prompt so the cursor is usable again.
      ctx.writePty('\r')
    }
  }

  const isSlashCommand = (line: string) => {
    if (!line.startsWith('/')) return false
    if (line === '/' && ctx.findPendingPermissionTask()) return true
    if (isPermissionCommand(line)) return true
    if (ctx.findPendingPermissionTask()) return true
    return SLASH_COMMAND_PATTERN.test(line)
  }

  return {
    handleFollowUpLine,
    handleShellSlashCommand,
    isSlashCommand,
    isSlashPrefix: isSlashCommandPrefix
  }
}
