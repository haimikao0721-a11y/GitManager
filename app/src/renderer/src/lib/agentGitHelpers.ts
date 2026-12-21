import { subscribeAgentTaskEvents } from '@/lib/api'
import type {
  AgentAutonomy,
  AgentExtension,
  AgentTask,
  AgentTaskChangedFile,
  AgentTaskGitCheckpoint,
  AgentTaskStatus,
  AgentTaskStep,
  AppConfig,
  CommitDetailsResult,
  DiffResult,
  HistoryResult,
  HistoryRow,
  Language,
  RepoStatus,
  StatusFile
} from '@/types/api'

export const MAX_COMMIT_DIFF_CHARS = 14000
export const MAX_CONFLICT_FILE_CHARS = 40000
const ONE_SHOT_POLL_INTERVAL_MS = 900
const ONE_SHOT_DEFAULT_TIMEOUT_MS = 120_000

export function isTerminalTaskStatus(status: AgentTaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'paused'
  )
}

export function getEnabledAcpExtensions(config: AppConfig | null | undefined): AgentExtension[] {
  return (config?.agentExtensions ?? []).filter((ext) => ext.enabled)
}

export function pickPreferredAcpExtension(
  extensions: AgentExtension[],
  preferredAlias?: string
): AgentExtension | null {
  if (extensions.length === 0) return null
  if (preferredAlias) {
    const matched = extensions.find(
      (ext) => ext.alias.toLowerCase() === preferredAlias.toLowerCase()
    )
    if (matched) return matched
  }
  return extensions.find((ext) => ext.acpConfigured) ?? extensions[0] ?? null
}

