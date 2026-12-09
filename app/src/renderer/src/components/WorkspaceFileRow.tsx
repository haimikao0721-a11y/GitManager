import type { StatusFile } from '@/types/api'
import { formatStatusFileLabel, useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Columns2, FileDiff, FileText, Trash2 } from 'lucide-react'
import { Badge, Button, Tooltip } from '@/components/ui'

export function FileRow({
  file,
  active = false,
  selected,
  onSelect,
  onSelectedChange,
  selectable = true,
  onOpenDiff,
  onOpenConflictCompare,
  onDiscard,
  onResolve,
  disabled = false
}: {
  file: StatusFile
  active?: boolean
  selected: boolean
  onSelect: () => void
  onSelectedChange: () => void
  selectable?: boolean
  onOpenDiff: () => void
  onOpenConflictCompare: () => void
  onDiscard: () => void
  onResolve: (side: 'ours' | 'theirs') => void
  disabled?: boolean
}) {
  const { language, t } = useI18n()
  const variant = file.conflicted
    ? 'danger'
    : file.untracked
      ? 'accent'
      : file.staged && !file.unstaged
        ? 'success'
        : 'warning'
  return (
    <div
      onClick={onSelect}
      className={cn(
        'group flex cursor-pointer items-center gap-2.5 px-4 py-2 transition-colors',
        active ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--panel-soft)]'
      )}
    >
      {selectable ? (
        <input
          type="checkbox"
          className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
          checked={selected}
          onClick={(event) => event.stopPropagation()}
          onChange={onSelectedChange}
          disabled={disabled}
          aria-label={t('selectFileAria', { path: file.displayPath })}
        />
      ) : (
        <span className="w-3.5 shrink-0" />
      )}
      <span className="code-font w-5 shrink-0 text-center text-[11px] font-semibold text-[var(--faint)]">
        {file.xy}
      </span>
      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs text-[var(--text)]" title={file.displayPath}>
          {file.displayPath}
        </div>
      </div>
      <Badge variant={variant}>{formatStatusFileLabel(file, language)}</Badge>
      <div
        className={cn(
          'flex shrink-0 items-center gap-0.5 transition-opacity',
          file.conflicted ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
        )}
        onClick={(event) => event.stopPropagation()}
      >
        {!file.conflicted ? (
          <Tooltip content={t('viewDiffTooltip')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('viewDiffTooltip')}
              className="h-7 w-7"
              onClick={onOpenDiff}
            >
              <FileDiff className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
        ) : null}
        {file.conflicted ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              title={t('openConflictCompareTooltip')}
              onClick={onOpenConflictCompare}
              disabled={disabled}
            >
              <Columns2 className="h-3 w-3" />
              {t('sideBySideShort')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onResolve('ours')} disabled={disabled}>
              {t('useOurs')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onResolve('theirs')} disabled={disabled}>
              {t('useTheirs')}
            </Button>
          </>
        ) : !file.staged ? (
          <Tooltip content={t('discardTooltip')}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('discardTooltip')}
              className="h-7 w-7 text-[var(--faint)] hover:text-[var(--danger)]"
              onClick={onDiscard}
              disabled={disabled}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </Tooltip>
        ) : null}
      </div>
    </div>
  )
}
