import { useEffect, useMemo, useState } from 'react'
import { Keyboard, RotateCcw } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFINITIONS,
  eventToShortcut,
  findShortcutConflict,
  formatShortcut,
  isValidShortcut,
  normalizeShortcuts,
  shortcutLabel,
  type ShortcutAction
} from '@/lib/shortcuts'
import { Button, Card, SectionTitle, Tooltip } from '@/components/ui'
import { cn } from '@/lib/utils'

const GROUP_LABELS = {
  global: { zh: '全局', en: 'Global' },
  repos: { zh: '仓库页签', en: 'Repository tabs' },
  pages: { zh: '页面导航', en: 'Page navigation' },
  workflow: { zh: '工作流', en: 'Workflow' }
} as const

export function ShortcutSettings() {
  const { language } = useI18n()
  const config = useAppStore((state) => state.config)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const toast = useAppStore((state) => state.toast)
  const [recording, setRecording] = useState<ShortcutAction | null>(null)
  const [error, setError] = useState('')
  const shortcuts = useMemo(
    () => normalizeShortcuts(config?.settings.shortcuts),
    [config?.settings.shortcuts]
  )

  const saveBinding = (action: ShortcutAction, binding: string) => {
    void updateSettings({ shortcuts: { ...shortcuts, [action]: binding } }).then(() => {
      toast(
        'success',
        language === 'en' ? 'Shortcut saved' : '快捷键已保存',
        binding
          ? formatShortcut(binding)
          : language === 'en'
            ? 'Disabled'
            : '未设置'
      )
    })
  }

  useEffect(() => {
    if (!recording) return
    const handler = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') {
        setRecording(null)
        setError('')
        return
      }
      if (event.code === 'Backspace' || event.code === 'Delete') {
        saveBinding(recording, '')
        setRecording(null)
        setError('')
        return
      }
      const binding = eventToShortcut(event)
      if (!binding) {
        setError(language === 'en' ? 'Press another key together with the modifier.' : '再按一个非修饰键。')
        return
      }
      if (!isValidShortcut(binding)) {
        setError(
          language === 'en'
            ? 'Use Ctrl/Alt with a key, or an F-key.'
            : '需要带 Ctrl / Alt 的组合键，或使用 F1-F24。'
        )
        return
      }
      const conflict = findShortcutConflict(shortcuts, recording, binding)
      if (conflict) {
        setError(
          language === 'en'
            ? `Already used by “${shortcutLabel(conflict.action, language)}”.`
            : `已被「${shortcutLabel(conflict.action, language)}」使用。`
        )
        return
      }
      saveBinding(recording, binding)
      setRecording(null)
      setError('')
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [language, recording, shortcuts])

  const resetAll = () => {
    void updateSettings({ shortcuts: { ...DEFAULT_SHORTCUTS } }).then(() => {
      toast('success', language === 'en' ? 'Shortcuts reset' : '快捷键已恢复默认')
    })
  }

  return (
    <Card className="p-4">
      <SectionTitle
        title={language === 'en' ? 'Keyboard Shortcuts' : '快捷键'}
        action={
          <Button size="sm" variant="ghost" onClick={resetAll}>
            <RotateCcw className="h-3.5 w-3.5" />
            {language === 'en' ? 'Reset all' : '全部恢复默认'}
          </Button>
        }
      />
      <div className="mb-3 flex items-start gap-2 text-[11px] text-[var(--faint)]">
        <Keyboard className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          {language === 'en'
            ? 'Click a shortcut, then press the new combination. Esc cancels; Backspace/Delete disables it.'
            : '点击快捷键后按下新的组合键；Esc 取消，Backspace/Delete 取消绑定。'}
        </span>
      </div>

      {error ? (
        <div className="mb-3 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--danger)]">
          {error}
        </div>
      ) : null}

      <div className="space-y-4">
        {(Object.keys(GROUP_LABELS) as Array<keyof typeof GROUP_LABELS>).map((group) => {
          const definitions = SHORTCUT_DEFINITIONS.filter((item) => item.group === group)
          if (definitions.length === 0) return null
          return (
            <div key={group}>
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                {GROUP_LABELS[group][language === 'en' ? 'en' : 'zh']}
              </div>
              <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                {definitions.map((definition) => {
                  const value = shortcuts[definition.action]
                  const isRecording = recording === definition.action
                  const changed = value !== DEFAULT_SHORTCUTS[definition.action]
                  return (
                    <div
                      key={definition.action}
                      className={cn(
                        'flex min-w-0 items-center justify-between gap-2 rounded-md border px-2.5 py-2 transition-colors',
                        isRecording
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border)] bg-[var(--panel-soft)]'
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[11.5px] font-medium text-[var(--text)]">
                          {definition.label[language === 'en' ? 'en' : 'zh']}
                        </div>
                        <div className="truncate text-[10px] text-[var(--faint)]">
                          {definition.description[language === 'en' ? 'en' : 'zh']}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          title={
                            language === 'en'
                              ? 'Click to record a shortcut'
                              : '点击录制快捷键'
                          }
                          onClick={() => {
                            setRecording(isRecording ? null : definition.action)
                            setError('')
                          }}
                          className={cn(
                            'focus-ring h-7 min-w-[96px] rounded border px-2 code-font text-[10px] transition-colors',
                            isRecording
                              ? 'border-[var(--accent)] bg-[var(--panel)] text-[var(--accent)]'
                              : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                          )}
                        >
                          {isRecording
                            ? language === 'en'
                              ? 'Press keys…'
                              : '按下按键…'
                            : formatShortcut(value)}
                        </button>
                        {changed ? (
                          <Tooltip content={language === 'en' ? 'Reset' : '恢复默认'}>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7"
                              aria-label={language === 'en' ? 'Reset shortcut' : '恢复默认快捷键'}
                              onClick={() => saveBinding(definition.action, DEFAULT_SHORTCUTS[definition.action])}
                            >
                              <RotateCcw className="h-3 w-3" />
                            </Button>
                          </Tooltip>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </Card>
  )
}
