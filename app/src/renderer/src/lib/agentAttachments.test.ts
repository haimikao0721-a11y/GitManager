import { describe, expect, it } from 'vitest'
import {
  attachmentFromPath,
  attachmentKind,
  attachmentMimeType,
  formatAttachmentSize,
  mergeAttachments
} from '@/lib/agentAttachments'

describe('agent attachments', () => {
  it('maps file extensions to mime types', () => {
    expect(attachmentMimeType('screenshot.PNG')).toBe('image/png')
    expect(attachmentMimeType('notes.md')).toBe('text/markdown')
    expect(attachmentMimeType('data.unknown')).toBe('application/octet-stream')
    expect(attachmentMimeType('no-extension')).toBe('application/octet-stream')
  })

  it('classifies mime types into attachment kinds', () => {
    expect(attachmentKind('image/webp')).toBe('image')
    expect(attachmentKind('audio/mpeg')).toBe('audio')
    expect(attachmentKind('video/mp4')).toBe('video')
    expect(attachmentKind('text/plain')).toBe('text')
    expect(attachmentKind('application/json')).toBe('text')
    expect(attachmentKind('application/pdf')).toBe('document')
    expect(
      attachmentKind('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    ).toBe('document')
    expect(attachmentKind('application/zip')).toBe('file')
  })

  it('builds attachments from Windows and POSIX paths', () => {
    expect(attachmentFromPath('C:\\repo\\docs\\guide.md')).toEqual({
      path: 'C:\\repo\\docs\\guide.md',
      name: 'guide.md',
      mimeType: 'text/markdown',
      kind: 'text'
    })
    expect(attachmentFromPath('/tmp/photo.jpg')).toMatchObject({
      name: 'photo.jpg',
      kind: 'image'
    })
  })

  it('merges attachments with case-insensitive path deduplication', () => {
    const initial = mergeAttachments([], [])
    expect(initial).toEqual([])
    const first = mergeAttachments(initial, [' C:\\Repo\\A.txt ', '', 'C:\\Repo\\B.png'])
    expect(first.map((item) => item.name)).toEqual(['A.txt', 'B.png'])
    const second = mergeAttachments(first, ['c:\\repo\\a.txt', 'C:\\Repo\\C.txt'])
    expect(second.map((item) => item.name)).toEqual(['A.txt', 'B.png', 'C.txt'])
  })

  it('formats attachment sizes', () => {
    expect(formatAttachmentSize(undefined)).toBe('')
    expect(formatAttachmentSize(0)).toBe('')
    expect(formatAttachmentSize(512)).toBe('512 B')
    expect(formatAttachmentSize(2048)).toBe('2.0 KB')
    expect(formatAttachmentSize(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('does not require a browser environment', () => {
    expect(typeof globalThis.window).toBe('undefined')
  })
})