function createAbortError(message = 'Aborted'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export interface OneShotAcpTaskOptions {
  alias: string
  prompt: string
  repoPath: string
  filePath?: string
  displayPrompt?: string
  configValues?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
  autoApprove?: boolean
  autonomy?: AgentAutonomy
  onTaskStarted?: (taskId: string) => void
  onUpdate?: (task: AgentTask) => void
}

/**
 * Runs a lightweight one-shot ACP task directly via RPC without popping open
 * the global Agent Drawer or firing background task notifications.
 */
export async function runOneShotAcpTask(options: OneShotAcpTaskOptions): Promise<AgentTask> {
  const {
    alias,
    prompt,
    repoPath,
    filePath = '',
    displayPrompt = '',
    configValues = {},
    timeoutMs = ONE_SHOT_DEFAULT_TIMEOUT_MS,
    signal,
    autoApprove = false,
    autonomy = 'collaborate',
    onTaskStarted,
    onUpdate
  } = options

  if (signal?.aborted) {
    throw createAbortError()
  }

  const started = await window.api.invoke<{ task: AgentTask }>('agent.task.start', {
    alias,
    prompt,
    repoPath,
    filePath,
    selectedText: '',
    attachments: [],
    mcpServers: [],
    configValues,
    displayPrompt,
    parentId: '',
    threadId: '',
    autoApprove,
    autonomy
  })

  let latestTask = started.task
  if (!latestTask?.id) {
    throw new Error('Failed to start ACP task')
  }
  onTaskStarted?.(latestTask.id)
  onUpdate?.(latestTask)

  if (isTerminalTaskStatus(latestTask.status)) {
    return latestTask
  }

  const taskId = latestTask.id

  return new Promise<AgentTask>((resolve, reject) => {
    let settled = false
    let pollTimer: number | null = null
    let timeoutTimer: number | null = null
    let lastRejectedPermissionKey = ''

    const cleanup = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer)
        pollTimer = null
      }
      if (timeoutTimer !== null) {
        window.clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      unsubscribe()
      signal?.removeEventListener('abort', handleAbort)
    }

    const finish = (task: AgentTask) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(task)
    }

    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const rejectUnexpectedPermission = (task: AgentTask) => {
      if (task.status !== 'waiting_permission' || !task.pendingPermission) return
      const key = `${task.pendingPermission.title}|${task.updatedAt}`
      if (key === lastRejectedPermissionKey) return
      lastRejectedPermissionKey = key
      const rejectOpt = task.pendingPermission.options.find(
        (opt) =>
          opt.kind.toLowerCase().includes('reject') ||
          /\b(reject|deny|cancel|decline)\b/i.test(opt.name)
      )
      if (rejectOpt) {
        void window.api
          .invoke('agent.task.permission', {
            taskId,
            outcome: 'selected',
            optionId: rejectOpt.optionId
          })
          .catch(() => {})
      } else {
        void window.api
          .invoke('agent.task.permission', {
            taskId,
            outcome: 'cancelled',
            optionId: ''
          })
          .catch(() => {})
      }
    }

    const handleTask = (task: AgentTask) => {
      if (task.id !== taskId) return
      latestTask = task
      onUpdate?.(task)
      if (isTerminalTaskStatus(task.status)) {
        finish(task)
        return
      }
      if (task.status === 'waiting_permission') {
        rejectUnexpectedPermission(task)
      }
    }

    const handleAbort = () => {
      void window.api.invoke('agent.task.cancel', { id: taskId }).catch(() => {})
      fail(createAbortError())
    }

    const unsubscribe = subscribeAgentTaskEvents(({ task }) => {
      handleTask(task)
    })

    if (latestTask.status === 'waiting_permission') {
      rejectUnexpectedPermission(latestTask)
    }

    if (signal) {
      if (signal.aborted) {
        handleAbort()
        return
      }
      signal.addEventListener('abort', handleAbort, { once: true })
    }

    if (timeoutMs > 0) {
      timeoutTimer = window.setTimeout(() => {
        void window.api.invoke('agent.task.cancel', { id: taskId }).catch(() => {})
        fail(new Error(`ACP task timed out after ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
    }

    pollTimer = window.setInterval(() => {
      void window.api
        .invoke<{ task: AgentTask }>('agent.task.get', { id: taskId })
        .then((res) => {
          if (res?.task) handleTask(res.task)
        })
        .catch(() => {
          // Ignore transient poll errors while waiting.
        })
    }, ONE_SHOT_POLL_INTERVAL_MS)
  })
}

export interface CommitContext {
  diff: string
  usedStaged: boolean
  fileSummary: string
  recentSubjects: string[]
  truncated: boolean
}

function formatStatusFileSummary(files: StatusFile[], stagedOnly: boolean): string {
  const subset = stagedOnly
    ? files.filter((file) => file.staged && !file.conflicted)
    : files.filter((file) => !file.conflicted)
  const limited = subset.slice(0, 40)
  const lines = limited.map((file) => {
    const scope = file.staged && (file.unstaged || file.untracked)
      ? 'staged+unstaged'
      : file.staged
        ? 'staged'
        : file.untracked
          ? 'untracked'
          : 'unstaged'
    return `- [${file.xy.trim() || file.label}] (${scope}) ${file.displayPath || file.path}`
  })
  if (subset.length > limited.length) {
    lines.push(`... and ${subset.length - limited.length} more files`)
  }
  return lines.join('\n')
}

export async function collectCommitContext(
  repoPath: string,
  status: RepoStatus | null,
  historyRows?: HistoryRow[] | null
): Promise<CommitContext> {
  const files = status?.files ?? []
  const hasStaged = files.some((file) => file.staged && !file.conflicted)

  let usedStaged = hasStaged
  let rawDiff = ''

  if (hasStaged) {
    const stagedRes = await window.api
      .invoke<DiffResult>('repo.diff', { path: repoPath, staged: true, file: '' })
      .catch(() => ({ diff: '' }))
    rawDiff = (stagedRes.diff ?? '').trim()
  }

  if (!rawDiff) {
    usedStaged = false
    const unstagedRes = await window.api
      .invoke<DiffResult>('repo.diff', { path: repoPath, staged: false, file: '' })
      .catch(() => ({ diff: '' }))
    rawDiff = (unstagedRes.diff ?? '').trim()
  }

  let recentSubjects = (historyRows ?? [])
    .map((row) => row.subject.trim())
    .filter(Boolean)
    .slice(0, 5)

  if (recentSubjects.length === 0) {
    const histRes = await window.api
      .invoke<HistoryResult>('repo.history', { path: repoPath, filter: 'current', limit: 100 })
      .catch(() => null)
    recentSubjects = (histRes?.rows ?? [])
      .map((row) => row.subject.trim())
      .filter(Boolean)
      .slice(0, 5)
  }

  const truncated = rawDiff.length > MAX_COMMIT_DIFF_CHARS
  const diff = truncated
    ? `${rawDiff.slice(0, MAX_COMMIT_DIFF_CHARS)}\n\n... [diff truncated for brevity]`
    : rawDiff

  const fileSummary = formatStatusFileSummary(files, usedStaged)

  return {
    diff,
    usedStaged,
    fileSummary,
    recentSubjects,
    truncated
  }
}

export function buildCommitMessagePrompt(
  ctx: CommitContext,
  language: Language
): string {
  const recentBlock =
    ctx.recentSubjects.length > 0
      ? ctx.recentSubjects.map((s) => `- ${s}`).join('\n')
      : '(no recent commits)'

  const langHint =
    language === 'zh-CN'
      ? 'Match the language and style of the recent commit subjects; if unclear, write concise Conventional Commits in Simplified Chinese or English matching the repo.'
      : 'Match the language and style of the recent commit subjects; if unclear, write concise Conventional Commits in English.'

  const sections = [
    'Generate a clean Git commit message following Conventional Commits (e.g. `feat(scope): summary`, `fix: summary`, `refactor: summary`).',
    'STRICT RULES:',
    '1. Do NOT run shell commands, do NOT edit any files, and do NOT explain your reasoning.',
    '2. Output ONLY the raw commit message text — no markdown code fences, no quotes, no preamble or suffix.',
    '3. Keep the subject line <= 72 characters. Add 2-4 concise `- ` bullet points in the body ONLY when multiple distinct changes exist.',
    `4. ${langHint}`,
    '',
    `Recent commits:\n${recentBlock}`,
    '',
    `Changed files (${ctx.usedStaged ? 'staged' : 'working tree'}):\n${ctx.fileSummary || '(none listed)'}`
  ]

  if (ctx.diff) {
    sections.push('', `Diff (${ctx.usedStaged ? 'staged' : 'working tree'}):\n${ctx.diff}`)
  }

  return sections.join('\n')
}

export function parseCommitMessageOutput(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  // Extract content inside a fenced code block if the model wrapped it.
  const fenceMatch = text.match(/```(?:[a-zA-Z0-9_-]*)\n([\s\S]*?)```/)
  if (fenceMatch && fenceMatch[1]?.trim()) {
    text = fenceMatch[1].trim()
  }

  // Strip common conversational preambles on the first line.
  text = text
    .replace(/^(?:here(?:'s| is)\s+(?:the|a)?\s*(?:suggested\s+)?commit\s+message\s*:?\s*\n+)/i, '')
    .replace(/^(?:commit\s+message\s*[:：]\s*)/i, '')
    .replace(/^(?:提交信息\s*[:：]\s*)/i, '')
    .trim()

  // Unwrap matching outer quotes if the entire message was quoted.
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1).trim()
  }

  return text
}

export function hasConflictMarkers(text: string): boolean {
  return /^(<{7}|={7}|>{7}|\|{7})(?:\s|$)/m.test(text)
}

export function buildConflictResolvePrompt(params: {
  filePath: string
  branchName?: string
  worktreeContent: string
  oursContent?: string
  theirsContent?: string
}): string {
  const { filePath, branchName, worktreeContent, oursContent, theirsContent } = params
  const hasInline = hasConflictMarkers(worktreeContent)

  const boundText = (value: string, maxChars: number) =>
    value.length > maxChars
      ? `${value.slice(0, maxChars)}\n... [truncated]`
      : value

  const lines = [
    `Resolve the Git merge conflict in \`${filePath}\`${branchName ? ` on branch \`${branchName}\`` : ''}.`,
    'STRICT RULES:',
    '1. Do NOT modify files on disk or run shell commands. Only return the proposed merged file content.',
    '2. Remove ALL Git conflict markers (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`).',
    '3. Preserve all non-conflicting lines, indentation, and formatting faithfully.',
    '4. Output ONLY the complete resolved file inside a single fenced code block (``` ... ```) with no extra explanation.'
  ]

  if (hasInline) {
    lines.push(
      '',
      'Conflicted file content:',
      '```',
      boundText(worktreeContent, MAX_CONFLICT_FILE_CHARS),
      '```'
    )
  } else {
    const halfLimit = Math.floor(MAX_CONFLICT_FILE_CHARS / 2)
    lines.push(
      '',
      'Current branch (ours) version:',
      '```',
      boundText(oursContent ?? '', halfLimit),
      '```',
      '',
      'Incoming (theirs) version:',
      '```',
      boundText(theirsContent ?? '', halfLimit),
      '```'
    )
  }

  return lines.join('\n')
}

export function parseConflictResolveOutput(raw: string): {
  content: string
  hasMarkers: boolean
} {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) {
    return { content: '', hasMarkers: false }
  }

  // Prefer the outermost fenced code block if present.
  const firstFenceStart = normalized.indexOf('```')
  const lastFenceEnd = normalized.lastIndexOf('```')
  let extracted = normalized
  if (firstFenceStart !== -1 && lastFenceEnd > firstFenceStart) {
    const firstNewline = normalized.indexOf('\n', firstFenceStart)
    if (firstNewline !== -1 && firstNewline < lastFenceEnd) {
      extracted = normalized.slice(firstNewline + 1, lastFenceEnd)
      if (extracted.endsWith('\n')) {
        extracted = extracted.slice(0, -1)
      }
    }
  }

  return {
    content: extracted,
    hasMarkers: hasConflictMarkers(extracted)
  }
}

function classifyStatusFile(file: StatusFile): AgentTaskChangedFile['status'] {
  if (file.conflicted) return 'conflicted'
  const xy = file.xy.toUpperCase()
  if (file.untracked || xy.includes('A') || xy.includes('?')) return 'added'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('R')) return 'renamed'
  return 'modified'
}

