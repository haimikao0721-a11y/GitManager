import { useEffect, useState } from 'react'

function isNativeWv(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).chrome?.webview && (window as any).__GIT_NATIVE_WEBVIEW2__)
}

let nativeFullscreenCached = false

export function isFullscreen(): boolean {
  return isNativeWv() ? nativeFullscreenCached : Boolean(document.fullscreenElement)
}

export async function toggleFullscreen(): Promise<void> {
  if (isNativeWv()) {
    ;(window as any).chrome.webview.postMessage({ type: 'app.toggleFullscreen', id: Date.now() })
    return
  }
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
    } else if (document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen()
    }
  } catch {
    // Fullscreen can be denied by the browser/OS; keep the app usable.
  }
}

export function useFullscreenState(): boolean {
  const [fullscreen, setFullscreen] = useState(isFullscreen)
  useEffect(() => {
    const onChange = () => setFullscreen(isFullscreen())
    const onNative = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail
      nativeFullscreenCached = Boolean(detail)
      setFullscreen(nativeFullscreenCached)
    }
    document.addEventListener('fullscreenchange', onChange)
    window.addEventListener('native-fullscreen-changed', onNative)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      window.removeEventListener('native-fullscreen-changed', onNative)
    }
  }, [])
  return fullscreen
}
