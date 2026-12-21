import { getAuthToken } from '@/lib/api'

const IMAGE_LIMIT = 30 * 1024 * 1024
const AUDIO_LIMIT = 25 * 1024 * 1024
const VIDEO_LIMIT = 100 * 1024 * 1024
const OTHER_LIMIT = 25 * 1024 * 1024

function extensionOf(name: string, mime: string): string {
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && dot < name.length - 1) return name.slice(dot).toLowerCase()
  if (mime === 'image/jpeg') return '.jpg'
  if (mime === 'image/svg+xml') return '.svg'
  const slash = mime.indexOf('/')
  if (slash < 0) return ''
  const subtype = mime
    .slice(slash + 1)
    .split('+')[0]
    .split(';')[0]
    .trim()
  if (!subtype || subtype === 'octet-stream') return ''
  return `.${subtype.toLowerCase()}`
}

function byteLimit(ext: string, mime: string): number {
  if (
    mime.startsWith('video/') ||
    ['.mp4', '.webm', '.mov', '.m4v', '.ogv', '.avi', '.mkv'].includes(ext)
  ) {
    return VIDEO_LIMIT
  }
  if (
    mime.startsWith('audio/') ||
    ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus'].includes(ext)
  ) {
    return AUDIO_LIMIT
  }
  if (
    mime.startsWith('image/') ||
    ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif'].includes(ext)
  ) {
    return IMAGE_LIMIT
  }
  return OTHER_LIMIT
}

export function nativeFilePath(file: File): string {
  const candidate = (file as File & { path?: string }).path
  return typeof candidate === 'string' ? candidate.trim() : ''
}

export async function readClipboardMediaPaths(): Promise<string[]> {
  if (!window.api?.invoke) return []
  const result = await window.api.invoke<{ paths?: string[] }>('system.clipboard.media', {})
  return Array.isArray(result?.paths) ? result.paths.filter((item) => item.trim()) : []
}

export async function readBrowserClipboardFiles(): Promise<File[]> {
  if (!navigator.clipboard?.read) return []
  try {
    const items = await navigator.clipboard.read()
    const files: File[] = []
    for (const item of items) {
      const type = item.types.find(
        (entry) =>
          entry.startsWith('image/') || entry.startsWith('audio/') || entry.startsWith('video/')
      )
      if (!type) continue
      const blob = await item.getType(type)
      const ext = extensionOf('', type) || '.png'
      files.push(new File([blob], `clipboard${ext}`, { type }))
    }
    return files
  } catch {
    return []
  }
}

export function clipboardEventFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  const files = Array.from(data.files ?? [])
  if (files.length > 0) return files
  const fromItems: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) fromItems.push(file)
  }
  return fromItems
}

export async function saveAttachmentFile(file: File): Promise<string> {
  const existing = nativeFilePath(file)
  if (existing) return existing
  const ext = extensionOf(file.name, file.type)
  const limit = byteLimit(ext, file.type)
  if (file.size > limit) {
    throw new Error('too-large')
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-File-Ext': ext,
    'X-File-Name': encodeURIComponent(file.name || `clipboard${ext || '.bin'}`)
  }
  const token = getAuthToken()
  if (token) headers['X-GitCore-Token'] = token
  const response = await fetch('/app/attachment', {
    method: 'POST',
    headers,
    body: await file.arrayBuffer()
  })
  let payload: { ok?: boolean; path?: string; error?: string }
  try {
    payload = await response.json()
  } catch {
    payload = {}
  }
  if (!response.ok || !payload.path) {
    throw new Error(payload.error || 'save-failed')
  }
  return payload.path
}

/**
 * Write a UTF-8 text attachment through the RPC bridge so generated files
 * (terminal evidence packs, exported macros) work in the native WebView2 host
 * as well as the HTTP web host.
 */
export async function saveTextAttachment(name: string, content: string): Promise<string> {
  const res = await window.api.invoke<{ ok?: boolean; path?: string; name?: string }>(
    'terminal.saveTextAttachment',
    { name, content }
  )
  if (!res?.path) throw new Error('save-failed')
  return res.path
}
