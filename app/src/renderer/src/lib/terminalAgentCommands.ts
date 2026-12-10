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
  setFollowUpReady: (value: boolean) => void
  getPendingAttachments: () => AgentAttachment[]
  assignPending: (next: AgentAttachment[]) => void
  mediaOnlyPrompt: () => string
  printAliasPrompt: (alias: string, withHint?: boolean) => void
  printFollowUpPrompt: (task: AgentTask, withHint?: boolean) => void
  printFusionPrompt: (level: FusionLevel) => void
  reprintAgentPrompt: () => void
  startTask: (alias: string, prompt: string, fromFollowUp?: boolean, displayPrompt?: string) => void
  exitFollowUp: () => void
  findPendingPermissionTask: () => AgentTask | null
  runFusion: (level: FusionLevel, goal: string) => Promise<void> | void
  handleFusionCommand: (argText: string) => void
  handleSessionCommand: (argText: string) => void
  handleCompactCommand: (argText: string) => void
  handleConfigCommand: (kind: 'model' | 'effort', argText: string) => Promise<void> | void
  handleAttachCommand: (argText: string) => Promise<void> | void
  printTerminalDocs: () => void
  printPendingAttachments: () => void
  writeThought: (task: AgentTask | null) => void
}

const PERMISSION_COMMAND = /^\/(?:approve|allow|yes|auto|takeover|deny|reject|no)(?:\s|$)/i

const MANAGED_COMMAND =
  /^\/(?:fusion|sessions?|compact|models|effort|attach|attachments?|detach|docs|help)(?:\s|$)/i

export function createTerminalAgentCommands(ctx: TerminalAgentCommandContext) {
  const isPermissionCommand = (line: string) => PERMISSION_COMMAND.test(line)

  const handleFollowUpLine = (line: string) => {
    const text = line.trim()
    if (!text) {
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
      else if (fusionLevel) ctx.printFusionPrompt(fusionLevel)
      return
    }
    if (text === '/exit' || text === '/shell') {
      ctx.exitFollowUp()
      return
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
    const fusionMatch = text.match(/^\/fusion(?:\s+(.*))?$/i)
    if (fusionMatch) {
      ctx.handleFusionCommand(fusionMatch[1] ?? '')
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
    const effortMatch = text.match(/^\/effort(?:\s+(.*))?$/i)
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

    const nextTask = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/)
    if (nextTask) {
      ctx.startTask(nextTask[1].toLowerCase(), nextTask[2].trim(), false)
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
    const session = line.match(/^\/sessions?(?:\s+(.*))?$/i)
    const compact = line.match(/^\/compact(?:\s+(.*))?$/i)
    const models = line.match(/^\/models(?:\s+(.*))?$/i)
    const effort = line.match(/^\/effort(?:\s+(.*))?$/i)
    const attach = line.match(/^\/attach(?:\s+(.*))?$/i)
    let asyncHandled = false
    if (fusion) {
      ctx.handleFusionCommand(fusion[1] ?? '')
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
    } else if (/^\/attachments?(?:\s|$)/i.test(line)) {
      ctx.printPendingAttachments()
    } else if (/^\/detach(?:\s|$)/i.test(line)) {
      ctx.assignPending([])
      ctx.writeLocal(`\r\n\x1b[32m[${ctx.t('terminalAgentAttachCleared')}]\x1b[0m\r\n`)
    } else if (/^\/(?:docs|help)(?:\s|$)/i.test(line)) {
      ctx.printTerminalDocs()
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
    const lower = line.toLowerCase()
    return (
      /^\/fusion(?:\s|$)/i.test(line) ||
      /^\/sessions?(?:\s|$)/i.test(line) ||
      /^\/compact(?:\s|$)/i.test(line) ||
      /^\/models(?:\s|$)/i.test(line) ||
      /^\/effort(?:\s|$)/i.test(line) ||
      /^\/attach(?:\s|$)/i.test(line) ||
      /^\/attachments?(?:\s|$)/i.test(line) ||
      /^\/detach(?:\s|$)/i.test(line) ||
      /^\/(?:docs|help)(?:\s|$)/i.test(line) ||
      [
        '/fusion',
        '/session',
        '/sessions',
        '/compact',
        '/models',
        '/effort',
        '/attach',
        '/attachments',
        '/detach',
        '/docs',
        '/help'
      ].some((command) => command.startsWith(lower))
    )
  }

  return { handleFollowUpLine, handleShellSlashCommand, isSlashCommand }
}
