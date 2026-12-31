import type { AgentAutonomy, AgentTask, AgentUsageRecord } from '@/types/api'
import type { RpcMethod } from '@/types/rpc-methods.generated'
import { tStatic } from '@/lib/i18n'
import { prepareFollowUpContext } from '@/lib/agentContext'
import {
  captureRepoGitBaseline,
  computeTaskGitDelta,
  isTerminalTaskStatus
} from '@/lib/agentGitHelpers'
import {
  AGENT_TASK_HISTORY_LIMIT,
  loadAgentAutonomy,
  loadAgentTaskHistory,
  loadAgentUsage,
  persistAgentAutonomy,
  persistAgentTaskHistory,
  persistAgentUsage
} from '@/store/agentStorage'

function call<T = any>(method: RpcMethod, params: Record<string, unknown> = {}): Promise<T> {
  return window.api.invoke<T>(method, params)
}

function syncAgentCheckpoint(task: AgentTask): void {
  const checkpoint = task.gitCheckpoint
  if (!checkpoint?.repoPath) return
  try {
    if (typeof window === 'undefined' || typeof window.api?.invoke !== 'function') return
    void window.api
      .invoke('agent.checkpoint.sync', {
        taskId: task.id,
        threadId: task.threadId || '',
        repoPath: checkpoint.repoPath,
        baseHeadOid: checkpoint.baseHeadOid || '',
        baseBranch: checkpoint.baseBranch || '',
        baseDirtyPaths: checkpoint.baseDirtyPaths || [],
        baseFileSnapshots: checkpoint.baseFileSnapshots || {},
        baselineCaptureId: checkpoint.baseCaptureId || '',
        afterHeadOid: checkpoint.afterHeadOid || '',
        headMoved: Boolean(checkpoint.headMoved),
        changedFiles: checkpoint.changedFiles || [],
        capturedAt: checkpoint.capturedAt || 0,
        completedAt: checkpoint.completedAt || 0
      })
      .catch(() => {})
  } catch {
    // Mirroring the Git checkpoint into the core index is best-effort.
  }
}

type SetFn = (partial: any) => void
type GetFn = () => any

export interface AgentTaskSlice {
  agentTasks: AgentTask[]
  agentUsageHistory: AgentUsageRecord[]
  agentAutonomy: AgentAutonomy
  setAgentAutonomy: (value: AgentAutonomy) => void
  startAgentTask: (params: {
    aliasOrId: string
    prompt: string
    repoPath?: string
    filePath?: string
    selectedText?: string
    attachments?: AgentTask['attachments']
    mcpServers?: unknown[]
    configValues?: Record<string, string>
    displayPrompt?: string
    parentId?: string
    threadId?: string
    taskRole?: 'main' | 'subagent'
    resumePrompt?: string
    contextLimitTokens?: number
    autoApprove?: boolean
    autonomy?: AgentAutonomy
    silent?: boolean
  }) => Promise<AgentTask | null>
  followUpAgentTask: (
    parentId: string,
    prompt: string,
    attachments?: AgentTask['attachments']
  ) => Promise<AgentTask | null>
  refreshAgentTasks: () => Promise<void>
  recordAgentUsage: (task: AgentTask) => void
  handleAgentTaskEvent: (payload: { event: string; task: AgentTask }) => void
}

export interface AgentTaskSliceDeps {
  set: SetFn
  get: GetFn
  fail: (error: unknown, title?: string) => void
  notifyDesktop: (title: string, body: string) => void
}

