import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Columns2,
  Copy,
  CopyPlus,
  Download,
  FileDiff,
  FileText,
  Flag,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  Maximize2,
  Minimize2,
  PanelRight,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Sparkles,
  Terminal,
  Trash2,
  Undo2,
  Upload,
  UserRound,
  Zap,
  X
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { formatStatusFileLabel, useI18n } from '@/lib/i18n'
import type { Branch, HistoryResult, HistoryRow, StatusFile, WorktreeInfo } from '@/types/api'
import {
  Badge,
  Button,
  Card,
  ContextMenu,
  Dialog,
  EmptyState,
  Field,
  Input,
  Select,
  Spinner,
  Switch,
  Textarea,
  Tooltip,
  type ContextMenuItem
} from '@/components/ui'
import { HistoryView } from '@/components/HistoryView'
import { BranchGroup, BranchNodesPanel } from '@/components/WorkspaceBranchPanels'
import { FileRow } from '@/components/WorkspaceFileRow'
import { RepoBar } from '@/components/RepoBar'
import { normalizeReviewFilePath } from '@/lib/agentReview'
import { SideInspectorPanel } from '@/components/SideInspectorPanel'
import { cn, copyText, isImeComposing, parseDecorations, shortPath } from '@/lib/utils'
import {
  buildCommitMessagePrompt,
  collectCommitContext,
  getEnabledAcpExtensions,
  isAbortError,
  parseCommitMessageOutput,
  pickPreferredAcpExtension,
  runOneShotAcpTask
} from '@/lib/agentGitHelpers'

const DiffView = lazy(() => import('@/components/DiffView').then((m) => ({ default: m.DiffView })))
const ConflictCompareDialog = lazy(() =>
  import('@/components/ConflictCompareDialog').then((m) => ({
    default: m.ConflictCompareDialog
  }))
)

const BRANCH_GROUPS_STORAGE_KEY = 'gitmanager.branchGroupCollapsed.v1'

