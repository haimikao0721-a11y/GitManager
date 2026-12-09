import type { Branch, HistoryRow, WorktreeInfo } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { cn, parseDecorations } from '@/lib/utils'
import { ChevronRight, GitBranch, GitCommitHorizontal, Trash2, X } from 'lucide-react'
import { Badge, Button, Card, EmptyState, Spinner } from '@/components/ui'

export function BranchGroup({
  title,
  branches,
  collapsed,
  onToggleCollapse,
  inspectedRef,
  worktreeByBranch,
  onInspect,
  onSwitch,
  onContextMenu,
  onDelete
}: {
  title: string
  branches: Branch[]
  collapsed: boolean
  onToggleCollapse: () => void
  inspectedRef?: string
  worktreeByBranch?: Map<string, WorktreeInfo>
  onInspect: (branch: Branch) => void
  onSwitch: (name: string) => Promise<boolean>
  onContextMenu: (branch: Branch, event: React.MouseEvent) => void
  onDelete?: (branch: Branch) => void
}) {
  const { t } = useI18n()
  if (branches.length === 0) return null
  return (
    <div className="mb-2">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={onToggleCollapse}
        className="focus-ring mb-0.5 flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-[11px] font-medium text-[var(--faint)] transition-colors hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            className={cn(
              'h-3 w-3 shrink-0 transition-transform duration-150',
              !collapsed && 'rotate-90'
            )}
          />
          <span className="truncate">{title}</span>
        </span>
        <span className="shrink-0 text-[10px] tabular-nums">{branches.length}</span>
      </button>
      {!collapsed ? (
        <div className="space-y-0.5">
        {branches.map((branch) => {
          const inspected = inspectedRef === branch.refName
          const occupiedWt = branch.type === 'local' ? worktreeByBranch?.get(branch.shortName) : undefined
          return (
            <div
              key={branch.refName}
              className={cn(
                'group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors',
                inspected
                  ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-strong)]'
                  : branch.isCurrent
                    ? 'bg-[var(--panel-soft)] font-medium text-[var(--text-strong)]'
                    : 'text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
              )}
              onClick={() => onInspect(branch)}
              onDoubleClick={() => onSwitch(branch.shortName)}
              onContextMenu={(event) => onContextMenu(branch, event)}
            >
              {branch.isCurrent ? (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
              ) : (
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
              )}
              <span className="min-w-0 flex-1 truncate" title={branch.shortName}>
                {branch.shortName}
              </span>
              {occupiedWt ? (
                <button
                  type="button"
                  title={t('worktreeOccupiedTooltip')}
                  onClick={(event) => {
                    event.stopPropagation()
                    void onSwitch(branch.shortName)
                  }}
                  className="shrink-0 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] font-semibold leading-none text-[var(--accent)] hover:brightness-105"
                >
                  {t('worktreeOccupiedBadge')}
                </button>
              ) : null}
              {onDelete && !branch.isCurrent ? (
                <button
                  className="rounded p-0.5 text-[var(--faint)] opacity-0 transition-opacity hover:text-[var(--danger)] group-hover:opacity-100"
                  onClick={(event) => {
                    event.stopPropagation()
                    onDelete(branch)
                  }}
                  title={t('deleteBranchTitle')}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              ) : null}
              <ChevronRight
                className={cn(
                  'h-3.5 w-3.5 shrink-0 transition-opacity',
                  inspected
                    ? 'text-[var(--accent)] opacity-100'
                    : 'text-[var(--faint)] opacity-0 group-hover:opacity-100'
                )}
              />
            </div>
          )
        })}
        </div>
      ) : null}
    </div>
  )
}

export function BranchNodesPanel({
  branch,
  rows,
  loading,
  onClose,
  onSwitchBranch,
  onNodeContextMenu
}: {
  branch: Branch
  rows: HistoryRow[]
  loading: boolean
  onClose: () => void
  onSwitchBranch: () => void
  onNodeContextMenu: (row: HistoryRow, event: React.MouseEvent) => void
}) {
  const { t } = useI18n()
  return (
    <Card
      style={{ boxShadow: 'var(--shadow-lg)' }}
      className="flex min-h-[320px] max-h-[460px] flex-col border-[var(--border-strong)] bg-[var(--panel-solid)] xl:absolute xl:bottom-0 xl:left-[298px] xl:top-0 xl:z-20 xl:max-h-none xl:w-[356px]"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
          <span className="truncate text-[13px] font-semibold text-[var(--text-strong)]" title={branch.shortName}>
            {branch.shortName}
          </span>
          <span className="shrink-0 text-xs tabular-nums text-[var(--faint)]">{rows.length}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!branch.isCurrent ? (
            <Button size="sm" variant="secondary" onClick={onSwitchBranch}>
              {t('switchBranchBtn')}
            </Button>
          ) : (
            <Badge variant="accent">{t('currentBadge')}</Badge>
          )}
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onClose} aria-label={t('close')}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1.5">
        {loading && rows.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <Spinner />
          </div>
        ) : rows.length === 0 ? (
          <EmptyState icon={<GitCommitHorizontal className="h-5 w-5" />} title={t('noBranchNodes')} className="py-12" />
        ) : (
          rows.map((row, index) => {
            const chips = parseDecorations(row.decorations)
            const isHead = row.decorations.includes('HEAD')
            const isFirst = index === 0
            const isLast = index === rows.length - 1
            return (
              <div
                key={row.hash}
                onContextMenu={(event) => onNodeContextMenu(row, event)}
                className={cn(
                  'group relative flex cursor-default items-stretch gap-3 px-3.5 py-2 transition-colors hover:bg-[var(--panel-soft)]',
                  isHead && 'bg-[var(--accent-soft)]/50'
                )}
              >
                <div className="relative flex w-4 shrink-0 flex-col items-center">
                  <span
                    className={cn(
                      'w-[1.5px] flex-1',
                      isFirst ? 'bg-transparent' : 'bg-[var(--border-strong)]'
                    )}
                  />
                  <span
                    className={cn(
                      'my-0.5 h-2.5 w-2.5 shrink-0 rounded-full border-2',
                      isHead
                        ? 'border-[var(--accent)] bg-[var(--accent)] ring-2 ring-[var(--accent-border)]'
                        : 'border-[var(--accent)] bg-[var(--panel-solid)]'
                    )}
                  />
                  <span
                    className={cn(
                      'w-[1.5px] flex-1',
                      isLast ? 'bg-transparent' : 'bg-[var(--border-strong)]'
                    )}
                  />
                </div>

                <div className="min-w-0 flex-1 py-0.5">
                  <div className="truncate text-xs font-medium text-[var(--text-strong)]" title={row.subject}>
                    {row.subject || t('noCommitSubject')}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--faint)]">
                    <span className="code-font text-[var(--muted)]">{row.hash}</span>
                    <span>·</span>
                    <span className="truncate">{row.author}</span>
                    <span>·</span>
                    <span className="tabular-nums">{row.date}</span>
                  </div>
                  {chips.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {chips.slice(0, 4).map((chip, chipIndex) => (
                        <span
                          key={`${chip.text}-${chipIndex}`}
                          className={cn(
                            'max-w-[140px] truncate rounded border px-1.5 py-0.5 text-[10px] font-medium leading-3',
                            chip.kind === 'head' && 'border-transparent bg-[var(--text-strong)] text-[var(--bg)]',
                            chip.kind === 'tag' && 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
                            chip.kind === 'remote' && 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]',
                            chip.kind === 'branch' && 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          )}
                        >
                          {chip.text}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            )
          })
        )}
      </div>
    </Card>
  )
}
