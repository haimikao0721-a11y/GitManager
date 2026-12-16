import { FileDiff, GitCommitHorizontal } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { jumpToWorkspaceFileDiff, shortOid } from '@/lib/agentGitHelpers'
import type { AgentTask, AgentTaskChangedFile } from '@/types/api'
import { Badge } from '@/components/ui'
import { cn } from '@/lib/utils'

function statusMeta(status: AgentTaskChangedFile['status']): {
  code: string
  className: string
} {
  switch (status) {
    case 'added':
      return { code: 'A', className: 'text-[var(--success)]' }
    case 'deleted':
      return { code: 'D', className: 'text-[var(--danger)]' }
    case 'renamed':
      return { code: 'R', className: 'text-[var(--accent)]' }
    case 'conflicted':
      return { code: '!', className: 'text-[var(--warning)]' }
    default:
      return { code: 'M', className: 'text-[var(--warning)]' }
  }
}

export function AgentTaskCheckpointBar({
  task,
  compact = false
}: {
  task: AgentTask
  compact?: boolean
}) {
  const { t } = useI18n()
  const checkpoint = task.gitCheckpoint
  if (!checkpoint) return null

  const baseOid = shortOid(checkpoint.baseHeadOid)
  const afterOid = shortOid(checkpoint.afterHeadOid)
  const changedFiles = checkpoint.changedFiles ?? []
  const finished = Boolean(checkpoint.completedAt)

  const handleJump = (file: AgentTaskChangedFile) => {
    const state = useAppStore.getState()
    void jumpToWorkspaceFileDiff(
      {
        selectedRepoPath: state.selectedRepoPath,
        inspectorOpen: state.inspectorOpen,
        selectRepo: state.selectRepo,
        setActivePage: state.setActivePage,
        setSelectedWorkFile: state.setSelectedWorkFile,
        setSelectedCommitHash: state.setSelectedCommitHash,
        setSelectedCommitFile: state.setSelectedCommitFile,
        setInspectorFocus: state.setInspectorFocus,
        setInspectorTab: state.setInspectorTab,
        toggleInspector: state.toggleInspector,
        setAgentDrawerOpen: state.setAgentDrawerOpen
      },
      checkpoint.repoPath || task.repoPath,
      file,
      checkpoint.headMoved ? checkpoint.afterHeadOid : undefined
    )
  }

  return (
    <div
      className={cn(
        'rounded-md border border-[var(--border)] bg-[var(--panel-soft)]/70',
        compact ? 'space-y-1.5 px-2 py-1.5' : 'space-y-1.5 px-2.5 py-2'
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
        <div className="flex min-w-0 items-center gap-1.5 text-[var(--muted)]">
          <GitCommitHorizontal className="h-3 w-3 shrink-0 text-[var(--accent)]" />
          <span className="shrink-0 font-medium text-[var(--text)]">
            {finished
              ? t('agentCheckpointModifiedFilesTitle', { count: changedFiles.length })
              : t('agentCheckpointBaselineLabel')}
          </span>
          {checkpoint.baseBranch || baseOid ? (
            <span className="code-font truncate text-[var(--faint)]">
              {checkpoint.baseBranch ? `${checkpoint.baseBranch}` : ''}
              {checkpoint.baseBranch && baseOid ? ' @ ' : ''}
              {baseOid}
            </span>
          ) : null}
        </div>
        {checkpoint.headMoved && afterOid ? (
          <Badge variant="accent" className="code-font">
            {t('agentCheckpointHeadMoved')} · {afterOid}
          </Badge>
        ) : null}
      </div>

      {finished ? (
        changedFiles.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {changedFiles.slice(0, compact ? 6 : 16).map((file) => {
              const meta = statusMeta(file.status)
              const name = file.path.split('/').pop() ?? file.path
              return (
                <button
                  key={file.path}
                  type="button"
                  title={t('agentCheckpointJumpDiffTooltip', { path: file.path })}
                  onClick={() => handleJump(file)}
                  className="focus-ring inline-flex max-w-[220px] items-center gap-1 rounded border border-[var(--border)] bg-[var(--panel-solid)] px-1.5 py-0.5 text-[10.5px] text-[var(--text)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  <span className={cn('code-font shrink-0 font-semibold', meta.className)}>
                    {meta.code}
                  </span>
                  <FileDiff className="h-2.5 w-2.5 shrink-0 text-[var(--faint)]" />
                  <span className="code-font truncate">{name}</span>
                </button>
              )
            })}
            {changedFiles.length > (compact ? 6 : 16) ? (
              <span className="inline-flex items-center px-1 text-[10px] text-[var(--faint)]">
                +{changedFiles.length - (compact ? 6 : 16)}
              </span>
            ) : null}
          </div>
        ) : (
          <div className="text-[10px] text-[var(--faint)]">{t('agentCheckpointNoChanges')}</div>
        )
      ) : null}
    </div>
  )
}
