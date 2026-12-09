import { File, FileText, Film, Image as ImageIcon, Music, Paperclip, X } from 'lucide-react'
import type { AgentAttachment } from '@/types/api'
import { useI18n } from '@/lib/i18n'
import { formatAttachmentSize, mergeAttachments } from '@/lib/agentAttachments'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui'

function previewFor(kind?: string) {
  if (kind === 'image') return <ImageIcon className="h-3.5 w-3.5" />
  if (kind === 'audio') return <Music className="h-3.5 w-3.5" />
  if (kind === 'video') return <Film className="h-3.5 w-3.5" />
  if (kind === 'document' || kind === 'text') return <FileText className="h-3.5 w-3.5" />
  return <File className="h-3.5 w-3.5" />
}

export function AgentAttachmentPicker({
  value,
  onChange,
  disabled = false,
  compact = false
}: {
  value: AgentAttachment[]
  onChange: (next: AgentAttachment[]) => void
  disabled?: boolean
  compact?: boolean
}) {
  const { language } = useI18n()
  const en = language === 'en'

  const pick = async () => {
    if (disabled) return
    try {
      const paths = await window.api.pickFiles()
      if (paths.length > 0) onChange(mergeAttachments(value, paths))
    } catch {
      // Ignore canceled or unavailable native pickers.
    }
  }

  const remove = (path: string) => {
    onChange(value.filter((item) => item.path !== path))
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled}
          className={cn('h-7 gap-1.5 px-2 text-[11px]', compact && 'h-6')}
          onClick={() => void pick()}
        >
          <Paperclip className="h-3.5 w-3.5" />
          {en ? 'Attach files' : '添加附件'}
        </Button>
        <span className="text-[10px] text-[var(--faint)]">
          {en ? 'Images, Office docs, PDF, audio…' : '图片 / Office 文档 / PDF / 音视频…'}
        </span>
      </div>
      {value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {value.map((item) => (
            <span
              key={item.path}
              title={item.path}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-1.5 py-1 text-[10.5px] text-[var(--muted)]"
            >
              {previewFor(item.kind)}
              <span className="max-w-[190px] truncate">{item.name || item.path}</span>
              {item.size ? (
                <span className="text-[var(--faint)]">{formatAttachmentSize(item.size)}</span>
              ) : null}
              <button
                type="button"
                aria-label={en ? 'Remove attachment' : '移除附件'}
                className="focus-ring rounded p-0.5 text-[var(--faint)] hover:text-[var(--danger)]"
                onClick={() => remove(item.path)}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
