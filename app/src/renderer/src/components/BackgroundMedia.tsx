import { memo, useEffect, useRef, useState } from 'react'
import type { AppearanceSettings, Theme } from '@/types/api'
import { resolveBackgroundStyles } from '@/lib/appearance'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

function readReduceEffects(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.documentElement.dataset.reduceEffects === '1'
  )
}

function useReduceEffects(): boolean {
  const [reduce, setReduce] = useState(readReduceEffects)
  useEffect(() => {
    const update = () => setReduce(readReduceEffects())
    window.addEventListener('gitmgr:performance-profile', update)
    return () => window.removeEventListener('gitmgr:performance-profile', update)
  }, [])
  return reduce
}

function BackgroundMediaImpl({
  theme,
  appearance,
  className,
  silent = false
}: {
  theme: Theme
  appearance?: Partial<AppearanceSettings> | null
  className?: string
  silent?: boolean
}) {
  const { t } = useI18n()
  const background = resolveBackgroundStyles(theme, appearance)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const reduceEffects = useReduceEffects()
  const isVideo = background.kind === 'video'
  const muted = silent || background.muted

  useEffect(() => {
    const video = videoRef.current
    if (!video || !isVideo) return
    video.muted = muted
    video.volume = Math.max(0, Math.min(1, background.volume / 100))
    if (reduceEffects) {
      // Low-spec / low-VRAM mode: keep the static first frame, never decode a loop.
      try {
        video.pause()
      } catch {
        // Ignore playback restrictions.
      }
      return
    }
    if (!muted) {
      const attempt = video.play()
      if (attempt) {
        attempt.catch(() => {
          // Some browsers block autoplay with sound; keep the video playing
          // silently instead of leaving a frozen background.
          video.muted = true
          void video.play().catch(() => {})
        })
      }
    }
  }, [background.url, background.volume, isVideo, muted, reduceEffects])

  if (!background.active) return null

  const imageStyle = reduceEffects
    ? { ...background.imageStyle, filter: undefined }
    : background.imageStyle
  const mediaStyle = reduceEffects
    ? { ...background.mediaStyle, filter: undefined }
    : background.mediaStyle

  return (
    <div
      aria-hidden="true"
      className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}
    >
      {background.kind === 'image' ? (
        <div className="absolute inset-0" style={imageStyle} />
      ) : null}

      {background.kind === 'video' ? (
        <video
          ref={videoRef}
          key={background.url}
          className="absolute inset-0 h-full w-full"
          style={mediaStyle}
          src={background.url}
          autoPlay={!reduceEffects}
          muted={muted}
          loop={!reduceEffects}
          playsInline
          controls={false}
          disablePictureInPicture
          preload={reduceEffects ? 'metadata' : 'auto'}
          tabIndex={-1}
        />
      ) : null}

      {background.kind === 'web' && !reduceEffects ? (
        <iframe
          key={background.url}
          className="absolute inset-0 h-full w-full border-0"
          style={background.mediaStyle}
          src={background.url}
          sandbox={`allow-scripts allow-presentation${
            background.allowSameOrigin ? ' allow-same-origin' : ''
          }`}
          allow={background.allow}
          allowFullScreen
          referrerPolicy="no-referrer"
          loading="eager"
          tabIndex={-1}
          title={t('dynamicWallpaperTitle')}
        />
      ) : null}

      <div className="absolute inset-0" style={background.overlayStyle} />
    </div>
  )
}

export const BackgroundMedia = memo(BackgroundMediaImpl, (prev, next) => {
  if (
    prev.theme !== next.theme ||
    prev.className !== next.className ||
    prev.silent !== next.silent
  ) {
    return false
  }
  const a = prev.appearance
  const b = next.appearance
  return (
    a?.backgroundImage === b?.backgroundImage &&
    a?.backgroundFit === b?.backgroundFit &&
    a?.backgroundScale === b?.backgroundScale &&
    a?.backgroundPositionX === b?.backgroundPositionX &&
    a?.backgroundPositionY === b?.backgroundPositionY &&
    a?.backgroundOpacity === b?.backgroundOpacity &&
    a?.backgroundBlur === b?.backgroundBlur &&
    a?.backgroundOverlayOpacity === b?.backgroundOverlayOpacity &&
    a?.backgroundVolume === b?.backgroundVolume &&
    a?.backgroundMuted === b?.backgroundMuted
  )
})
