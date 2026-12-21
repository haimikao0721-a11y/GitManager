import { useMemo } from 'react'
import { Check, Sparkles } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import { normalizeTerminalAppearance, resolveTerminalTheme } from '@/lib/terminalAppearance'
import {
  TERMINAL_SKINS,
  resolveActiveTerminalSkin,
  type TerminalSkinDefinition
} from '@/lib/terminalSkins'
import { TerminalSkinLayer } from '@/components/TerminalSkinLayer'
import { Switch } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { TerminalSkinSetting } from '@/types/api'

const AUTO_SWATCH = ['#0c1f17', '#260c0f', '#0b1326', '#150f20']
const AUTO_DOTS = ['#ffd166', '#ff7a6b', '#7de8ff']

function skinName(skin: TerminalSkinDefinition, english: boolean): string {
  return english ? skin.nameEn : skin.nameZh
}

function skinTag(skin: TerminalSkinDefinition, english: boolean): string {
  return english ? skin.tagEn : skin.tagZh
}

function SkinCard({
  setting,
  active,
  title,
  subtitle,
  swatch,
  dots,
  icon,
  onSelect
}: {
  setting: TerminalSkinSetting
  active: boolean
  title: string
  subtitle: string
  swatch: string[]
  dots: string[]
  icon?: boolean
  onSelect: (setting: TerminalSkinSetting) => void
}) {
  const gradient = icon
    ? 'linear-gradient(135deg, var(--panel-hover) 0%, var(--panel-soft) 100%)'
    : `linear-gradient(135deg, ${swatch[0]} 0%, ${swatch[0]} 32%, ${swatch[1] ?? swatch[0]} 135%)`
  return (
    <button
      type="button"
      onClick={() => onSelect(setting)}
      aria-pressed={active}
      className={cn(
        'focus-ring group relative overflow-hidden rounded-md border text-left transition-colors',
        active
          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)] shadow-[inset_0_0_0_1px_var(--accent-border)]'
          : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
      )}
    >
      <span
        className="relative flex h-9 w-full items-center justify-end gap-1 px-1.5"
        style={{ background: gradient }}
        aria-hidden="true"
      >
        {dots.map((color, index) => (
          <span
            key={index}
            className="h-2 w-2 rounded-full border border-black/20"
            style={{ backgroundColor: color }}
          />
        ))}
        {active ? (
          <span className="absolute left-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/35 text-white shadow-sm">
            <Check className="h-2.5 w-2.5" strokeWidth={3} />
          </span>
        ) : null}
      </span>
      <span className="block px-2 pb-1.5 pt-1">
        <span className="block truncate text-[11px] font-semibold">{title}</span>
        <span className="block truncate text-[9.5px] leading-[14px] text-[var(--faint)]">
          {subtitle}
        </span>
      </span>
    </button>
  )
}

