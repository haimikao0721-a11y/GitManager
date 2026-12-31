import {
  Button,
  Card,
  Input,
  Select
} from '@/components/ui'
import { RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { formatBytes, type JsonObj, type RetentionForm } from './indexUtils'

type Props = {
  en: boolean
  opsBusy: string
  diagnostics: JsonObj | null
  status: JsonObj | null
  counts: JsonObj
  grepStats: JsonObj | null
  orphanPreview: JsonObj | null
  backups: JsonObj[]
  retention: JsonObj | null
  retentionForm: RetentionForm
  setRetentionForm: (updater: (current: RetentionForm) => RetentionForm) => void
  runDeepDiagnostics: () => Promise<void>
  backupDatabase: () => Promise<void>
  scanOrphans: () => Promise<void>
  applyOrphans: () => Promise<void>
  restoreBackup: (backup: JsonObj) => Promise<void>
  saveRetention: () => Promise<void>
}

export function IndexOpsCard(props: Props) {
  const {
    en,
    opsBusy,
    diagnostics,
    status,
    counts,
    grepStats,
    orphanPreview,
    backups,
    retention,
    retentionForm,
    setRetentionForm,
    runDeepDiagnostics,
    backupDatabase,
    scanOrphans,
    applyOrphans,
    restoreBackup,
    saveRetention
  } = props

  return (
    <>
      <Card className="p-3.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Operations: diagnostics, backup, restore & retention' : '运维：诊断、备份恢复、孤儿清理与保留策略'}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => void runDeepDiagnostics()} loading={opsBusy === 'integrity'}>
              {en ? 'Integrity check' : '完整性检查'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void backupDatabase()} loading={opsBusy === 'backup'}>
              {en ? 'Backup DB' : '备份数据库'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void scanOrphans()} loading={opsBusy === 'orphans-scan'}>
              {en ? 'Scan orphans' : '扫描孤儿'}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              {[
                {
                  label: en ? 'DB / WAL' : '主库 / WAL',
                  value: `${formatBytes(Number(diagnostics?.dbSizeBytes ?? status?.dbSizeBytes ?? 0))} / ${formatBytes(Number(diagnostics?.walSizeBytes ?? status?.walSizeBytes ?? 0))}`,
                  sub: `${diagnostics?.counts?.contentFiles ?? counts.contentFiles ?? 0} content rows`
                },
                {
                  label: en ? 'Content / grep' : '正文 / grep',
                  value: `${formatBytes(Number(diagnostics?.storage?.contentBytes ?? 0))} / ${formatBytes(Number(diagnostics?.storage?.grepBytes ?? grepStats?.bytes ?? 0))}`,
                  sub: `${diagnostics?.counts?.grepDocs ?? grepStats?.count ?? 0} grep docs`
                },
                {
                  label: en ? 'Integrity' : '完整性',
                  value: diagnostics?.integrity?.ok ? (en ? 'OK' : '正常') : en ? 'Unknown' : '未检查',
                  sub: diagnostics?.integrity?.deep ? 'integrity_check' : 'quick_check'
                },
                {
                  label: en ? 'Last sweep' : '最近清理',
                  value: diagnostics?.lastSweepAt ? new Date(Number(diagnostics.lastSweepAt)).toLocaleTimeString() : '—',
                  sub: `${diagnostics?.pendingExpiry?.payloadClearedPending ?? 0} payload / ${diagnostics?.pendingExpiry?.skeletonsExpiredPending ?? 0} skeleton pending`
                }
              ].map((item) => (
                <div key={item.label} className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2.5 py-2">
                  <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">{item.label}</div>
                  <div className="mt-0.5 truncate text-xs font-semibold text-[var(--text-strong)]">{item.value}</div>
                  <div className="truncate text-[10px] text-[var(--muted)]">{item.sub}</div>
                </div>
              ))}
            </div>

            {diagnostics?.disk ? (
              <div className="text-[10px] text-[var(--muted)]">
                {en ? 'Disk free' : '磁盘可用'}: {formatBytes(Number(diagnostics.disk.freeBytes ?? 0))} / {formatBytes(Number(diagnostics.disk.totalBytes ?? 0))}
                {' · '}
                {en ? 'orphan rows' : '孤立索引行'}: {diagnostics?.storage?.orphanContentRows ?? 0}
                {' · '}
                {en ? 'events' : '事件'}: {diagnostics?.counts?.taskEvents ?? 0}
                {' · '}
                {en ? 'active slots' : '占用槽位'}: {diagnostics?.counts?.taskSlots ?? 0}
              </div>
            ) : null}

            {orphanPreview ? (
              <div className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 p-2.5 text-[11px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    {en ? 'Orphan preview: ' : '孤儿预览：'}
                    <span className="text-[var(--text-strong)]">
                      {Number(orphanPreview.orphanFileCount ?? 0)} {en ? 'generated files' : '个生成文件'} ({formatBytes(Number(orphanPreview.orphanFileBytes ?? 0))}) ·{' '}
                      {Number(orphanPreview.orphanContentRowCount ?? 0)} {en ? 'DB rows' : '条孤立索引'} ({formatBytes(Number(orphanPreview.orphanContentBytes ?? 0))})
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="danger"
                    loading={opsBusy === 'orphans-apply'}
                    disabled={
                      Number(orphanPreview.orphanFileCount ?? 0) + Number(orphanPreview.orphanContentRowCount ?? 0) === 0
                    }
                    onClick={() => void applyOrphans()}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {en ? 'Clean orphans' : '清理孤儿'}
                  </Button>
                </div>
                <div className="mt-1.5 max-h-24 space-y-0.5 overflow-y-auto text-[10px] text-[var(--muted)]">
                  {((orphanPreview.orphanFiles as JsonObj[] | undefined) ?? []).slice(0, 40).map((file) => (
                    <div key={String(file.path)} className="truncate">
                      {String(file.path)} · {formatBytes(Number(file.bytes ?? 0))}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div>
              <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wide text-[var(--faint)]">
                <span>{en ? 'Backups' : '数据库备份'}</span>
                <span>{backups.length}</span>
              </div>
              {backups.length === 0 ? (
                <div className="text-[11px] text-[var(--muted)]">
                  {en ? 'No backups yet. Click “Backup DB” to create a consistent SQLite snapshot.' : '还没有备份；点击「备份数据库」生成一致的 SQLite 快照。'}
                </div>
              ) : (
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {backups.slice(0, 8).map((backup) => {
                    const name = String(backup.name ?? '')
                    return (
                      <div key={name} className="flex items-center gap-2 rounded border border-[var(--border)] px-2 py-1 text-[10px]">
                        <span className="min-w-0 flex-1 truncate text-[var(--text)]" title={String(backup.path ?? name)}>
                          {name}
                        </span>
                        <span className="shrink-0 tabular-nums text-[var(--faint)]">{formatBytes(Number(backup.sizeBytes ?? 0))}</span>
                        <span className="shrink-0 text-[var(--faint)]">{backup.modifiedAt ? new Date(Number(backup.modifiedAt)).toLocaleString() : '—'}</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={opsBusy === `restore:${name}`}
                          onClick={() => void restoreBackup(backup)}
                        >
                          {en ? 'Restore' : '恢复'}
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2 rounded border border-[var(--border)] p-2.5">
            <div className="flex items-center justify-between">
              <div className="text-[11px] font-semibold text-[var(--text-strong)]">
                {en ? 'Retention & resource guard' : '保留策略与资源阈值'}
              </div>
              <Button size="sm" variant="primary" loading={opsBusy === 'retention'} onClick={() => void saveRetention()}>
                {en ? 'Save policy' : '保存策略'}
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[10px] text-[var(--muted)]">
              {[
                { key: 'subagentPayloadMinutes', label: en ? 'Subagent payload (min)' : '子代理载荷（分钟）' },
                { key: 'mainPayloadHours', label: en ? 'Main payload (hours)' : '主代理载荷（小时）' },
                { key: 'skeletonDays', label: en ? 'Skeleton retention (days)' : '骨架保留（天）' },
                { key: 'graceMinutes', label: en ? 'Grace before delete (min)' : '删除宽限（分钟）' },
                { key: 'maxConcurrentAgents', label: en ? 'Max concurrent agents (0=auto)' : '最大并发 Agent（0=自动）' },
                { key: 'admissionMinFreeMb', label: en ? 'Min free RAM before admit (MB, 0=auto)' : '准入最低可用内存（MB，0=自动）' },
                { key: 'taskMemoryLimitMb', label: en ? 'Task memory watchdog (MB, 0=auto)' : '任务内存看门狗（MB，0=自动）' },
                { key: 'maxTranscriptMb', label: en ? 'Max transcript per task (MB, 0=auto)' : '单任务输出上限（MB，0=自动）' },
                { key: 'openCodeOutputTokenMax', label: en ? 'OpenCode output tokens (0=131072)' : 'OpenCode 输出上限（tokens，0=131072）' },
                { key: 'subagentContextTokens', label: en ? 'Fusion worker context (0=256000)' : 'Fusion 子代理上下文（tokens，0=256000）' }
              ].map((field) => (
                <label key={field.key} className="space-y-1">
                  <span>{field.label}</span>
                  <Input
                    type="number"
                    step="any"
                    value={(retentionForm as Record<string, string>)[field.key]}
                    onChange={(event) =>
                      setRetentionForm((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    className="h-7 text-[11px]"
                  />
                </label>
              ))}
              <label className="space-y-1">
                <span>{en ? 'Profile override' : '资源档位覆盖'}</span>
                <Select
                  value={retentionForm.profileOverride}
                  onChange={(event) =>
                    setRetentionForm((current) => ({ ...current, profileOverride: event.target.value }))
                  }
                  className="h-7 text-[11px]"
                >
                  <option value="">{en ? 'Auto detect' : '自动检测'}</option>
                  <option value="low">low</option>
                  <option value="balanced">balanced</option>
                  <option value="high">high</option>
                </Select>
              </label>
            </div>
            <div className="text-[10px] leading-4 text-[var(--faint)]">
              {en
                ? `Effective: concurrency ${retention?.effectiveMaxConcurrentAgents ?? '—'}, admission ${retention?.effectiveAdmissionMinFreeMb ?? '—'} MB, watchdog ${retention?.effectiveTaskMemoryLimitMb ?? '—'} MB, transcript ${formatBytes(Number(retention?.effectiveMaxTranscriptBytes ?? 0))}, OpenCode output ${retention?.effectiveOpenCodeOutputTokenMax ?? 131072} tokens, Fusion worker context ${retention?.effectiveSubagentContextTokens ?? 256000} tokens · grep TTL fixed 24h · archived records never expire.`
                : `当前生效：并发 ${retention?.effectiveMaxConcurrentAgents ?? '—'}，内存准入 ${retention?.effectiveAdmissionMinFreeMb ?? '—'} MB，任务阈值 ${retention?.effectiveTaskMemoryLimitMb ?? '—'} MB，单任务输出 ${formatBytes(Number(retention?.effectiveMaxTranscriptBytes ?? 0))}，OpenCode 输出 ${retention?.effectiveOpenCodeOutputTokenMax ?? 131072} tokens，Fusion 子代理上下文 ${retention?.effectiveSubagentContextTokens ?? 256000} tokens · grep 固定 24h · 归档永久。`}
            </div>
          </div>
        </div>
      </Card>
    </>
  )
}