export function shortOid(oid: string | undefined): string {
  if (!oid) return ''
  return oid.length > 7 ? oid.slice(0, 7) : oid
}

export async function captureRepoGitBaseline(
  repoPath: string
): Promise<AgentTaskGitCheckpoint | null> {
  if (!repoPath) return null
  try {
    const [status, capture] = await Promise.all([
      window.api.invoke<RepoStatus>('repo.status', { path: repoPath }),
      window.api
        .invoke<{
          ok?: boolean
          captureId?: string
          headOid?: string
          branch?: string
          capturedAt?: number
          files?: Array<{ path?: string; xy?: string }>
          stagedPatchBytes?: number
          dirtyPatchBytes?: number
          untrackedCount?: number
          warnings?: string[]
          restoreAvailable?: boolean
          truncated?: boolean
        }>('agent.checkpoint.capture', { repoPath, phase: 'baseline' })
        .catch(() => null)
    ])
    const files = status?.files ?? []
    const baseDirtyPaths = files.map((file) => file.path)
    const warnings = [...(capture?.warnings ?? [])]
    if (!capture?.captureId) {
      warnings.push('Baseline worktree capture unavailable; restore falls back to the baseline commit only.')
    }
    return {
      repoPath,
      capturedAt: Number(capture?.capturedAt) || Date.now(),
      baseHeadOid: capture?.headOid || status?.headOid || '',
      baseBranch: capture?.branch || status?.branch || '',
      baseDirtyPaths,
      baseFileSnapshots: {},
      baseCaptureId: capture?.captureId || undefined,
      baseCaptureAvailable: Boolean(
        capture?.captureId && capture?.restoreAvailable !== false && !capture?.truncated
      ),
      baseCaptureWarnings: warnings,
      baseStagedPatchBytes: Number(capture?.stagedPatchBytes ?? 0),
      baseDirtyPatchBytes: Number(capture?.dirtyPatchBytes ?? 0),
      baseUntrackedCount: Number(capture?.untrackedCount ?? 0),
      changedFiles: []
    }
  } catch {
    return null
  }
}

