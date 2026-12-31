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

import {
  errorText,
  formatBytes,
  formatTime,
  JsonObj,
  NODE_KIND_TONE,
  type RetentionForm,
  type TaskViewerState,
  type TimelineState
} from '@/components/index/indexUtils'
import { IndexOpsCard } from '@/components/index/IndexOpsCard'
import { IndexThreadsTimelineGrid } from '@/components/index/IndexThreadsTimelineGrid'
import { IndexTaskRecordsCard } from '@/components/index/IndexTaskRecordsCard'
import { IndexArtifactsAssetsCards } from '@/components/index/IndexArtifactsAssetsCards'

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
  const [retentionForm, setRetentionForm] = useState<RetentionForm>({
    subagentPayloadMinutes: '30',
    mainPayloadHours: '48',
    skeletonDays: '30',
    graceMinutes: '10',
    maxConcurrentAgents: '0',
    admissionMinFreeMb: '0',
    taskMemoryLimitMb: '0',
    maxTranscriptMb: '0',
    openCodeOutputTokenMax: '0',
    subagentContextTokens: '0',
    profileOverride: ''
  })
  const [globalState, setGlobalState] = useState<JsonObj | null>(null)
  const [timeline, setTimeline] = useState<TimelineState | null>(null)
  const [busyKey, setBusyKey] = useState('')
  const [taskFilter, setTaskFilter] = useState('all')
  const [taskSearch, setTaskSearch] = useState('')
  const [taskBusy, setTaskBusy] = useState('')
  const [taskViewer, setTaskViewer] = useState<TaskViewerState | null>(null)
  const [artifactKind, setArtifactKind] = useState('all')
  const [checkpointResult, setCheckpointResult] = useState<JsonObj | null>(null)
  const [compareResult, setCompareResult] = useState<JsonObj | null>(null)
  const [compareTargetId, setCompareTargetId] = useState('')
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
          maxTranscriptMb: String(
            Number((Number(nextRetention.maxTranscriptBytes ?? 0) / 1048576).toFixed(1))
          ),
          openCodeOutputTokenMax: String(Number(nextRetention.openCodeOutputTokenMax ?? 0)),
          subagentContextTokens: String(Number(nextRetention.subagentContextTokens ?? 0)),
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
      const params: JsonObj = { fromCheckpointId: checkpoint.id }
      if (compareTargetId) params.toCheckpointId = compareTargetId
      const res = await window.api.invoke<JsonObj>('agent.checkpoint.compare', params)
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
        maxTranscriptBytes: Math.max(
          0,
          Math.round((Number(retentionForm.maxTranscriptMb) || 0) * 1024 * 1024)
        ),
        openCodeOutputTokenMax: Math.max(
          0,
          Math.round(Number(retentionForm.openCodeOutputTokenMax) || 0)
        ),
        subagentContextTokens: Math.max(
          0,
          Math.round(Number(retentionForm.subagentContextTokens) || 0)
        ),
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
    const matchesStatus =
      taskFilter === 'all'
        ? true
        : taskFilter === 'running'
          ? ['queued', 'starting', 'running', 'waiting_permission'].includes(taskStatus)
          : taskFilter === 'skeleton'
            ? task.payloadState === 'skeleton'
            : taskFilter === 'archived'
              ? Boolean(task.archivedAt)
              : taskFilter === 'failed'
                ? taskStatus === 'failed' || taskStatus === 'cancelled'
                : taskStatus === taskFilter
    if (!matchesStatus) return false
    const query = taskSearch.trim().toLowerCase()
    if (!query) return true
    const haystack = [
      task.id,
      task.alias,
      task.repoPath,
      task.prompt,
      task.summary,
      task.error,
      task.configValues?.model ?? '',
      task.threadId ?? ''
    ]
      .join('\n')
      .toLowerCase()
    return haystack.includes(query)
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

      <IndexOpsCard
        en={en}
        opsBusy={opsBusy}
        diagnostics={diagnostics}
        status={status}
        counts={counts}
        grepStats={grepStats}
        orphanPreview={orphanPreview}
        backups={backups}
        retention={retention}
        retentionForm={retentionForm}
        setRetentionForm={setRetentionForm}
        runDeepDiagnostics={runDeepDiagnostics}
        backupDatabase={backupDatabase}
        scanOrphans={scanOrphans}
        applyOrphans={applyOrphans}
        restoreBackup={restoreBackup}
        saveRetention={saveRetention}
      />

      <IndexThreadsTimelineGrid
        en={en}
        threads={threads}
        timeline={timeline}
        busyKey={busyKey}
        checkpointResult={checkpointResult}
        compareResult={compareResult}
        compareTargetId={compareTargetId}
        setCompareTargetId={setCompareTargetId}
        restoreResult={restoreResult}
        recallTimeline={recallTimeline}
        setThreadArchived={setThreadArchived}
        deleteThread={deleteThread}
        restoreNode={restoreNode}
        rollbackNode={rollbackNode}
        validateCheckpoint={validateCheckpoint}
        compareCheckpoint={compareCheckpoint}
        restoreCheckpoint={restoreCheckpoint}
      />

      <IndexTaskRecordsCard
        en={en}
        tasks={tasks}
        filteredTasks={filteredTasks}
        taskFilter={taskFilter}
        setTaskFilter={setTaskFilter}
        taskSearch={taskSearch}
        setTaskSearch={setTaskSearch}
        taskBusy={taskBusy}
        taskViewer={taskViewer}
        setTaskViewer={setTaskViewer}
        readTaskTranscript={readTaskTranscript}
        recallTimeline={recallTimeline}
      />

      <IndexArtifactsAssetsCards
        en={en}
        artifacts={artifacts}
        filteredArtifacts={filteredArtifacts}
        artifactKind={artifactKind}
        setArtifactKind={setArtifactKind}
        artifactKinds={artifactKinds}
        assets={assets}
        busyKey={busyKey}
        archiveArtifact={archiveArtifact}
        deleteArtifact={deleteArtifact}
        archiveAsset={archiveAsset}
        deleteAsset={deleteAsset}
      />

    </div>
  )
}
