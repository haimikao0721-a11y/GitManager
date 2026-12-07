import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Columns2,
  FileDiff,
  GitFork,
  Link2,
  Maximize2,
  Minimize2,
  Monitor,
  RotateCcw,
  Rows3,
  type LucideIcon
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { DiffResult } from '@/types/api'
import { Button, Dialog, EmptyState, Spinner } from '@/components/ui'
import { cn } from '@/lib/utils'

type DiffMode = 'unstaged' | 'staged'

interface DiffViewProps {
  repoPath: string
  file?: string
  commit?: string
  commitFile?: string
  stash?: number
  initialMode?: DiffMode
  unstagedAvailable?: boolean
  stagedAvailable?: boolean
  className?: string
  onChanged?: () => void | Promise<void>
  onClose?: () => void
}

interface DiffHunk {
  header: string
  lines: string[]
}

interface DiffSection {
  header: string[]
  hunks: DiffHunk[]
}

type DiffLayout = 'auto' | 'unified' | 'split'

const DIFF_LAYOUT_STORAGE_KEY = 'gitmanager.diffLayout.v1'
const DIFF_SYNC_SCROLL_STORAGE_KEY = 'gitmanager.diffSyncScroll.v1'
const SPLIT_LAYOUT_MIN_WIDTH = 640

function loadStoredSyncScroll(): boolean {
  try {
    const stored = window.localStorage.getItem(DIFF_SYNC_SCROLL_STORAGE_KEY)
    if (stored === 'false') return false
  } catch {
    // Ignore storage restrictions.
  }
  return true
}

function storeSyncScroll(enabled: boolean): void {
  try {
    window.localStorage.setItem(DIFF_SYNC_SCROLL_STORAGE_KEY, String(enabled))
  } catch {
    // Ignore storage restrictions.
  }
}

function loadStoredDiffLayout(): DiffLayout {
  try {
    const stored = window.localStorage.getItem(DIFF_LAYOUT_STORAGE_KEY)
    if (stored === 'auto' || stored === 'unified' || stored === 'split') return stored
  } catch {
    // Ignore storage restrictions.
  }
  return 'auto'
}

function storeDiffLayout(layout: DiffLayout): void {
  try {
    window.localStorage.setItem(DIFF_LAYOUT_STORAGE_KEY, layout)
  } catch {
    // Ignore storage restrictions.
  }
}

function parseDiff(text: string): DiffSection[] {
  const sections: DiffSection[] = []
  let section: DiffSection | null = null
  let hunk: DiffHunk | null = null
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      section = { header: [line], hunks: [] }
      sections.push(section)
      hunk = null
      continue
    }
    if (!section) {
      section = { header: [], hunks: [] }
      sections.push(section)
    }
    if (line.startsWith('@@')) {
      hunk = { header: line, lines: [] }
      section.hunks.push(hunk)
      continue
    }
    if (hunk) hunk.lines.push(line)
    else section.header.push(line)
  }
  return sections.filter((item) => item.header.length > 0 || item.hunks.length > 0)
}

function hunkRange(header: string): { oldStart: number; newStart: number } {
  const match = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
  return {
    oldStart: match ? Number(match[1]) : 0,
    newStart: match ? Number(match[2]) : 0
  }
}

function buildHunkPatch(section: DiffSection, hunk: DiffHunk): string {
  return [...section.header, hunk.header, ...hunk.lines].join('\n') + '\n'
}

interface SplitCell {
  number: number
  text: string
  kind: 'ctx' | 'add' | 'del'
}

interface SplitRow {
  left?: SplitCell
  right?: SplitCell
  meta?: string
}

