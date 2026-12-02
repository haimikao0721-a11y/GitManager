import type { ElectronApi } from '@/types/global'
import type { ResolvedBackgroundMedia, TerminalInfo } from '@/types/api'
import { getStoredLanguage, translate } from '@/lib/i18n'

let requestId = 1

function getAuthToken(): string {
  if (typeof document === 'undefined') return ''
  return document.querySelector('meta[name="gitcore-token"]')?.getAttribute('content') ?? ''
}

function authHeaders(extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {}
  if (extra instanceof Headers) {
    extra.forEach((value, key) => {
      headers[key] = value
    })
  } else if (Array.isArray(extra)) {
    for (const [key, value] of extra) headers[key] = value
  } else if (extra) {
    Object.assign(headers, extra)
  }
  const token = getAuthToken()
  if (token) headers['X-GitCore-Token'] = token
  return headers
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: authHeaders(init?.headers)
  })
  if (!response.ok) {
    let message = `HTTP ${response.status}`
    try {
      const payload = await response.json()
      message = payload.error?.message ?? payload.error ?? message
    } catch {
      // Keep the status code when the body is not JSON.
    }
    throw new Error(message)
  }
  return (await response.json()) as T
}

async function post<T>(path: string, body: unknown = {}): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

function createHttpApi(): ElectronApi {
  const sendHeartbeat = () => {
    const token = getAuthToken()
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers['X-GitCore-Token'] = token
    fetch('/app/heartbeat', { method: 'POST', headers, body: '{}' }).catch(() => {})
  }
  const heartbeat = window.setInterval(sendHeartbeat, 5000)
  window.setTimeout(sendHeartbeat, 500)
  window.addEventListener('beforeunload', () => window.clearInterval(heartbeat))

  return {
    invoke: async <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const payload = await post<{
        id: number
        ok: boolean
        result?: T
        error?: { message?: string }
      }>('/rpc', { id: requestId++, method, params })
      if (!payload.ok) {
        throw new Error(payload.error?.message ?? translate(getStoredLanguage(), 'unknownCoreError'))
      }
      return payload.result as T
    },

    pickFolder: async () => {
      const result = await post<{ path: string }>('/dialog/folder')
      return result.path || null
    },
    pickFile: async (_filters, imageOnly = false) => {
      const result = await post<{ path: string }>('/dialog/file', { imageOnly })
      return result.path || null
    },
    resolveBackgroundUrl: (url) =>
      window.api.invoke<ResolvedBackgroundMedia>('appearance.resolveBackgroundUrl', { url }),
    uploadBackground: async (file: File) => {
      const dot = file.name.lastIndexOf('.')
      const ext =
        dot >= 0
          ? file.name.slice(dot)
          : file.type === 'video/webm'
            ? '.webm'
            : file.type.startsWith('video/')
              ? '.mp4'
              : '.png'
      const buffer = await file.arrayBuffer()
      return request<{ ok: boolean; config: unknown; fileName: string }>('/app/background', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Image-Ext': ext
        },
        body: buffer
      })
    },
    uploadTerminalBackground: async (file: File) => {
      const dot = file.name.lastIndexOf('.')
      const ext = dot >= 0 ? file.name.slice(dot) : '.png'
      const buffer = await file.arrayBuffer()
      return request<{ ok: boolean; config: unknown; fileName: string }>(
        '/app/terminal-background',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Image-Ext': ext
          },
          body: buffer
        }
      )
    },

    openPath: async (target: string) => {
      await post('/app/openPath', { target })
      return ''
    },
    showItemInFolder: async (target: string) => {
      await post('/app/showInFolder', { target })
    },
    openExternal: async (url: string) => {
      await post('/app/openExternal', { url })
    },
    openTerminal: async (target: string) => {
      const result = await post<{ ok: boolean }>('/app/openTerminal', { target })
      return result.ok
    },
    openEditor: async (target: string, editor?: string) => {
      const result = await post<{ ok: boolean }>('/app/openEditor', { target, editor })
      return result.ok
    },

    terminal: {
      start: async (options) => {
        const result = await post<{
          ok: boolean
          terminal?: TerminalInfo
          error?: string
        }>('/terminal/start', options)
        if (!result.ok || !result.terminal) {
          throw new Error(result.error ?? 'Failed to start terminal')
        }
        return result.terminal
      },
      write: async (id, data) => {
        await post('/terminal/input', { id, data })
      },
      resize: async (id, cols, rows) => {
        await post('/terminal/resize', { id, cols, rows })
      },
      close: async (id) => {
        await post('/terminal/close', { id })
      },
      list: async () => {
        const result = await request<{ terminals: TerminalInfo[] }>('/terminal/list')
        return result.terminals
      },
      stream: (id, handlers) => {
        let cancelled = false
        const decoder = new TextDecoder()
        const run = async () => {
          while (!cancelled) {
            const result = await post<{
              ok: boolean
              data?: string
              closed?: boolean
              error?: string
            }>('/terminal/read', { id, timeoutMs: 25000 })
            if (cancelled) return
            if (result.data) {
              const binary = atob(result.data)
              const bytes = new Uint8Array(binary.length)
              for (let index = 0; index < binary.length; index += 1) {
                bytes[index] = binary.charCodeAt(index)
              }
              handlers.onData(decoder.decode(bytes, { stream: true }))
            }
            if (result.closed) {
              handlers.onEnd?.()
              return
            }
          }
        }
        void run().catch((error) => {
          if (cancelled) return
          const message = error instanceof Error ? error.message : String(error)
          if (message.includes('终端不存在') || message.includes('Terminal not found')) {
            handlers.onEnd?.()
            return
          }
          handlers.onError?.(error instanceof Error ? error : new Error(message))
        })
        return () => {
          cancelled = true
        }
      }
    },

    getVersion: async () => {
      const result = await request<{ version: string }>('/api/version')
      return result.version
    },
    setTheme: async (_theme?: 'dark' | 'light' | 'sepia' | 'system') => {
      // Theme is applied locally with CSS variables.
    },

    window: {
      minimize: async () => {},
      maximize: async () => {},
      close: async () => {
        await post('/app/quit')
      }
    },
    quit: async () => {
      await post('/app/quit')
    },

    onCoreLog: () => () => {}
  }
}

export function installHttpBridge(): void {
  if ((window as any).api) return
  ;(window as any).api = createHttpApi()
}
