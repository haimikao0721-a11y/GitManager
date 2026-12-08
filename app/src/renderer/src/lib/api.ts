import type { AgentTask, RepoChangeEvent } from '@/types/api'

export function getAuthToken(): string {
  if (typeof document === 'undefined') return ''
  return document.querySelector('meta[name="gitcore-token"]')?.getAttribute('content') ?? ''
}

export function subscribeRepoEvents(
  repoPath: string,
  onEvent: (event: RepoChangeEvent) => void,
  onError?: (error: Event) => void
): () => void {
  if (!repoPath) return () => {}
  if (typeof window !== 'undefined' && (window as any).__GIT_NATIVE_WEBVIEW2__ && (window as any).chrome?.webview) {
    const wv = (window as any).chrome.webview
    const handler = (event: MessageEvent) => {
      const msg = event.data
      if (msg && msg.type === 'repo-changed' && msg.event) {
        onEvent(msg.event as RepoChangeEvent)
      }
    }
    wv.addEventListener('message', handler)
    wv.postMessage({ type: 'repo.subscribe', path: repoPath })
    return () => {
      wv.removeEventListener('message', handler)
      wv.postMessage({ type: 'repo.unsubscribe' })
    }
  }
  if (typeof EventSource === 'undefined') {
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

export function subscribeAgentTaskEvents(
  onEvent: (payload: { event: string; task: AgentTask }) => void
): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ event?: string; task?: AgentTask }>).detail
    if (detail?.task && detail.event) {
      onEvent({ event: detail.event, task: detail.task })
    }
  }
  window.addEventListener('native-agent-task-event', handler)
  return () => {
    window.removeEventListener('native-agent-task-event', handler)
  }
}