function loadCollapsedBranchGroups(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(BRANCH_GROUPS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

interface ConfirmState {
  title: string
  description: string
  confirmLabel: string
  danger?: boolean
  action: () => Promise<void> | void
}

export function WorkspacePage() {
  const { language, t } = useI18n()
  const repos = useAppStore((state) => state.repos)
  const selectedRepoPath = useAppStore((state) => state.selectedRepoPath)
  const config = useAppStore((state) => state.config)
  const status = useAppStore((state) => state.status)
  const history = useAppStore((state) => state.history)
  const branches = useAppStore((state) => state.branches)
  const stashes = useAppStore((state) => state.stashes)
  const worktrees = useAppStore((state) => state.worktrees)
  const splitChunkDraft = useAppStore((state) => state.splitChunkDraft)
  const setSplitChunkDraft = useAppStore((state) => state.setSplitChunkDraft)
  const worktreeDialogOpen = useAppStore((state) => state.worktreeDialogOpen)
  const setWorktreeDialogOpen = useAppStore((state) => state.setWorktreeDialogOpen)
  const addWorktree = useAppStore((state) => state.addWorktree)
  const removeWorktree = useAppStore((state) => state.removeWorktree)
  const pruneWorktrees = useAppStore((state) => state.pruneWorktrees)
  const openWorktreeWorkspace = useAppStore((state) => state.openWorktreeWorkspace)
  const openWorktreeTerminal = useAppStore((state) => state.openWorktreeTerminal)
  const splitPatchToWorktree = useAppStore((state) => state.splitPatchToWorktree)
  const loading = useAppStore((state) => state.loading)
  const refreshRepo = useAppStore((state) => state.refreshRepo)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const fetchRepo = useAppStore((state) => state.fetchRepo)
  const pullRepo = useAppStore((state) => state.pullRepo)
  const pushRepo = useAppStore((state) => state.pushRepo)
  const stageFiles = useAppStore((state) => state.stageFiles)
  const unstageFiles = useAppStore((state) => state.unstageFiles)
  const discardFiles = useAppStore((state) => state.discardFiles)
  const commit = useAppStore((state) => state.commit)
  const stashPush = useAppStore((state) => state.stashPush)
  const stashAction = useAppStore((state) => state.stashAction)
  const createBranch = useAppStore((state) => state.createBranch)
  const switchBranch = useAppStore((state) => state.switchBranch)
  const deleteBranch = useAppStore((state) => state.deleteBranch)
  const checkoutTarget = useAppStore((state) => state.checkoutTarget)
  const mergeBranch = useAppStore((state) => state.mergeBranch)
  const abortOperation = useAppStore((state) => state.abortOperation)
  const continueOperation = useAppStore((state) => state.continueOperation)
  const cherryPick = useAppStore((state) => state.cherryPick)
  const resolveConflict = useAppStore((state) => state.resolveConflict)
  const saveConflictResolution = useAppStore((state) => state.saveConflictResolution)
  const conflictUndoStack = useAppStore((state) => state.conflictUndoStack)
  const undoConflictResolution = useAppStore((state) => state.undoConflictResolution)
  const switchAccount = useAppStore((state) => state.switchAccount)
  const inspectorOpen = useAppStore((state) => state.inspectorOpen)
  const toggleInspector = useAppStore((state) => state.toggleInspector)
  const setInspectorFocus = useAppStore((state) => state.setInspectorFocus)
  const setInspectorTab = useAppStore((state) => state.setInspectorTab)
  const selectedWorkFile = useAppStore((state) => state.selectedWorkFile)
  const setSelectedWorkFile = useAppStore((state) => state.setSelectedWorkFile)
  const lockIssue = useAppStore((state) => state.lockIssue)
  const clearLockAndRetry = useAppStore((state) => state.clearLockAndRetry)
  const dismissLock = useAppStore((state) => state.dismissLock)
  const openReviewPanel = useAppStore((state) => state.openReviewPanel)
  const openRacePanel = useAppStore((state) => state.openRacePanel)
  const pendingReviewDiffJump = useAppStore((state) => state.pendingReviewDiffJump)
  const clearPendingReviewDiffJump = useAppStore((state) => state.clearPendingReviewDiffJump)

  const repo = repos.find((item) => item.path === selectedRepoPath)
  const accounts = config?.accounts ?? []
  const repoConflictUndoStack = conflictUndoStack.filter((entry) => entry.path === selectedRepoPath)
  const lastConflictUndo = repoConflictUndoStack[repoConflictUndoStack.length - 1]
  const canUndoConflict = Boolean(lastConflictUndo)
  const [leftTab, setLeftTab] = useState<'branches' | 'worktrees' | 'stashes' | 'account'>(
    'branches'
  )
  const [changesOverride, setChangesOverride] = useState<boolean | null>(null)
  const [changesHeight, setChangesHeight] = useState(248)
  const changesDragRef = useRef<{ startY: number; startHeight: number } | null>(null)
  const [resizingChanges, setResizingChanges] = useState(false)
  const [branchDialog, setBranchDialog] = useState(false)
  const [newBranchName, setNewBranchName] = useState('')
  const [newBranchBase, setNewBranchBase] = useState('')
  const [newBranchSwitch, setNewBranchSwitch] = useState(true)
  const [commitMessage, setCommitMessage] = useState('')
  const [commitAndPush, setCommitAndPush] = useState(false)
  const [aiCommitAlias, setAiCommitAlias] = useState('')
  const [aiCommitLoading, setAiCommitLoading] = useState(false)
  const aiCommitAbortRef = useRef<AbortController | null>(null)
  const [stashMessage, setStashMessage] = useState('')
  const [stashUntracked, setStashUntracked] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [diffTarget, setDiffTarget] = useState<{
    file: StatusFile
    mode: 'unstaged' | 'staged'
  } | null>(null)

  useEffect(() => {
    if (!pendingReviewDiffJump) return
    if (selectedRepoPath !== pendingReviewDiffJump.repoPath) return
    const target = normalizeReviewFilePath(pendingReviewDiffJump.file).toLowerCase()
    const matched = (status?.files ?? []).find(
      (file) => normalizeReviewFilePath(file.path).toLowerCase() === target
    )
    const mode = pendingReviewDiffJump.mode
    const file: StatusFile = matched ?? {
      xy: mode === 'staged' ? 'M ' : ' M',
      path: pendingReviewDiffJump.file,
      displayPath: pendingReviewDiffJump.file,
      label: '',
      staged: mode === 'staged',
      unstaged: mode !== 'staged',
      untracked: false,
      conflicted: false
    }
    setDiffTarget({ file, mode })
    clearPendingReviewDiffJump(pendingReviewDiffJump.nonce)
  }, [pendingReviewDiffJump, selectedRepoPath, status, clearPendingReviewDiffJump])

  const [stashDiff, setStashDiff] = useState<number | null>(null)
  const [conflictDialog, setConflictDialog] = useState(false)
  const [conflictInitialFile, setConflictInitialFile] = useState('')
  const [mergeDialog, setMergeDialog] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const [mergeNoFf, setMergeNoFf] = useState(false)
  const [selectedUnstaged, setSelectedUnstaged] = useState<Set<string>>(new Set())
  const [selectedStaged, setSelectedStaged] = useState<Set<string>>(new Set())
  const [accountId, setAccountId] = useState('')
  const [protocol, setProtocol] = useState<'https' | 'ssh'>('https')

  // Identity-aware Worktree & Split-Chunk dialog state
  const [wtAccountId, setWtAccountId] = useState('')
  const [wtBranch, setWtBranch] = useState('')
  const [wtBaseRef, setWtBaseRef] = useState('')
  const [wtTargetPath, setWtTargetPath] = useState('')
  const [wtCreateBranch, setWtCreateBranch] = useState(true)
  const [wtOpenAfter, setWtOpenAfter] = useState(true)
  const [removeWtTarget, setRemoveWtTarget] = useState<WorktreeInfo | null>(null)
  const [removeWtForce, setRemoveWtForce] = useState(false)
  const [removeWtDeleteBranch, setRemoveWtDeleteBranch] = useState(false)
  const [splitAccountId, setSplitAccountId] = useState('')
  const [splitBranch, setSplitBranch] = useState('')
  const [splitTargetPath, setSplitTargetPath] = useState('')
  const [splitRemoveSource, setSplitRemoveSource] = useState(true)
  const [splitOpenAfter, setSplitOpenAfter] = useState(true)

  const [inspectedBranch, setInspectedBranch] = useState<Branch | null>(null)
  const [branchNodes, setBranchNodes] = useState<HistoryRow[]>([])
  const [branchNodesLoading, setBranchNodesLoading] = useState(false)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    items: ContextMenuItem[]
  } | null>(null)

  useEffect(() => {
    aiCommitAbortRef.current?.abort()
    aiCommitAbortRef.current = null
    setAiCommitLoading(false)
    setInspectedBranch(null)
    setBranchNodes([])
    setDiffTarget(null)
    setStashDiff(null)
    setConflictDialog(false)
    setConflictInitialFile('')
    setMergeDialog(false)
    setContextMenu(null)
    setChangesOverride(null)
    setSelectedUnstaged(new Set())
    setSelectedStaged(new Set())
    setRemoveWtTarget(null)
  }, [selectedRepoPath])

  useEffect(() => {
    return () => {
      aiCommitAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!resizingChanges) return
    const onMove = (event: MouseEvent) => {
      if (!changesDragRef.current) return
      const next =
        changesDragRef.current.startHeight + (event.clientY - changesDragRef.current.startY)
      setChangesHeight(Math.max(168, Math.min(520, Math.round(next))))
    }
    const onUp = () => {
      changesDragRef.current = null
      setResizingChanges(false)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [resizingChanges])

  useEffect(() => {
    const statusFiles = status?.files ?? []
    const availableUnstaged = new Set(
      statusFiles
        .filter((file) => (file.unstaged || file.untracked) && !file.conflicted)
        .map((file) => file.path)
    )
    const availableStaged = new Set(
      statusFiles.filter((file) => file.staged && !file.conflicted).map((file) => file.path)
    )
    setSelectedUnstaged(
      (previous) => new Set([...previous].filter((path) => availableUnstaged.has(path)))
    )
    setSelectedStaged(
      (previous) => new Set([...previous].filter((path) => availableStaged.has(path)))
    )
  }, [status])

  useEffect(() => {
    if (!repo) return
    const matched =
      repo.accountId ||
      config?.accounts.find((account) => account.isDefault)?.id ||
      config?.accounts[0]?.id ||
      ''
    setAccountId(matched)
    setProtocol(repo.protocol === 'ssh' ? 'ssh' : 'https')
  }, [repo?.accountId, repo?.protocol, config?.accounts])

  const loadBranchNodes = useCallback(
    async (branch: Branch) => {
      if (!selectedRepoPath) return
      setBranchNodesLoading(true)
      try {
        const limit = config?.settings.historyLimit ?? 2000
        const result = await window.api.invoke<HistoryResult>('repo.history', {
          path: selectedRepoPath,
          filter: branch.refName || branch.shortName,
          limit
        })
        setBranchNodes(result.rows ?? [])
      } catch (error) {
        useAppStore
          .getState()
          .toast(
            'error',
            t('loadBranchNodesFailed'),
            error instanceof Error ? error.message : String(error)
          )
      } finally {
        setBranchNodesLoading(false)
      }
    },
    [config?.settings.historyLimit, selectedRepoPath, t]
  )

  const inspectBranch = useCallback(
    (branch: Branch) => {
      if (inspectedBranch?.refName === branch.refName) {
        setInspectedBranch(null)
        return
      }
      setInspectedBranch(branch)
      loadBranchNodes(branch)
    },
    [inspectedBranch?.refName, loadBranchNodes]
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (inspectedBranch && event.key === 'Escape' && !contextMenu) setInspectedBranch(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [contextMenu, inspectedBranch])

  const [collapsedBranchGroups, setCollapsedBranchGroups] =
    useState<Record<string, boolean>>(loadCollapsedBranchGroups)
  const toggleBranchGroupCollapsed = useCallback((groupKey: string) => {
    setCollapsedBranchGroups((prev) => {
      const next = { ...prev, [groupKey]: !prev[groupKey] }
      try {
        window.localStorage.setItem(BRANCH_GROUPS_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // Ignore storage errors.
      }
      return next
    })
  }, [])

  const localBranches = useMemo(
    () => branches.filter((branch) => branch.type === 'local'),
    [branches]
  )
  const remoteBranches = useMemo(
    () => branches.filter((branch) => branch.type === 'remote'),
    [branches]
  )
  const worktreeByBranch = useMemo(() => {
    const map = new Map<string, WorktreeInfo>()
    for (const wt of worktrees) {
      if (wt.branch && !wt.isCurrent) {
        map.set(wt.branch, wt)
      }
    }
    return map
  }, [worktrees])

  const accountMapById = useMemo(() => {
    const map = new Map<string, (typeof accounts)[number]>()
    for (const acc of accounts) map.set(acc.id, acc)
    return map
  }, [accounts])

  const resolveBoundAccount = useCallback(
    (targetPath: string) => {
      const normalized = targetPath.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
      const boundId = config?.repoAccountBindings?.[normalized]
      if (boundId && accountMapById.has(boundId)) return accountMapById.get(boundId)
      if (
        repo &&
        normalized === repo.path.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
      ) {
        return repo.accountId ? accountMapById.get(repo.accountId) : undefined
      }
      return undefined
    },
    [accountMapById, config?.repoAccountBindings, repo]
  )

  useEffect(() => {
    if (!splitChunkDraft) return
    const defaultId = repo?.accountId || accountId || accounts[0]?.id || ''
    const acc = accountMapById.get(defaultId)
    const prefix = acc?.branchPrefix?.trim() || 'split/'
    const normalizedPrefix = prefix.endsWith('/') || prefix.endsWith('-') ? prefix : `${prefix}/`
    const fileSlug =
      splitChunkDraft.file
        .split(/[\\/]/)
        .pop()
        ?.replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase() || 'patch'
    setSplitAccountId(defaultId)
    setSplitBranch(`${normalizedPrefix}${fileSlug}`)
    setSplitTargetPath('')
    setSplitRemoveSource(true)
    setSplitOpenAfter(true)
  }, [splitChunkDraft, repo?.accountId, accountId, accounts, accountMapById])

  const enabledAcpExtensions = useMemo(() => getEnabledAcpExtensions(config), [config])
  const selectedAiCommitExt = useMemo(
    () => pickPreferredAcpExtension(enabledAcpExtensions, aiCommitAlias),
    [enabledAcpExtensions, aiCommitAlias]
  )

  useEffect(() => {
    if (!selectedAiCommitExt) {
      if (aiCommitAlias) setAiCommitAlias('')
      return
    }
    if (aiCommitAlias.toLowerCase() !== selectedAiCommitExt.alias.toLowerCase()) {
      setAiCommitAlias(selectedAiCommitExt.alias)
    }
  }, [aiCommitAlias, selectedAiCommitExt])

  const previewAccount = accounts.find((account) => account.id === accountId)
  const previewOwner = repo?.owner ?? ''
  const previewRepo = repo?.repo ?? ''
  const previewUrl =
    previewAccount && previewOwner && previewRepo
      ? protocol === 'ssh'
        ? `git@${previewAccount.sshHost || 'github.com'}:${previewOwner}/${previewRepo}.git`
        : previewAccount.httpsUser
          ? `https://${previewAccount.httpsUser}@github.com/${previewOwner}/${previewRepo}.git`
          : `https://github.com/${previewOwner}/${previewRepo}.git`
      : ''

  if (!repo) {
    const scanning = Boolean(loading.scan || loading.bootstrap)
    return (
      <div className="flex h-full flex-col">
        {scanning ? (
          <div className="h-0.5 w-full overflow-hidden bg-[var(--border)]">
            <div className="h-full w-1/3 animate-pulse rounded-full bg-[var(--accent)]" />
          </div>
        ) : null}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--panel-soft)] text-[var(--accent)]">
            {scanning ? <Spinner className="h-5 w-5" /> : <GitBranch className="h-5 w-5" />}
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium text-[var(--text-strong)]">
              {scanning ? t('scanningRepos') : t('noRepoSelected')}
            </p>
            <p className="max-w-sm text-xs leading-5 text-[var(--muted)]">
              {scanning ? t('scanningReposDesc') : t('noRepoSelectedDesc')}
            </p>
          </div>
          <Button
            variant={scanning ? 'ghost' : 'primary'}
            size="sm"
            onClick={() => setActivePage('repos')}
          >
            {scanning ? t('viewScanProgress') : t('selectRepoBtn')}
          </Button>
        </div>
      </div>
    )
  }

  const files = status?.files ?? []
  const staged = files.filter((file) => file.staged && !file.conflicted)
  const unstaged = files.filter((file) => (file.unstaged || file.untracked) && !file.conflicted)
  const conflicted = files.filter((file) => file.conflicted)
  const isDetached = status ? !status.branch : repo.detached || !repo.branch
  const branchLabel = status
    ? status.branch || t('detachedHead')
    : repo.detached
      ? t('detachedHead')
      : repo.branch || t('detachedHead')

  const startCreateBranch = (baseOverride?: string) => {
    setNewBranchName('')
    setNewBranchBase(baseOverride ?? (status?.branch || repo.branch || ''))
    setNewBranchSwitch(true)
    setBranchDialog(true)
  }

  const submitBranch = async () => {
    if (!newBranchName.trim()) {
      useAppStore.getState().toast('error', t('branchNameRequired'))
      return
    }
    const ok = await createBranch(newBranchName.trim(), newBranchBase, newBranchSwitch)
    if (ok) {
      setBranchDialog(false)
      if (inspectedBranch) loadBranchNodes(inspectedBranch)
    }
  }

  const activeAccount =
    accounts.find((account) => account.id === (repo.accountId || accountId)) ??
    accounts.find((account) => account.isDefault)
  const activeQuickMode = repo.quickMode ?? activeAccount?.quickMode ?? 'safe'

  const startCreateWorktree = (accountOverride?: string) => {
    const nextAcctId = accountOverride ?? (repo.accountId || accountId || activeAccount?.id || '')
    const acc = accounts.find((item) => item.id === nextAcctId)
    setWtAccountId(nextAcctId)
    setWtBranch(acc?.branchPrefix ?? '')
    setWtBaseRef(status?.branch || repo.branch || '')
    setWtTargetPath('')
    setWtCreateBranch(true)
    setWtOpenAfter(true)
    setWorktreeDialogOpen(true)
  }

  const handleQuickCommitPush = async () => {
    if (files.length === 0) return
    if (unstaged.length > 0 && staged.length === 0) {
      await stageFiles()
    }
    const msg = commitMessage.trim() || `chore: sync ${branchLabel}`
    const ok = await commit(msg)
    if (!ok) return
    setCommitMessage('')
    await pushRepo()
    if (inspectedBranch) loadBranchNodes(inspectedBranch)
  }

  const cancelAiCommitMessage = () => {
    aiCommitAbortRef.current?.abort()
    aiCommitAbortRef.current = null
    setAiCommitLoading(false)
  }

  const generateAiCommitMessage = async () => {
    if (aiCommitLoading) return
    if (!selectedAiCommitExt) {
      useAppStore.getState().toast('error', t('aiCommitNoAgentToast'))
      return
    }
    if (files.length === 0) {
      useAppStore.getState().toast('info', t('aiCommitNoChangesHint'))
      return
    }
    const controller = new AbortController()
    aiCommitAbortRef.current = controller
    setAiCommitLoading(true)
    try {
      const ctx = await collectCommitContext(repo.path, status, history?.rows)
      if (controller.signal.aborted) return
      const prompt = buildCommitMessagePrompt(ctx, language)
      const task = await runOneShotAcpTask({
        alias: selectedAiCommitExt.alias,
        prompt,
        repoPath: repo.path,
        displayPrompt: t('aiCommitBtn'),
        configValues: selectedAiCommitExt.configValues,
        signal: controller.signal
      })
      if (controller.signal.aborted) return
      if (task.status !== 'completed') {
        if (task.status !== 'cancelled') {
          useAppStore
            .getState()
            .toast('error', t('aiCommitFailedToast'), task.error || task.status)
        }
        return
      }
      const cleaned = parseCommitMessageOutput(task.outputText || '')
      if (!cleaned) {
        useAppStore.getState().toast('error', t('aiCommitEmptyToast'))
        return
      }
      setCommitMessage(cleaned)
      useAppStore
        .getState()
        .toast('success', t('aiCommitGeneratedToast', { alias: selectedAiCommitExt.alias }))
    } catch (error) {
      if (!isAbortError(error)) {
        useAppStore
          .getState()
          .toast(
            'error',
            t('aiCommitFailedToast'),
            error instanceof Error ? error.message : String(error)
          )
      }
    } finally {
      if (aiCommitAbortRef.current === controller) {
        aiCommitAbortRef.current = null
      }
      setAiCommitLoading(false)
    }
  }

  const submitCommit = async () => {
    const ok = await commit(commitMessage)
    if (!ok) return
    setCommitMessage('')
    if (commitAndPush) await pushRepo()
    if (inspectedBranch) loadBranchNodes(inspectedBranch)
  }

  const handleCheckoutNode = async (hash: string) => {
    const ok = await checkoutTarget(hash)
    if (ok && inspectedBranch) loadBranchNodes(inspectedBranch)
  }

  const handleSwitchBranch = async (name: string) => {
    const occupiedWt = worktreeByBranch.get(name)
    if (occupiedWt) {
      await openWorktreeWorkspace(occupiedWt.path)
      return true
    }
    const ok = await switchBranch(name)
    if (ok && inspectedBranch) loadBranchNodes(inspectedBranch)
    return ok
  }

  const openConflictWindow = (filePath = '') => {
    setConflictInitialFile(filePath)
    setConflictDialog(true)
  }

  const startMergeDialog = (targetOverride?: string) => {
    const candidates = branches.filter((item) => !item.isCurrent)
    setMergeTarget(targetOverride ?? candidates[0]?.shortName ?? '')
    setMergeNoFf(false)
    setMergeDialog(true)
  }

  const handleMergeBranch = async (target: string, noFf = false) => {
    if (!target.trim()) {
      useAppStore.getState().toast('error', t('selectMergeBranchErr'))
      return
    }
    const outcome = await mergeBranch(target.trim(), noFf)
    if (outcome !== 'failed') {
      setMergeDialog(false)
      if (inspectedBranch) loadBranchNodes(inspectedBranch)
    }
    if (outcome === 'conflicted') {
      openConflictWindow()
    }
  }

  const handleCherryPick = async (hash: string) => {
    const outcome = await cherryPick(hash)
    if (outcome !== 'failed' && inspectedBranch) {
      loadBranchNodes(inspectedBranch)
    }
    if (outcome === 'conflicted') {
      openConflictWindow()
    }
  }

  const requestDiscard = (file: StatusFile) => {
    setConfirm({
      title: t('discardTitle'),
      description: t('discardDesc', { path: file.displayPath }),
      confirmLabel: t('discardConfirm'),
      danger: true,
      action: () => discardFiles([{ path: file.path, untracked: file.untracked }])
    })
  }

  const requestDeleteBranch = (branch: Branch) => {
    setConfirm({
      title: t('deleteBranchTitle'),
      description: t('deleteBranchDesc', { name: branch.shortName }),
      confirmLabel: t('delete'),
      danger: true,
      action: async () => {
        const ok = await deleteBranch(branch.shortName, false)
        if (ok && inspectedBranch?.refName === branch.refName) setInspectedBranch(null)
      }
    })
  }

  const openBranchContextMenu = (branch: Branch, event: React.MouseEvent) => {
    event.preventDefault()
    const items: ContextMenuItem[] = [
      {
        label:
          inspectedBranch?.refName === branch.refName
            ? t('collapseBranchNodes')
            : t('viewBranchNodes'),
        icon: <GitCommitHorizontal className="h-3.5 w-3.5" />,
        onSelect: () => inspectBranch(branch)
      }
    ]
    if (!branch.isCurrent) {
      items.push({
        label: t('switchToBranch', { name: branch.shortName }),
        icon: <GitBranch className="h-3.5 w-3.5" />,
        onSelect: () => handleSwitchBranch(branch.shortName)
      })
      items.push({
        label: t('mergeIntoCurrentCtx', { name: branch.shortName }),
        icon: <GitMerge className="h-3.5 w-3.5" />,
        onSelect: () => void handleMergeBranch(branch.shortName, false)
      })
    }
    items.push({
      label: t('createFromBranch'),
      icon: <GitBranchPlus className="h-3.5 w-3.5" />,
      onSelect: () => startCreateBranch(branch.shortName)
    })
    if (branch.type === 'local' && !branch.isCurrent) {
      items.push({
        label: t('deleteBranchTitle'),
        icon: <Trash2 className="h-3.5 w-3.5" />,
        danger: true,
        onSelect: () => requestDeleteBranch(branch)
      })
    }
    setContextMenu({ x: event.clientX, y: event.clientY, items })
  }

  const openNodeContextMenu = (row: HistoryRow, event: React.MouseEvent) => {
    event.preventDefault()
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        {
          label: t('checkoutNode', { hash: row.hash }),
          icon: <RotateCcw className="h-3.5 w-3.5" />,
          onSelect: () => handleCheckoutNode(row.hash)
        },
        {
          label: t('cherryPickCommitCtx', { hash: row.hash }),
          icon: <CopyPlus className="h-3.5 w-3.5" />,
          onSelect: () => void handleCherryPick(row.hash)
        },
        {
          label: t('createFromNode'),
          icon: <GitBranchPlus className="h-3.5 w-3.5" />,
          onSelect: () => startCreateBranch(row.hash)
        },
        {
          label: t('copyCommitHash'),
          icon: <Copy className="h-3.5 w-3.5" />,
          onSelect: () => copyText(row.hash)
        }
      ]
    })
  }

  const toggleUnstaged = (path: string) => {
    setSelectedUnstaged((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const toggleStaged = (path: string) => {
    setSelectedStaged((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const stageSelected = async () => {
    if (selectedUnstaged.size === 0) return
    await stageFiles([...selectedUnstaged])
    setSelectedUnstaged(new Set())
  }

  const unstageSelected = async () => {
    if (selectedStaged.size === 0) return
    await unstageFiles([...selectedStaged])
    setSelectedStaged(new Set())
  }

  const renderFileGroup = (
    title: string,
    list: StatusFile[],
    mode: 'unstaged' | 'staged',
    selected: Set<string>,
    onToggle: (path: string) => void,
    onToggleAll: () => void,
    action?: { label: string; disabled: boolean; onClick: () => void },
    selectable = true
  ) => (
    <div>
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-y border-[var(--border)] bg-[var(--panel-soft)] px-4 py-1.5">
        <label className="flex min-w-0 cursor-pointer items-center gap-2">
          {selectable ? (
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-[var(--accent)]"
              checked={list.length > 0 && selected.size === list.length}
              onChange={onToggleAll}
              disabled={list.length === 0 || loading.mutation}
              aria-label={t('selectAllAria', { title })}
            />
          ) : null}
          <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
            {title}
          </span>
          <span className="text-[10px] tabular-nums text-[var(--faint)]">{list.length}</span>
        </label>
        {action ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 px-2 text-[10px]"
            disabled={action.disabled || loading.mutation}
            onClick={action.onClick}
          >
            {action.label}
            {selected.size > 0 ? ` (${selected.size})` : ''}
          </Button>
        ) : null}
      </div>
      {list.length === 0 ? (
        <div className="px-4 py-3 text-[11px] text-[var(--faint)]">
          {t('noGroupChanges', { title })}
        </div>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {list.map((file) => (
            <FileRow
              key={`${mode}:${file.xy}:${file.path}`}
              file={file}
              active={selectedWorkFile?.path === file.path && selectedWorkFile?.mode === mode}
              selected={selected.has(file.path)}
              onSelect={() => {
                if (file.conflicted) {
                  openConflictWindow(file.path)
                  return
                }
                setSelectedWorkFile({ path: file.path, mode })
                setInspectorFocus('working')
                if (inspectorOpen) setInspectorTab('changes')
              }}
              onSelectedChange={() => onToggle(file.path)}
              selectable={selectable}
              onOpenDiff={() => setDiffTarget({ file, mode })}
              onOpenConflictCompare={() => openConflictWindow(file.path)}
              onDiscard={() => requestDiscard(file)}
              onResolve={(side) => void resolveConflict(file.path, side)}
              disabled={loading.mutation}
            />
          ))}
        </div>
      )}
    </div>
  )

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <RepoBar />
      <div className="glass-surface flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--border)] bg-[var(--bg-elevated)] px-5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div
            title={
              repo.userName || repo.userEmail
                ? t('localIdentityTitle', {
                    name: repo.userName || t('notSet'),
                    email: repo.userEmail || t('notSet')
                  })
                : t('localIdentityDefaultTitle')
            }
            className={cn(
              'inline-flex h-8 items-center gap-1 rounded-md border bg-[var(--panel-soft)] px-2 text-xs transition-colors',
              repo.identityMismatch
                ? 'border-[var(--warning-border)] text-[var(--warning)]'
                : 'border-[var(--border)] hover:border-[var(--border-strong)]'
            )}
          >
            <UserRound
              className={cn(
                'h-3.5 w-3.5 shrink-0',
                repo.identityMismatch ? 'text-[var(--warning)]' : 'text-[var(--faint)]'
              )}
            />
            <select
              aria-label={t('localIdentityAria')}
              disabled={loading.mutation || accounts.length === 0}
              value={repo.accountId || ''}
              onChange={(event) => {
                const nextId = event.target.value
                if (!nextId) return
                setAccountId(nextId)
                void switchAccount(nextId, protocol)
              }}
              className="focus-ring max-w-[168px] cursor-pointer appearance-none truncate bg-transparent pr-1 font-medium text-[var(--text-strong)] outline-none disabled:cursor-not-allowed disabled:opacity-60"
            >
              {!repo.accountId ? (
                <option value="" className="bg-[var(--panel-solid)] text-[var(--text)]">
                  {accounts.length === 0 ? t('noAccountConfigured') : t('selectLocalIdentity')}
                </option>
              ) : null}
              {accounts.map((account) => (
                <option
                  key={account.id}
                  value={account.id}
                  className="bg-[var(--panel-solid)] text-[var(--text)]"
                >
                  {account.name}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none -ml-1 h-3 w-3 shrink-0 text-[var(--faint)]" />
            {accounts.length > 0 ? (
              <button
                type="button"
                disabled={loading.mutation || !(repo.accountId || accountId)}
                onClick={() => {
                  const targetId = repo.accountId || accountId
                  if (!targetId) return
                  const nextProto = protocol === 'ssh' ? 'https' : 'ssh'
                  setProtocol(nextProto)
                  void switchAccount(targetId, nextProto)
                }}
                title={t('switchProtocolTooltip')}
                className="focus-ring ml-0.5 rounded border border-[var(--border)] bg-[var(--panel)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-strong)] disabled:opacity-50"
              >
                {protocol.toUpperCase()}
              </button>
            ) : null}
          </div>
          <Badge variant={isDetached ? 'warning' : 'outline'}>
            <GitBranch className="h-3 w-3" />
            {branchLabel}
          </Badge>
          {repo.isWorktree ? (
            <Badge variant="accent">
              <GitFork className="h-3 w-3" />
              {t('worktreeBadgeLabel')}
            </Badge>
          ) : null}
          {activeAccount ? (
            <Badge variant={activeQuickMode === 'fast' ? 'accent' : 'muted'}>
              {activeQuickMode === 'fast' ? (
                <>
                  <Zap className="h-3 w-3" />
                  {t('quickModeFast')}
                </>
              ) : (
                t('quickModeSafe')
              )}
            </Badge>
          ) : null}
          {status?.upstream ? <Badge variant="muted">↑ {status.upstream}</Badge> : null}
          {status && status.ahead > 0 ? (
            <Badge variant="success">
              <ArrowUp className="h-3 w-3" /> {status.ahead}
            </Badge>
          ) : null}
          {status && status.behind > 0 ? (
            <Badge variant="warning">
              <ArrowDown className="h-3 w-3" /> {status.behind}
            </Badge>
          ) : null}
          <span
            className="code-font hidden text-xs text-[var(--faint)] min-[1280px]:inline"
            title={repo.path}
          >
            {shortPath(repo.path, 48)}
          </span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {repo.identityMismatch && repo.accountId ? (
            <Button
              variant="secondary"
              size="sm"
              className="border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]"
              loading={loading.mutation}
              onClick={() => switchAccount(repo.accountId, protocol)}
            >
              <UserRound className="h-3.5 w-3.5" />
              {t('quickSyncIdentityBtn', { account: repo.accountName || t('tabAccount') })}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={loading.mutation}
            onClick={() => startCreateWorktree()}
          >
            <GitFork className="h-3.5 w-3.5" /> {t('quickNewWtBtn')}
          </Button>
          <Tooltip content={t('reviewPanelOpenTooltip')}>
            <Button variant="secondary" size="sm" onClick={() => openReviewPanel()}>
              <Scale className="h-3.5 w-3.5" /> {t('reviewJudgeBtn')}
            </Button>
          </Tooltip>
          <Tooltip content={t('racePanelOpenTooltip')}>
            <Button variant="secondary" size="sm" onClick={() => openRacePanel()}>
              <Flag className="h-3.5 w-3.5" /> {t('raceJudgeBtn')}
            </Button>
          </Tooltip>
          {activeQuickMode === 'fast' && files.length > 0 && conflicted.length === 0 ? (
            <Button
              variant="primary"
              size="sm"
              loading={loading.mutation}
              onClick={() => void handleQuickCommitPush()}
            >
              <Zap className="h-3.5 w-3.5" /> {t('quickCommitPushBtn')}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={loading.mutation || branches.filter((item) => !item.isCurrent).length === 0}
            onClick={() => startMergeDialog()}
          >
            <GitMerge className="h-3.5 w-3.5" /> {t('mergeBtn')}
          </Button>
          <Button variant="secondary" size="sm" loading={loading.mutation} onClick={fetchRepo}>
            <Download className="h-3.5 w-3.5" /> {t('fetchBtn')}
          </Button>
          <Button variant="secondary" size="sm" loading={loading.mutation} onClick={pullRepo}>
            <ArrowDown className="h-3.5 w-3.5" /> {t('pullBtn')}
          </Button>
          <Button variant="primary" size="sm" loading={loading.mutation} onClick={pushRepo}>
            <Upload className="h-3.5 w-3.5" /> {t('pushBtn')}
          </Button>
          <Tooltip content={t('refresh')}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('refresh')}
              loading={loading.repo || loading.history}
              onClick={async () => {
                await refreshRepo({ history: true })
                if (inspectedBranch) loadBranchNodes(inspectedBranch)
              }}
            >
              {!(loading.repo || loading.history) ? <RefreshCw className="h-3.5 w-3.5" /> : null}
            </Button>
          </Tooltip>
          <Tooltip content={t('editorTooltip')}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('editorTooltip')}
              onClick={() => window.api.openEditor(repo.path, config?.settings.editor)}
            >
              <Code2 className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('terminalPageTitle')}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('terminalPageTitle')}
              onClick={() => setActivePage('terminal')}
            >
              <Terminal className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('openFolderTooltip')}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('openFolderTooltip')}
              onClick={() => window.api.openPath(repo.path)}
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
          <span className="mx-0.5 h-4 w-px bg-[var(--border)]" />
          <Tooltip
            content={
              inspectorOpen ? t('toggleInspectorOpenTooltip') : t('toggleInspectorCloseTooltip')
            }
          >
            <Button
              variant={inspectorOpen ? 'secondary' : 'ghost'}
              size="icon"
              aria-label={t('toggleInspectorAria')}
              aria-pressed={inspectorOpen}
              onClick={toggleInspector}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-y-auto xl:overflow-hidden">
          <div className="flex w-full flex-1 flex-col p-4 xl:min-h-0">
            {status?.hasConflicts ||
            status?.operation === 'merge' ||
            status?.operation === 'cherry-pick' ? (
              <div className="mb-4 flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs text-[var(--danger)]">
                <div className="flex min-w-0 items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <div className="min-w-0">
                    <span className="font-medium">
                      {status?.hasConflicts
                        ? t('conflictsCountBanner', { count: conflicted.length })
                        : status?.operation === 'cherry-pick'
                          ? t('cherryPickConflictsResolvedBanner')
                          : t('mergeConflictsResolvedBanner')}
                    </span>
                    {status?.operationMessage ? (
                      <span className="ml-2 text-[11px] opacity-85">
                        ({status.operationMessage})
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {canUndoConflict ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={loading.mutation}
                      onClick={() => void undoConflictResolution()}
                    >
                      <Undo2 className="h-3.5 w-3.5" />
                      {t('undoLastResolution')}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => openConflictWindow(conflicted[0]?.path ?? '')}
                  >
                    <Columns2 className="h-3.5 w-3.5" />
                    {status?.hasConflicts ? t('openConflictCompareBtn') : t('openCompareModalBtn')}
                  </Button>
                  {status?.operation === 'merge' || status?.operation === 'cherry-pick' ? (
                    <>
                      {!status?.hasConflicts ? (
                        <Button
                          size="sm"
                          variant="primary"
                          loading={loading.mutation}
                          onClick={() =>
                            void continueOperation(status.operation as 'merge' | 'cherry-pick')
                          }
                        >
                          <GitMerge className="h-3.5 w-3.5" />
                          {t('completeAndCommitBtn')}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={loading.mutation}
                        onClick={() => {
                          const op = status.operation as 'merge' | 'cherry-pick'
                          setConfirm({
                            title:
                              op === 'cherry-pick'
                                ? t('abortCherryPickTitle')
                                : t('abortMergeTitle'),
                            description: t('abortOpConfirmDesc'),
                            confirmLabel: t('confirmAbortBtn'),
                            danger: true,
                            action: async () => {
                              await abortOperation(op)
                            }
                          })
                        }}
                      >
                        {t('abortOpBtn')}
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}

            {repo.identityMismatch ? (
              <div className="mb-4 flex shrink-0 flex-wrap items-center gap-2.5 rounded-md border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5 text-xs text-[var(--warning)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{t('identityMismatchTitle')}</div>
                  <div className="mt-0.5 text-[11px] opacity-90">
                    {t('identityMismatchDetail', {
                      name: repo.userName || t('notSet'),
                      email: repo.userEmail || t('notSet'),
                      account: repo.accountName || t('unmatched')
                    })}
                  </div>
                </div>
                {repo.accountId ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={loading.mutation}
                    onClick={() => switchAccount(repo.accountId, protocol)}
                  >
                    {t('useAccountIdentity')}
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className="relative grid grid-cols-1 gap-3 xl:min-h-0 xl:flex-1 xl:grid-cols-[286px_minmax(0,1fr)]">
              <Card className="flex min-h-[260px] flex-col xl:min-h-0">
                <div className="flex h-10 shrink-0 items-center justify-between gap-1 border-b border-[var(--border)] px-2">
                  <div className="inline-flex min-w-0 flex-1 items-center overflow-hidden rounded-md bg-[var(--panel-soft)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setLeftTab('branches')}
                      className={cn(
                        'focus-ring inline-flex h-[26px] min-w-0 flex-1 items-center justify-center gap-0.5 whitespace-nowrap rounded px-1 font-medium transition-colors',
                        leftTab === 'branches'
                          ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                          : 'text-[var(--muted)] hover:text-[var(--text)]'
                      )}
                    >
                      <span className="truncate">{t('tabBranches')}</span>
                      <span className="shrink-0 text-[10px] tabular-nums text-[var(--faint)]">
                        {localBranches.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setLeftTab('worktrees')}
                      className={cn(
                        'focus-ring inline-flex h-[26px] min-w-0 flex-1 items-center justify-center gap-0.5 whitespace-nowrap rounded px-1 font-medium transition-colors',
                        leftTab === 'worktrees'
                          ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                          : 'text-[var(--muted)] hover:text-[var(--text)]'
                      )}
                    >
                      <span className="truncate">{t('tabWorktrees')}</span>
                      {worktrees.length > 1 ? (
                        <span className="shrink-0 text-[10px] tabular-nums text-[var(--accent)]">
                          {worktrees.length}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      onClick={() => setLeftTab('stashes')}
                      className={cn(
                        'focus-ring inline-flex h-[26px] min-w-0 flex-1 items-center justify-center gap-0.5 whitespace-nowrap rounded px-1 font-medium transition-colors',
                        leftTab === 'stashes'
                          ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                          : 'text-[var(--muted)] hover:text-[var(--text)]'
                      )}
                    >
                      <span className="truncate">{t('tabStashes')}</span>
                      {stashes.length > 0 ? (
                        <span className="shrink-0 text-[10px] tabular-nums text-[var(--faint)]">
                          {stashes.length}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      onClick={() => setLeftTab('account')}
                      className={cn(
                        'focus-ring inline-flex h-[26px] min-w-0 flex-1 items-center justify-center gap-0.5 whitespace-nowrap rounded px-1 font-medium transition-colors',
                        leftTab === 'account'
                          ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                          : 'text-[var(--muted)] hover:text-[var(--text)]'
                      )}
                    >
                      <span className="truncate">{t('tabAccount')}</span>
                      {repo.identityMismatch ? (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" />
                      ) : null}
                    </button>
                  </div>
                  <Tooltip content={leftTab === 'worktrees' ? t('newWorktreeBtn') : t('newBranch')}>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={leftTab === 'worktrees' ? t('newWorktreeBtn') : t('newBranch')}
                      tabIndex={leftTab === 'branches' || leftTab === 'worktrees' ? 0 : -1}
                      aria-hidden={leftTab !== 'branches' && leftTab !== 'worktrees'}
                      className={cn(
                        'h-7 w-7 shrink-0',
                        leftTab !== 'branches' &&
                          leftTab !== 'worktrees' &&
                          'pointer-events-none invisible'
                      )}
                      onClick={() => {
                        if (leftTab === 'worktrees') startCreateWorktree()
                        else startCreateBranch()
                      }}
                    >
                      {leftTab === 'worktrees' ? (
                        <Plus className="h-3.5 w-3.5" />
                      ) : (
                        <GitBranchPlus className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  </Tooltip>
                </div>

                {leftTab === 'branches' ? (
                  <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
                    <BranchGroup
                      title={t('localGroup')}
                      branches={localBranches}
                      collapsed={Boolean(collapsedBranchGroups.local)}
                      onToggleCollapse={() => toggleBranchGroupCollapsed('local')}
                      inspectedRef={inspectedBranch?.refName}
                      worktreeByBranch={worktreeByBranch}
                      onInspect={inspectBranch}
                      onSwitch={handleSwitchBranch}
                      onContextMenu={openBranchContextMenu}
                      onDelete={requestDeleteBranch}
                    />
                    <BranchGroup
                      title={t('remoteGroup')}
                      branches={remoteBranches}
                      collapsed={Boolean(collapsedBranchGroups.remote)}
                      onToggleCollapse={() => toggleBranchGroupCollapsed('remote')}
                      inspectedRef={inspectedBranch?.refName}
                      onInspect={inspectBranch}
                      onSwitch={handleSwitchBranch}
                      onContextMenu={openBranchContextMenu}
                    />
                    {branches.length === 0 ? (
                      <div className="flex items-center justify-center py-10">
                        <Spinner />
                      </div>
                    ) : null}
                  </div>
                ) : leftTab === 'worktrees' ? (
                  <div className="flex min-h-0 flex-1 flex-col p-3">
                    <div className="mb-2.5 flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="primary"
                        className="flex-1"
                        disabled={loading.mutation}
                        onClick={() => startCreateWorktree()}
                      >
                        <GitFork className="h-3.5 w-3.5" />
                        {t('newWorktreeBtn')}
                      </Button>
                      {worktrees.some((wt) => wt.prunable) ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={loading.mutation}
                          onClick={() => void pruneWorktrees()}
                        >
                          {t('worktreePruneBtn')}
                        </Button>
                      ) : null}
                    </div>

                    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
                      {worktrees.map((wt) => {
                        const boundAcc = resolveBoundAccount(wt.path)
                        const wtBranchLabel = wt.branch || wt.head || t('detachedHead')
                        return (
                          <div
                            key={wt.path}
                            className={cn(
                              'rounded-md border p-2.5 transition-colors',
                              wt.isCurrent
                                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]/50'
                                : 'border-[var(--border)] bg-[var(--panel-soft)]'
                            )}
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                              <span
                                className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--text-strong)]"
                                title={wtBranchLabel}
                              >
                                {wtBranchLabel}
                              </span>
                              {wt.isMain ? (
                                <Badge variant="outline">{t('worktreeMainBadge')}</Badge>
                              ) : null}
                              {wt.isCurrent ? (
                                <Badge variant="accent">{t('worktreeCurrentBadge')}</Badge>
                              ) : null}
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              <Badge variant={boundAcc ? 'success' : 'muted'}>
                                <UserRound className="h-2.5 w-2.5" />
                                {boundAcc ? boundAcc.name : t('worktreeUnbound')}
                              </Badge>
                              {boundAcc?.quickMode === 'fast' ? (
                                <Badge variant="accent">{t('quickModeFast')}</Badge>
                              ) : null}
                            </div>

                            <div
                              className="code-font mt-1.5 truncate text-[11px] text-[var(--faint)]"
                              title={wt.path}
                            >
                              {shortPath(wt.path, 38)}
                            </div>

                            <div className="mt-2 flex flex-wrap items-center gap-1">
                              {!wt.isCurrent ? (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  className="h-6 px-2 text-[11px]"
                                  onClick={() => void openWorktreeWorkspace(wt.path)}
                                >
                                  <FolderOpen className="h-3 w-3" />
                                  {t('worktreeOpenBtn')}
                                </Button>
                              ) : null}
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 px-2 text-[11px]"
                                onClick={() => void openWorktreeTerminal(wt.path)}
                              >
                                <Terminal className="h-3 w-3" />
                                {t('worktreeTerminalBtn')}
                              </Button>
                              {!wt.isMain ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="ml-auto h-6 px-2 text-[11px] text-[var(--faint)] hover:text-[var(--danger)]"
                                  disabled={loading.mutation}
                                  onClick={() => {
                                    setRemoveWtForce(false)
                                    setRemoveWtDeleteBranch(false)
                                    setRemoveWtTarget(wt)
                                  }}
                                >
                                  <Trash2 className="h-3 w-3" />
                                  {t('worktreeRemoveBtn')}
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        )
                      })}
                      {worktrees.length <= 1 ? (
                        <div className="rounded-md border border-dashed border-[var(--border)] px-3 py-3 text-center text-[11px] leading-4 text-[var(--faint)]">
                          {t('worktreeEmpty')}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : leftTab === 'stashes' ? (
                  <div className="flex min-h-0 flex-1 flex-col p-3">
                    <div className="shrink-0 space-y-2.5">
                      <Input
                        value={stashMessage}
                        onChange={(event) => setStashMessage(event.target.value)}
                        placeholder={t('stashPlaceholder')}
                      />
                      <div className="flex items-center justify-between">
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                          <Switch checked={stashUntracked} onCheckedChange={setStashUntracked} />
                          {t('includeUntracked')}
                        </label>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={loading.mutation}
                          onClick={async () => {
                            await stashPush(stashMessage || t('stashDefaultMsg'), stashUntracked)
                            setStashMessage('')
                            setStashUntracked(false)
                          }}
                        >
                          <Archive className="h-3.5 w-3.5" /> {t('save')}
                        </Button>
                      </div>
                    </div>

                    <div className="mt-3 min-h-0 flex-1 space-y-1.5 overflow-y-auto">
                      {stashes.length === 0 ? (
                        <div className="flex h-full min-h-[84px] items-center justify-center rounded-md border border-dashed border-[var(--border)] px-3 py-4 text-center text-xs text-[var(--faint)]">
                          {t('noStashes')}
                        </div>
                      ) : (
                        stashes.map((stash) => (
                          <div
                            key={stash.ref}
                            className="group flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2"
                          >
                            <div className="min-w-0">
                              <div
                                className="truncate text-xs font-medium text-[var(--text)]"
                                title={stash.message}
                              >
                                {stash.message}
                              </div>
                              <div className="text-[11px] text-[var(--faint)]">{stash.date}</div>
                            </div>
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                              <Tooltip content={t('stashViewContent')}>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6"
                                  onClick={() => setStashDiff(stash.index)}
                                >
                                  <FileDiff className="h-3 w-3" />
                                </Button>
                              </Tooltip>
                              <Tooltip content={t('apply')}>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6"
                                  onClick={() => stashAction('apply', stash.index)}
                                >
                                  <Play className="h-3 w-3" />
                                </Button>
                              </Tooltip>
                              <Tooltip content={t('stashPop')}>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6"
                                  onClick={() => stashAction('pop', stash.index)}
                                >
                                  <ArchiveRestore className="h-3 w-3" />
                                </Button>
                              </Tooltip>
                              <Tooltip content={t('delete')}>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6 text-[var(--faint)] hover:text-[var(--danger)]"
                                  onClick={() =>
                                    setConfirm({
                                      title: t('deleteStashTitle'),
                                      description: t('deleteStashDesc', { message: stash.message }),
                                      confirmLabel: t('delete'),
                                      danger: true,
                                      action: () => stashAction('drop', stash.index)
                                    })
                                  }
                                >
                                  <Trash2 className="h-3 w-3" />
                                </Button>
                              </Tooltip>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
                    <Field label={t('accountLabel')}>
                      <Select
                        value={accountId}
                        onChange={(event) => setAccountId(event.target.value)}
                      >
                        <option value="">{t('selectAccountOption')}</option>
                        {accounts.map((account) => (
                          <option key={account.id} value={account.id}>
                            {account.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label={t('protocolLabel')}>
                      <Select
                        value={protocol}
                        onChange={(event) => setProtocol(event.target.value as 'https' | 'ssh')}
                      >
                        <option value="https">HTTPS</option>
                        <option value="ssh">SSH</option>
                      </Select>
                    </Field>
                    {previewUrl ? (
                      <div
                        className="code-font break-all rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-1.5 text-[11px] leading-4 text-[var(--muted)]"
                        title={previewUrl}
                      >
                        {previewUrl}
                      </div>
                    ) : null}
                    <Button
                      variant="secondary"
                      className="w-full"
                      loading={loading.mutation}
                      disabled={!accountId}
                      onClick={() => switchAccount(accountId, protocol)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t('applyToCurrentRepo')}
                    </Button>
                  </div>
                )}
              </Card>

              {inspectedBranch ? (
                <BranchNodesPanel
                  branch={inspectedBranch}
                  rows={branchNodes}
                  loading={branchNodesLoading}
                  onClose={() => setInspectedBranch(null)}
                  onSwitchBranch={() => handleSwitchBranch(inspectedBranch.shortName)}
                  onNodeContextMenu={openNodeContextMenu}
                />
              ) : null}

              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {!(changesOverride ?? files.length > 0) ? (
                  <Card className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2">
                    <div className="flex items-center gap-2.5">
                      {files.length === 0 ? (
                        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--success-soft)] text-[var(--success)]">
                          <Check className="h-3 w-3" />
                        </span>
                      ) : (
                        <span className="inline-flex h-2 w-2 rounded-full bg-[var(--warning)]" />
                      )}
                      <span className="text-xs font-semibold text-[var(--text-strong)]">
                        {files.length === 0
                          ? t('workingClean')
                          : t('workingChangesWithCount', { count: files.length })}
                      </span>
                      <span className="text-xs tabular-nums text-[var(--faint)]">
                        {t('statusCountsSummary', {
                          staged: staged.length,
                          unstaged: unstaged.length
                        })}
                        {conflicted.length > 0
                          ? t('statusConflictSuffix', { count: conflicted.length })
                          : ''}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      {files.length > 0 ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => stageFiles()}
                          disabled={loading.mutation}
                        >
                          <Check className="h-3.5 w-3.5" /> {t('stageAll')}
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setChangesOverride(true)}
                      >
                        <ChevronDown className="h-3.5 w-3.5" />
                        {files.length === 0 ? t('expandCommitArea') : t('expandChanges')}
                      </Button>
                    </div>
                  </Card>
                ) : (
                  <>
                    <Card
                      style={{ height: changesHeight }}
                      className="flex shrink-0 flex-col xl:min-h-[168px]"
                    >
                      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2">
                        <div className="flex items-center gap-2.5">
                          <span className="text-[13px] font-semibold text-[var(--text-strong)]">
                            {t('changesTitle')}
                          </span>
                          <span className="text-xs tabular-nums text-[var(--muted)]">
                            {t('statusCountsSummary', {
                              staged: staged.length,
                              unstaged: unstaged.length
                            })}
                            {conflicted.length > 0
                              ? t('statusConflictSuffix', { count: conflicted.length })
                              : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => stageFiles()}
                            disabled={files.length === 0 || loading.mutation}
                          >
                            <Check className="h-3.5 w-3.5" /> {t('stageAll')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => unstageFiles()}
                            disabled={staged.length === 0 || loading.mutation}
                          >
                            <Undo2 className="h-3.5 w-3.5" /> {t('unstageAll')}
                          </Button>
                          <Tooltip
                            content={changesHeight >= 380 ? t('restoreHeight') : t('expandHeight')}
                          >
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={
                                changesHeight >= 380 ? t('restoreHeight') : t('expandHeight')
                              }
                              className="h-7 w-7"
                              onClick={() => setChangesHeight(changesHeight >= 380 ? 248 : 420)}
                            >
                              {changesHeight >= 380 ? (
                                <Minimize2 className="h-3.5 w-3.5" />
                              ) : (
                                <Maximize2 className="h-3.5 w-3.5" />
                              )}
                            </Button>
                          </Tooltip>
                          <Tooltip content={t('collapseChanges')}>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={t('collapseChanges')}
                              className="h-7 w-7"
                              onClick={() => setChangesOverride(false)}
                            >
                              <ChevronUp className="h-3.5 w-3.5" />
                            </Button>
                          </Tooltip>
                        </div>
                      </div>

                      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--border)] md:grid-cols-[minmax(0,1fr)_276px] md:divide-x md:divide-y-0">
                        <div className="min-h-0 overflow-y-auto">
                          {files.length === 0 ? (
                            <EmptyState
                              icon={<Check className="h-5 w-5" />}
                              title={t('workingClean')}
                              className="h-full min-h-[110px]"
                            />
                          ) : (
                            <div>
                              {conflicted.length > 0
                                ? renderFileGroup(
                                    t('conflicted'),
                                    conflicted,
                                    'unstaged',
                                    new Set(),
                                    () => {},
                                    () => {},
                                    undefined,
                                    false
                                  )
                                : null}
                              {renderFileGroup(
                                t('unstaged'),
                                unstaged,
                                'unstaged',
                                selectedUnstaged,
                                toggleUnstaged,
                                () =>
                                  setSelectedUnstaged((previous) =>
                                    previous.size === unstaged.length
                                      ? new Set()
                                      : new Set(unstaged.map((file) => file.path))
                                  ),
                                {
                                  label: t('stageSelected'),
                                  disabled: selectedUnstaged.size === 0,
                                  onClick: stageSelected
                                }
                              )}
                              {renderFileGroup(
                                t('staged'),
                                staged,
                                'staged',
                                selectedStaged,
                                toggleStaged,
                                () =>
                                  setSelectedStaged((previous) =>
                                    previous.size === staged.length
                                      ? new Set()
                                      : new Set(staged.map((file) => file.path))
                                  ),
                                {
                                  label: t('unstageSelected'),
                                  disabled: selectedStaged.size === 0,
                                  onClick: unstageSelected
                                }
                              )}
                            </div>
                          )}
                        </div>

                        <div className="flex min-h-0 flex-col justify-between gap-2 p-3">
                          <div className="flex shrink-0 items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1">
                              <Tooltip
                                content={
                                  files.length === 0
                                    ? t('aiCommitNoChangesHint')
                                    : t('aiCommitTooltip')
                                }
                              >
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  className="h-6 gap-1 px-2 text-[11px]"
                                  loading={aiCommitLoading}
                                  disabled={files.length === 0 || loading.mutation}
                                  onClick={() => void generateAiCommitMessage()}
                                >
                                  {!aiCommitLoading ? (
                                    <Sparkles className="h-3 w-3 text-[var(--accent)]" />
                                  ) : null}
                                  {aiCommitLoading ? t('aiCommitGenerating') : t('aiCommitBtn')}
                                </Button>
                              </Tooltip>
                              {aiCommitLoading ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-6 px-1.5 text-[11px]"
                                  onClick={cancelAiCommitMessage}
                                >
                                  <X className="h-3 w-3" />
                                  {t('aiCommitCancelBtn')}
                                </Button>
                              ) : null}
                            </div>
                            {enabledAcpExtensions.length > 1 ? (
                              <select
                                aria-label={t('aiCommitAgentSelectAria')}
                                disabled={aiCommitLoading}
                                value={selectedAiCommitExt?.alias ?? ''}
                                onChange={(event) => setAiCommitAlias(event.target.value)}
                                className="code-font focus-ring h-6 max-w-[104px] cursor-pointer truncate rounded border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 text-[10px] text-[var(--muted)] outline-none hover:border-[var(--border-strong)] disabled:opacity-50"
                              >
                                {enabledAcpExtensions.map((ext) => (
                                  <option key={ext.id} value={ext.alias}>
                                    @{ext.alias}
                                  </option>
                                ))}
                              </select>
                            ) : null}
                          </div>
                          <Textarea
                            value={commitMessage}
                            onChange={(event) => setCommitMessage(event.target.value)}
                            placeholder={t('commitPlaceholder')}
                            className="min-h-[60px] flex-1 resize-none"
                            onKeyDown={(event) => {
                              if (
                                (event.ctrlKey || event.metaKey) &&
                                event.key === 'Enter' &&
                                !isImeComposing(event)
                              ) {
                                event.preventDefault()
                                submitCommit()
                              }
                            }}
                          />
                          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                            <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                              <Switch checked={commitAndPush} onCheckedChange={setCommitAndPush} />
                              {t('commitAndPush')}
                            </label>
                            <Button
                              variant="primary"
                              size="sm"
                              loading={loading.mutation}
                              disabled={!commitMessage.trim() || staged.length === 0}
                              onClick={submitCommit}
                            >
                              <GitCommitHorizontal className="h-3.5 w-3.5" />
                              {t('commitBtn')}
                              {staged.length > 0 ? ` (${staged.length})` : ''}
                            </Button>
                          </div>
                        </div>
                      </div>
                    </Card>

                    <div
                      role="separator"
                      aria-orientation="horizontal"
                      aria-label={t('resizeChangesAria')}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        changesDragRef.current = {
                          startY: event.clientY,
                          startHeight: changesHeight
                        }
                        setResizingChanges(true)
                      }}
                      className="group flex h-3 shrink-0 cursor-row-resize items-center justify-center"
                    >
                      <span
                        className={cn(
                          'h-1 w-12 rounded-full transition-colors',
                          resizingChanges
                            ? 'bg-[var(--accent)]'
                            : 'bg-[var(--border)] group-hover:bg-[var(--accent)]/60'
                        )}
                      />
                    </div>
                  </>
                )}

                <HistoryView onCherryPickCommit={(hash) => void handleCherryPick(hash)} />
              </div>
            </div>
          </div>

          <Dialog
            open={Boolean(lockIssue)}
            onOpenChange={(open) => {
              if (!open) dismissLock()
            }}
            title={t('lockTitle')}
            description={t('lockDesc')}
            width="max-w-xl"
            footer={
              <>
                <Button variant="ghost" onClick={dismissLock}>
                  {t('cancel')}
                </Button>
                <Button
                  variant="primary"
                  loading={loading.mutation}
                  disabled={Boolean(lockIssue?.held) || lockIssue?.writable === false}
                  onClick={clearLockAndRetry}
                >
                  {t('clearLockAndRetry')}
                </Button>
              </>
            }
          >
            {lockIssue ? (
              <div className="space-y-2.5 text-xs">
                <div className="code-font break-all rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2 text-[11px] text-[var(--muted)]">
                  {lockIssue.path || t('lockMissingPath')}
                </div>
                {lockIssue.exists ? (
                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-md border border-[var(--border)] px-3 py-2">
                      <div className="text-[var(--faint)]">{t('lockAgeLabel')}</div>
                      <div className="mt-0.5 font-medium text-[var(--text)]">
                        {t('secondsUnit', {
                          count: Math.max(0, Math.round(lockIssue.ageMs / 1000))
                        })}
                      </div>
                    </div>
                    <div className="rounded-md border border-[var(--border)] px-3 py-2">
                      <div className="text-[var(--faint)]">{t('activeGitLabel')}</div>
                      <div className="mt-0.5 font-medium text-[var(--text)]">
                        {t('procsCountUnit', { count: lockIssue.activeGit })}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-md border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2 text-[var(--warning)]">
                    {t('lockDirNotWritable')}
                  </div>
                )}
                {lockIssue.held ? (
                  <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2 text-[var(--danger)]">
                    {t('lockHeldMsg')}
                  </div>
                ) : lockIssue.exists ? (
                  <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2 text-[var(--muted)]">
                    {t('lockSafeClearMsg')}
                  </div>
                ) : null}
                {lockIssue.writable === false ? (
                  <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2 text-[var(--danger)]">
                    {t('lockReadonlyMsg')}
                    {lockIssue.writeError
                      ? t('win32ErrorSuffix', { code: lockIssue.writeError })
                      : ''}
                  </div>
                ) : null}
              </div>
            ) : null}
          </Dialog>

          <Dialog
            open={stashDiff !== null}
            onOpenChange={(open) => {
              if (!open) setStashDiff(null)
            }}
            title={
              stashDiff !== null ? t('stashDiffTitle', { index: stashDiff }) : t('stashDefaultMsg')
            }
            description={t('stashDiffDesc')}
            width="max-w-[min(1240px,96vw)]"
          >
            {stashDiff !== null ? (
              <Suspense
                fallback={
                  <div className="flex h-64 items-center justify-center">
                    <Spinner />
                  </div>
                }
              >
                <DiffView repoPath={repo.path} stash={stashDiff} />
              </Suspense>
            ) : null}
          </Dialog>

          <Dialog
            open={Boolean(diffTarget)}
            onOpenChange={(open) => {
              if (!open) setDiffTarget(null)
            }}
            title={
              diffTarget
                ? t('fileDiffTitle', { file: diffTarget.file.displayPath })
                : t('fileDiffDefaultTitle')
            }
            description={diffTarget ? t('fileDiffDesc') : undefined}
            width="max-w-[min(1240px,96vw)]"
          >
            {diffTarget ? (
              <Suspense
                fallback={
                  <div className="flex h-64 items-center justify-center">
                    <Spinner />
                  </div>
                }
              >
                <DiffView
                  repoPath={repo.path}
                  file={diffTarget.file.path}
                  initialMode={diffTarget.mode}
                  unstagedAvailable={diffTarget.file.unstaged || diffTarget.file.untracked}
                  stagedAvailable={diffTarget.file.staged}
                  onChanged={async () => {
                    await refreshRepo()
                  }}
                />
              </Suspense>
            ) : null}
          </Dialog>

          <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />

          <Dialog
            open={branchDialog}
            onOpenChange={setBranchDialog}
            title={t('newBranch')}
            width="max-w-md"
            footer={
              <>
                <Button variant="ghost" onClick={() => setBranchDialog(false)}>
                  {t('cancel')}
                </Button>
                <Button variant="primary" loading={loading.mutation} onClick={submitBranch}>
                  {t('create')}
                </Button>
              </>
            }
          >
            <Field label={t('branchNameLabel')}>
              <Input
                value={newBranchName}
                onChange={(event) => setNewBranchName(event.target.value)}
                placeholder={t('branchNamePlaceholder')}
                className="code-font"
                autoFocus
              />
            </Field>
            <Field label={t('branchBaseLabel')}>
              <Input
                value={newBranchBase}
                onChange={(event) => setNewBranchBase(event.target.value)}
                placeholder={t('currentHeadPlaceholder')}
                className="code-font"
              />
            </Field>
            <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
              <span className="text-xs font-medium text-[var(--text)]">
                {t('switchAfterCreate')}
              </span>
              <Switch checked={newBranchSwitch} onCheckedChange={setNewBranchSwitch} />
            </div>
          </Dialog>

          <Dialog
            open={mergeDialog}
            onOpenChange={setMergeDialog}
            title={t('mergeDialogTitle')}
            description={t('currentBranchSubtitle', { branch: branchLabel })}
            width="max-w-md"
            footer={
              <>
                <Button variant="ghost" onClick={() => setMergeDialog(false)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant="primary"
                  loading={loading.mutation}
                  disabled={!mergeTarget}
                  onClick={() => void handleMergeBranch(mergeTarget, mergeNoFf)}
                >
                  <GitMerge className="h-3.5 w-3.5" />
                  {t('startMergeBtn')}
                </Button>
              </>
            }
          >
            <Field label={t('mergeSourceBranchLabel')}>
              <Select value={mergeTarget} onChange={(event) => setMergeTarget(event.target.value)}>
                {branches
                  .filter((item) => !item.isCurrent)
                  .map((item) => (
                    <option key={item.refName} value={item.shortName}>
                      {item.shortName} (
                      {item.type === 'remote' ? t('remoteLabel') : t('localLabel')})
                    </option>
                  ))}
              </Select>
            </Field>
            <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
              <span className="text-xs font-medium text-[var(--text)]">{t('mergeNoFfLabel')}</span>
              <Switch checked={mergeNoFf} onCheckedChange={setMergeNoFf} />
            </div>
          </Dialog>

          {conflictDialog ? (
            <Suspense fallback={null}>
              <ConflictCompareDialog
                open={conflictDialog}
                onOpenChange={setConflictDialog}
                repoPath={repo.path}
                branchName={branchLabel}
                operation={status?.operation}
                operationMessage={status?.operationMessage}
                statusFiles={files}
                initialFile={conflictInitialFile}
                busy={Boolean(loading.mutation)}
                onSaveResolved={saveConflictResolution}
                onResolveSide={resolveConflict}
                onContinueOperation={continueOperation}
                onAbortOperation={abortOperation}
                canUndoResolve={(file) =>
                  conflictUndoStack.some((entry) => entry.path === repo.path && entry.file === file)
                }
                onUndoResolve={(file) => undoConflictResolution(file)}
              />
            </Suspense>
          ) : null}

          <Dialog
            open={worktreeDialogOpen}
            onOpenChange={setWorktreeDialogOpen}
            title={t('worktreeDialogTitle')}
            description={t('worktreeDialogDesc')}
            width="max-w-lg"
            footer={
              <>
                <Button variant="ghost" onClick={() => setWorktreeDialogOpen(false)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant="primary"
                  loading={loading.mutation}
                  disabled={!wtBranch.trim()}
                  onClick={async () => {
                    const created = await addWorktree({
                      branch: wtBranch.trim(),
                      baseRef: wtBaseRef.trim(),
                      targetPath: wtTargetPath.trim(),
                      createBranch: wtCreateBranch,
                      accountId: wtAccountId,
                      openAfter: wtOpenAfter
                    })
                    if (created) setWorktreeDialogOpen(false)
                  }}
                >
                  <GitFork className="h-3.5 w-3.5" />
                  {t('create')}
                </Button>
              </>
            }
          >
            <div className="space-y-3">
              {accounts.length > 0 ? (
                <Field label={t('worktreeAccountLabel')}>
                  <Select
                    value={wtAccountId}
                    onChange={(event) => {
                      const nextId = event.target.value
                      const prevAcc = accountMapById.get(wtAccountId)
                      const nextAcc = accountMapById.get(nextId)
                      setWtAccountId(nextId)
                      const prevPref = prevAcc?.branchPrefix ?? ''
                      const nextPref = nextAcc?.branchPrefix ?? ''
                      if (!wtBranch.trim() || wtBranch === prevPref) {
                        setWtBranch(nextPref)
                      }
                    }}
                  >
                    <option value="">{t('worktreeUnbound')}</option>
                    {accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({acc.authType.toUpperCase()} ·{' '}
                        {acc.quickMode === 'fast' ? t('quickModeFast') : t('quickModeSafe')})
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <Field label={t('worktreeBranchLabel')}>
                <Input
                  value={wtBranch}
                  onChange={(event) => setWtBranch(event.target.value)}
                  placeholder={t('branchNamePlaceholder')}
                  className="code-font"
                  autoFocus
                />
              </Field>
              {wtCreateBranch ? (
                <Field label={t('worktreeBaseLabel')}>
                  <Input
                    value={wtBaseRef}
                    onChange={(event) => setWtBaseRef(event.target.value)}
                    placeholder={t('currentHeadPlaceholder')}
                    className="code-font"
                  />
                </Field>
              ) : null}
              <Field label={t('worktreePathLabel')}>
                <Input
                  value={wtTargetPath}
                  onChange={(event) => setWtTargetPath(event.target.value)}
                  placeholder={t('worktreePathAutoPlaceholder')}
                  className="code-font"
                />
              </Field>
              <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <span className="text-xs font-medium text-[var(--text)]">
                  {t('worktreeCreateNewBranch')}
                </span>
                <Switch checked={wtCreateBranch} onCheckedChange={setWtCreateBranch} />
              </div>
              <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <span className="text-xs font-medium text-[var(--text)]">
                  {t('worktreeOpenAfterCreate')}
                </span>
                <Switch checked={wtOpenAfter} onCheckedChange={setWtOpenAfter} />
              </div>
            </div>
          </Dialog>

          <Dialog
            open={Boolean(removeWtTarget)}
            onOpenChange={(open) => !open && setRemoveWtTarget(null)}
            title={t('worktreeRemoveConfirmTitle')}
            description={
              removeWtTarget
                ? t('worktreeRemoveConfirmDesc', { path: removeWtTarget.path })
                : undefined
            }
            width="max-w-md"
            footer={
              <>
                <Button variant="ghost" onClick={() => setRemoveWtTarget(null)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant="danger"
                  loading={loading.mutation}
                  onClick={async () => {
                    if (!removeWtTarget) return
                    const ok = await removeWorktree(removeWtTarget.path, {
                      force: removeWtForce,
                      deleteBranch: removeWtDeleteBranch,
                      branchName: removeWtTarget.branch
                    })
                    if (ok) setRemoveWtTarget(null)
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t('worktreeRemoveBtn')}
                </Button>
              </>
            }
          >
            <div className="space-y-2.5">
              {removeWtTarget?.branch ? (
                <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                  <span className="text-xs font-medium text-[var(--text)]">
                    {t('worktreeDeleteBranchAfter', { branch: removeWtTarget.branch })}
                  </span>
                  <Switch
                    checked={removeWtDeleteBranch}
                    onCheckedChange={setRemoveWtDeleteBranch}
                  />
                </div>
              ) : null}
              <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <span className="text-xs font-medium text-[var(--text)]">
                  {t('worktreeForceRemove')}
                </span>
                <Switch checked={removeWtForce} onCheckedChange={setRemoveWtForce} />
              </div>
            </div>
          </Dialog>

          <Dialog
            open={Boolean(splitChunkDraft)}
            onOpenChange={(open) => !open && setSplitChunkDraft(null)}
            title={t('splitHunkDialogTitle')}
            description={
              splitChunkDraft
                ? t('splitHunkDialogDesc', {
                    hunk: `${splitChunkDraft.file} ${splitChunkDraft.hunkHeader}`
                  })
                : undefined
            }
            width="max-w-lg"
            footer={
              <>
                <Button variant="ghost" onClick={() => setSplitChunkDraft(null)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant="primary"
                  loading={loading.mutation}
                  disabled={!splitBranch.trim() || !splitChunkDraft}
                  onClick={async () => {
                    if (!splitChunkDraft) return
                    await splitPatchToWorktree({
                      patch: splitChunkDraft.patch,
                      sourceStaged: splitChunkDraft.sourceStaged,
                      removeFromSource: splitRemoveSource,
                      branch: splitBranch.trim(),
                      baseRef: status?.branch || repo.branch || '',
                      targetPath: splitTargetPath.trim(),
                      createBranch: true,
                      accountId: splitAccountId,
                      openAfter: splitOpenAfter
                    })
                  }}
                >
                  <GitFork className="h-3.5 w-3.5" />
                  {t('splitHunkBtn')}
                </Button>
              </>
            }
          >
            <div className="space-y-3">
              {accounts.length > 0 ? (
                <Field label={t('worktreeAccountLabel')}>
                  <Select
                    value={splitAccountId}
                    onChange={(event) => {
                      const nextId = event.target.value
                      const nextAcc = accountMapById.get(nextId)
                      setSplitAccountId(nextId)
                      const nextPref = nextAcc?.branchPrefix?.trim()
                      if (nextPref && splitChunkDraft) {
                        const normalizedPref =
                          nextPref.endsWith('/') || nextPref.endsWith('-')
                            ? nextPref
                            : `${nextPref}/`
                        const tail = splitBranch.includes('/')
                          ? splitBranch.split('/').slice(1).join('/')
                          : splitBranch
                        setSplitBranch(`${normalizedPref}${tail || 'patch'}`)
                      }
                    }}
                  >
                    <option value="">{t('worktreeUnbound')}</option>
                    {accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({acc.authType.toUpperCase()} ·{' '}
                        {acc.quickMode === 'fast' ? t('quickModeFast') : t('quickModeSafe')})
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <Field label={t('worktreeBranchLabel')}>
                <Input
                  value={splitBranch}
                  onChange={(event) => setSplitBranch(event.target.value)}
                  placeholder="split/my-fix"
                  className="code-font"
                  autoFocus
                />
              </Field>
              <Field label={t('worktreePathLabel')}>
                <Input
                  value={splitTargetPath}
                  onChange={(event) => setSplitTargetPath(event.target.value)}
                  placeholder={t('worktreePathAutoPlaceholder')}
                  className="code-font"
                />
              </Field>
              <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <span className="text-xs font-medium text-[var(--text)]">
                  {t('splitHunkRemoveSource')}
                </span>
                <Switch checked={splitRemoveSource} onCheckedChange={setSplitRemoveSource} />
              </div>
              <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <span className="text-xs font-medium text-[var(--text)]">
                  {t('worktreeOpenAfterCreate')}
                </span>
                <Switch checked={splitOpenAfter} onCheckedChange={setSplitOpenAfter} />
              </div>
            </div>
          </Dialog>

          <Dialog
            open={Boolean(confirm)}
            onOpenChange={(open) => !open && setConfirm(null)}
            title={confirm?.title ?? ''}
            description={confirm?.description}
            width="max-w-md"
            footer={
              <>
                <Button variant="ghost" onClick={() => setConfirm(null)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant={confirm?.danger ? 'danger' : 'primary'}
                  onClick={async () => {
                    const action = confirm?.action
                    setConfirm(null)
                    if (action) await action()
                  }}
                >
                  {confirm?.confirmLabel ?? t('confirm')}
                </Button>
              </>
            }
          >
            {null}
          </Dialog>
        </div>

        {inspectorOpen ? (
          <SideInspectorPanel
            onCreateBranchFromCommit={(hash) => startCreateBranch(hash)}
            onCherryPickCommit={(hash) => void handleCherryPick(hash)}
            onOpenFileModal={(file, mode) => setDiffTarget({ file, mode })}
            onOpenConflictCompare={(file) => openConflictWindow(file)}
          />
        ) : null}
      </div>
    </div>
  )
}
