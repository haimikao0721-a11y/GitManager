import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Loader2, Search } from 'lucide-react'
import type { FlatConfigValue } from '@/lib/agentConfig'
import { cn } from '@/lib/utils'

type PickerSize = 'sm' | 'md' | 'lg'

const sizeClass: Record<PickerSize, string> = {
  sm: 'h-7 px-2 text-[11px]',
  md: 'h-8 px-2.5 text-[11px]',
  lg: 'h-9 px-3 text-[13px]'
}

export function ConfigPicker({
  value,
  values,
  onChange,
  placeholder = '—',
  className,
  disabled,
  loading,
  size = 'md',
  searchPlaceholder = '搜索…',
  emptyText = '没有匹配项',
  searchable,
  portal = true
}: {
  value: string
  values: FlatConfigValue[]
  onChange: (value: string) => void
  placeholder?: string
  className?: string
  disabled?: boolean
  loading?: boolean
  size?: PickerSize
  searchPlaceholder?: string
  emptyText?: string
  searchable?: boolean
  portal?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [box, setBox] = useState<{
    left: number
    width: number
    top?: number
    bottom?: number
    maxHeight: number
    up: boolean
  }>({ left: 0, width: 280, maxHeight: 320, up: false })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const selected = values.find((item) => item.value === value)
  const showSearch = searchable ?? values.length > 7
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return values
    return values.filter((item) =>
      `${item.name} ${item.value} ${item.group ?? ''} ${item.description ?? ''} ${item.tag ?? ''}`
        .toLowerCase()
        .includes(q)
    )
  }, [query, values])

  const groups = useMemo(() => {
    const out: Array<{ key: string; label: string; items: FlatConfigValue[] }> = []
    for (const item of filtered) {
      const key = item.group || ''
      const last = out[out.length - 1]
      if (last && last.key === key) last.items.push(item)
      else out.push({ key: key || `__${out.length}`, label: key, items: [item] })
    }
    return out
  }, [filtered])

  const updatePosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - 16)
    const left = Math.min(Math.max(rect.right - width, 8), window.innerWidth - width - 8)
    const spaceBelow = window.innerHeight - rect.bottom
    const spaceAbove = rect.top
    const up = spaceBelow < 300 && spaceAbove > spaceBelow
    const maxHeight = Math.min(340, Math.max(180, (up ? spaceAbove : spaceBelow) - 12))
    setBox({
      left,
      width,
      maxHeight,
      up,
      ...(up
        ? { bottom: window.innerHeight - rect.top + 4 }
        : { top: rect.bottom + 4 })
    })
  }

  useLayoutEffect(() => {
    if (open) updatePosition()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    const index = values.findIndex((item) => item.value === value)
    setActive(index >= 0 ? index : 0)
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      const selectedItem = menuRef.current?.querySelector('[data-selected="true"]')
      selectedItem?.scrollIntoView({ block: 'nearest' })
    }, 20)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open) return
    setActive((current) => Math.min(current, Math.max(0, filtered.length - 1)))
  }, [filtered.length, open])

  useEffect(() => {
    if (!open) return
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[data-config-item="true"]')
    items?.[active]?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const choose = (next: string) => {
    onChange(next)
    setOpen(false)
    triggerRef.current?.focus()
  }

  const onMenuKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((current) => (filtered.length ? (current + 1) % filtered.length : 0))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((current) =>
        filtered.length ? (current - 1 + filtered.length) % filtered.length : 0
      )
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const item = filtered[active]
      if (item) choose(item.value)
    }
  }

  const menu = (
    <div
      ref={menuRef}
      data-config-picker="true"
      onKeyDown={onMenuKeyDown}
      style={
        portal
          ? {
              position: 'fixed',
              left: box.left,
              width: box.width,
              top: box.top,
              bottom: box.bottom,
              zIndex: 140
            }
          : {
              position: 'absolute',
              right: 0,
              width: Math.max(box.width, 250),
              zIndex: 60,
              ...(box.up
                ? { bottom: 'calc(100% + 4px)' }
                : { top: 'calc(100% + 4px)' })
            }
      }
      className="flex flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--panel-solid)] shadow-lg"
    >
      {showSearch ? (
        <div className="relative shrink-0 border-b border-[var(--border)] p-1.5">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--faint)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={searchPlaceholder}
            className="h-7 w-full rounded border border-transparent bg-[var(--panel-soft)] pl-7 pr-2 text-[11px] text-[var(--text)] outline-none placeholder:text-[var(--faint)] focus:border-[var(--accent-border)]"
          />
        </div>
      ) : null}

      <div
        className="min-h-0 flex-1 overflow-y-auto p-1"
        style={{ maxHeight: Math.max(120, box.maxHeight - (showSearch ? 44 : 8)) }}
      >
        {filtered.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-[var(--faint)]">
            {emptyText}
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.key}>
              {group.label ? (
                <div className="px-2 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                  {group.label}
                </div>
              ) : null}
              {group.items.map((item) => {
                const index = filtered.indexOf(item)
                const isSelected = item.value === value
                return (
                  <button
                    key={`${group.key}:${item.value}`}
                    type="button"
                    data-selected={isSelected || undefined}
                    data-config-item="true"
                    title={item.description || item.name}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => choose(item.value)}
                    className={cn(
                      'focus-ring flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] transition-colors',
                      isSelected
                        ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                        : index === active
                          ? 'bg-[var(--panel-soft)] text-[var(--text-strong)]'
                          : 'text-[var(--text)] hover:bg-[var(--panel-soft)]'
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                    {item.tag ? (
                      <span className="shrink-0 rounded bg-[var(--panel-soft)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--muted)]">
                        {item.tag}
                      </span>
                    ) : null}
                    {isSelected ? <Check className="h-3.5 w-3.5 shrink-0" /> : null}
                  </button>
                )
              })}
            </div>
          ))
        )}
      </div>
    </div>
  )

  return (
    <div className={cn('relative min-w-0', className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={selected?.name || value || placeholder}
        onClick={() => setOpen((current) => !current)}
        className={cn(
          'focus-ring flex w-full items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--input-bg)] text-left text-[var(--text)] transition-colors hover:border-[var(--border-strong)] disabled:pointer-events-none disabled:opacity-45',
          sizeClass[size]
        )}
      >
        <span className={cn('min-w-0 flex-1 truncate', !selected && !value && 'text-[var(--faint)]')}>
          {selected?.name || value || placeholder}
        </span>
        {selected?.tag ? (
          <span className="shrink-0 rounded bg-[var(--panel-soft)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--muted)]">
            {selected.tag}
          </span>
        ) : null}
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--faint)]" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
        )}
      </button>

      {open && typeof document !== 'undefined'
        ? portal
          ? createPortal(menu, document.body)
          : menu
        : null}
    </div>
  )
}
