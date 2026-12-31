export type JsonObj = Record<string, any>

export interface TimelineState {
  thread: JsonObj
  nodes: JsonObj[]
  checkpoints: JsonObj[]
  relations: JsonObj[]
}

export type RetentionForm = {
  subagentPayloadMinutes: string
  mainPayloadHours: string
  skeletonDays: string
  graceMinutes: string
  maxConcurrentAgents: string
  admissionMinFreeMb: string
  taskMemoryLimitMb: string
  maxTranscriptMb: string
  openCodeOutputTokenMax: string
  subagentContextTokens: string
  profileOverride: string
}

export type TaskViewerState = {
  task: JsonObj
  kind: 'output' | 'prompt' | 'thought'
  content: string
  available: boolean
  size: number
  truncated: boolean
}

export function formatBytes(value: number): string {
  const bytes = Number(value) || 0
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatTime(value: unknown): string {
  const ms = Number(value) || 0
  if (!ms) return '—'
  return new Date(ms).toLocaleString()
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export const NODE_KIND_TONE: Record<string, string> = {
  task_start: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  task_end: 'bg-[var(--panel-soft)] text-[var(--text)]',
  checkpoint: 'bg-[var(--success-soft)] text-[var(--success)]',
  restore: 'bg-[var(--warning-soft)] text-[var(--warning)]',
  permission: 'bg-[var(--warning-soft)] text-[var(--warning)]',
  review: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  validation: 'bg-[var(--success-soft)] text-[var(--success)]',
  race: 'bg-[var(--panel-soft)] text-[var(--text)]',
  compaction: 'bg-[var(--panel-soft)] text-[var(--muted)]'
}