export function createAgentTaskSlice(deps: AgentTaskSliceDeps): AgentTaskSlice {
  const { set, get, fail, notifyDesktop } = deps
  const pendingCheckpointFinalizations = new Set<string>()

  const mergeTaskWithCheckpoint = (incoming: AgentTask, existing?: AgentTask): AgentTask => {
    const merged: AgentTask = { ...incoming }
    if (!merged.ownerHostId && existing?.ownerHostId) merged.ownerHostId = existing.ownerHostId
    if (!merged.ownerHostKind && existing?.ownerHostKind) merged.ownerHostKind = existing.ownerHostKind
    if (merged.ownerHostOnline === undefined && existing?.ownerHostOnline !== undefined) {
      merged.ownerHostOnline = existing.ownerHostOnline
    }
    if (merged.controlAvailable === undefined && existing?.controlAvailable !== undefined) {
      merged.controlAvailable = existing.controlAvailable
    }
    if (merged.crossHost === undefined && existing?.crossHost !== undefined) {
      merged.crossHost = existing.crossHost
    }
    const gitCheckpoint = incoming.gitCheckpoint ?? existing?.gitCheckpoint
    return gitCheckpoint ? { ...merged, gitCheckpoint } : merged
  }

  const finalizeTaskCheckpoint = (task: AgentTask) => {
    const checkpoint = task.gitCheckpoint
    if (!checkpoint || checkpoint.completedAt || pendingCheckpointFinalizations.has(task.id)) {
      return
    }
    pendingCheckpointFinalizations.add(task.id)
    void computeTaskGitDelta(checkpoint, task.steps)
      .then((updatedCheckpoint) => {
        set((state: any) => ({
          agentTasks: state.agentTasks.map((item: AgentTask) =>
            item.id === task.id ? { ...item, gitCheckpoint: updatedCheckpoint } : item
          )
        }))
        persistAgentTaskHistory(get().agentTasks)
        syncAgentCheckpoint({ ...task, gitCheckpoint: updatedCheckpoint })
      })
      .finally(() => {
        pendingCheckpointFinalizations.delete(task.id)
      })
  }

  return {
    agentTasks: loadAgentTaskHistory(),
    agentUsageHistory: loadAgentUsage(),
    agentAutonomy: loadAgentAutonomy(),

    setAgentAutonomy: (value) => {
      persistAgentAutonomy(value)
      set({ agentAutonomy: value })
    },

    startAgentTask: async ({
      aliasOrId,
      prompt,
      repoPath,
      filePath,
      selectedText,
      attachments,
      mcpServers,
      configValues,
      displayPrompt,
      parentId,
      threadId,
      taskRole,
      resumePrompt,
      contextLimitTokens,
      autoApprove,
      autonomy,
      silent
    }) => {
      try {
        const mode = autonomy ?? get().agentAutonomy
        const effectiveRepoPath = repoPath ?? get().selectedRepoPath ?? get().system?.cwd ?? ''
        const baseline = effectiveRepoPath
          ? await captureRepoGitBaseline(effectiveRepoPath)
          : null
        const res = await call<{ task: AgentTask }>('agent.task.start', {
          alias: aliasOrId,
          prompt,
          repoPath: effectiveRepoPath,
          filePath: filePath ?? '',
          selectedText: selectedText ?? '',
          attachments: attachments ?? [],
          mcpServers: mcpServers ?? [],
          configValues: configValues ?? {},
          displayPrompt: displayPrompt ?? '',
          parentId: parentId ?? '',
          threadId: threadId ?? '',
          taskRole: taskRole ?? '',
          resumePrompt: resumePrompt ?? '',
          contextLimitTokens: contextLimitTokens ?? 0,
          autoApprove: autoApprove ?? mode !== 'collaborate',
          autonomy: mode
        })
        const startedTask: AgentTask = baseline
          ? { ...res.task, gitCheckpoint: baseline }
          : res.task
        set((state: any) => ({
          agentTasks: [
            startedTask,
            ...state.agentTasks.filter((t: AgentTask) => t.id !== startedTask.id)
          ],
          agentDispatchOpen: false
        }))
        persistAgentTaskHistory(get().agentTasks)
        if (baseline) syncAgentCheckpoint(startedTask)
        if (!silent) {
          get().toast('info', tStatic('agentTaskStartedToast', { alias: startedTask.alias }))
        }
        return startedTask
      } catch (error) {
        fail(error)
        return null
      }
    },

    followUpAgentTask: async (parentId, prompt, attachments) => {
      const parent = get().agentTasks.find((task: AgentTask) => task.id === parentId)
      if (!parent) {
        get().toast('error', tStatic('agentTaskNotFound'))
        return null
      }
      if (
        parent.status === 'queued' ||
        parent.status === 'starting' ||
        parent.status === 'running' ||
        parent.status === 'waiting_permission'
      ) {
        get().toast('error', tStatic('agentTaskBusy'))
        return null
      }
      if (!prompt.trim()) return null
      try {
        const prep = prepareFollowUpContext({
          allTasks: get().agentTasks,
          parent,
          prompt,
          repoPath: parent.repoPath
        })
        const task = await get().startAgentTask({
          aliasOrId: parent.alias,
          prompt: prep.context,
          repoPath: parent.repoPath,
          filePath: parent.filePath,
          attachments:
            attachments && attachments.length > 0
              ? attachments
              : parent.attachments ?? [],
          displayPrompt: prompt,
          parentId: parent.id,
          threadId: parent.threadId || parent.id,
          taskRole: 'subagent',
          resumePrompt: prompt,
          autoApprove: parent.autoApprove ?? false,
          autonomy: parent.autonomy,
          silent: true
        })
        if (task) {
          get().toast(
            'info',
            tStatic('agentTaskStartedToast', { alias: parent.alias })
          )
        }
        return task
      } catch (error) {
        fail(error)
        return null
      }
    },

    refreshAgentTasks: async () => {
      try {
        const previous = get().agentTasks
        const res = await call<{ tasks: AgentTask[] }>('agent.task.list')
        const merged = new Map<string, AgentTask>()
        for (const task of previous) merged.set(task.id, task)
        const isTerminal = (status: AgentTask['status']) =>
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled' ||
          status === 'paused'
        for (const task of res.tasks ?? []) {
          const existing = merged.get(task.id)
          if (existing) {
            const existingTime = Date.parse(existing.updatedAt) || 0
            const incomingTime = Date.parse(task.updatedAt) || 0
            // Poll snapshots can race with live task events; never regress a
            // finished task or replace a newer local snapshot with an older one.
            if (isTerminal(existing.status) && !isTerminal(task.status)) continue
            if (incomingTime < existingTime) continue
          }
          const combined = mergeTaskWithCheckpoint(task, existing)
          merged.set(task.id, combined)
          if (isTerminal(combined.status) && combined.gitCheckpoint && !combined.gitCheckpoint.completedAt) {
            finalizeTaskCheckpoint(combined)
          }
        }
        const next = Array.from(merged.values())
          .sort(
            (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
          )
          .slice(0, AGENT_TASK_HISTORY_LIMIT)
        set({ agentTasks: next })
        persistAgentTaskHistory(next)
        for (const task of res.tasks ?? []) {
          const old = previous.find((item: AgentTask) => item.id === task.id)
          if (!old || old.status === task.status) continue
          if (
            task.status === 'completed' ||
            task.status === 'failed' ||
            task.status === 'waiting_permission'
          ) {
            get().handleAgentTaskEvent({
              event:
                task.status === 'waiting_permission'
                  ? 'permission_required'
                  : task.status,
              task
            })
          }
        }
      } catch {
        // Ignore background task list errors.
      }
    },

    recordAgentUsage: (task) => {
      if (
        task.status !== 'completed' &&
        task.status !== 'failed' &&
        task.status !== 'cancelled'
      ) {
        return
      }
      const timestamp = Date.parse(task.updatedAt) || Date.now()
      const record: AgentUsageRecord = {
        id: task.id,
        alias: task.alias,
        extensionId: task.extensionId,
        status: task.status,
        timestamp,
        durationMs: task.durationMs || 0,
        used: Number(task.usage?.used ?? 0) || 0,
        size: Number(task.usage?.size ?? 0) || 0,
        costAmount: Number(task.usage?.cost?.amount ?? 0) || 0,
        currency: String(task.usage?.cost?.currency ?? ''),
        repoPath: task.repoPath,
        model: task.configValues?.model || ''
      }
      set((state: any) => {
        if (state.agentUsageHistory.some((item: AgentUsageRecord) => item.id === record.id)) {
          return state
        }
        const next = [...state.agentUsageHistory, record].slice(-2000)
        persistAgentUsage(next)
        return { agentUsageHistory: next }
      })
    },

    handleAgentTaskEvent: ({ event, task }) => {
      let mergedTask: AgentTask = task
      set((state: any) => {
        const existing = state.agentTasks.find((t: AgentTask) => t.id === task.id)
        if (existing) {
          const existingTime = Date.parse(existing.updatedAt) || 0
          const incomingTime = Date.parse(task.updatedAt) || 0
          if (incomingTime < existingTime) return {}
          if (isTerminalTaskStatus(existing.status) && !isTerminalTaskStatus(task.status)) return {}
        }
        mergedTask = mergeTaskWithCheckpoint(task, existing)
        const nextTasks = existing
          ? state.agentTasks.map((t: AgentTask) => (t.id === mergedTask.id ? mergedTask : t))
          : [mergedTask, ...state.agentTasks]
        return { agentTasks: nextTasks }
      })
      persistAgentTaskHistory(get().agentTasks)
      if (isTerminalTaskStatus(mergedTask.status)) {
        finalizeTaskCheckpoint(mergedTask)
      }
      if (
        task.status === 'completed' ||
        task.status === 'failed' ||
        task.status === 'cancelled'
      ) {
        get().recordAgentUsage(task)
      }
      if (event === 'completed') {
        const preview = task.outputText.trim().slice(0, 140)
        get().toast(
          'success',
          tStatic('agentTaskCompletedToast', { alias: task.alias }),
          preview || task.prompt
        )
        notifyDesktop(
          tStatic('agentTaskCompletedToast', { alias: task.alias }),
          preview || task.prompt
        )
        if (task.repoPath && task.repoPath === get().selectedRepoPath) {
          void get().refreshRepo({ history: 'ifHeadChanged' })
        }
      } else if (event === 'failed') {
        get().toast(
          'error',
          tStatic('agentTaskFailedToast', { alias: task.alias }),
          task.error || task.prompt
        )
        notifyDesktop(
          tStatic('agentTaskFailedToast', { alias: task.alias }),
          task.error || task.prompt
        )
      } else if (event === 'permission_required') {
        get().toast(
          'info',
          tStatic('agentTaskPermToast', { alias: task.alias }),
          task.pendingPermission?.title || task.prompt
        )
        notifyDesktop(
          tStatic('agentTaskPermToast', { alias: task.alias }),
          task.pendingPermission?.title || task.prompt
        )
        set({ agentDrawerOpen: true })
      }
    }
  }
}