function stepMentionsPath(steps: AgentTaskStep[] | undefined, filePath: string): boolean {
  if (!steps || steps.length === 0 || !filePath) return false
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const baseName = normalized.split('/').pop() ?? normalized
  return steps.some((step) => {
    const title = (step.title ?? '').replace(/\\/g, '/').toLowerCase()
    return title.includes(normalized) || (baseName.length >= 4 && title.includes(baseName))
  })
}

export async function computeTaskGitDelta(
  baseline: AgentTaskGitCheckpoint,
  steps?: AgentTaskStep[]
): Promise<AgentTaskGitCheckpoint> {
  try {
    const status = await window.api.invoke<RepoStatus>('repo.status', {
      path: baseline.repoPath
    })
    const afterFiles = status?.files ?? []
    const afterHeadOid = status?.headOid ?? ''
    const headMoved = Boolean(
      afterHeadOid && baseline.baseHeadOid && afterHeadOid !== baseline.baseHeadOid
    )

    const snapshots = baseline.baseFileSnapshots ?? {}
    const changedMap = new Map<string, AgentTaskChangedFile>()

    for (const file of afterFiles) {
      const prevXy = snapshots[file.path]
      const isNewDirty = prevXy === undefined
      const xyChanged = prevXy !== undefined && prevXy !== file.xy
      const touchedInSteps = stepMentionsPath(steps, file.path)
      if (isNewDirty || xyChanged || touchedInSteps) {
        changedMap.set(file.path, {
          path: file.path,
          status: classifyStatusFile(file),
          staged: file.staged,
          unstaged: file.unstaged,
          untracked: file.untracked,
          xy: file.xy
        })
      }
    }

    if (headMoved && afterHeadOid) {
      const details = await window.api
        .invoke<CommitDetailsResult>('repo.commitDetails', {
          path: baseline.repoPath,
          hash: afterHeadOid
        })
        .catch(() => null)
      for (const file of details?.files ?? []) {
        if (changedMap.has(file.path)) continue
        const code = (file.status || 'M').toUpperCase()
        const mappedStatus: AgentTaskChangedFile['status'] = code.startsWith('A')
          ? 'added'
          : code.startsWith('D')
            ? 'deleted'
            : code.startsWith('R')
              ? 'renamed'
              : 'modified'
        changedMap.set(file.path, {
          path: file.path,
          status: mappedStatus,
          staged: false,
          unstaged: false,
          untracked: false,
          xy: code
        })
      }
    }

    return {
      ...baseline,
      completedAt: Date.now(),
      afterHeadOid,
      headMoved,
      changedFiles: Array.from(changedMap.values())
    }
  } catch {
    return {
      ...baseline,
      completedAt: Date.now()
    }
  }
}

