import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Columns2, FileDiff, Monitor, Rows3, type LucideIcon } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { DiffResult } from '@/types/api'
import { Button, EmptyState, Spinner } from '@/components/ui'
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
const SPLIT_LAYOUT_MIN_WIDTH = 640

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
  const [mode, setMode] = useState<DiffMode>(
    initialMode ?? (unstagedAvailable ? 'unstaged' : 'staged')
  )
  const [diff, setDiff] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [busyHunk, setBusyHunk] = useState('')
  const [layout, setLayout] = useState<DiffLayout>(loadStoredDiffLayout)
  const [containerWidth, setContainerWidth] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const updateWidth = () => setContainerWidth(node.clientWidth)
    updateWidth()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateWidth)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const changeLayout = (next: DiffLayout) => {
    setLayout(next)
    storeDiffLayout(next)
  }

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

  return (
    <div ref={rootRef} className={cn('flex min-h-[320px] flex-col', className)}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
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
          {diff ? <span className="tabular-nums">{t('linesCount', { count: lines })}</span> : null}
          <Button size="sm" variant="ghost" onClick={() => void load()} loading={loading}>
            {t('reload')}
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
              effectiveLayout === 'split' ? 'min-w-[640px]' : 'min-w-max'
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
                          <button
                            type="button"
                            title={t(mode === 'staged' ? 'unstageHunkTitle' : 'stageHunkTitle')}
                            disabled={Boolean(busyHunk)}
                            onClick={() => void stageHunk(section, hunk)}
                            className="focus-ring h-6 shrink-0 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-[10px] font-medium text-[var(--text)] transition-colors hover:border-[var(--border-strong)] disabled:opacity-50"
                          >
                            {busyHunk ? t('processing') : t(mode === 'staged' ? 'unstage' : 'stageHunk')}
                          </button>
                        ) : null}
                      </div>
                      {effectiveLayout === 'split' ? (
                        <SplitHunkLines hunk={hunk} />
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

function SplitHunkLines({ hunk }: { hunk: DiffHunk }) {
  const rows = useMemo(() => buildSplitRows(hunk), [hunk])
  return (
    <div>
      {rows.map((row, index) =>
        row.meta ? (
          <div
            key={`meta-${index}-${row.meta}`}
            className="whitespace-pre border-b border-[var(--border)] bg-[var(--panel-soft)] px-3 py-0.5 text-[var(--faint)]"
          >
            {row.meta}
          </div>
        ) : (
          <div key={`row-${index}`} className="grid grid-cols-2">
            <SplitCellView cell={row.left} side="left" />
            <SplitCellView cell={row.right} side="right" />
          </div>
        )
      )}
    </div>
  )
}

function SplitCellView({ cell, side }: { cell?: SplitCell; side: 'left' | 'right' }) {
  return (
    <div
      className={cn(
        'flex min-h-5 min-w-0 border-b border-[var(--border)] border-opacity-40',
        side === 'left' && 'border-r border-opacity-60',
        cell?.kind === 'del' && 'bg-[var(--diff-del-bg)]',
        cell?.kind === 'add' && 'bg-[var(--diff-add-bg)]'
      )}
    >
      <span
        className={cn(
          'w-10 shrink-0 select-none border-r border-[var(--border)] px-1 text-right',
          cell?.kind === 'del' && 'bg-[var(--diff-del-gutter)] text-[var(--danger)]',
          cell?.kind === 'add' && 'bg-[var(--diff-add-gutter)] text-[var(--success)]',
          (!cell || cell.kind === 'ctx') && 'text-[var(--faint)]'
        )}
      >
        {cell?.number ?? ''}
      </span>
      <div className="min-w-0 flex-1 overflow-x-auto">
        <div
          className={cn(
            'w-max min-w-full whitespace-pre px-2',
            cell?.kind === 'add' && 'text-[var(--success)]',
            cell?.kind === 'del' && 'text-[var(--danger)]'
          )}
        >
          {cell ? cell.text || ' ' : ''}
        </div>
      </div>
    </div>
  )
}
