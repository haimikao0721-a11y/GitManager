import { useEffect, useLayoutEffect, useRef } from 'react'
import { Bot, Blocks, Gauge, ListChecks } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { Button, Card } from '@/components/ui'
import { cn } from '@/lib/utils'
import { ExtensionsPage } from '@/pages/ExtensionsPage'
import { SchedulerPage } from '@/pages/SchedulerPage'
import { UsagePage } from '@/pages/UsagePage'

export function AgentHubPage() {
  const { t } = useI18n()
  const activeTab = useAppStore((state) => state.agentHubTab)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const setAgentDispatchOpen = useAppStore((state) => state.setAgentDispatchOpen)
  const extensionStatuses = useAppStore((state) => state.extensionStatuses)
  const detectExtensions = useAppStore((state) => state.detectExtensions)
  const contentRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0 })
  }, [activeTab])

  useEffect(() => {
    if (Object.keys(extensionStatuses).length === 0) void detectExtensions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const tabs = [
    { id: 'extensions' as const, label: t('navExtensions'), icon: Blocks },
    { id: 'scheduler' as const, label: t('navScheduler'), icon: ListChecks },
    { id: 'usage' as const, label: t('navUsage'), icon: Gauge }
  ]

  return (
    <div className="h-full min-h-0 p-2">
      <Card className="agent-surface flex h-full min-h-0 flex-col overflow-hidden p-0">
        <div className="shrink-0 px-5 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
                <Bot className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h1 className="text-sm font-semibold text-[var(--text-strong)]">
                  {t('agentHubTitle')}
                </h1>
                <p className="truncate text-[11px] text-[var(--muted)]">
                  {t('agentHubDesc')}
                </p>
              </div>
            </div>
            <Button size="sm" variant="primary" onClick={() => setAgentDispatchOpen(true)}>
              <Bot className="h-3.5 w-3.5" />
              {t('agentDispatchBtn')}
            </Button>
          </div>

          <div className="-mb-px mt-2.5 flex flex-wrap items-center gap-1">
            {tabs.map((tab) => {
              const Icon = tab.icon
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setAgentHubTab(tab.id)}
                  className={cn(
                    'focus-ring -mb-px inline-flex items-center gap-1.5 border-b-2 px-2.5 pb-2 pt-1.5 text-[12px] font-medium transition-colors',
                    activeTab === tab.id
                      ? 'border-[var(--accent)] text-[var(--accent)]'
                      : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tab.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="h-px shrink-0 bg-[var(--border)]" />

        <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {activeTab === 'extensions' ? <ExtensionsPage embedded /> : null}
          {activeTab === 'scheduler' ? <SchedulerPage embedded /> : null}
          {activeTab === 'usage' ? <UsagePage embedded /> : null}
        </div>
      </Card>
    </div>
  )
}
