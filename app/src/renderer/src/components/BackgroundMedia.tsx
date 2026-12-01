import type { AppearanceSettings, Theme } from '@/types/api'
import { resolveBackgroundStyles } from '@/lib/appearance'
import { cn } from '@/lib/utils'

export function BackgroundMedia({
  theme,
  appearance,
  className
}: {
  theme: Theme
  appearance?: Partial<AppearanceSettings> | null
  className?: string
}) {
  const background = resolveBackgroundStyles(theme, appearance)
  if (!background.active) return null

  return (
    <div
      aria-hidden="true"
      className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}
    >
      {background.kind === 'image' ? (
        <div className="absolute inset-0" style={background.imageStyle} />
      ) : null}

      {background.kind === 'video' ? (
        <video
          key={background.url}
          className="absolute inset-0 h-full w-full"
          style={background.mediaStyle}
          src={background.url}
          autoPlay
          muted
          loop
          playsInline
          controls={false}
          disablePictureInPicture
          preload="auto"
          tabIndex={-1}
        />
      ) : null}

      {background.kind === 'web' ? (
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
          title="Dynamic wallpaper"
        />
      ) : null}

      <div className="absolute inset-0" style={background.overlayStyle} />
    </div>
  )
}
