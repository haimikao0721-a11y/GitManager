import { useEffect, useState } from 'react'

export function isFullscreen(): boolean {
  return Boolean(document.fullscreenElement)
}

export async function toggleFullscreen(): Promise<void> {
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
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])
  return fullscreen
}
