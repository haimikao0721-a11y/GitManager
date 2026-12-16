import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Columns2,
  Eye,
  EyeOff,
  FileWarning,
  GitMerge,
  RotateCcw,
  Save,
  Sparkles,
  Undo2,
  X
} from 'lucide-react'
import type { RepoConflictInspectResult, RepoOperation, StatusFile } from '@/types/api'
import { useAppStore } from '@/store/app'
import { useI18n, type MessageKey } from '@/lib/i18n'
import {
  buildConflictResolvePrompt,
  getEnabledAcpExtensions,
  isAbortError,
  parseConflictResolveOutput,
  pickPreferredAcpExtension,
  runOneShotAcpTask
} from '@/lib/agentGitHelpers'
import { Badge, Button, Spinner } from '@/components/ui'
import { cn } from '@/lib/utils'

type ConflictChoice = 'unresolved' | 'ours' | 'theirs' | 'both' | 'theirs-first'

interface ContextSegment {
  kind: 'context'
  id: number
  lines: string[]
}

interface ConflictSegment {
  kind: 'conflict'
  id: number
  conflictIndex: number
  oursLabel: string
  theirsLabel: string
  ours: string[]
  base: string[]
  theirs: string[]
  rawLines: string[]
}

type Segment = ContextSegment | ConflictSegment

function splitPreserveLines(text: string): { lines: string[]; eol: string; trailingNewline: boolean } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const trailingNewline = text.endsWith('\n')
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return { lines, eol, trailingNewline }
}

function parseConflictText(text: string): {
  segments: Segment[]
  eol: string
  trailingNewline: boolean
} {
  const { lines, eol, trailingNewline } = splitPreserveLines(text)
  const segments: Segment[] = []
  let contextBuffer: string[] = []
  let id = 0
  let conflictIndex = 0
  let i = 0

  const flushContext = () => {
    if (contextBuffer.length > 0) {
      segments.push({ kind: 'context', id: id++, lines: contextBuffer })
      contextBuffer = []
    }
  }

  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('<<<<<<<')) {
      const start = i
      const oursLabel = line.slice(7).trim()
      const ours: string[] = []
      const base: string[] = []
      const theirs: string[] = []
      let state: 'ours' | 'base' | 'theirs' = 'ours'
      let end = -1
      let j = i + 1

      while (j < lines.length) {
        const cur = lines[j]
        if (state === 'ours' && cur.startsWith('|||||||')) {
          state = 'base'
        } else if ((state === 'ours' || state === 'base') && cur.startsWith('=======')) {
          state = 'theirs'
        } else if (state === 'theirs' && cur.startsWith('>>>>>>>')) {
          end = j
          break
        } else if (state === 'ours') {
          ours.push(cur)
        } else if (state === 'base') {
          base.push(cur)
        } else {
          theirs.push(cur)
        }
        j++
      }

      if (end !== -1) {
        flushContext()
        const theirsLabel = lines[end].slice(7).trim()
        segments.push({
          kind: 'conflict',
          id: id++,
          conflictIndex: ++conflictIndex,
          oursLabel,
          theirsLabel,
          ours,
          base,
          theirs,
          rawLines: lines.slice(start, end + 1)
        })
        i = end + 1
        continue
      }
    }

    contextBuffer.push(line)
    i++
  }

  flushContext()
  return { segments, eol, trailingNewline }
}

function resolveSegmentLines(seg: ConflictSegment, choice: ConflictChoice): string[] {
  if (choice === 'ours') return seg.ours
  if (choice === 'theirs') return seg.theirs
  if (choice === 'both') return [...seg.ours, ...seg.theirs]
  if (choice === 'theirs-first') return [...seg.theirs, ...seg.ours]
  return seg.rawLines
}

function assembleDraft(
  segments: Segment[],
  choices: Record<number, ConflictChoice>,
  eol: string,
  trailingNewline: boolean
): string {
  const out: string[] = []
  for (const seg of segments) {
    if (seg.kind === 'context') {
      out.push(...seg.lines)
    } else {
      out.push(...resolveSegmentLines(seg, choices[seg.id] ?? 'unresolved'))
    }
  }
  const joined = out.join(eol)
  return trailingNewline && out.length > 0 ? joined + eol : joined
}

function hasRemainingMarkers(text: string): boolean {
  return /^(<{7}|={7}|>{7})(?:\s|$)/m.test(text)
}

