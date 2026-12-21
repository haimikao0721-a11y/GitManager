import { useCallback, useEffect, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  CheckCircle2,
  Clock3,
  Database,
  FileText,
  FolderGit2,
  HardDrive,
  History,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import { useI18n } from '@/lib/i18n'
import { Badge, Button, Card, EmptyState, Input, Select, Spinner } from '@/components/ui'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/app'

type JsonObj = Record<string, any>

interface TimelineState {
  thread: JsonObj
  nodes: JsonObj[]
  checkpoints: JsonObj[]
  relations: JsonObj[]
}

function formatBytes(value: number): string {
  const bytes = Number(value) || 0
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatTime(value: unknown): string {
  const ms = Number(value) || 0
  if (!ms) return '—'
  return new Date(ms).toLocaleString()
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

const NODE_KIND_TONE: Record<string, string> = {
  task_start: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  task_end: 'bg-[var(--panel-soft)] text-[var(--text)]',
  checkpoint: 'bg-[var(--success-soft)] text-[var(--success)]',
  restore: 'bg-[var(--warning-soft)] text-[var(--warning)]',
  permission: 'bg-[var(--warning-soft)] text-[var(--warning)]',
  compaction: 'bg-[var(--panel-soft)] text-[var(--muted)]'
}

export function IndexPanel() {
  const { language } = useI18n()
  const en = language === 'en'
  const toast = useAppStore((state) => state.toast)
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<JsonObj | null>(null)
  const [threads, setThreads] = useState<JsonObj[]>([])
  const [tasks, setTasks] = useState<JsonObj[]>([])
  const [artifacts, setArtifacts] = useState<JsonObj[]>([])
  const [assets, setAssets] = useState<JsonObj[]>([])
  const [grepStats, setGrepStats] = useState<JsonObj | null>(null)
  const [retention, setRetention] = useState<JsonObj | null>(null)
  const [diagnostics, setDiagnostics] = useState<JsonObj | null>(null)
  const [backups, setBackups] = useState<JsonObj[]>([])
  const [orphanPreview, setOrphanPreview] = useState<JsonObj | null>(null)
  const [opsBusy, setOpsBusy] = useState('')
  const [retentionForm, setRetentionForm] = useState({
    subagentPayloadMinutes: '30',
    mainPayloadHours: '48',
    skeletonDays: '30',
    graceMinutes: '10',
    maxConcurrentAgents: '0',
    admissionMinFreeMb: '0',
    taskMemoryLimitMb: '0',
    profileOverride: ''
  })
  const [globalState, setGlobalState] = useState<JsonObj | null>(null)
  const [timeline, setTimeline] = useState<TimelineState | null>(null)
  const [busyKey, setBusyKey] = useState('')
  const [taskFilter, setTaskFilter] = useState('all')
  const [taskBusy, setTaskBusy] = useState('')
  const [taskViewer, setTaskViewer] = useState<{
    task: JsonObj
    kind: 'output' | 'prompt' | 'thought'
    content: string
    available: boolean
    size: number
    truncated: boolean
  } | null>(null)
  const [artifactKind, setArtifactKind] = useState('all')
  const [checkpointResult, setCheckpointResult] = useState<JsonObj | null>(null)
  const [compareResult, setCompareResult] = useState<JsonObj | null>(null)
  const [restoreResult, setRestoreResult] = useState<JsonObj | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [
        statusRes,
        threadsRes,
        tasksRes,
        artifactsRes,
        assetsRes,
        grepRes,
        retentionRes,
        globalRes,
        diagnosticsRes,
        backupsRes
      ] = await Promise.all([
        window.api.invoke<JsonObj>('agent.index.status', {}),
        window.api.invoke<JsonObj>('agent.thread.list', { includeArchived: true, limit: 100 }),
        window.api.invoke<JsonObj>('agent.task.list', { includeArchived: true, limit: 160 }),
        window.api.invoke<JsonObj>('agent.artifact.list', { includeArchived: true, limit: 150 }),
        window.api.invoke<JsonObj>('agent.asset.list', { includeArchived: true, limit: 150 }),
        window.api.invoke<JsonObj>('agent.grep.stats', {}),
        window.api.invoke<JsonObj>('agent.retention.get', {}),
        window.api.invoke<JsonObj>('agent.globalState.get', {}),
        window.api.invoke<JsonObj>('agent.index.diagnostics', {}),
        window.api.invoke<JsonObj>('agent.index.backups', {})
      ])
      setStatus(statusRes)
      setThreads(threadsRes.threads ?? [])
      setTasks(tasksRes.tasks ?? [])
      setArtifacts(artifactsRes.artifacts ?? [])
      setAssets(assetsRes.assets ?? [])
      setGrepStats(grepRes)
      const nextRetention = (retentionRes.retention as JsonObj) ?? null
      setRetention(nextRetention)
      if (nextRetention) {
        setRetentionForm({
          subagentPayloadMinutes: String(Math.round(Number(nextRetention.subagentPayloadMs ?? 0) / 60000)),
          mainPayloadHours: String(Number((Number(nextRetention.mainPayloadMs ?? 0) / 3600000).toFixed(1))),
          skeletonDays: String(Number((Number(nextRetention.skeletonMs ?? 0) / 86400000).toFixed(1))),
          graceMinutes: String(Math.round(Number(nextRetention.graceMs ?? 0) / 60000)),
          maxConcurrentAgents: String(Number(nextRetention.maxConcurrentAgents ?? 0)),
          admissionMinFreeMb: String(Number(nextRetention.admissionMinFreeMb ?? 0)),
          taskMemoryLimitMb: String(Number(nextRetention.taskMemoryLimitMb ?? 0)),
          profileOverride: String(nextRetention.profileOverride ?? '')
        })
      }
      setGlobalState(globalRes)
      setDiagnostics(diagnosticsRes)
      setBackups(backupsRes.backups ?? [])
    } catch (error) {
      toast('error', en ? 'Failed to load index' : '索引数据加载失败', errorText(error))
    } finally {
      setLoading(false)
    }
  }, [en, toast])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const recallTimeline = useCallback(
    async (thread: JsonObj) => {
      setBusyKey(`timeline:${thread.id}`)
      try {
        const [timelineRes, detailRes] = await Promise.all([
          window.api.invoke<JsonObj>('agent.thread.timeline', {
            id: thread.id,
            limit: 300
          }),
          window.api.invoke<JsonObj>('agent.thread.get', { id: thread.id })
        ])
        setTimeline({
          thread: (detailRes.thread as JsonObj) ?? thread,
          nodes: (timelineRes.nodes as JsonObj[]) ?? [],
          checkpoints: (detailRes.checkpoints as JsonObj[]) ?? [],
          relations: (timelineRes.relations as JsonObj[]) ?? []
        })
        setCheckpointResult(null)
        setRestoreResult(null)
      } catch (error) {
        toast('error', en ? 'Timeline failed' : '时间线加载失败', errorText(error))
      } finally {
        setBusyKey('')
      }
    },
    [en, toast]
  )

  const setThreadArchived = async (thread: JsonObj, archived: boolean) => {
    setBusyKey(`archive:${thread.id}`)
    try {
      await window.api.invoke(
        archived ? 'agent.thread.archive' : 'agent.thread.unarchive',
        { id: thread.id }
      )
      toast(
        'success',
        archived ? (en ? 'Thread archived' : '会话已归档') : en ? 'Thread unarchived' : '会话已取消归档',
        thread.title || thread.id
      )
      await refresh()
      if (timeline?.thread.id === thread.id) {
        setTimeline((current) => (current ? { ...current, thread: { ...current.thread, archivedAt: archived ? Date.now() : null } } : current))
      }
    } catch (error) {
      toast('error', en ? 'Archive failed' : '归档操作失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const deleteThread = async (thread: JsonObj) => {
    const archived = Boolean(thread.archivedAt)
    if (
      !archived &&
      !window.confirm(
        en
          ? `Delete thread and its indexed skeleton records?\n${thread.title || thread.id}`
          : `删除该会话及其索引中的骨架记录？\n${thread.title || thread.id}`
      )
    ) {
      return
    }
    setBusyKey(`delete:${thread.id}`)
    try {
      try {
        await window.api.invoke('agent.thread.delete', { id: thread.id })
      } catch (firstError) {
        if (!archived || !window.confirm(en ? 'Archived thread requires permanent force delete. Continue?' : '已归档会话需要强制永久删除，继续？')) {
          throw firstError
        }
        await window.api.invoke('agent.thread.delete', { id: thread.id, force: true })
      }
      toast('success', en ? 'Thread deleted' : '会话已删除', thread.id)
      if (timeline?.thread.id === thread.id) setTimeline(null)
      await refresh()
    } catch (error) {
      toast('error', en ? 'Delete failed' : '删除失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const restoreNode = async (node: JsonObj) => {
    setBusyKey(`restore-node:${node.id}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.node.restore', { nodeId: node.id })
      toast(
        'success',
        en ? 'Forked from node' : '已从节点恢复分支',
        `${res.threadId ?? ''}`
      )
      await refresh()
      if (timeline) await recallTimeline({ ...timeline.thread, id: res.threadId ?? timeline.thread.id })
    } catch (error) {
      toast('error', en ? 'Node restore failed' : '节点恢复失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const rollbackNode = async (node: JsonObj) => {
    if (
      !window.confirm(
        en
          ? `Rollback to node ${node.id} in a new worktree/branch using its associated checkpoint?`
          : `从节点 ${node.id} 使用关联检查点回滚到新的 worktree/分支？`
      )
    ) {
      return
    }
    setBusyKey(`rollback-node:${node.id}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.checkpoint.rollback', { nodeId: node.id })
      setRestoreResult(res)
      setCompareResult(null)
      toast(
        'success',
        en ? 'Rollback worktree created' : '回滚 worktree 已创建',
        `${String(res.branch ?? '')} · ${String(res.worktreePath ?? '')}`
      )
      await refresh()
    } catch (error) {
      toast('error', en ? 'Rollback failed' : '回滚失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const validateCheckpoint = async (checkpoint: JsonObj) => {
    setBusyKey(`validate:${checkpoint.id}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.checkpoint.validate', {
        checkpointId: checkpoint.id
      })
      setCheckpointResult(res)
      const failedChecks = (res.checks as JsonObj[] | undefined)?.filter((check) => !check.ok) ?? []
      if (res.valid) {
        toast(
          'success',
          en ? 'Checkpoint valid' : '检查点校验通过',
          en
            ? `baseline ${String(res.baseHeadOid ?? '').slice(0, 10)} · ${res.snapshotFileCount ?? 0} file snapshots`
            : `基线 ${String(res.baseHeadOid ?? '').slice(0, 10)} · ${res.snapshotFileCount ?? 0} 个文件快照`
        )
      } else {
        toast(
          'info',
          en ? 'Checkpoint has issues' : '检查点存在问题',
          failedChecks.map((check) => `${check.id}: ${check.detail}`).join('; ')
        )
      }
    } catch (error) {
      toast('error', en ? 'Checkpoint validation failed' : '检查点校验失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const compareCheckpoint = async (checkpoint: JsonObj) => {
    setBusyKey(`compare:${checkpoint.id}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.checkpoint.compare', {
        fromCheckpointId: checkpoint.id
      })
      setCompareResult(res)
      setCheckpointResult(null)
      const count = Number(res.changedFileCount ?? 0)
      toast(
        'info',
        en ? 'Checkpoint compared' : '检查点对比完成',
        en
          ? `${String(res.mode ?? '')} · ${count} file(s) differ${res.patchChanged ? ' · patches differ' : ''}`
          : `${String(res.mode ?? '')} · ${count} 个文件不同${res.patchChanged ? ' · 补丁有差异' : ''}`
      )
    } catch (error) {
      toast('error', en ? 'Checkpoint compare failed' : '检查点对比失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const restoreCheckpoint = async (checkpoint: JsonObj) => {
    if (
      !window.confirm(
        en
          ? `Restore ${checkpoint.id} into a new worktree/branch?`
          : `将检查点 ${checkpoint.id} 恢复到新的 worktree/分支？`
      )
    ) {
      return
    }
    setBusyKey(`restore:${checkpoint.id}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.checkpoint.restore', {
        checkpointId: checkpoint.id,
        applySnapshots: true
      })
      setRestoreResult(res)
      setCompareResult(null)
      toast(
        'success',
        en ? 'Checkpoint restored to worktree' : '检查点已恢复到 worktree',
        `${res.branch ?? ''} · ${res.worktreePath ?? ''}`
      )
      await refresh()
    } catch (error) {
      toast('error', en ? 'Checkpoint restore failed' : '检查点恢复失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const archiveArtifact = async (artifact: JsonObj, archived: boolean) => {
    setBusyKey(`artifact-archive:${artifact.id}`)
    try {
      await window.api.invoke(
        archived ? 'agent.artifact.unarchive' : 'agent.artifact.archive',
        { id: artifact.id }
      )
      toast(
        'success',
        archived ? (en ? 'Artifact archived' : '产物已归档') : en ? 'Artifact unarchived' : '产物已取消归档',
        artifact.title || artifact.id
      )
      await refresh()
    } catch (error) {
      toast('error', en ? 'Archive failed' : '归档失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const deleteArtifact = async (artifact: JsonObj) => {
    const archived = Boolean(artifact.archivedAt)
    if (!window.confirm(en ? `Delete artifact? ${artifact.id}` : `删除产物？${artifact.id}`)) return
    setBusyKey(`artifact-delete:${artifact.id}`)
    try {
      try {
        await window.api.invoke('agent.artifact.delete', { id: artifact.id })
      } catch (firstError) {
        if (!archived) throw firstError
        await window.api.invoke('agent.artifact.delete', { id: artifact.id, force: true })
      }
      toast('success', en ? 'Artifact deleted' : '产物已删除', artifact.id)
      await refresh()
    } catch (error) {
      toast('error', en ? 'Delete failed' : '删除失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const archiveAsset = async (asset: JsonObj, archived: boolean) => {
    setBusyKey(`asset-archive:${asset.id}`)
    try {
      await window.api.invoke('agent.record.archive', {
        entityType: 'asset',
        id: asset.id,
        archived
      })
      toast(
        'success',
        archived ? (en ? 'Source asset archived' : '源数据索引已归档') : en ? 'Source asset unarchived' : '源数据索引已取消归档',
        asset.relPath || asset.id
      )
      await refresh()
    } catch (error) {
      toast('error', en ? 'Archive failed' : '归档失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const deleteAsset = async (asset: JsonObj) => {
    const archived = Boolean(asset.archivedAt)
    if (
      !window.confirm(
        en
          ? 'Delete source asset index row? The original file is NOT deleted.'
          : '删除源数据索引行？（不会删除原始文件）'
      )
    ) {
      return
    }
    setBusyKey(`asset-delete:${asset.id}`)
    try {
      try {
        await window.api.invoke('agent.record.delete', { entityType: 'asset', id: asset.id })
      } catch (firstError) {
        if (!archived) throw firstError
        await window.api.invoke('agent.record.delete', {
          entityType: 'asset',
          id: asset.id,
          force: true
        })
      }
      toast('success', en ? 'Asset index removed' : '源数据索引已删除', asset.id)
      await refresh()
    } catch (error) {
      toast('error', en ? 'Delete failed' : '删除失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const runSweep = async () => {
    setBusyKey('sweep')
    try {
      const res = await window.api.invoke<JsonObj>('agent.index.sweep', {})
      const r = (res.result as JsonObj) ?? {}
      toast(
        'success',
        en ? 'Sweep complete' : '过期清理完成',
        en
          ? `payload=${r.payloadCleared ?? 0}, tasks=${r.tasksDeleted ?? 0}, grep=${r.grepDocsDeleted ?? 0}, files=${r.filesDeleted ?? 0}`
          : `载荷=${r.payloadCleared ?? 0}，任务=${r.tasksDeleted ?? 0}，grep=${r.grepDocsDeleted ?? 0}，文件=${r.filesDeleted ?? 0}`
      )
      await refresh()
      if (timeline) {
        await recallTimeline(timeline.thread)
      }
    } catch (error) {
      toast('error', en ? 'Sweep failed' : '清理失败', errorText(error))
    } finally {
      setBusyKey('')
    }
  }

  const readTaskTranscript = async (task: JsonObj, kind: 'output' | 'prompt' | 'thought') => {
    const taskId = String(task.id ?? '')
    if (!taskId) return
    setTaskBusy(`${taskId}:${kind}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.task.transcript', {
        taskId,
        kind,
        offset: 0,
        limit: 64 * 1024
      })
      setTaskViewer({
        task,
        kind,
        content: String(res.content ?? ''),
        available: Boolean(res.available),
        size: Number(res.size ?? 0),
        truncated: Boolean(res.truncated)
      })
    } catch (error) {
      toast('error', en ? 'Failed to read task content' : '读取任务内容失败', errorText(error))
    } finally {
      setTaskBusy('')
    }
  }

  const saveRetention = async () => {
    setOpsBusy('retention')
    try {
      const subMinutes = Number(retentionForm.subagentPayloadMinutes)
      const mainHours = Number(retentionForm.mainPayloadHours)
      const skeletonDays = Number(retentionForm.skeletonDays)
      const graceMinutes = Number(retentionForm.graceMinutes)
      if (
        !Number.isFinite(subMinutes) || subMinutes <= 0 ||
        !Number.isFinite(mainHours) || mainHours <= 0 ||
        !Number.isFinite(skeletonDays) || skeletonDays <= 0 ||
        !Number.isFinite(graceMinutes) || graceMinutes < 0
      ) {
        toast('error', en ? 'Invalid retention values' : '保留参数无效', en ? 'Payload/skeleton values must be positive; grace must be >= 0.' : '载荷/骨架时间必须大于 0，宽限期不能为负。')
        return
      }
      await window.api.invoke('agent.retention.set', {
        subagentPayloadMs: Math.round(subMinutes * 60000),
        mainPayloadMs: Math.round(mainHours * 3600000),
        skeletonMs: Math.round(skeletonDays * 86400000),
        graceMs: Math.round(graceMinutes * 60000),
        maxConcurrentAgents: Math.max(0, Math.round(Number(retentionForm.maxConcurrentAgents) || 0)),
        admissionMinFreeMb: Math.max(0, Math.round(Number(retentionForm.admissionMinFreeMb) || 0)),
        taskMemoryLimitMb: Math.max(0, Math.round(Number(retentionForm.taskMemoryLimitMb) || 0)),
        profileOverride: retentionForm.profileOverride
      })
      toast('success', en ? 'Retention policy saved' : '保留策略已保存', en ? 'Applied to new sweeps and future task records.' : '将应用于后续清理与新任务记录。')
      await refresh()
    } catch (error) {
      toast('error', en ? 'Save failed' : '保存失败', errorText(error))
    } finally {
      setOpsBusy('')
    }
  }

  const runDeepDiagnostics = async () => {
    setOpsBusy('integrity')
    try {
      const res = await window.api.invoke<JsonObj>('agent.index.diagnostics', { deep: true })
      setDiagnostics(res)
      const ok = Boolean(res.integrity?.ok)
      toast(
        ok ? 'success' : 'error',
        ok ? (en ? 'Integrity check passed' : '完整性检查通过') : en ? 'Integrity check issues' : '完整性检查异常',
        ok ? (en ? 'SQLite integrity_check returned ok.' : 'SQLite integrity_check 返回 ok。') : JSON.stringify(res.integrity?.messages ?? [])
      )
    } catch (error) {
      toast('error', en ? 'Integrity check failed' : '完整性检查失败', errorText(error))
    } finally {
      setOpsBusy('')
    }
  }

  const backupDatabase = async () => {
    setOpsBusy('backup')
    try {
      const res = await window.api.invoke<JsonObj>('agent.index.backup', {})
      const b = (res.backup as JsonObj) ?? {}
      toast(
        'success',
        en ? 'Database backup created' : '数据库备份完成',
        `${String(b.name ?? '')} · ${formatBytes(Number(b.sizeBytes ?? 0))}`
      )
      setOrphanPreview(null)
      await refresh()
    } catch (error) {
      toast('error', en ? 'Backup failed' : '备份失败', errorText(error))
    } finally {
      setOpsBusy('')
    }
  }

  const restoreBackup = async (backup: JsonObj) => {
    const name = String(backup.name ?? '')
    if (
      !window.confirm(
        en
          ? `Restore database from backup "${name}"?\nThe current database will be snapshotted to backups/pre-restore-*.db first.`
          : `从备份「${name}」恢复数据库？\n恢复前会先自动备份当前数据库到 backups/pre-restore-*.db。`
      )
    ) {
      return
    }
    setOpsBusy(`restore:${name}`)
    try {
      const res = await window.api.invoke<JsonObj>('agent.index.restore', {
        path: String(backup.path ?? name),
        confirm: true
      })
      toast(
        'success',
        en ? 'Database restored' : '数据库已恢复',
        en ? `Pre-restore backup: ${String(res.preRestoreBackup ?? '')}` : `恢复前备份：${String(res.preRestoreBackup ?? '')}`
      )
      setTaskViewer(null)
      setTimeline(null)
      setOrphanPreview(null)
      await refresh()
    } catch (error) {
      toast('error', en ? 'Restore failed' : '恢复失败', errorText(error))
    } finally {
      setOpsBusy('')
    }
  }

  const scanOrphans = async () => {
    setOpsBusy('orphans-scan')
    try {
      const res = await window.api.invoke<JsonObj>('agent.index.orphans', { apply: false })
      setOrphanPreview(res)
      toast(
        'info',
        en ? 'Orphan scan complete' : '孤儿文件扫描完成',
        en
          ? `${res.orphanFileCount ?? 0} files (${formatBytes(Number(res.orphanFileBytes ?? 0))}), ${res.orphanContentRowCount ?? 0} DB rows`
          : `${res.orphanFileCount ?? 0} 个文件（${formatBytes(Number(res.orphanFileBytes ?? 0))}），${res.orphanContentRowCount ?? 0} 条孤立索引`
      )
    } catch (error) {
      toast('error', en ? 'Orphan scan failed' : '孤儿扫描失败', errorText(error))
    } finally {
      setOpsBusy('')
    }
  }

  const applyOrphans = async () => {
    const count = Number(orphanPreview?.orphanFileCount ?? 0) + Number(orphanPreview?.orphanContentRowCount ?? 0)
    if (!count) {
      toast('info', en ? 'Nothing to clean' : '没有可清理项目', '')
      return
    }
    if (
      !window.confirm(
        en
          ? `Delete ${count} orphaned generated files/index rows? Source assets and originals are never touched.`
          : `删除 ${count} 个孤儿生成文件/索引行？不会触碰源数据与原始文件。`
      )
    ) {
      return
    }
    setOpsBusy('orphans-apply')
    try {
      const res = await window.api.invoke<JsonObj>('agent.index.orphans', { apply: true })
      toast(
        'success',
        en ? 'Orphans cleaned' : '孤儿清理完成',
        en
          ? `deleted ${res.deletedFiles ?? 0} files / ${res.deletedContentRows ?? 0} rows (${formatBytes(Number(res.deletedBytes ?? 0))})`
          : `已删除 ${res.deletedFiles ?? 0} 个文件 / ${res.deletedContentRows ?? 0} 条索引（${formatBytes(Number(res.deletedBytes ?? 0))}）`
      )
      setOrphanPreview(null)
      await refresh()
    } catch (error) {
      toast('error', en ? 'Orphan cleanup failed' : '孤儿清理失败', errorText(error))
    } finally {
      setOpsBusy('')
    }
  }

  const counts = (status?.counts as JsonObj) ?? {}
  const profile = (status?.resourceProfile as JsonObj) ?? {}
  const filteredTasks = tasks.filter((task) => {
    const taskStatus = String(task.status ?? '')
    if (taskFilter === 'all') return true
    if (taskFilter === 'running') {
      return ['queued', 'starting', 'running', 'waiting_permission'].includes(taskStatus)
    }
    if (taskFilter === 'skeleton') return task.payloadState === 'skeleton'
    if (taskFilter === 'archived') return Boolean(task.archivedAt)
    if (taskFilter === 'failed') return taskStatus === 'failed' || taskStatus === 'cancelled'
    return taskStatus === taskFilter
  })
  const filteredArtifacts =
    artifactKind === 'all'
      ? artifacts
      : artifacts.filter((artifact) => artifact.kind === artifactKind)
  const artifactKinds = Array.from(new Set(artifacts.map((artifact) => String(artifact.kind ?? ''))))
    .filter(Boolean)
    .sort()

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-[var(--accent)]" />
            <h2 className="text-sm font-semibold text-[var(--text-strong)]">
              {en ? 'Agent Index, Archive & Checkpoints' : 'Agent 索引、归档与检查点'}
            </h2>
          </div>
          <p className="mt-1 text-[11px] leading-5 text-[var(--muted)]">
            {en
              ? 'SQLite metadata index for threads, nodes, shared contexts, artifacts, source assets and the 24h grep cache. Large payloads stay on the filesystem.'
              : 'SQLite 索引线程、节点、共享上下文、产物、源数据与 24 小时 grep 缓存；大正文与多媒体保留在文件系统。'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => void refresh()} disabled={loading}>
            {loading ? <Spinner /> : <RefreshCw className="h-3.5 w-3.5" />}
            {en ? 'Refresh' : '刷新'}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void runSweep()} loading={busyKey === 'sweep'}>
            <Clock3 className="h-3.5 w-3.5" />
            {en ? 'Sweep expired' : '清理过期数据'}
          </Button>
        </div>
      </div>

      <Card className="grid grid-cols-2 gap-px overflow-hidden bg-[var(--border)] md:grid-cols-4 xl:grid-cols-7">
        {[
          { label: en ? 'Threads' : '会话', value: counts.threads ?? 0, sub: `archived ${counts.archivedThreads ?? 0}` },
          { label: en ? 'Tasks' : '任务', value: counts.tasks ?? 0, sub: `archived ${counts.archivedTasks ?? 0}` },
          { label: en ? 'Nodes' : '节点', value: counts.nodes ?? 0, sub: 'timeline' },
          { label: en ? 'Artifacts' : '产物', value: counts.artifacts ?? 0, sub: `archived ${counts.archivedArtifacts ?? 0}` },
          { label: en ? 'Source assets' : '源数据', value: counts.sourceAssets ?? 0, sub: 'path/hash only' },
          { label: en ? 'Grep docs' : 'Grep 缓存', value: grepStats?.count ?? 0, sub: formatBytes(Number(grepStats?.bytes ?? 0)) },
          { label: en ? 'Content files' : '内容文件', value: counts.contentFiles ?? 0, sub: formatBytes(Number(grepStats?.bytes ?? 0)) }
        ].map((item) => (
          <div key={item.label} className="bg-[var(--panel)] px-3 py-2.5">
            <div className="text-[10px] uppercase tracking-wide text-[var(--faint)]">{item.label}</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-[var(--text-strong)]">
              {item.value}
            </div>
            <div className="truncate text-[10px] text-[var(--muted)]">{item.sub}</div>
          </div>
        ))}
      </Card>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Card className="p-3.5 text-[11px] leading-5">
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <HardDrive className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Storage & resource profile' : '存储与资源档位'}
          </div>
          <div className="break-all text-[var(--muted)]">
            <div><span className="text-[var(--faint)]">DB:</span> {String(status?.dbPath ?? '')}</div>
            <div><span className="text-[var(--faint)]">Global state:</span> {String(globalState?.path ?? '')}</div>
            <div>
              <span className="text-[var(--faint)]">Tier:</span> {String(profile.tier ?? '—')} · concurrency {String(profile.maxConcurrentAgents ?? '—')} · tail {formatBytes(Number(profile.outputTailBytes ?? 0))}
            </div>
            <div>
              <span className="text-[var(--faint)]">RAM:</span> {String(profile.availRamMb ?? '—')} / {String(profile.totalRamMb ?? '—')} MB available · VRAM {String(profile.vramMb ?? '—')} MB
            </div>
            {status?.process ? (
              <div>
                <span className="text-[var(--faint)]">Core working set:</span> {String(status.process.workingSetMb ?? '—')} MB
              </div>
            ) : null}
          </div>
        </Card>
        <Card className="p-3.5 text-[11px] leading-5">
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Retention policy' : '保留与过期策略'}
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[var(--muted)]">
            <span>Subagent payload</span><span className="tabular-nums">{(Number(retention?.subagentPayloadMs ?? 0) / 60000).toFixed(0)} min</span>
            <span>Main payload</span><span className="tabular-nums">{(Number(retention?.mainPayloadMs ?? 0) / 3600000).toFixed(1)} h</span>
            <span>Skeleton</span><span className="tabular-nums">{(Number(retention?.skeletonMs ?? 0) / 86400000).toFixed(1)} d</span>
            <span>Grace</span><span className="tabular-nums">{(Number(retention?.graceMs ?? 0) / 60000).toFixed(0)} min</span>
            <span>Grep TTL</span><span className="tabular-nums">24 h forced</span>
            <span>Grep quota</span><span className="tabular-nums">{formatBytes(Number(retention?.grepQuotaBytes ?? 0))}</span>
          </div>
        </Card>
        <Card className="p-3.5 text-[11px] leading-5">
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <History className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Hosts & global state' : '宿主与全局状态'}
          </div>
          <div className="space-y-0.5 text-[var(--muted)]">
            {(status?.hosts as JsonObj[] | undefined)?.map((host) => (
              <div key={String(host.hostId)} className="flex items-center justify-between gap-2">
                <span className="truncate">
                  {String(host.kind ?? '')} · {String(host.hostId ?? '').slice(0, 18)}
                </span>
                <Badge variant={host.self ? 'accent' : host.active ? 'success' : 'muted'}>
                  {host.self ? (en ? 'self' : '当前') : host.active ? (en ? 'active' : '活跃') : en ? 'stale' : '过期'}
                </Badge>
              </div>
            ))}
            <div className="pt-1 text-[10px] text-[var(--faint)]">
              {en ? 'Recent indexed threads' : '近期索引会话'}: {(globalState?.state?.recentThreads as JsonObj[] | undefined)?.length ?? 0} · grep expires in 24h
            </div>
          </div>
        </Card>
      </div>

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
                { key: 'taskMemoryLimitMb', label: en ? 'Task memory watchdog (MB, 0=auto)' : '任务内存看门狗（MB，0=自动）' }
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
                ? `Effective: concurrency ${retention?.effectiveMaxConcurrentAgents ?? '—'}, admission ${retention?.effectiveAdmissionMinFreeMb ?? '—'} MB, watchdog ${retention?.effectiveTaskMemoryLimitMb ?? '—'} MB · grep TTL fixed 24h · archived records never expire.`
                : `当前生效：并发 ${retention?.effectiveMaxConcurrentAgents ?? '—'}，内存准入 ${retention?.effectiveAdmissionMinFreeMb ?? '—'} MB，任务阈值 ${retention?.effectiveTaskMemoryLimitMb ?? '—'} MB · grep 固定 24h · 归档永久。`}
            </div>
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <FolderGit2 className="h-3.5 w-3.5 text-[var(--accent)]" />
              {en ? 'Threads & sessions' : '会话与线程'}
            </div>
            <span className="text-[10px] text-[var(--faint)]">{threads.length}</span>
          </div>
          {threads.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Database className="h-5 w-5" />}
                title={en ? 'No indexed threads yet' : '还没有索引会话'}
                description={en ? 'Run an ACP task or sync a context snapshot to populate the index.' : '运行 ACP 任务或同步上下文快照后会出现在这里。'}
              />
            </div>
          ) : (
            <div className="max-h-[520px] divide-y divide-[var(--border)] overflow-y-auto">
              {threads.map((thread) => {
                const id = String(thread.id ?? '')
                const archived = Boolean(thread.archivedAt)
                const active = timeline?.thread.id === id
                return (
                  <div key={id} className={cn('px-3.5 py-2.5 transition-colors', active && 'bg-[var(--accent-soft)]/50')}>
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onClick={() => void recallTimeline(thread)}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-[var(--text-strong)]">
                            {thread.title || id}
                          </span>
                          {archived ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">
                          {thread.repoPath || '—'} · {id}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--faint)]">
                          <span>{thread.taskCount ?? 0} {en ? 'tasks' : '任务'}</span>
                          <span>· {thread.nodeCount ?? 0} {en ? 'nodes' : '节点'}</span>
                          <span>· {thread.artifactCount ?? 0} {en ? 'artifacts' : '产物'}</span>
                          <span>· {formatTime(thread.lastActivityAt)}</span>
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          title={en ? 'Open timeline' : '查看时间线'}
                          onClick={() => void recallTimeline(thread)}
                          loading={busyKey === `timeline:${id}`}
                        >
                          <History className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          title={archived ? (en ? 'Unarchive' : '取消归档') : en ? 'Archive' : '归档'}
                          onClick={() => void setThreadArchived(thread, !archived)}
                          loading={busyKey === `archive:${id}`}
                        >
                          {archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          title={en ? 'Delete' : '删除'}
                          onClick={() => void deleteThread(thread)}
                          loading={busyKey === `delete:${id}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
              <History className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span className="truncate">
                {timeline ? timeline.thread.title || timeline.thread.id : en ? 'Timeline & checkpoints' : '时间线与检查点'}
              </span>
            </div>
            {timeline ? (
              <Badge variant={timeline.thread.archivedAt ? 'warning' : 'outline'}>
                {timeline.nodes.length} {en ? 'nodes' : '节点'} · {timeline.checkpoints.length} {en ? 'checkpoints' : '检查点'}
              </Badge>
            ) : null}
          </div>
          {!timeline ? (
            <div className="flex min-h-[220px] items-center justify-center p-6 text-xs text-[var(--muted)]">
              {en ? 'Select a thread to inspect its node timeline and checkpoints.' : '选择左侧会话查看节点时间线与检查点。'}
            </div>
          ) : (
            <div className="max-h-[620px] overflow-y-auto">
              <div className="border-b border-[var(--border)] p-3">
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                  {en ? 'Node timeline' : '节点时间线'}
                </div>
                <div className="space-y-1.5">
                  {timeline.nodes.map((node) => (
                    <div key={String(node.id)} className="rounded border border-[var(--border)] bg-[var(--panel-soft)]/40 px-2.5 py-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', NODE_KIND_TONE[String(node.kind)] ?? 'bg-[var(--panel-soft)] text-[var(--muted)]')}>
                              {String(node.kind ?? '')}
                            </span>
                            <span className="text-[11px] font-medium text-[var(--text-strong)]">
                              {node.title || node.id}
                            </span>
                            {node.alias ? <Badge variant="outline">@{String(node.alias)}</Badge> : null}
                            {node.model ? <Badge variant="muted">{String(node.model)}</Badge> : null}
                          </div>
                          {node.summary ? (
                            <div className="mt-1 line-clamp-2 text-[10px] leading-4 text-[var(--muted)]">
                              {String(node.summary)}
                            </div>
                          ) : null}
                          <div className="mt-0.5 text-[10px] text-[var(--faint)]">
                            {formatTime(node.createdAt)}
                            {node.checkpointId ? ` · ${node.checkpointId}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-0.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            title={en ? 'Fork from this node' : '从此节点 Fork 新会话'}
                            onClick={() => void restoreNode(node)}
                            loading={busyKey === `restore-node:${node.id}`}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            title={
                              en
                                ? 'Rollback to this node in a new worktree/branch (using its associated checkpoint)'
                                : '从此节点回滚到新的 worktree/分支（使用关联检查点）'
                            }
                            onClick={() => void rollbackNode(node)}
                            loading={busyKey === `rollback-node:${node.id}`}
                          >
                            <FolderGit2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                    {en ? 'Git checkpoints' : 'Git 检查点'}
                  </div>
                  {checkpointResult ? (
                    <Badge variant={checkpointResult.valid ? 'success' : 'danger'}>
                      {checkpointResult.valid ? (en ? 'valid' : '校验有效') : en ? 'invalid' : '校验失败'}
                    </Badge>
                  ) : null}
                </div>
                {timeline.checkpoints.length === 0 ? (
                  <div className="text-[11px] text-[var(--faint)]">
                    {en ? 'No checkpoint synced for this thread yet. Agent tasks with Git checkpoints sync automatically.' : '该会话还没有检查点；带 Git 检查点的 Agent 任务会自动同步。'}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {timeline.checkpoints.map((checkpoint) => (
                      <div key={String(checkpoint.id)} className="rounded border border-[var(--border)] px-2.5 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 text-[11px]">
                            <div className="truncate font-medium text-[var(--text-strong)]">
                              {String(checkpoint.gitBranch || '—')} @ {String(checkpoint.gitHeadOid || '—').slice(0, 10)}
                            </div>
                            <div className="text-[10px] text-[var(--muted)]">
                              {formatTime(checkpoint.createdAt)} · {checkpoint.restoreAvailable ? (en ? 'restore available' : '可恢复') : en ? 'payload expired' : '载荷已过期'} · {String(checkpoint.id)}
                            </div>
                          </div>
                          <div className="flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void validateCheckpoint(checkpoint)}
                              loading={busyKey === `validate:${checkpoint.id}`}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              {en ? 'Validate' : '校验'}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void compareCheckpoint(checkpoint)}
                              loading={busyKey === `compare:${checkpoint.id}`}
                            >
                              <History className="h-3.5 w-3.5" />
                              {en ? 'Compare' : '对比'}
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!checkpoint.restoreAvailable}
                              onClick={() => void restoreCheckpoint(checkpoint)}
                              loading={busyKey === `restore:${checkpoint.id}`}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              {en ? 'Restore' : '恢复'}
                            </Button>
                          </div>
                        </div>
                        {(checkpointResult as JsonObj | null)?.checkpointId === checkpoint.id ? (
                          <div className="mt-1.5 rounded bg-[var(--panel-soft)] p-1.5 text-[10px] text-[var(--muted)]">
                            {(((checkpointResult as JsonObj).checks as JsonObj[] | undefined) ?? []).map((check) => (
                              <div key={String(check.id)} className={check.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'}>
                                {check.ok ? '✓' : '✗'} {String(check.id)}: {String(check.detail ?? '')}
                              </div>
                            ))}
                            <div className="mt-0.5 text-[var(--faint)]">
                              HEAD {String((checkpointResult as JsonObj).currentHead ?? '').slice(0, 10) || '—'} · snapshot v{String((checkpointResult as JsonObj).snapshotVersion ?? 1)} · files {String((checkpointResult as JsonObj).snapshotFileCount ?? 0)} · staged {String((checkpointResult as JsonObj).stagedPatchBytes ?? 0)} B · unstaged {String((checkpointResult as JsonObj).dirtyPatchBytes ?? 0)} B · untracked {String((checkpointResult as JsonObj).untrackedCount ?? 0)} · after {checkpointResult && (checkpointResult as JsonObj).afterPresent ? ((checkpointResult as JsonObj).afterRestoreAvailable ? (en ? 'available' : '可用') : en ? 'unavailable' : '不可用') : '—'}
                            </div>
                            {(((checkpointResult as JsonObj).warnings as string[] | undefined) ?? []).length > 0 ? (
                              <div className="mt-0.5 text-[var(--warning)]">
                                {(((checkpointResult as JsonObj).warnings as string[] | undefined) ?? []).join('; ')}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {String((compareResult as JsonObj | null)?.from?.checkpointId ?? '') === String(checkpoint.id) ? (
                          <div className="mt-1.5 rounded border border-[var(--border)] bg-[var(--panel-soft)]/50 p-1.5 text-[10px] text-[var(--muted)]">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-[var(--text-strong)]">
                                {en ? 'Compare' : '对比'}: {String((compareResult as JsonObj).to?.source ?? '')}
                                {(compareResult as JsonObj).to?.checkpointId
                                  ? ` · ${String((compareResult as JsonObj).to.checkpointId)}`
                                  : ''}
                              </span>
                              <Badge
                                variant={
                                  Number((compareResult as JsonObj).changedFileCount ?? 0) === 0 &&
                                  !(compareResult as JsonObj).patchChanged &&
                                  !(compareResult as JsonObj).headChanged
                                    ? 'success'
                                    : 'warning'
                                }
                              >
                                {en
                                  ? `${Number((compareResult as JsonObj).changedFileCount ?? 0)} file(s) differ`
                                  : `${Number((compareResult as JsonObj).changedFileCount ?? 0)} 个文件不同`}
                              </Badge>
                            </div>
                            {(compareResult as JsonObj).headChanged ? (
                              <div>
                                {en ? 'HEAD changed' : 'HEAD 已变化'}: {String((compareResult as JsonObj).from?.headOid ?? '').slice(0, 10)} → {String((compareResult as JsonObj).to?.headOid ?? '').slice(0, 10)}
                              </div>
                            ) : null}
                            {(compareResult as JsonObj).stagedPatchChanged ? (
                              <div>{en ? 'Staged patch differs' : '已暂存补丁有差异'}</div>
                            ) : null}
                            {(compareResult as JsonObj).dirtyPatchChanged ? (
                              <div>{en ? 'Unstaged patch differs' : '未暂存补丁有差异'}</div>
                            ) : null}
                            {(((compareResult as JsonObj).diffs as JsonObj[] | undefined) ?? []).slice(0, 24).map((diff, index) => (
                              <div key={`${String(diff.path)}:${index}`} className="truncate">
                                <span className="code-font text-[var(--text)]">{String(diff.change ?? '')}</span> · {String(diff.path ?? '')}
                                {diff.fromStatus || diff.toStatus
                                  ? ` · ${String(diff.fromStatus || '—')} → ${String(diff.toStatus || '—')}`
                                  : ''}
                              </div>
                            ))}
                            {(((compareResult as JsonObj).diffs as JsonObj[] | undefined) ?? []).length > 24 ? (
                              <div className="text-[var(--faint)]">
                                +{(((compareResult as JsonObj).diffs as JsonObj[] | undefined) ?? []).length - 24}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
                {restoreResult ? (
                  <div className="mt-2 rounded border border-[var(--success-border)] bg-[var(--success-soft)] p-2 text-[10px] text-[var(--success)]">
                    <div className="font-medium">
                      {restoreResult.rollback
                        ? en
                          ? 'Rollback worktree created'
                          : '已创建回滚 worktree'
                        : en
                          ? 'Restored worktree'
                          : '已恢复 worktree'}
                      : {String(restoreResult.branch ?? '')}
                      {restoreResult.state ? ` · ${String(restoreResult.state)}` : ''}
                    </div>
                    <div className="break-all">{String(restoreResult.worktreePath ?? '')}</div>
                    <div>
                      {en ? 'Applied snapshot files' : '已应用快照文件'}: {((restoreResult.appliedFiles as string[] | undefined) ?? []).join(', ') || '—'}
                    </div>
                    <div>
                      {en ? 'Patches' : '补丁'}: staged {String((restoreResult.appliedPatches as JsonObj | undefined)?.staged ?? false)} · unstaged {String((restoreResult.appliedPatches as JsonObj | undefined)?.dirty ?? false)} ·{' '}
                      {en ? 'untracked' : '未跟踪'} {((restoreResult.untrackedApplied as string[] | undefined) ?? []).length}
                    </div>
                    {(((restoreResult.warnings as string[] | undefined) ?? []).length > 0) ? (
                      <div className="text-[var(--warning)]">
                        {(((restoreResult.warnings as string[] | undefined) ?? []).join('; '))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </Card>
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Task records & content' : '任务记录与正文读取'}
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={taskFilter}
              onChange={(event) => setTaskFilter(event.target.value)}
              className="h-7 w-40 text-[11px]"
            >
              <option value="all">{en ? 'All statuses' : '全部状态'}</option>
              <option value="running">{en ? 'Running' : '执行中'}</option>
              <option value="completed">{en ? 'Completed' : '已完成'}</option>
              <option value="failed">{en ? 'Failed / cancelled' : '失败 / 取消'}</option>
              <option value="skeleton">{en ? 'Skeleton only' : '仅骨架'}</option>
              <option value="archived">{en ? 'Archived' : '已归档'}</option>
            </Select>
            <span className="text-[10px] text-[var(--faint)]">
              {filteredTasks.length}/{tasks.length}
            </span>
          </div>
        </div>
        {filteredTasks.length === 0 ? (
          <div className="p-5 text-center text-xs text-[var(--muted)]">
            {en ? 'No indexed task records match this filter.' : '没有匹配该筛选条件的任务记录。'}
          </div>
        ) : (
          <div className="max-h-[380px] divide-y divide-[var(--border)] overflow-y-auto">
            {filteredTasks.map((task) => {
              const id = String(task.id ?? '')
              const skeleton = task.payloadState === 'skeleton'
              const archived = Boolean(task.archivedAt)
              return (
                <div key={id} className="flex flex-wrap items-start justify-between gap-2 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="code-font">@{String(task.alias ?? '—')}</Badge>
                      <Badge
                        variant={
                          task.status === 'completed'
                            ? 'success'
                            : task.status === 'failed' || task.status === 'cancelled'
                              ? 'danger'
                              : task.status === 'waiting_permission'
                                ? 'warning'
                                : 'muted'
                        }
                      >
                        {String(task.status ?? '')}
                      </Badge>
                      {task.crossHost ? (
                        <Badge
                          variant={task.ownerHostOnline === false ? 'warning' : 'accent'}
                          title={`${String(task.ownerHostKind ?? '')} · ${String(task.ownerHostId ?? '')}`}
                        >
                          <Server className="mr-1 h-3 w-3" />
                          {task.ownerHostKind === 'mcp'
                            ? en
                              ? 'MCP host'
                              : 'MCP 宿主'
                            : task.ownerHostKind === 'desktop' || task.ownerHostKind === 'native-desktop'
                              ? en
                                ? 'Desktop host'
                                : '桌面宿主'
                              : String(task.ownerHostKind || (en ? 'Remote host' : '远程宿主'))}
                          {' · '}
                          {task.ownerHostOnline === false ? (en ? 'offline' : '离线') : en ? 'live' : '在线'}
                        </Badge>
                      ) : null}
                      {archived ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                      {skeleton ? <Badge variant="warning">{en ? 'skeleton' : '仅骨架'}</Badge> : null}
                      {task.configValues?.model ? (
                        <span className="code-font truncate text-[10px] text-[var(--faint)]">
                          {String(task.configValues.model)}
                        </span>
                      ) : null}
                      <span className="text-[10px] text-[var(--faint)]">{id}</span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text)]">
                      {String(task.prompt || task.summary || '—')}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">
                      {String(task.repoPath || '—')} · {formatTime(Date.parse(String(task.updatedAt ?? '')) || 0)} ·{' '}
                      {Number(task.durationMs ?? 0)} ms ·{' '}
                      {skeleton
                        ? en
                          ? 'payload expired (summary only)'
                          : '载荷已过期（仅摘要）'
                        : en
                          ? 'payload retained'
                          : '载荷可读'}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={taskBusy === `${id}:output`}
                      onClick={() => void readTaskTranscript(task, 'output')}
                    >
                      {en ? 'Output' : '输出'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={taskBusy === `${id}:thought`}
                      onClick={() => void readTaskTranscript(task, 'thought')}
                    >
                      {en ? 'Thought' : '思考'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void recallTimeline({ id: String(task.threadId || id), title: task.prompt || id })}
                    >
                      <History className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {taskViewer ? (
          <div className="border-t border-[var(--border)] bg-[var(--panel-soft)]/30 p-3">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 truncate text-[11px] font-medium text-[var(--text-strong)]">
                {String(taskViewer.task.alias ?? '')} · {String(taskViewer.task.id ?? '')} ·{' '}
                {taskViewer.kind} · {taskViewer.size} bytes
              </div>
              <div className="flex items-center gap-1">
                {(['output', 'prompt', 'thought'] as const).map((kind) => (
                  <Button
                    key={kind}
                    size="sm"
                    variant={taskViewer.kind === kind ? 'primary' : 'ghost'}
                    loading={taskBusy === `${String(taskViewer.task.id ?? '')}:${kind}`}
                    onClick={() => void readTaskTranscript(taskViewer.task, kind)}
                  >
                    {kind === 'output'
                      ? en
                        ? 'Output'
                        : '输出'
                      : kind === 'prompt'
                        ? en
                          ? 'Prompt'
                          : '提示词'
                        : en
                          ? 'Thought'
                          : '思考'}
                  </Button>
                ))}
                <Button size="sm" variant="ghost" onClick={() => setTaskViewer(null)}>
                  {en ? 'Close' : '关闭'}
                </Button>
              </div>
            </div>
            {!taskViewer.available ? (
              <div className="rounded border border-[var(--warning-border)] bg-[var(--warning-soft)] p-2 text-[11px] leading-5 text-[var(--warning)]">
                {en ? 'Original payload has expired. Skeleton summary: ' : '原始载荷已过期，保留骨架摘要：'}
                <div className="mt-1 whitespace-pre-wrap text-[var(--text)]">
                  {String(taskViewer.task.summary || taskViewer.task.prompt || '—')}
                </div>
              </div>
            ) : (
              <>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] bg-[var(--input-bg)] p-2 text-[11px] leading-5 text-[var(--text)]">
                  {taskViewer.content || (en ? '(empty)' : '（空）')}
                </pre>
                {taskViewer.truncated ? (
                  <div className="mt-1 text-[10px] text-[var(--faint)]">
                    {en ? 'Showing the first 64 KB. Use agent.task.transcript with offset for more.' : '当前显示前 64 KB，可通过 agent.task.transcript 指定 offset 读取更多。'}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <Archive className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Artifacts (reviews / races / evidence / terminal)' : '产物（评审 / 赛马 / 证物 / 终端命令）'}
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={artifactKind}
              onChange={(event) => setArtifactKind(event.target.value)}
              className="h-7 w-40 text-[11px]"
            >
              <option value="all">{en ? 'All kinds' : '全部类型'}</option>
              {artifactKinds.map((kind) => (
                <option key={kind} value={kind}>{kind}</option>
              ))}
            </Select>
            <span className="text-[10px] text-[var(--faint)]">{filteredArtifacts.length}</span>
          </div>
        </div>
        {filteredArtifacts.length === 0 ? (
          <div className="p-5 text-center text-xs text-[var(--muted)]">
            {en ? 'No artifacts indexed yet.' : '还没有产物索引。'}
          </div>
        ) : (
          <div className="max-h-[360px] divide-y divide-[var(--border)] overflow-y-auto">
            {filteredArtifacts.map((artifact) => {
              const id = String(artifact.id ?? '')
              const archived = Boolean(artifact.archivedAt)
              return (
                <div key={id} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">{String(artifact.kind ?? '')}</Badge>
                      <span className="truncate text-xs font-medium text-[var(--text-strong)]">
                        {artifact.title || id}
                      </span>
                      {artifact.status ? <Badge variant="muted">{String(artifact.status)}</Badge> : null}
                      {artifact.verdict ? <Badge variant="warning">{String(artifact.verdict)}</Badge> : null}
                      {archived ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">
                      {artifact.authorAlias ? `@${String(artifact.authorAlias)} · ` : ''}
                      {String(artifact.summary ?? '')}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {((artifact.tags as JsonObj[] | undefined) ?? []).slice(0, 8).map((tag, index) => (
                        <span key={`${String(tag.namespace)}:${String(tag.value)}:${index}`} className="rounded bg-[var(--panel-soft)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                          {String(tag.namespace)}:{String(tag.value)}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void archiveArtifact(artifact, !archived)}
                      loading={busyKey === `artifact-archive:${id}`}
                    >
                      {archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void deleteArtifact(artifact)}
                      loading={busyKey === `artifact-delete:${id}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-strong)]">
            <HardDrive className="h-3.5 w-3.5 text-[var(--accent)]" />
            {en ? 'Source asset index (path + metadata only)' : '源数据索引（仅路径与元数据）'}
          </div>
          <span className="text-[10px] text-[var(--faint)]">{assets.length}</span>
        </div>
        {assets.length === 0 ? (
          <div className="p-5 text-center text-xs text-[var(--muted)]">
            {en ? 'No source assets indexed yet. Uploaded attachments and media files appear here.' : '还没有源数据索引；上传附件或登记媒体文件后会出现在这里。'}
          </div>
        ) : (
          <div className="max-h-[320px] divide-y divide-[var(--border)] overflow-y-auto">
            {assets.map((asset) => {
              const id = String(asset.id ?? '')
              const archived = Boolean(asset.archivedAt)
              return (
                <div key={id} className="flex items-center justify-between gap-3 px-3.5 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">{String(asset.kind ?? '')}</Badge>
                      <span className="truncate text-xs font-medium text-[var(--text-strong)]">
                        {String(asset.relPath ?? id)}
                      </span>
                      {archived ? <Badge variant="warning">{en ? 'archived' : '已归档'}</Badge> : null}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">
                      {String(asset.mime ?? '')} · {formatBytes(Number(asset.sizeBytes ?? 0))} · {String(asset.ownerType ?? '')}
                      {asset.ownerId ? `:${String(asset.ownerId)}` : ''} · root {String(asset.rootId ?? '')}
                      {asset.sha256 ? ` · sha256 ${String(asset.sha256).slice(0, 12)}…` : ''}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void archiveAsset(asset, !archived)}
                      loading={busyKey === `asset-archive:${id}`}
                    >
                      {archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void deleteAsset(asset)}
                      loading={busyKey === `asset-delete:${id}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>
    </div>
  )
}
