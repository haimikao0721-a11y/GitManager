import type { ElectronApi } from '@/types/global'
import type { ResolvedBackgroundMedia, TerminalInfo } from '@/types/api'
import { getAuthToken } from '@/lib/api'
import { getStoredLanguage, translate } from '@/lib/i18n'

let requestId = 1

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
    pickFiles: async (_filters, imageOnly = false) => {
      const result = await post<{ paths: string[] }>('/dialog/files', { imageOnly })
      return Array.isArray(result.paths) ? result.paths.filter(Boolean) : []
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
        const controller = new AbortController()
        const run = async () => {
          while (!cancelled) {
            const response = await fetch('/terminal/read', {
              method: 'POST',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ id, timeoutMs: 25000 }),
              signal: controller.signal
            })
            if (!response.ok) {
              let message = `HTTP ${response.status}`
              try {
                const payload = await response.json()
                message = payload.error?.message ?? payload.error ?? message
              } catch {
                // Keep the status code.
              }
              throw new Error(message)
            }
            const result = (await response.json()) as {
              ok: boolean
              data?: string
              closed?: boolean
              error?: string
            }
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
          if (error instanceof DOMException && error.name === 'AbortError') return
          const message = error instanceof Error ? error.message : String(error)
          if (message.includes('终端不存在') || message.includes('Terminal not found')) {
            handlers.onEnd?.()
            return
          }
          handlers.onError?.(error instanceof Error ? error : new Error(message))
        })
        return () => {
          cancelled = true
          controller.abort()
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
    openWindow: async (hash = '') => {
      const url = `${window.location.pathname}${window.location.search}${hash}`
      const opened = window.open(url, '_blank', 'width=1280,height=900')
      if (opened) {
        try {
          opened.opener = null
        } catch {
          // Ignore cross-window access restrictions.
        }
      }
      return true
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

function isNativeWebView2(): boolean {
  return typeof window !== 'undefined' &&
    Boolean((window as any).chrome?.webview && (window as any).__GIT_NATIVE_WEBVIEW2__)
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const chunk = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function createWebView2Api(): ElectronApi {
  const wv = (window as any).chrome.webview
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  const termListeners = new Map<string, { onData: (d: string) => void; onEnd?: () => void }>()
  const earlyTermChunks = new Map<string, string[]>()
  const earlyTermClosed = new Set<string>()
  const decoders = new Map<string, TextDecoder>()

  const decodeChunk = (termId: string, base64Data: string): string => {
    try {
      const binary = atob(base64Data)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      let dec = decoders.get(termId)
      if (!dec) {
        dec = new TextDecoder()
        decoders.set(termId, dec)
      }
      return dec.decode(bytes, { stream: true })
    } catch {
      return ''
    }
  }

  wv.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'rpc-reply') {
      const replyId = typeof msg.reqId === 'number' ? msg.reqId : msg.id
      if (typeof replyId !== 'number') return
      const entry = pending.get(replyId)
      if (!entry) return
      pending.delete(replyId)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error?.message ?? translate(getStoredLanguage(), 'unknownCoreError')))
      return
    }
    if (msg.type === 'term-data' && typeof msg.id === 'string') {
      const listener = termListeners.get(msg.id)
      if (!listener) {
        if (msg.data) {
          const list = earlyTermChunks.get(msg.id) ?? []
          list.push(msg.data)
          if (list.length > 256) list.shift()
          earlyTermChunks.set(msg.id, list)
        }
        if (msg.closed) {
          earlyTermClosed.add(msg.id)
        }
        return
      }
      if (msg.data) {
        listener.onData(decodeChunk(msg.id, msg.data))
      }
      if (msg.closed) {
        decoders.delete(msg.id)
        termListeners.delete(msg.id)
        listener.onEnd?.()
      }
      return
    }
    if (msg.type === 'fullscreen-changed') {
      window.dispatchEvent(new CustomEvent('native-fullscreen-changed', { detail: Boolean(msg.fullscreen) }))
      return
    }
    if (msg.type === 'agent-task-event') {
      window.dispatchEvent(new CustomEvent('native-agent-task-event', { detail: msg }))
    }
  })

  const callNative = <T = any>(payload: Record<string, unknown>): Promise<T> => {
    const reqId = requestId++
    return new Promise<T>((resolve, reject) => {
      pending.set(reqId, { resolve, reject })
      wv.postMessage({ ...payload, reqId })
    })
  }

  return {
    invoke: async <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      return callNative<T>({ type: 'rpc', method, params })
    },
    pickFolder: async () => {
      const r = await callNative<{ path: string }>({ type: 'dialog.folder' })
      return r.path || null
    },
    pickFile: async (_filters, imageOnly = false) => {
      const r = await callNative<{ path: string }>({ type: 'dialog.file', imageOnly })
      return r.path || null
    },
    pickFiles: async (_filters, imageOnly = false) => {
      const r = await callNative<{ paths: string[] }>({ type: 'dialog.files', imageOnly })
      return Array.isArray(r.paths) ? r.paths.filter(Boolean) : []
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
      const base64 = arrayBufferToBase64(await file.arrayBuffer())
      return callNative<{ ok: boolean; config: unknown; fileName: string }>({
        type: 'app.uploadBackground',
        ext,
        base64
      })
    },
    uploadTerminalBackground: async (file: File) => {
      const dot = file.name.lastIndexOf('.')
      const ext = dot >= 0 ? file.name.slice(dot) : '.png'
      const base64 = arrayBufferToBase64(await file.arrayBuffer())
      return callNative<{ ok: boolean; config: unknown; fileName: string }>({
        type: 'app.uploadTerminalBackground',
        ext,
        base64
      })
    },
    openPath: async (target: string) => {
      await callNative({ type: 'app.openPath', target })
      return ''
    },
    showItemInFolder: async (target: string) => {
      await callNative({ type: 'app.showInFolder', target })
    },
    openExternal: async (url: string) => {
      await callNative({ type: 'app.openExternal', url })
    },
    openTerminal: async (target: string) => {
      const r = await callNative<{ ok: boolean }>({ type: 'app.openTerminal', target })
      return r.ok
    },
    openEditor: async (target: string, editor?: string) => {
      const r = await callNative<{ ok: boolean }>({ type: 'app.openEditor', target, editor })
      return r.ok
    },
    terminal: {
      start: async (options) => {
        const result = await callNative<{ ok: boolean; terminal?: TerminalInfo; error?: string }>({
          type: 'terminal.start',
          ...options
        })
        if (!result.ok || !result.terminal) throw new Error(result.error ?? 'Failed to start terminal')
        return result.terminal
      },
      write: async (id, data) => {
        await callNative({ type: 'terminal.write', terminalId: id, data })
      },
      resize: async (id, cols, rows) => {
        await callNative({ type: 'terminal.resize', terminalId: id, cols, rows })
      },
      close: async (id) => {
        earlyTermChunks.delete(id)
        earlyTermClosed.delete(id)
        decoders.delete(id)
        try {
          await callNative({ type: 'terminal.close', terminalId: id })
        } finally {
          earlyTermChunks.delete(id)
          earlyTermClosed.delete(id)
          decoders.delete(id)
        }
      },
      list: async () => {
        const r = await callNative<{ terminals: TerminalInfo[] }>({ type: 'terminal.list' })
        return r.terminals
      },
      stream: (id, handlers) => {
        termListeners.set(id, { onData: handlers.onData, onEnd: handlers.onEnd })
        const early = earlyTermChunks.get(id)
        if (early && early.length > 0) {
          earlyTermChunks.delete(id)
          for (const b64 of early) {
            handlers.onData(decodeChunk(id, b64))
          }
        }
        if (earlyTermClosed.has(id)) {
          earlyTermClosed.delete(id)
          decoders.delete(id)
          termListeners.delete(id)
          handlers.onEnd?.()
        }
        return () => {
          termListeners.delete(id)
          earlyTermChunks.delete(id)
          earlyTermClosed.delete(id)
          decoders.delete(id)
        }
      }
    },
    getVersion: async () => {
      const r = await callNative<{ version: string }>({ type: 'app.getVersion' })
      return r.version
    },
    setTheme: async (theme?: 'dark' | 'light' | 'sepia' | 'system') => {
      if (theme && theme !== 'system') {
        wv.postMessage({ type: 'app.setTheme', theme })
      }
    },
    openWindow: async (hash = '') => {
      const r = await callNative<{ ok: boolean }>({ type: 'app.newWindow', hash })
      return Boolean(r?.ok)
    },
    window: {
      minimize: async () => { wv.postMessage({ type: 'app.minimize' }) },
      maximize: async () => { wv.postMessage({ type: 'app.maximize' }) },
      close: async () => { wv.postMessage({ type: 'app.quit' }) }
    },
    quit: async () => {
      wv.postMessage({ type: 'app.quit' })
    },
    onCoreLog: () => () => {}
  }
}

export function installHttpBridge(): void {
  if ((window as any).api) return
  ;(window as any).api = isNativeWebView2() ? createWebView2Api() : createHttpApi()
}