const CHOICE_LABEL_KEY: Record<ConflictChoice, MessageKey> = {
  unresolved: 'conflictChoiceUnresolved',
  ours: 'conflictChoiceOurs',
  theirs: 'conflictChoiceTheirs',
  both: 'conflictChoiceBoth',
  'theirs-first': 'conflictChoiceTheirsFirst'
}

export function ConflictCompareDialog({
  open,
  onOpenChange,
  repoPath,
  branchName,
  operation,
  operationMessage,
  statusFiles,
  initialFile,
  busy,
  onSaveResolved,
  onResolveSide,
  onContinueOperation,
  onAbortOperation,
  canUndoResolve,
  onUndoResolve
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  repoPath: string
  branchName: string
  operation?: RepoOperation
  operationMessage?: string
  statusFiles: StatusFile[]
  initialFile?: string
  busy: boolean
  onSaveResolved: (file: string, content: string) => Promise<boolean>
  onResolveSide: (file: string, side: 'ours' | 'theirs') => Promise<boolean>
  onContinueOperation: (op: 'merge' | 'cherry-pick') => Promise<boolean>
  onAbortOperation: (op: 'merge' | 'cherry-pick') => Promise<boolean>
  canUndoResolve?: (file: string) => boolean
  onUndoResolve?: (file: string) => Promise<boolean>
}) {
  const { t } = useI18n()
  const config = useAppStore((state) => state.config)
  const toast = useAppStore((state) => state.toast)
  const enabledAcpExtensions = useMemo(() => getEnabledAcpExtensions(config), [config])
  const conflictedFiles = useMemo(
    () => statusFiles.filter((file) => file.conflicted).map((file) => file.path),
    [statusFiles]
  )
  const [trackedFiles, setTrackedFiles] = useState<string[]>([])
  const [selectedFile, setSelectedFile] = useState('')
  const [inspectData, setInspectData] = useState<RepoConflictInspectResult | null>(null)
  const [loadingInspect, setLoadingInspect] = useState(false)
  const [inspectError, setInspectError] = useState('')
  const [choices, setChoices] = useState<Record<number, ConflictChoice>>({})
  const [draft, setDraft] = useState('')
  const [manualEdited, setManualEdited] = useState(false)
  const [editorExpanded, setEditorExpanded] = useState(false)
  const [aiAlias, setAiAlias] = useState('')
  const [aiResolving, setAiResolving] = useState(false)
  const [aiSuggestion, setAiSuggestion] = useState<{
    content: string
    alias: string
    hasMarkers: boolean
  } | null>(null)
  const [aiPreviewOpen, setAiPreviewOpen] = useState(false)
  const aiAbortRef = useRef<AbortController | null>(null)

  const selectedAiExt = useMemo(
    () => pickPreferredAcpExtension(enabledAcpExtensions, aiAlias),
    [enabledAcpExtensions, aiAlias]
  )

  useEffect(() => {
    if (!selectedAiExt) {
      if (aiAlias) setAiAlias('')
      return
    }
    if (aiAlias.toLowerCase() !== selectedAiExt.alias.toLowerCase()) {
      setAiAlias(selectedAiExt.alias)
    }
  }, [aiAlias, selectedAiExt])

  const resetAiState = useCallback(() => {
    aiAbortRef.current?.abort()
    aiAbortRef.current = null
    setAiResolving(false)
    setAiSuggestion(null)
    setAiPreviewOpen(false)
  }, [])

  useEffect(() => {
    if (!open) resetAiState()
  }, [open, resetAiState])

  useEffect(() => {
    resetAiState()
  }, [selectedFile, resetAiState])

  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!open) {
      setTrackedFiles([])
      return
    }
    setTrackedFiles((previous) => {
      const next = [...previous]
      for (const file of conflictedFiles) {
        if (!next.includes(file)) next.push(file)
      }
      return next.length > 0 ? next : conflictedFiles
    })
  }, [conflictedFiles, open])

  useEffect(() => {
    if (!open) return
    if (initialFile && (conflictedFiles.includes(initialFile) || trackedFiles.includes(initialFile))) {
      setSelectedFile(initialFile)
      return
    }
    if (!selectedFile || (!conflictedFiles.includes(selectedFile) && !trackedFiles.includes(selectedFile))) {
      setSelectedFile(conflictedFiles[0] ?? trackedFiles[0] ?? '')
    }
  }, [conflictedFiles, initialFile, open, selectedFile, trackedFiles])

  const loadFile = useCallback(async (filePath: string) => {
    if (!repoPath || !filePath) {
      setInspectData(null)
      return
    }
    setLoadingInspect(true)
    setInspectError('')
    try {
      const result = await window.api.invoke<RepoConflictInspectResult>('repo.conflict.inspect', {
        path: repoPath,
        file: filePath
      })
      setInspectData(result)
      setChoices({})
      setDraft(result.worktree || '')
      setManualEdited(false)
    } catch (error) {
      setInspectData(null)
      setInspectError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoadingInspect(false)
    }
  }, [repoPath])

  useEffect(() => {
    if (!open || !selectedFile) return
    void loadFile(selectedFile)
  }, [loadFile, open, selectedFile])

  const parsed = useMemo(() => parseConflictText(inspectData?.worktree ?? ''), [inspectData?.worktree])
  const conflictSegments = useMemo(
    () => parsed.segments.filter((seg): seg is ConflictSegment => seg.kind === 'conflict'),
    [parsed.segments]
  )

  const syncDraftWithChoices = useCallback(
    (nextChoices: Record<number, ConflictChoice>) => {
      setDraft(assembleDraft(parsed.segments, nextChoices, parsed.eol, parsed.trailingNewline))
      setManualEdited(false)
    },
    [parsed.eol, parsed.segments, parsed.trailingNewline]
  )

  const pickChoice = (segmentId: number, choice: ConflictChoice) => {
    const next = { ...choices, [segmentId]: choice }
    setChoices(next)
    syncDraftWithChoices(next)
  }

  const pickAll = (choice: 'ours' | 'theirs' | 'unresolved') => {
    const next: Record<number, ConflictChoice> = {}
    if (choice !== 'unresolved') {
      for (const seg of conflictSegments) next[seg.id] = choice
    }
    setChoices(next)
    syncDraftWithChoices(next)
  }

  const resolvedConflictCount = conflictSegments.filter(
    (seg) => (choices[seg.id] ?? 'unresolved') !== 'unresolved'
  ).length
  const draftHasMarkers = hasRemainingMarkers(draft)
  const isCurrentFileConflicted = conflictedFiles.includes(selectedFile)
  const activeOp = operation === 'merge' || operation === 'cherry-pick' ? operation : null
  const opLabel =
    activeOp === 'cherry-pick'
      ? t('conflictOpCherryPick')
      : activeOp === 'merge'
        ? t('conflictOpMerge')
        : t('conflictOpDefault')
  const displayFiles = trackedFiles.length > 0 ? trackedFiles : conflictedFiles

  const handleSave = useCallback(async () => {
    if (!selectedFile || !inspectData || inspectData.binary || draftHasMarkers || busy) return
    const ok = await onSaveResolved(selectedFile, draft)
    if (!ok) return
    const remaining = conflictedFiles.filter((file) => file !== selectedFile)
    if (remaining.length > 0) {
      setSelectedFile(remaining[0])
    } else {
      await loadFile(selectedFile)
    }
  }, [busy, conflictedFiles, draft, draftHasMarkers, inspectData, loadFile, onSaveResolved, selectedFile])

  const handleResolveSide = async (side: 'ours' | 'theirs') => {
    if (!selectedFile || busy) return
    const ok = await onResolveSide(selectedFile, side)
    if (!ok) return
    const remaining = conflictedFiles.filter((file) => file !== selectedFile)
    if (remaining.length > 0) {
      setSelectedFile(remaining[0])
    } else {
      await loadFile(selectedFile)
    }
  }

  const handleUndo = async () => {
    if (!selectedFile || !onUndoResolve || busy) return
    const ok = await onUndoResolve(selectedFile)
    if (ok) await loadFile(selectedFile)
  }

  const handleAiResolve = async () => {
    if (aiResolving || !selectedFile || !inspectData || inspectData.binary) return
    if (!selectedAiExt) {
      toast('error', t('aiConflictNoAgentToast'))
      return
    }
    const controller = new AbortController()
    aiAbortRef.current = controller
    setAiResolving(true)
    setAiSuggestion(null)
    setAiPreviewOpen(false)
    try {
      const prompt = buildConflictResolvePrompt({
        filePath: selectedFile,
        branchName,
        worktreeContent: inspectData.worktree || draft,
        oursContent: inspectData.hasOurs ? inspectData.ours : '',
        theirsContent: inspectData.hasTheirs ? inspectData.theirs : ''
      })
      const task = await runOneShotAcpTask({
        alias: selectedAiExt.alias,
        prompt,
        repoPath,
        filePath: selectedFile,
        displayPrompt: `${t('aiConflictResolveBtn')}: ${selectedFile}`,
        configValues: selectedAiExt.configValues,
        signal: controller.signal
      })
      if (controller.signal.aborted) return
      if (task.status !== 'completed') {
        if (task.status !== 'cancelled') {
          toast('error', t('aiConflictFailedToast'), task.error || task.status)
        }
        return
      }
      const parsedOut = parseConflictResolveOutput(task.outputText || '')
      if (!parsedOut.content) {
        toast('error', t('aiConflictEmptyToast'))
        return
      }
      setAiSuggestion({
        content: parsedOut.content,
        alias: selectedAiExt.alias,
        hasMarkers: parsedOut.hasMarkers
      })
    } catch (error) {
      if (!isAbortError(error)) {
        toast(
          'error',
          t('aiConflictFailedToast'),
          error instanceof Error ? error.message : String(error)
        )
      }
    } finally {
      if (aiAbortRef.current === controller) {
        aiAbortRef.current = null
      }
      setAiResolving(false)
    }
  }

  const applyAiSuggestion = () => {
    if (!aiSuggestion) return
    setDraft(aiSuggestion.content)
    setManualEdited(true)
    setEditorExpanded(true)
    setAiSuggestion(null)
    setAiPreviewOpen(false)
    toast('success', t('aiConflictAppliedToast'))
  }

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void handleSave()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleSave, open])

  const incomingColumnTitle = conflictSegments[0]?.theirsLabel
    ? t('conflictIncomingWithLabel', { label: conflictSegments[0].theirsLabel })
    : t('conflictIncomingLabel')
  const currentColumnTitle = branchName
    ? t('currentColumnWithBranch', { branch: branchName })
    : t('currentColumnDefault')

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[80] bg-black/50 backdrop-blur-[1.5px]" />
        <DialogPrimitive.Content
          style={{ boxShadow: 'var(--shadow-lg)' }}
          className="fixed left-1/2 top-1/2 z-[90] flex h-[88vh] w-[94vw] max-w-[1360px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--panel-solid)]"
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg-elevated)] px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
                <Columns2 className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <DialogPrimitive.Title className="text-sm font-semibold text-[var(--text-strong)]">
                    {t('conflictDialogTitle')}
                  </DialogPrimitive.Title>
                  <Badge variant={conflictedFiles.length > 0 ? 'warning' : 'success'}>
                    {opLabel}
                  </Badge>
                  {conflictedFiles.length > 0 ? (
                    <span className="text-xs text-[var(--warning)]">
                      {t('conflictPendingFilesCount', { count: conflictedFiles.length })}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-xs text-[var(--success)]">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {t('conflictAllFilesResolved')}
                    </span>
                  )}
                </div>
                {operationMessage ? (
                  <DialogPrimitive.Description className="mt-0.5 truncate text-[11px] text-[var(--faint)]">
                    {operationMessage}
                  </DialogPrimitive.Description>
                ) : (
                  <DialogPrimitive.Description className="mt-0.5 text-[11px] text-[var(--faint)]">
                    {t('conflictDialogDefaultDesc')}
                  </DialogPrimitive.Description>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {activeOp ? (
                <>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={async () => {
                      const ok = await onAbortOperation(activeOp)
                      if (ok) onOpenChange(false)
                    }}
                  >
                    {activeOp === 'cherry-pick' ? t('abortCherryPickBtn') : t('abortMergeBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || conflictedFiles.length > 0}
                    loading={busy}
                    onClick={async () => {
                      const ok = await onContinueOperation(activeOp)
                      if (ok) onOpenChange(false)
                    }}
                  >
                    <GitMerge className="h-3.5 w-3.5" />
                    {t('completeAndCommitBtn')}
                  </Button>
                </>
              ) : null}
              <DialogPrimitive.Close asChild>
                <button
                  type="button"
                  aria-label={t('close')}
                  className="focus-ring flex h-7 w-7 items-center justify-center rounded-md text-[var(--faint)] transition-colors hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </DialogPrimitive.Close>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 overflow-hidden">
            <aside className="flex w-[228px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-elevated)]">
              <div className="border-b border-[var(--border)] px-3 py-2 text-[11px] font-semibold text-[var(--muted)]">
                {t('conflictFilesSidebarHeader', { count: conflictedFiles.length })}
              </div>
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
                {displayFiles.length === 0 ? (
                  <div className="px-2 py-8 text-center text-xs text-[var(--faint)]">
                    {t('noConflictedFiles')}
                  </div>
                ) : (
                  displayFiles.map((filePath) => {
                    const stillConflicted = conflictedFiles.includes(filePath)
                    const active = selectedFile === filePath
                    const name = filePath.split('/').pop() ?? filePath
                    return (
                      <button
                        key={filePath}
                        type="button"
                        title={filePath}
                        onClick={() => setSelectedFile(filePath)}
                        className={cn(
                          'focus-ring relative flex w-full items-center gap-2 rounded-md px-2 py-2 text-left transition-colors',
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--text-strong)]'
                            : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                        )}
                      >
                        {active ? (
                          <span className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r bg-[var(--accent)]" />
                        ) : null}
                        {stillConflicted ? (
                          <FileWarning className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium">{name}</div>
                          {name !== filePath ? (
                            <div className="truncate text-[10px] text-[var(--faint)]">{filePath}</div>
                          ) : null}
                        </div>
                      </button>
                    )
                  })
                )}
              </div>
            </aside>

            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              {!selectedFile ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                  <CheckCircle2 className="h-8 w-8 text-[var(--success)]" />
                  <div className="text-sm font-medium text-[var(--text-strong)]">
                    {t('allConflictsDoneTitle')}
                  </div>
                  {activeOp ? (
                    <Button
                      variant="primary"
                      loading={busy}
                      onClick={async () => {
                        const ok = await onContinueOperation(activeOp)
                        if (ok) onOpenChange(false)
                      }}
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      {t('completeAndCommitOp', { op: opLabel })}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <>
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="code-font truncate text-xs font-medium text-[var(--text-strong)]">
                        {selectedFile}
                      </span>
                      {isCurrentFileConflicted ? (
                        conflictSegments.length > 0 ? (
                          <Badge variant={draftHasMarkers ? 'warning' : 'success'}>
                            {t('conflictProgressBadge', {
                              total: conflictSegments.length,
                              resolved: resolvedConflictCount
                            })}
                          </Badge>
                        ) : (
                          <Badge variant="warning">{t('noInlineMarkersBadge')}</Badge>
                        )
                      ) : (
                        <Badge variant="success">{t('resolvedAndStagedBadge')}</Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {conflictSegments.length > 0 ? (
                        <>
                          <Button size="sm" variant="secondary" disabled={busy} onClick={() => pickAll('ours')}>
                            {t('useAllOursBtn')}
                          </Button>
                          <Button size="sm" variant="secondary" disabled={busy} onClick={() => pickAll('theirs')}>
                            {t('useAllTheirsBtn')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => pickAll('unresolved')}
                          >
                            <RotateCcw className="h-3 w-3" />
                            {t('resetShort')}
                          </Button>
                        </>
                      ) : null}
                      {!isCurrentFileConflicted && canUndoResolve?.(selectedFile) ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          title={t('undoConflictBtnTooltip')}
                          onClick={() => void handleUndo()}
                        >
                          <Undo2 className="h-3.5 w-3.5" />
                          {t('undoConflictSelection')}
                        </Button>
                      ) : null}
                      {isCurrentFileConflicted && inspectData && !inspectData.binary ? (
                        <>
                          {enabledAcpExtensions.length > 1 ? (
                            <select
                              aria-label={t('aiConflictAgentSelectAria')}
                              disabled={aiResolving || busy}
                              value={selectedAiExt?.alias ?? ''}
                              onChange={(event) => setAiAlias(event.target.value)}
                              className="code-font focus-ring h-7 max-w-[104px] cursor-pointer truncate rounded-md border border-[var(--border)] bg-[var(--panel-solid)] px-1.5 text-[11px] text-[var(--muted)] outline-none hover:border-[var(--border-strong)] disabled:opacity-50"
                            >
                              {enabledAcpExtensions.map((ext) => (
                                <option key={ext.id} value={ext.alias}>
                                  @{ext.alias}
                                </option>
                              ))}
                            </select>
                          ) : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={aiResolving}
                            disabled={busy}
                            title={t('aiConflictTooltip')}
                            onClick={() => void handleAiResolve()}
                          >
                            {!aiResolving ? (
                              <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                            ) : null}
                            {aiResolving ? t('aiConflictResolving') : t('aiConflictResolveBtn')}
                          </Button>
                          {aiResolving ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={resetAiState}
                            >
                              <X className="h-3.5 w-3.5" />
                              {t('aiConflictCancelBtn')}
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="primary"
                            loading={busy}
                            disabled={draftHasMarkers || busy}
                            title={draftHasMarkers ? t('saveConflictDisabledTooltip') : t('saveConflictReadyTooltip')}
                            onClick={() => void handleSave()}
                          >
                            <Save className="h-3.5 w-3.5" />
                            {t('saveAndMarkResolvedBtn')}
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>

                  {aiSuggestion && isCurrentFileConflicted ? (
                    <div
                      className={cn(
                        'shrink-0 border-b px-3.5 py-2 text-xs',
                        aiSuggestion.hasMarkers
                          ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]/35'
                          : 'border-[var(--accent-border)] bg-[var(--accent-soft)]/35'
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <Sparkles
                            className={cn(
                              'h-3.5 w-3.5 shrink-0',
                              aiSuggestion.hasMarkers ? 'text-[var(--warning)]' : 'text-[var(--accent)]'
                            )}
                          />
                          <span className="truncate font-medium text-[var(--text-strong)]">
                            {aiSuggestion.hasMarkers
                              ? t('aiConflictBannerHasMarkers', { alias: aiSuggestion.alias })
                              : t('aiConflictBannerReady', { alias: aiSuggestion.alias })}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setAiPreviewOpen((prev) => !prev)}
                          >
                            {aiPreviewOpen ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                            {aiPreviewOpen
                              ? t('aiConflictHidePreviewBtn')
                              : t('aiConflictPreviewBtn')}
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={applyAiSuggestion}
                          >
                            <Check className="h-3.5 w-3.5" />
                            {t('aiConflictApplyBtn')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setAiSuggestion(null)
                              setAiPreviewOpen(false)
                            }}
                          >
                            {t('aiConflictDismissBtn')}
                          </Button>
                        </div>
                      </div>
                      {aiPreviewOpen ? (
                        <pre className="code-font mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border)] bg-[var(--input-bg)] p-2.5 text-[11px] leading-5 text-[var(--text)]">
                          {aiSuggestion.content}
                        </pre>
                      ) : null}
                    </div>
                  ) : null}

                  {loadingInspect ? (
                    <div className="flex flex-1 items-center justify-center">
                      <Spinner />
                    </div>
                  ) : inspectError ? (
                    <div className="m-4 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3 text-xs text-[var(--danger)]">
                      {inspectError}
                    </div>
                  ) : !inspectData ? null : inspectData.binary ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
                      <AlertTriangle className="h-7 w-7 text-[var(--warning)]" />
                      <div className="text-center">
                        <div className="text-sm font-medium text-[var(--text-strong)]">
                          {t('binaryConflictTitle')}
                        </div>
                        <div className="mt-1 text-xs text-[var(--muted)]">
                          {t('binaryConflictDesc')}
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <Button variant="secondary" loading={busy} onClick={() => void handleResolveSide('ours')}>
                          {t('keepOursBtn')}
                        </Button>
                        <Button variant="primary" loading={busy} onClick={() => void handleResolveSide('theirs')}>
                          {t('takeTheirsBtn')}
                        </Button>
                      </div>
                    </div>
                  ) : !isCurrentFileConflicted ? (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
                        <CheckCircle2 className="h-8 w-8 text-[var(--success)]" />
                        <div className="text-sm font-medium text-[var(--text-strong)]">
                          {t('fileMarkedResolvedTitle')}
                        </div>
                        <div className="max-w-md text-xs text-[var(--muted)]">
                          {t('fileMarkedResolvedDesc')}
                        </div>
                      </div>
                      {inspectData.worktree ? (
                        <pre className="max-h-[45%] shrink-0 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--border)] bg-[var(--panel-soft)] p-3 code-font text-[11px] leading-5 text-[var(--text)]">
                          {inspectData.worktree}
                        </pre>
                      ) : null}
                    </div>
                  ) : conflictSegments.length === 0 ? (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      <div className="grid shrink-0 grid-cols-2 border-b border-[var(--border)] bg-[var(--bg-elevated)] text-[11px] font-semibold">
                        <div className="flex items-center justify-between border-r border-[var(--border)] px-3 py-1.5 text-[var(--success)]">
                          <span>{currentColumnTitle}</span>
                          {inspectData.hasOurs ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busy}
                              onClick={() => void handleResolveSide('ours')}
                            >
                              {t('acceptOursBtn')}
                            </Button>
                          ) : (
                            <span className="text-[10px] text-[var(--faint)]">{t('noFileContentOnSide')}</span>
                          )}
                        </div>
                        <div className="flex items-center justify-between px-3 py-1.5 text-[var(--warning)]">
                          <span>{incomingColumnTitle}</span>
                          {inspectData.hasTheirs ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busy}
                              onClick={() => void handleResolveSide('theirs')}
                            >
                              {t('acceptTheirsBtn')}
                            </Button>
                          ) : (
                            <span className="text-[10px] text-[var(--faint)]">{t('noFileContentOnSide')}</span>
                          )}
                        </div>
                      </div>
                      <div className="grid min-h-0 flex-1 grid-cols-2 overflow-auto code-font text-[11px] leading-5">
                        <pre className="m-0 border-r border-[var(--border)] bg-[var(--diff-add-bg)] p-3 whitespace-pre-wrap break-all text-[var(--text)]">
                          {inspectData.hasOurs ? inspectData.ours : t('missingInOursPlaceholder')}
                        </pre>
                        <pre className="m-0 bg-[var(--diff-del-bg)] p-3 whitespace-pre-wrap break-all text-[var(--text)]">
                          {inspectData.hasTheirs ? inspectData.theirs : t('missingInTheirsPlaceholder')}
                        </pre>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="grid shrink-0 grid-cols-2 border-b border-[var(--border)] bg-[var(--bg-elevated)] text-[11px] font-semibold">
                        <div className="flex items-center gap-2 border-r border-[var(--border)] px-3 py-1.5 text-[var(--success)]">
                          <span className="h-2 w-2 rounded-full bg-[var(--success)]" />
                          <span className="truncate">{currentColumnTitle}</span>
                        </div>
                        <div className="flex items-center gap-2 px-3 py-1.5 text-[var(--danger)]">
                          <span className="h-2 w-2 rounded-full bg-[var(--danger)]" />
                          <span className="truncate">{incomingColumnTitle}</span>
                        </div>
                      </div>

                      <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--panel-solid)]">
                        {parsed.segments.map((seg) => {
                          if (seg.kind === 'context') {
                            return (
                              <div key={seg.id} className="grid grid-cols-2 border-b border-[var(--border)]">
                                <div className="border-r border-[var(--border)]">
                                  {seg.lines.map((line, idx) => (
                                    <div key={idx} className="code-font flex whitespace-pre-wrap break-all text-[11px] leading-5">
                                      <span className="w-9 shrink-0 select-none border-r border-[var(--border)] px-1 text-right text-[var(--faint)]">
                                        ·
                                      </span>
                                      <span className="min-w-0 flex-1 px-2 text-[var(--muted)]">{line || ' '}</span>
                                    </div>
                                  ))}
                                </div>
                                <div>
                                  {seg.lines.map((line, idx) => (
                                    <div key={idx} className="code-font flex whitespace-pre-wrap break-all text-[11px] leading-5">
                                      <span className="w-9 shrink-0 select-none border-r border-[var(--border)] px-1 text-right text-[var(--faint)]">
                                        ·
                                      </span>
                                      <span className="min-w-0 flex-1 px-2 text-[var(--muted)]">{line || ' '}</span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )
                          }

                          const choice = choices[seg.id] ?? 'unresolved'
                          const maxRows = Math.max(seg.ours.length, seg.theirs.length, 1)
                          const leftPicked = choice === 'ours' || choice === 'both' || choice === 'theirs-first'
                          const rightPicked = choice === 'theirs' || choice === 'both' || choice === 'theirs-first'

                          return (
                            <div key={seg.id} className="border-b border-[var(--border-strong)]">
                              <div className="flex flex-wrap items-center justify-between gap-2 border-y border-[var(--border)] bg-[var(--diff-hunk-bg)] px-3 py-1">
                                <div className="flex items-center gap-2 text-[11px]">
                                  <span className="font-semibold text-[var(--text-strong)]">
                                    {t('conflictHunkIndex', { index: seg.conflictIndex })}
                                  </span>
                                  <Badge
                                    variant={
                                      choice === 'unresolved'
                                        ? 'warning'
                                        : 'success'
                                    }
                                  >
                                    {t(CHOICE_LABEL_KEY[choice])}
                                  </Badge>
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                  <Button
                                    size="sm"
                                    variant={choice === 'ours' ? 'primary' : 'secondary'}
                                    onClick={() => pickChoice(seg.id, 'ours')}
                                  >
                                    {choice === 'ours' ? <Check className="h-3 w-3" /> : null}
                                    {t('pickOursShort')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant={choice === 'theirs' ? 'primary' : 'secondary'}
                                    onClick={() => pickChoice(seg.id, 'theirs')}
                                  >
                                    {choice === 'theirs' ? <Check className="h-3 w-3" /> : null}
                                    {t('pickTheirsShort')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant={choice === 'both' ? 'primary' : 'secondary'}
                                    onClick={() => pickChoice(seg.id, 'both')}
                                  >
                                    {t('keepBothShort')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant={choice === 'theirs-first' ? 'primary' : 'secondary'}
                                    onClick={() => pickChoice(seg.id, 'theirs-first')}
                                  >
                                    {t('theirsFirstShort')}
                                  </Button>
                                  {choice !== 'unresolved' ? (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => pickChoice(seg.id, 'unresolved')}
                                    >
                                      {t('resetShort')}
                                    </Button>
                                  ) : null}
                                </div>
                              </div>

                              <div className="grid grid-cols-2">
                                <div
                                  className={cn(
                                    'border-r border-[var(--border)] bg-[var(--diff-add-bg)] transition-opacity',
                                    choice !== 'unresolved' && !leftPicked && 'opacity-40'
                                  )}
                                >
                                  {Array.from({ length: maxRows }).map((_, idx) => {
                                    const hasLine = idx < seg.ours.length
                                    const line = seg.ours[idx] ?? ''
                                    return (
                                      <div
                                        key={idx}
                                        className="code-font flex min-h-[20px] whitespace-pre-wrap break-all text-[11px] leading-5"
                                      >
                                        <span className="w-9 shrink-0 select-none border-r border-[var(--border)] bg-[var(--diff-add-gutter)] px-1 text-right text-[var(--success)]">
                                          {hasLine ? idx + 1 : ''}
                                        </span>
                                        <span className="min-w-0 flex-1 px-2 text-[var(--text-strong)]">
                                          {hasLine ? line || ' ' : ' '}
                                        </span>
                                      </div>
                                    )
                                  })}
                                </div>

                                <div
                                  className={cn(
                                    'bg-[var(--diff-del-bg)] transition-opacity',
                                    choice !== 'unresolved' && !rightPicked && 'opacity-40'
                                  )}
                                >
                                  {Array.from({ length: maxRows }).map((_, idx) => {
                                    const hasLine = idx < seg.theirs.length
                                    const line = seg.theirs[idx] ?? ''
                                    return (
                                      <div
                                        key={idx}
                                        className="code-font flex min-h-[20px] whitespace-pre-wrap break-all text-[11px] leading-5"
                                      >
                                        <span className="w-9 shrink-0 select-none border-r border-[var(--border)] bg-[var(--diff-del-gutter)] px-1 text-right text-[var(--danger)]">
                                          {hasLine ? idx + 1 : ''}
                                        </span>
                                        <span className="min-w-0 flex-1 px-2 text-[var(--text-strong)]">
                                          {hasLine ? line || ' ' : ' '}
                                        </span>
                                      </div>
                                    )
                                  })}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}

                  {inspectData && !inspectData.binary && (conflictSegments.length > 0 || manualEdited) ? (
                    <div className="shrink-0 border-t border-[var(--border-strong)] bg-[var(--bg-elevated)]">
                      <button
                        type="button"
                        aria-expanded={editorExpanded}
                        onClick={() => setEditorExpanded((v) => !v)}
                        className="flex w-full items-center justify-between px-3.5 py-1.5 text-left text-xs font-medium text-[var(--text-strong)] hover:bg-[var(--panel-soft)]"
                      >
                        <div className="flex items-center gap-2">
                          <span>{t('mergedResultEditorHeader')}</span>
                          {manualEdited ? <Badge variant="accent">{t('manuallyEditedBadge')}</Badge> : null}
                          {draftHasMarkers ? (
                            <span className="text-[11px] text-[var(--warning)]">
                              {t('remainingMarkersWarning')}
                            </span>
                          ) : (
                            <span className="text-[11px] text-[var(--success)]">{t('noMarkersReady')}</span>
                          )}
                        </div>
                        {editorExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-[var(--faint)]" />
                        ) : (
                          <ChevronUp className="h-3.5 w-3.5 text-[var(--faint)]" />
                        )}
                      </button>
                      {editorExpanded ? (
                        <div className="px-3 pb-2.5">
                          <textarea
                            value={draft}
                            onChange={(event) => {
                              setDraft(event.target.value)
                              setManualEdited(true)
                            }}
                            spellCheck={false}
                            className="code-font focus-ring h-[168px] w-full resize-none rounded-md border border-[var(--border)] bg-[var(--input-bg)] p-2.5 text-[11px] leading-5 text-[var(--text)]"
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
