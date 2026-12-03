import type { RepoChangeEvent } from '@/types/api'

export function getAuthToken(): string {
  if (typeof document === 'undefined') return ''
  return document.querySelector('meta[name="gitcore-token"]')?.getAttribute('content') ?? ''
}

export function subscribeRepoEvents(
  repoPath: string,
  onEvent: (event: RepoChangeEvent) => void,
  onError?: (error: Event) => void
): () => void {
  if (!repoPath || typeof EventSource === 'undefined') {
    return () => {}
  }

  const params = new URLSearchParams({ path: repoPath })
  const token = getAuthToken()
  if (token) params.set('token', token)

  const source = new EventSource(`/repo/events?${params.toString()}`)

  const handleRepoChanged = (raw: MessageEvent) => {
    try {
      const payload = JSON.parse(String(raw.data)) as RepoChangeEvent
      onEvent(payload)
    } catch {
      // Ignore malformed SSE payloads.
    }
  }

  const handleError = (error: Event) => {
    onError?.(error)
  }

  source.addEventListener('repo-changed', handleRepoChanged as EventListener)
  source.addEventListener('error', handleError)

  return () => {
    source.removeEventListener('repo-changed', handleRepoChanged as EventListener)
    source.removeEventListener('error', handleError)
    source.close()
  }
}
