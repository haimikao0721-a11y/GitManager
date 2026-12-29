import type {
  ResolvedBackgroundMedia,
  TerminalInfo,
  TerminalStartOptions
} from './api'

export interface TerminalStreamHandlers {
  onData: (chunk: string) => void
  onEnd?: () => void
  onError?: (error: Error) => void
}

export interface ElectronApi {
  invoke<T = any>(method: string, params?: Record<string, unknown>): Promise<T>
  pickFolder(): Promise<string | null>
  pickFile(
    filters?: Array<{ name: string; extensions: string[] }>,
    imageOnly?: boolean
  ): Promise<string | null>
  pickFiles(
    filters?: Array<{ name: string; extensions: string[] }>,
    imageOnly?: boolean
  ): Promise<string[]>
  uploadBackground(file: File): Promise<{ config: unknown; fileName: string }>
  uploadTerminalBackground(file: File): Promise<{ config: unknown; fileName: string }>
  resolveBackgroundUrl(url: string): Promise<ResolvedBackgroundMedia>
  openPath(target: string): Promise<string>
  showItemInFolder(target: string): Promise<void>
  openExternal(url: string): Promise<void>
  openTerminal(target: string): Promise<boolean>
  openEditor(target: string, editor?: string): Promise<boolean>
  getVersion(): Promise<string>
  setTheme(theme: 'dark' | 'light' | 'sepia' | 'system'): Promise<void>
  openWindow(hash?: string): Promise<boolean>
  terminal: {
    start(options: TerminalStartOptions): Promise<TerminalInfo>
    write(id: string, data: string): Promise<void>
    resize(id: string, cols: number, rows: number): Promise<void>
    close(id: string): Promise<void>
    list(): Promise<TerminalInfo[]>
    stream(id: string, handlers: TerminalStreamHandlers): () => void
  }
  quit(): Promise<void>
  window: {
    minimize(): Promise<void>
    maximize(): Promise<void>
    close(): Promise<void>
  }
  onCoreLog(callback: (line: string) => void): () => void
}

declare global {
  interface Window {
    api: ElectronApi
  }
}

export {}