export function TerminalSkinSettings() {
  const { t, language } = useI18n()
  const config = useAppStore((state) => state.config)
  const updateTerminalAppearance = useAppStore((state) => state.updateTerminalAppearance)
  const english = language === 'en'
  const theme = config?.settings.theme ?? 'dark'
  const appearance = useMemo(
    () => normalizeTerminalAppearance(config?.settings.terminalAppearance),
    [config?.settings.terminalAppearance]
  )
  const resolvedTheme = useMemo(
    () => resolveTerminalTheme(appearance, theme),
    [appearance, theme]
  )
  const activeSkin = useMemo(
    () => resolveActiveTerminalSkin(appearance.skin),
    [appearance.skin]
  )
  const activeName = activeSkin.definition
    ? skinName(activeSkin.definition, english)
    : t('terminalSkinNone')

  const selectSkin = (setting: TerminalSkinSetting) => {
    if (setting === appearance.skin) return
    void updateTerminalAppearance({ skin: setting }, { saveNow: true })
  }

  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
          <Sparkles className="h-3 w-3 text-[var(--accent)]" />
          {t('terminalSkinSectionTitle')}
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--muted)]">
          <span>{t('terminalSkinMotion')}</span>
          <Switch
            checked={appearance.skinMotion}
            onCheckedChange={(checked) =>
              void updateTerminalAppearance({ skinMotion: checked }, { saveNow: true })
            }
          />
        </label>
      </div>

      <div
        className="relative mb-2.5 h-[94px] overflow-hidden rounded-md border border-[var(--border)]"
        style={{ backgroundColor: resolvedTheme.background || '#0f1013' }}
      >
        <TerminalSkinLayer
          skin={activeSkin.id}
          motion={appearance.skinMotion}
          compact
        />
        <div
          className="relative z-10 flex h-full flex-col justify-center gap-0.5 px-3 text-[11px] leading-[1.5]"
          style={{
            color: resolvedTheme.foreground,
            fontFamily: appearance.fontFamily,
            fontVariantLigatures: 'none'
          }}
        >
          <div>
            <span style={{ color: resolvedTheme.green }}>PS</span>{' '}
            <span style={{ color: resolvedTheme.blue }}>C:\repo</span>{' '}
            <span style={{ color: resolvedTheme.magenta }}>(main)</span>
            <span>&gt; </span>
            <span style={{ color: resolvedTheme.yellow }}>git</span>{' '}
            <span>status</span>
            <span style={{ color: resolvedTheme.cyan }}> -sb</span>
          </div>
          <div>
            <span style={{ color: resolvedTheme.green }}>## main</span>
            <span style={{ color: resolvedTheme.brightBlack }}>...origin/main</span>
          </div>
          <div>
            <span style={{ color: resolvedTheme.green }}> A </span>
            <span>src/theme.ts</span>{' '}
            <span style={{ color: resolvedTheme.yellow }}> M </span>
            <span>src/term.tsx</span>{' '}
            <span style={{ color: resolvedTheme.red }}> D </span>
            <span>old.css</span>
          </div>
          <div className="flex items-center gap-1">
            <span style={{ color: resolvedTheme.green }}>PS</span>{' '}
            <span style={{ color: resolvedTheme.blue }}>C:\repo</span>
            <span>&gt; </span>
            <span
              className="inline-block h-[1em] w-[0.55em] align-text-bottom"
              style={{ backgroundColor: resolvedTheme.cursor }}
            />
          </div>
        </div>
        <span className="absolute right-2 top-2 z-20 rounded-full bg-black/40 px-2 py-0.5 text-[10px] font-medium text-white/90 backdrop-blur-sm">
          {activeSkin.auto && activeSkin.definition
            ? t('terminalSkinAutoActive', { name: activeName })
            : activeName}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <SkinCard
          setting=""
          active={appearance.skin === ''}
          title={t('terminalSkinNone')}
          subtitle={t('terminalSkinNoneTag')}
          swatch={[]}
          dots={['#8b909a', '#646a76', '#3f434c']}
          icon
          onSelect={selectSkin}
        />
        <SkinCard
          setting="auto"
          active={appearance.skin === 'auto'}
          title={t('terminalSkinAuto')}
          subtitle={t('terminalSkinAutoTag')}
          swatch={AUTO_SWATCH}
          dots={AUTO_DOTS}
          onSelect={selectSkin}
        />
        {TERMINAL_SKINS.map((skin) => (
          <SkinCard
            key={skin.id}
            setting={skin.id}
            active={appearance.skin === skin.id}
            title={skinName(skin, english)}
            subtitle={skinTag(skin, english)}
            swatch={skin.swatch}
            dots={skin.swatch.slice(1)}
            onSelect={selectSkin}
          />
        ))}
      </div>

      <div className="mt-1.5 text-[10px] leading-4 text-[var(--faint)]">
        {appearance.skin === 'auto'
          ? activeSkin.definition
            ? t('terminalSkinAutoActive', { name: activeName })
            : t('terminalSkinAutoIdle')
          : t('terminalSkinHint')}
      </div>
    </div>
  )
}
