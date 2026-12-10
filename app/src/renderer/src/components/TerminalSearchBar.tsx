import { useEffect, useRef, useState } from 'react'
import type { SearchAddon } from '@xterm/addon-search'
import { useI18n } from '@/lib/i18n'
import { isImeComposing } from '@/lib/utils'

export function TerminalSearchBar({
  addon,
  open,
  onClose
}: {
  addon: SearchAddon | null
  open: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open) window.setTimeout(() => inputRef.current?.focus(), 0)
  }, [open])

  if (!open) return null

  return (
    <div
      className="absolute right-2 top-2 z-30 flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-elevated)] p-1 shadow-lg"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <input
        ref={inputRef}
        value={text}
        onChange={(event) => {
          const value = event.target.value
          setText(value)
          if (value) addon?.findNext(value, { incremental: true })
          else addon?.clearDecorations()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          } else if (event.key === 'Enter' && !isImeComposing(event)) {
            event.preventDefault()
            if (event.shiftKey) addon?.findPrevious(text)
            else addon?.findNext(text)
          }
        }}
        placeholder={t('terminalSearchPlaceholder')}
        aria-label={t('terminalSearchPlaceholder')}
        className="h-7 w-[180px] rounded border border-[var(--border)] bg-[var(--panel)] px-2 text-[11px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
      />
      <button
        type="button"
        className="h-7 rounded px-1.5 text-[11px] text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
        title={t('terminalSearchPrev')}
        aria-label={t('terminalSearchPrev')}
        onClick={() => addon?.findPrevious(text)}
      >
        ↑
      </button>
      <button
        type="button"
        className="h-7 rounded px-1.5 text-[11px] text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
        title={t('terminalSearchNext')}
        aria-label={t('terminalSearchNext')}
        onClick={() => addon?.findNext(text)}
      >
        ↓
      </button>
      <button
        type="button"
        className="h-7 rounded px-1.5 text-[11px] text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]"
        title={t('terminalSearchClose')}
        aria-label={t('terminalSearchClose')}
        onClick={onClose}
      >
        ×
      </button>
    </div>
  )
}