function buildSplitRows(hunk: DiffHunk): SplitRow[] {
  const { oldStart, newStart } = hunkRange(hunk.header)
  let oldLine = oldStart
  let newLine = newStart
  const rows: SplitRow[] = []
  let deleted: SplitCell[] = []
  let added: SplitCell[] = []

  const flushChanges = () => {
    const count = Math.max(deleted.length, added.length)
    for (let index = 0; index < count; index += 1) {
      rows.push({ left: deleted[index], right: added[index] })
    }
    deleted = []
    added = []
  }

  for (const line of hunk.lines.slice(0, 5000)) {
    if (line.startsWith('\\')) {
      flushChanges()
      rows.push({ meta: line })
      continue
    }

    const marker = line[0]
    const text = line.slice(1)
    if (marker === '-') {
      deleted.push({ number: oldLine, text, kind: 'del' })
      oldLine += 1
      continue
    }
    if (marker === '+') {
      added.push({ number: newLine, text, kind: 'add' })
      newLine += 1
      continue
    }

    flushChanges()
    rows.push({
      left: { number: oldLine, text, kind: 'ctx' },
      right: { number: newLine, text, kind: 'ctx' }
    })
    oldLine += 1
    newLine += 1
  }

  flushChanges()
  return rows
}

export function DiffView({
  repoPath,
  file,
  commit,
  commitFile,
  stash,
  initialMode,
  unstagedAvailable = true,
  stagedAvailable = false,
  className,
  onChanged
}: DiffViewProps) {
  const { t } = useI18n()
  const toast = useAppStore((state) => state.toast)
  const setSplitChunkDraft = useAppStore((state) => state.setSplitChunkDraft)
  const [mode, setMode] = useState<DiffMode>(
    initialMode ?? (unstagedAvailable ? 'unstaged' : 'staged')
  )
  const [diff, setDiff] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [busyHunk, setBusyHunk] = useState('')
  const [discardConfirm, setDiscardConfirm] = useState<{ section: DiffSection; hunk: DiffHunk } | null>(null)
  const [layout, setLayout] = useState<DiffLayout>(loadStoredDiffLayout)
  const [syncScroll, setSyncScroll] = useState<boolean>(loadStoredSyncScroll)
  const [fullscreen, setFullscreen] = useState(false)
  const [inDialog, setInDialog] = useState(false)
  const [containerWidth, setContainerWidth] = useState(0)
  const anchorRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const splitTracksRef = useRef<Set<HTMLDivElement>>(new Set())
  const syncingTrackRef = useRef(false)
  const syncedScrollLeftRef = useRef(0)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const updateWidth = () => setContainerWidth(node.clientWidth)
    updateWidth()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateWidth)
    observer.observe(node)
    return () => observer.disconnect()
  }, [fullscreen, diff])

  useEffect(() => {
    setInDialog(Boolean(anchorRef.current?.closest('[role="dialog"]')))
  }, [fullscreen])

  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !discardConfirm) {
        event.preventDefault()
        event.stopPropagation()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [fullscreen, discardConfirm])

  const changeLayout = (next: DiffLayout) => {
    setLayout(next)
    storeDiffLayout(next)
  }

  const toggleSyncScroll = () => {
    setSyncScroll((prev) => {
      const next = !prev
      storeSyncScroll(next)
      if (next) {
        const targetLeft = syncedScrollLeftRef.current
        for (const track of splitTracksRef.current) {
          track.scrollLeft = targetLeft
        }
      }
      return next
    })
  }

  const registerSplitTrack = useCallback((el: HTMLDivElement, register: boolean) => {
    if (register) {
      splitTracksRef.current.add(el)
      el.scrollLeft = syncedScrollLeftRef.current
    } else {
      splitTracksRef.current.delete(el)
    }
  }, [])

  const handleSplitTrackScroll = useCallback(
    (source: HTMLDivElement) => {
      const nextLeft = source.scrollLeft
      syncedScrollLeftRef.current = nextLeft
      if (!syncScroll || syncingTrackRef.current) return
      syncingTrackRef.current = true
      for (const other of splitTracksRef.current) {
        if (other !== source && Math.abs(other.scrollLeft - nextLeft) > 0.5) {
          other.scrollLeft = nextLeft
        }
      }
      requestAnimationFrame(() => {
        syncingTrackRef.current = false
      })
    },
    [syncScroll]
  )

  const effectiveLayout: Exclude<DiffLayout, 'auto'> =
    layout === 'auto'
      ? containerWidth >= SPLIT_LAYOUT_MIN_WIDTH
        ? 'split'
        : 'unified'
      : layout

  useEffect(() => {
    if (!commit && stash === undefined) {
      setMode(initialMode ?? (unstagedAvailable ? 'unstaged' : 'staged'))
    }
  }, [file, commit, stash, initialMode, unstagedAvailable])

  const load = useCallback(async () => {
    if (!repoPath) return
    setLoading(true)
    setError('')
    try {
      const result =
        stash !== undefined
          ? await window.api.invoke<DiffResult>('repo.stash.diff', {
              path: repoPath,
              index: stash
            })
          : commit
            ? await window.api.invoke<DiffResult>('repo.show', {
                path: repoPath,
                hash: commit,
                file: commitFile ?? ''
              })
            : await window.api.invoke<DiffResult>('repo.diff', {
                path: repoPath,
                staged: mode === 'staged',
                file: file ?? ''
              })
      setDiff(result.diff ?? '')
      if (result.error) setError(result.error)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setDiff('')
    } finally {
      setLoading(false)
    }
  }, [commit, commitFile, file, mode, repoPath, stash])

  useEffect(() => {
    void load()
  }, [load])

  const sections = useMemo(() => parseDiff(diff), [diff])
  const lines = useMemo(() => diff.split('\n').length, [diff])

  const stageHunk = async (section: DiffSection, hunk: DiffHunk) => {
    if (!file || commit || stash !== undefined) return
    const key = `${section.header[0] ?? ''}:${hunk.header}`
    setBusyHunk(key)
    try {
      await window.api.invoke('repo.patch', {
        path: repoPath,
        patch: buildHunkPatch(section, hunk),
        cached: true,
        reverse: mode === 'staged'
      })
      toast('success', t(mode === 'staged' ? 'unstageHunkSuccess' : 'stageHunkSuccess'))
      await load()
      await onChanged?.()
    } catch (cause) {
      toast(
        'error',
        t(mode === 'staged' ? 'unstageHunkFail' : 'stageHunkFail'),
        cause instanceof Error ? cause.message : String(cause)
      )
    } finally {
      setBusyHunk('')
    }
  }

  const discardHunk = async (section: DiffSection, hunk: DiffHunk) => {
    if (!file || commit || stash !== undefined || mode !== 'unstaged') return
    const key = `discard:${section.header[0] ?? ''}:${hunk.header}`
    setBusyHunk(key)
    try {
      await window.api.invoke('repo.patch', {
        path: repoPath,
        patch: buildHunkPatch(section, hunk),
        cached: false,
        reverse: true
      })
      toast('success', t('discardHunkSuccess'))
      setDiscardConfirm(null)
      await load()
      await onChanged?.()
    } catch (cause) {
      toast(
        'error',
        t('discardHunkFail'),
        cause instanceof Error ? cause.message : String(cause)
      )
    } finally {
      setBusyHunk('')
    }
  }

  const binary = useMemo(
    () =>
      diff
        .split('\n')
        .some((line) => line.startsWith('Binary files ') || line.startsWith('GIT binary patch')),
    [diff]
  )
  const tooLarge = lines > 5000
  const canPatch = Boolean(file && !commit && stash === undefined)
  const layoutOptions: Array<{
    id: DiffLayout
    icon: LucideIcon
    title: string
  }> = [
    { id: 'auto', icon: Monitor, title: t('diffLayoutAuto') },
    { id: 'unified', icon: Rows3, title: t('diffLayoutUnified') },
    { id: 'split', icon: Columns2, title: t('diffLayoutSplit') }
  ]

  const toggleFullscreen = () => {
    setInDialog(Boolean(anchorRef.current?.closest('[role="dialog"]')))
    setFullscreen((prev) => !prev)
  }

  const panelBody = (
    <div
      ref={rootRef}
      data-diff-fullscreen={fullscreen ? 'true' : undefined}
      className={cn(
        'flex flex-col',
        fullscreen
          ? inDialog
            ? 'min-h-0 flex-1'
            : 'fixed inset-3 z-[70] rounded-xl border border-[var(--border-strong)] bg-[var(--panel-solid)] p-4 shadow-2xl'
          : cn('min-h-[320px]', className)
      )}
    >
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <FileDiff className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <span
            className="code-font truncate text-xs text-[var(--text)]"
            title={commitFile || file || commit || (stash !== undefined ? `stash@{${stash}}` : '')}
          >
            {commitFile ||
              file ||
              (stash !== undefined
                ? `stash@{${stash}}`
                : t('commitPrefix', { hash: commit?.slice(0, 12) ?? '' }))}
          </span>
          {!commit && stash === undefined ? (
            <div className="inline-flex h-7 items-center rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-0.5">
              <button
                type="button"
                disabled={!unstagedAvailable}
                onClick={() => setMode('unstaged')}
                className={cn(
                  'focus-ring h-full rounded px-2 text-[11px] font-medium transition-colors',
                  mode === 'unstaged'
                    ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                    : 'text-[var(--muted)] hover:text-[var(--text)]',
                  !unstagedAvailable && 'cursor-not-allowed opacity-40'
                )}
              >
                {t('unstaged')}
              </button>
              <button
                type="button"
                disabled={!stagedAvailable}
                onClick={() => setMode('staged')}
                className={cn(
                  'focus-ring h-full rounded px-2 text-[11px] font-medium transition-colors',
                  mode === 'staged'
                    ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                    : 'text-[var(--muted)] hover:text-[var(--text)]',
                  !stagedAvailable && 'cursor-not-allowed opacity-40'
                )}
              >
                {t('staged')}
              </button>
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-[11px] text-[var(--faint)]">
          <div
            className="inline-flex h-7 items-center rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-0.5"
            role="group"
            aria-label={t('diffLayout')}
          >
            {layoutOptions.map((option) => {
              const Icon = option.icon
              return (
                <button
                  key={option.id}
                  type="button"
                  title={option.title}
                  aria-label={option.title}
                  aria-pressed={layout === option.id}
                  onClick={() => changeLayout(option.id)}
                  className={cn(
                    'focus-ring flex h-full w-6 items-center justify-center rounded transition-colors',
                    layout === option.id
                      ? 'bg-[var(--panel)] text-[var(--text-strong)] shadow-sm'
                      : 'text-[var(--muted)] hover:text-[var(--text)]'
                  )}
                >
                  <Icon className="h-3 w-3" />
                </button>
              )
            })}
          </div>
          {effectiveLayout === 'split' ? (
            <button
              type="button"
              title={t('diffSyncScrollTitle')}
              aria-pressed={syncScroll}
              onClick={toggleSyncScroll}
              className={cn(
                'focus-ring inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors',
                syncScroll
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:text-[var(--text)]'
              )}
            >
              <Link2 className="h-3 w-3" />
              <span>{t('diffSyncScroll')}</span>
            </button>
          ) : null}
          {diff ? <span className="tabular-nums">{t('linesCount', { count: lines })}</span> : null}
          <Button size="sm" variant="ghost" onClick={() => void load()} loading={loading}>
            {t('reload')}
          </Button>
          <Button
            size="sm"
            variant={fullscreen ? 'secondary' : 'ghost'}
            title={fullscreen ? t('diffExitFullscreen') : t('diffFullscreen')}
            aria-label={fullscreen ? t('diffExitFullscreen') : t('diffFullscreen')}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            <span>{fullscreen ? t('exitFullscreen') : t('diffFullscreen')}</span>
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center py-12">
          <Spinner />
        </div>
      ) : error ? (
        <div className="flex items-start gap-2 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2.5 text-xs text-[var(--danger)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <pre className="min-w-0 whitespace-pre-wrap break-words font-sans">{error}</pre>
        </div>
      ) : !diff.trim() ? (
        <EmptyState
          icon={<FileDiff className="h-5 w-5" />}
          title={
            stash !== undefined
              ? t('stashNoDiffTitle')
              : mode === 'staged'
                ? t('noStagedChangesTitle')
                : t('noUnstagedChangesTitle')
          }
          description={stash !== undefined ? t('stashNoDiffDesc') : t('untrackedHintDesc')}
          className="flex-1"
        />
      ) : binary ? (
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-3 text-xs text-[var(--muted)]">
          {t('binaryDiffUnsupported')}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--border)] bg-[var(--panel)]">
          {tooLarge ? (
            <div className="border-b border-[var(--border)] bg-[var(--warning-soft)] px-3 py-2 text-[11px] text-[var(--warning)]">
              {t('diffTruncated')}
            </div>
          ) : null}
          <div
            className={cn(
              'code-font text-[11px] leading-5',
              effectiveLayout === 'split' ? 'min-w-0' : 'min-w-max'
            )}
          >
            {effectiveLayout === 'split' ? (
              <div className="grid grid-cols-2 border-b border-[var(--border)] bg-[var(--panel-soft)] text-[10px] font-medium text-[var(--faint)]">
                <div className="px-3 py-1">{t('diffOldSide')}</div>
                <div className="border-l border-[var(--border)] px-3 py-1">{t('diffNewSide')}</div>
              </div>
            ) : null}
            {sections.slice(0, 240).map((section, sectionIndex) => (
              <div key={`${section.header[0] ?? 'section'}-${sectionIndex}`}>
                {section.header.map((line, index) => (
                  <div
                    key={`h-${index}`}
                    className="whitespace-pre border-b border-[var(--border)] bg-[var(--panel-soft)] px-3 py-0.5 text-[var(--faint)]"
                  >
                    {line}
                  </div>
                ))}
                {section.hunks.map((hunk, hunkIndex) => {
                  return (
                    <div key={`${hunk.header}-${hunkIndex}`}>
                      <div className="flex items-center gap-2 border-y border-[var(--border)] bg-[var(--diff-hunk-bg)] px-2 py-1">
                        <span className="min-w-0 flex-1 truncate text-[var(--accent)]">{hunk.header}</span>
                        {canPatch ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title={t(mode === 'staged' ? 'unstageHunkTitle' : 'stageHunkTitle')}
                              disabled={Boolean(busyHunk)}
                              onClick={() => void stageHunk(section, hunk)}
                              className="focus-ring h-6 shrink-0 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-[10px] font-medium text-[var(--text)] transition-colors hover:border-[var(--border-strong)] disabled:opacity-50"
                            >
                              {busyHunk ? t('processing') : t(mode === 'staged' ? 'unstage' : 'stageHunk')}
                            </button>
                            {mode === 'unstaged' ? (
                              <button
                                type="button"
                                title={t('discardHunkTitle')}
                                disabled={Boolean(busyHunk)}
                                onClick={() => setDiscardConfirm({ section, hunk })}
                                className="focus-ring inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-[10px] font-medium text-[var(--muted)] transition-colors hover:border-[var(--danger-border)] hover:text-[var(--danger)] disabled:opacity-50"
                              >
                                <RotateCcw className="h-3 w-3" />
                                {t('discardHunk')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              title={t('splitHunkTitle')}
                              disabled={Boolean(busyHunk)}
                              onClick={() => {
                                if (!file) return
                                setSplitChunkDraft({
                                  repoPath,
                                  file,
                                  patch: buildHunkPatch(section, hunk),
                                  hunkHeader: hunk.header,
                                  sourceStaged: mode === 'staged'
                                })
                              }}
                              className="focus-ring inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[10px] font-medium text-[var(--accent)] transition-colors hover:brightness-105 disabled:opacity-50"
                            >
                              <GitFork className="h-3 w-3" />
                              {t('splitHunkBtn')}
                            </button>
                          </div>
                        ) : null}
                      </div>
                      {effectiveLayout === 'split' ? (
                        <SplitHunkLines
                          hunk={hunk}
                          onRegisterTrack={registerSplitTrack}
                          onTrackScroll={handleSplitTrackScroll}
                        />
                      ) : (
                        <HunkLines hunk={hunk} />
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
            {sections.length > 240 ? (
              <div className="px-3 py-2 text-[var(--faint)]">{t('filesTruncated')}</div>
            ) : null}
          </div>
        </div>
      )}

      <Dialog
        open={Boolean(discardConfirm)}
        onOpenChange={(open) => !open && setDiscardConfirm(null)}
        title={t('discardHunkConfirmTitle')}
        description={
          discardConfirm
            ? t('discardHunkConfirmDesc', { file: file ?? '', hunk: discardConfirm.hunk.header })
            : undefined
        }
        width="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDiscardConfirm(null)}>
              {t('cancel')}
            </Button>
            <Button
              variant="danger"
              loading={Boolean(busyHunk)}
              onClick={() => {
                if (discardConfirm) {
                  void discardHunk(discardConfirm.section, discardConfirm.hunk)
                }
              }}
            >
              {t('discardHunk')}
            </Button>
          </>
        }
      >
        {null}
      </Dialog>
    </div>
  )

  return (
    <div
      ref={anchorRef}
      className={cn('flex min-h-0 flex-col', fullscreen && inDialog ? 'flex-1' : className)}
    >
      {fullscreen && !inDialog && typeof document !== 'undefined' ? (
        createPortal(
          <>
            <div
              className="fixed inset-0 z-[65] bg-black/55 backdrop-blur-[2px]"
              onClick={() => setFullscreen(false)}
            />
            {panelBody}
          </>,
          document.body
        )
      ) : (
        panelBody
      )}
    </div>
  )
}

function HunkLines({ hunk }: { hunk: DiffHunk }) {
  const { oldStart, newStart } = hunkRange(hunk.header)
  let oldLine = oldStart
  let newLine = newStart
  return (
    <div>
      {hunk.lines.slice(0, 5000).map((line, index) => {
        if (line.startsWith('\\')) {
          return (
            <div
              key={`meta-${index}-${line}`}
              className="whitespace-pre border-b border-[var(--border)] bg-[var(--panel-soft)] px-3 py-0.5 text-[var(--faint)]"
            >
              {line}
            </div>
          )
        }
        const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx'
        const oldNumber = kind === 'add' ? '' : oldLine
        const newNumber = kind === 'del' ? '' : newLine
        if (kind !== 'add') oldLine++
        if (kind !== 'del') newLine++
        return (
          <div
            key={`${index}-${line}`}
            className={cn(
              'flex whitespace-pre',
              kind === 'add' && 'bg-[var(--diff-add-bg)]',
              kind === 'del' && 'bg-[var(--diff-del-bg)]'
            )}
          >
            <span
              className={cn(
                'w-10 shrink-0 select-none border-r border-[var(--border)] px-1 text-right',
                kind === 'add' && 'bg-[var(--diff-add-gutter)] text-[var(--success)]',
                kind === 'del' && 'bg-[var(--diff-del-gutter)] text-[var(--danger)]',
                kind === 'ctx' && 'text-[var(--faint)]'
              )}
            >
              {oldNumber}
            </span>
            <span
              className={cn(
                'w-10 shrink-0 select-none border-r border-[var(--border)] px-1 text-right',
                kind === 'add' && 'bg-[var(--diff-add-gutter)] text-[var(--success)]',
                kind === 'del' && 'bg-[var(--diff-del-gutter)] text-[var(--danger)]',
                kind === 'ctx' && 'text-[var(--faint)]'
              )}
            >
              {newNumber}
            </span>
            <span
              className={cn(
                'min-w-0 flex-1 px-2',
                kind === 'add' && 'text-[var(--success)]',
                kind === 'del' && 'text-[var(--danger)]'
              )}
            >
              {line || ' '}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function SplitHunkLines({
  hunk,
  onRegisterTrack,
  onTrackScroll
}: {
  hunk: DiffHunk
  onRegisterTrack: (el: HTMLDivElement, register: boolean) => void
  onTrackScroll: (source: HTMLDivElement) => void
}) {
  const rows = useMemo(() => buildSplitRows(hunk), [hunk])
  return (
    <div className="grid grid-cols-2">
      <SplitHunkColumn
        rows={rows}
        side="left"
        onRegisterTrack={onRegisterTrack}
        onTrackScroll={onTrackScroll}
      />
      <SplitHunkColumn
        rows={rows}
        side="right"
        onRegisterTrack={onRegisterTrack}
        onTrackScroll={onTrackScroll}
      />
    </div>
  )
}

function SplitHunkColumn({
  rows,
  side,
  onRegisterTrack,
  onTrackScroll
}: {
  rows: SplitRow[]
  side: 'left' | 'right'
  onRegisterTrack: (el: HTMLDivElement, register: boolean) => void
  onTrackScroll: (source: HTMLDivElement) => void
}) {
  const trackRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = trackRef.current
    if (!el) return
    onRegisterTrack(el, true)
    return () => onRegisterTrack(el, false)
  }, [onRegisterTrack])

  return (
    <div className={cn('flex min-w-0', side === 'left' && 'border-r border-[var(--border)]')}>
      <div className="w-10 shrink-0 select-none border-r border-[var(--border)]">
        {rows.map((row, index) => {
          if (row.meta) {
            return (
              <div
                key={`g-meta-${index}`}
                className="h-5 border-b border-[var(--border)] border-opacity-40 bg-[var(--panel-soft)] px-1"
              />
            )
          }
          const cell = side === 'left' ? row.left : row.right
          return (
            <div
              key={`g-${index}`}
              className={cn(
                'h-5 border-b border-[var(--border)] border-opacity-40 px-1 text-right leading-5',
                cell?.kind === 'del' && 'bg-[var(--diff-del-gutter)] text-[var(--danger)]',
                cell?.kind === 'add' && 'bg-[var(--diff-add-gutter)] text-[var(--success)]',
                (!cell || cell.kind === 'ctx') && 'text-[var(--faint)]'
              )}
            >
              {cell?.number ?? ''}
            </div>
          )
        })}
      </div>

      <div
        ref={trackRef}
        onScroll={(event) => onTrackScroll(event.currentTarget)}
        className="min-w-0 flex-1 overflow-x-auto"
      >
        <div className="w-max min-w-full">
          {rows.map((row, index) => {
            if (row.meta) {
              return (
                <div
                  key={`c-meta-${index}`}
                  className="h-5 whitespace-pre border-b border-[var(--border)] border-opacity-40 bg-[var(--panel-soft)] px-2 leading-5 text-[var(--faint)]"
                >
                  {side === 'left' ? row.meta : ' '}
                </div>
              )
            }
            const cell = side === 'left' ? row.left : row.right
            return (
              <div
                key={`c-${index}`}
                className={cn(
                  'h-5 whitespace-pre border-b border-[var(--border)] border-opacity-40 px-2 leading-5',
                  cell?.kind === 'add' && 'bg-[var(--diff-add-bg)] text-[var(--success)]',
                  cell?.kind === 'del' && 'bg-[var(--diff-del-bg)] text-[var(--danger)]'
                )}
              >
                {cell ? cell.text || ' ' : ' '}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