export interface WorkspaceDiffNavigator {
  selectedRepoPath: string
  inspectorOpen: boolean
  selectRepo: (path: string) => Promise<void>
  setActivePage: (page: 'workspace') => void
  setSelectedWorkFile: (file: { path: string; mode: 'unstaged' | 'staged' } | null) => void
  setSelectedCommitHash?: (hash: string) => void
  setSelectedCommitFile?: (file: string) => void
  setInspectorFocus: (focus: 'working' | 'commit') => void
  setInspectorTab: (tab: 'commit' | 'changes' | 'tree') => void
  toggleInspector: () => void
  setAgentDrawerOpen: (open: boolean) => void
}

export async function jumpToWorkspaceFileDiff(
  nav: WorkspaceDiffNavigator,
  repoPath: string,
  file: Pick<AgentTaskChangedFile, 'path' | 'staged' | 'unstaged' | 'untracked'>,
  commitHash?: string
): Promise<void> {
  if (repoPath && repoPath !== nav.selectedRepoPath) {
    await nav.selectRepo(repoPath)
  }
  const isCommittedOnly = !file.staged && !file.unstaged && !file.untracked && Boolean(commitHash)
  nav.setActivePage('workspace')
  if (isCommittedOnly && commitHash && nav.setSelectedCommitHash) {
    nav.setSelectedCommitHash(commitHash)
    nav.setSelectedCommitFile?.(file.path)
    nav.setInspectorFocus('commit')
    nav.setInspectorTab('commit')
  } else {
    const mode: 'unstaged' | 'staged' =
      file.staged && !file.unstaged && !file.untracked ? 'staged' : 'unstaged'
    nav.setSelectedWorkFile({ path: file.path, mode })
    nav.setInspectorFocus('working')
    nav.setInspectorTab('changes')
  }
  if (!nav.inspectorOpen) {
    nav.toggleInspector()
  }
  nav.setAgentDrawerOpen(false)
}
