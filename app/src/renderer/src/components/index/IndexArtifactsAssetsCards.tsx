import { Archive, ArchiveRestore, HardDrive, Trash2 } from 'lucide-react'
import { Badge, Button, Card, Select } from '@/components/ui'
import { formatBytes, JsonObj } from './indexUtils'

type Props = {
  en: boolean
  artifacts: JsonObj[]
  filteredArtifacts: JsonObj[]
  artifactKind: string
  setArtifactKind: (value: string) => void
  artifactKinds: string[]
  assets: JsonObj[]
  busyKey: string
  archiveArtifact: (artifact: JsonObj, archived: boolean) => Promise<void>
  deleteArtifact: (artifact: JsonObj) => Promise<void>
  archiveAsset: (asset: JsonObj, archived: boolean) => Promise<void>
  deleteAsset: (asset: JsonObj) => Promise<void>
}

export function IndexArtifactsAssetsCards(props: Props) {
  const {
    en,
    artifacts,
    filteredArtifacts,
    artifactKind,
    setArtifactKind,
    artifactKinds,
    assets,
    busyKey,
    archiveArtifact,
    deleteArtifact,
    archiveAsset,
    deleteAsset
  } = props

  return (
    <>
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
                      title={
                        archived
                          ? en
                            ? 'Unarchive artifact'
                            : '取消归档产物'
                          : en
                            ? 'Archive artifact'
                            : '归档产物'
                      }
                      aria-label={
                        archived
                          ? en
                            ? 'Unarchive artifact'
                            : '取消归档产物'
                          : en
                            ? 'Archive artifact'
                            : '归档产物'
                      }
                      onClick={() => void archiveArtifact(artifact, !archived)}
                      loading={busyKey === `artifact-archive:${id}`}
                    >
                      {archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={en ? 'Delete artifact' : '删除产物'}
                      aria-label={en ? 'Delete artifact' : '删除产物'}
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
                      title={
                        archived
                          ? en
                            ? 'Unarchive source asset'
                            : '取消归档源数据'
                          : en
                            ? 'Archive source asset'
                            : '归档源数据'
                      }
                      aria-label={
                        archived
                          ? en
                            ? 'Unarchive source asset'
                            : '取消归档源数据'
                          : en
                            ? 'Archive source asset'
                            : '归档源数据'
                      }
                      onClick={() => void archiveAsset(asset, !archived)}
                      loading={busyKey === `asset-archive:${id}`}
                    >
                      {archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={en ? 'Delete source asset index' : '删除源数据索引'}
                      aria-label={en ? 'Delete source asset index' : '删除源数据索引'}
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
      </Card>    </>
  )
}
