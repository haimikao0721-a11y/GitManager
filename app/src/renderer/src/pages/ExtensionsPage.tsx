import { useEffect, useState } from 'react'
import {
  Blocks,
  CheckCircle2,
  Download,
  KeyRound,
  LogIn,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Trash2,
  Wrench,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { AgentExtension } from '@/types/api'
import {
  AGENT_MODEL_STALE_MS,
  authMethodId,
  configOptionValue,
  flattenOptionValues,
  isAgentAuthMethod,
  terminalAuthCommand
} from '@/lib/agentConfig'
import { ConfigPicker } from '@/components/ConfigPicker'
import {
  Badge,
  Button,
  Card,
  Dialog,
  Field,
  Input,
  Select,
  Spinner,
  Switch
} from '@/components/ui'
import { cn } from '@/lib/utils'

interface ExtensionDraft {
  id: string
  alias: string
  name: string
  command: string
  acpArgsText: string
  installCommand: string
  loginCommand: string
  description: string
  permissionMode: 'ask' | 'auto'
  builtin: boolean
  allowAutoTest: boolean
  enabled: boolean
  acpConfigured: boolean
  autoListen: boolean
  configValues: Record<string, string>
}

function toDraft(ext?: AgentExtension): ExtensionDraft {
  if (!ext) {
    return {
      id: '',
      alias: '',
      name: '',
      command: '',
      acpArgsText: '',
      installCommand: '',
      loginCommand: '',
      description: '',
      permissionMode: 'ask',
      builtin: false,
      allowAutoTest: true,
      enabled: false,
      acpConfigured: false,
      autoListen: false,
      configValues: {}
    }
  }
  return {
    id: ext.id,
    alias: ext.alias,
    name: ext.name,
    command: ext.command,
    acpArgsText: (ext.acpArgs ?? []).join(' '),
    installCommand: ext.installCommand,
    loginCommand: ext.loginCommand,
    description: ext.description,
    permissionMode: ext.permissionMode ?? 'ask',
    builtin: ext.builtin,
    allowAutoTest: ext.allowAutoTest,
    enabled: ext.enabled,
    acpConfigured: ext.acpConfigured,
    autoListen: ext.autoListen,
    configValues: ext.configValues ?? {}
  }
}

export function ExtensionsPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useI18n()
  const config = useAppStore((state) => state.config)
  const extensionStatuses = useAppStore((state) => state.extensionStatuses)
  const extensionProbes = useAppStore((state) => state.extensionProbes)
  const extensionModels = useAppStore((state) => state.extensionModels)
  const extensionModelsUpdatedAt = useAppStore((state) => state.extensionModelsUpdatedAt)
  const extensionModelsError = useAppStore((state) => state.extensionModelsError)
  const loadingModels = useAppStore((state) => state.loadingModels)
  const detectingExtensions = useAppStore((state) => state.detectingExtensions)
  const autoConfiguringExtensions = useAppStore((state) => state.autoConfiguringExtensions)
  const probingExtensionId = useAppStore((state) => state.probingExtensionId)
  const authenticatingExtensionId = useAppStore((state) => state.authenticatingExtensionId)
  const detectExtensions = useAppStore((state) => state.detectExtensions)
  const autoConfigureExtensions = useAppStore((state) => state.autoConfigureExtensions)
  const saveExtension = useAppStore((state) => state.saveExtension)
  const deleteExtension = useAppStore((state) => state.deleteExtension)
  const probeExtensionAcp = useAppStore((state) => state.probeExtensionAcp)
  const authenticateExtensionAcp = useAppStore((state) => state.authenticateExtensionAcp)
  const loadExtensionModels = useAppStore((state) => state.loadExtensionModels)
  const runInTerminal = useAppStore((state) => state.runInTerminal)
  const setAgentDispatchOpen = useAppStore((state) => state.setAgentDispatchOpen)
  const setAgentDrawerOpen = useAppStore((state) => state.setAgentDrawerOpen)
  const setAgentHubTab = useAppStore((state) => state.setAgentHubTab)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const agentTasksCount = useAppStore((state) => state.agentTasks.length)

  const [dialogOpen, setDialogOpen] = useState(false)
  const [draft, setDraft] = useState<ExtensionDraft>(() => toDraft())

  const extensions = config?.agentExtensions ?? []
  const refreshableExtensions = extensions.filter(
    (ext) =>
      ext.enabled &&
      ext.acpConfigured &&
      Boolean(extensionStatuses[ext.id]?.installed)
  )
  const refreshingAllModels = refreshableExtensions.some((ext) => loadingModels[ext.id])
  const refreshAllModels = () => {
    for (const ext of refreshableExtensions) {
      if (loadingModels[ext.id]) continue
      void loadExtensionModels(ext.id)
    }
  }

  useEffect(() => {
    if (extensions.length > 0 && Object.keys(extensionStatuses).length === 0 && !detectingExtensions) {
      void detectExtensions()
    }
  }, [detectExtensions, detectingExtensions, extensionStatuses, extensions.length])

  useEffect(() => {
    if (!config) return
    for (const ext of config.agentExtensions ?? []) {
      if (!ext.enabled || !ext.acpConfigured) continue
      const models = extensionModels[ext.id] ?? []
      const updatedAt = extensionModelsUpdatedAt[ext.id] ?? 0
      const fresh = models.length > 0 && Date.now() - updatedAt < AGENT_MODEL_STALE_MS
      if (fresh || loadingModels[ext.id] || extensionModelsError[ext.id]) continue
      void loadExtensionModels(ext.id, true)
    }
  }, [
    config,
    extensionModels,
    extensionModelsUpdatedAt,
    extensionModelsError,
    loadingModels,
    loadExtensionModels
  ])

  const openEditDialog = (ext?: AgentExtension) => {
    setDraft(toDraft(ext))
    setDialogOpen(true)
  }

  const handleSaveDraft = async () => {
    const args = draft.acpArgsText
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    const ok = await saveExtension({
      id: draft.id,
      alias: draft.alias.trim(),
      name: draft.name.trim() || draft.alias.trim(),
      protocol: 'acp',
      command: draft.command.trim(),
      acpArgs: args,
      installCommand: draft.installCommand.trim(),
      loginCommand: draft.loginCommand.trim(),
      versionArgs: '--version',
      description: draft.description.trim(),
      enabled: draft.enabled,
      acpConfigured: draft.acpConfigured,
      autoListen: draft.autoListen,
      permissionMode: draft.permissionMode,
      builtin: draft.builtin,
      allowAutoTest: draft.allowAutoTest,
      configValues: draft.configValues
    })
    if (ok) {
      setDialogOpen(false)
      void detectExtensions(draft.id || undefined)
    }
  }

  return (
    <div className={cn('mx-auto flex flex-col gap-4', embedded ? 'max-w-none p-0' : 'max-w-5xl p-5')}>
      <div className={cn('flex flex-wrap items-start gap-3', embedded ? 'justify-end' : 'justify-between')}>
        {!embedded ? (
          <div>
            <div className="flex items-center gap-2">
              <Blocks className="h-5 w-5 text-[var(--accent)]" />
              <h1 className="text-lg font-semibold text-[var(--text-strong)]">
                {t('extensionsTitle')}
              </h1>
            </div>
            <p className="mt-1 text-xs leading-5 text-[var(--muted)]">
              {t('extensionsSubtitle')}
            </p>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {agentTasksCount > 0 ? (
            <Button variant="secondary" size="sm" onClick={() => setAgentDrawerOpen(true)}>
              <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
              {t('agentTasksDrawerTitle')} ({agentTasksCount})
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            loading={autoConfiguringExtensions}
            disabled={detectingExtensions || autoConfiguringExtensions}
            onClick={() => void autoConfigureExtensions()}
            title={t('extAutoConfigureHint')}
          >
            <Sparkles className="h-3.5 w-3.5" />
            {t('extAutoConfigureBtn')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={detectingExtensions}
            onClick={() => void detectExtensions()}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {detectingExtensions ? t('extDetectingBtn') : t('extDetectAllBtn')}
          </Button>
          {refreshableExtensions.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              loading={refreshingAllModels}
              onClick={refreshAllModels}
              title={t('extRefreshAllModelsHint')}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t('extRefreshAllModelsBtn')}
            </Button>
          ) : null}
          <Button variant="primary" size="sm" onClick={() => openEditDialog()}>
            <Plus className="h-3.5 w-3.5" />
            {t('extAddCustomBtn')}
          </Button>
        </div>
      </div>

      <Card className="agent-tint flex items-start gap-2.5 border-[var(--accent-border)] bg-[var(--accent-soft)]/40 px-3.5 py-2.5 text-xs text-[var(--text)]">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
        <div className="leading-5">{t('extComplianceBanner')}</div>
      </Card>

      <div className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
        {extensions.map((ext) => {
          const st = extensionStatuses[ext.id]
          const probe = extensionProbes[ext.id]
          const isProbing = probingExtensionId === ext.id
          const isAuthenticating = authenticatingExtensionId === ext.id
          const installed = Boolean(st?.installed)
          const brokenShim = Boolean(st?.brokenShim)
          const configOptions = extensionModels[ext.id] ?? []
          const authMethods = probe?.authMethods ?? []
          const agentAuthMethods = authMethods.filter(isAgentAuthMethod)
          const acpLoginCommand =
            terminalAuthCommand(ext, authMethods) || ext.loginCommand || ''
          const autoLoginHint = [
            t('extAutoLoginHint'),
            agentAuthMethods.length > 0
              ? agentAuthMethods
                  .map((method) => method.name || authMethodId(method))
                  .join(' / ')
              : ''
          ]
            .filter(Boolean)
            .join(' · ')
          const authFailed = Boolean(probe?.authError)
          const modelsLoaded = Boolean(extensionModelsUpdatedAt[ext.id]) && configOptions.length > 0
          // Only trust verified probe/session results; otherwise show an
          // explicit unknown state instead of pretending every installed CLI
          // is logged in.
          const loginUnknown = installed && !probe && !modelsLoaded
          const loggedIn =
            installed &&
            !authFailed &&
            Boolean(
              (probe && probe.ok && probe.authenticated !== false) ||
                probe?.authenticated === true ||
                modelsLoaded
            )
          const acpCmdDisplay = [ext.command, ...(ext.acpArgs ?? [])].filter(Boolean).join(' ')
          const selectConfigOptions = configOptions.filter(
            (option) => option.type === 'select' && (option.options?.length ?? 0) > 0
          )

          return (
            <div key={ext.id} className="flex flex-col justify-between gap-3 py-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-[var(--text-strong)]">
                        {ext.name}
                      </span>
                      <Badge variant="outline" className="code-font">
                        @{ext.alias}
                      </Badge>
                      {!ext.allowAutoTest ? (
                        <Badge variant="muted">{t('extManualOnlyBadge')}</Badge>
                      ) : null}
                    </div>
                    {ext.description ? (
                      <p className="mt-1 text-xs leading-5 text-[var(--muted)]">
                        {ext.description}
                      </p>
                    ) : null}
                    {st?.desktopHint && !installed ? (
                      <p className="mt-1 text-[11px] leading-5 text-[var(--warning)]">
                        {st.desktopHint}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {st ? (
                      installed ? (
                        <Badge variant="success">
                          <CheckCircle2 className="mr-1 h-3 w-3" />
                          {t('extInstalledBadge')}
                          {st.version ? ` · ${st.version.slice(0, 18)}` : ''}
                        </Badge>
                      ) : brokenShim ? (
                        <Badge variant="danger">
                          <XCircle className="mr-1 h-3 w-3" />
                          {t('extBrokenShimBadge')}
                        </Badge>
                      ) : (
                        <Badge variant="warning">
                          <XCircle className="mr-1 h-3 w-3" />
                          {t('extMissingBadge')}
                        </Badge>
                      )
                    ) : (
                      <Spinner className="h-3.5 w-3.5" />
                    )}

                    {installed ? (
                      authFailed ? (
                        <Badge
                          variant="warning"
                          title={probe?.authError}
                        >
                          {t('extNotLoggedInBadge')}
                        </Badge>
                      ) : loggedIn ? (
                        <Badge
                          variant="success"
                          title={probe?.selectedAuthMethod || undefined}
                        >
                          {t('extLoggedInBadge')}
                        </Badge>
                      ) : loginUnknown ? (
                        <Badge variant="muted">{t('extLoginUnknownBadge')}</Badge>
                      ) : null
                    ) : null}

                    {ext.acpConfigured ? (
                      probe ? (
                        probe.authError ? (
                          <Badge variant="warning">{t('extAcpVerifyFailedBadge')}</Badge>
                        ) : probe.ok ? (
                          <Badge variant="success">{t('extAcpVerifiedBadge')}</Badge>
                        ) : (
                          <Badge variant="danger">
                            {t('extAcpVerifyFailedBadge')}
                          </Badge>
                        )
                      ) : (
                        <Badge
                          variant={
                            (extensionModels[ext.id]?.length ?? 0) > 0 ? 'success' : 'accent'
                          }
                          title={
                            extensionModelsUpdatedAt[ext.id]
                              ? new Date(extensionModelsUpdatedAt[ext.id]).toLocaleString()
                              : undefined
                          }
                        >
                          {(extensionModels[ext.id]?.length ?? 0) > 0
                            ? t('extAcpPreviouslyVerifiedBadge')
                            : t('extAcpConfiguredBadge')}
                        </Badge>
                      )
                    ) : null}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  <div className="space-y-2.5">
                    <div className="space-y-1.5 py-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-[var(--faint)]">{t('extAcpCmdLabel')}</span>
                    <span className="code-font truncate text-[var(--text)]" title={acpCmdDisplay}>
                      {acpCmdDisplay}
                    </span>
                  </div>
                  {st?.matchedCommand && st.matchedCommand !== ext.command ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 text-[var(--faint)]">
                        {t('extMatchedCommandLabel')}
                      </span>
                      <span
                        className="code-font truncate text-[var(--success)]"
                        title={st.matchedCommand}
                      >
                        {st.matchedCommand}
                      </span>
                    </div>
                  ) : null}
                  {st?.resolvedPath ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 text-[var(--faint)]">Path</span>
                      <span className="code-font truncate text-[var(--muted)]" title={st.resolvedPath}>
                        {st.resolvedPath}
                      </span>
                    </div>
                  ) : ext.installCommand ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 text-[var(--faint)]">{t('extInstallCmdLabel')}</span>
                      <span className="code-font truncate text-[var(--muted)]" title={ext.installCommand}>
                        {ext.installCommand}
                      </span>
                    </div>
                  ) : null}
                  {acpLoginCommand && installed && !loggedIn ? (
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="shrink-0 text-[var(--faint)]"
                        title={t('extLoginCmdAutoLabel')}
                      >
                        {t('extLoginCmdLabel')}
                      </span>
                      <span className="code-font truncate text-[var(--muted)]" title={acpLoginCommand}>
                        {acpLoginCommand}
                      </span>
                    </div>
                  ) : null}
                </div>

                {probe ? (
                  <div
                    className={cn(
                      'rounded-md border px-2.5 py-1.5 text-[11px]',
                      probe.ok
                        ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                        : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]'
                    )}
                  >
                    {probe.ok
                      ? `ACP v${probe.protocolVersion ?? 1} · ${probe.agentInfo?.title || probe.agentInfo?.name || ext.name}`
                      : probe.error}
                  </div>
                ) : null}

                  </div>
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between py-1">
                  <span className="text-xs text-[var(--text)]">{t('extEnabledLabel')}</span>
                  <Switch
                    checked={ext.enabled}
                    onCheckedChange={(checked) =>
                      void saveExtension({
                        ...ext,
                        enabled: checked,
                        acpConfigured: checked ? true : ext.acpConfigured
                      })
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-[var(--muted)]">{t('extPermissionModeLabel')}</span>
                  <Select
                    value={ext.permissionMode}
                    onChange={(event) =>
                      void saveExtension({
                        ...ext,
                        permissionMode: event.target.value === 'auto' ? 'auto' : 'ask'
                      })
                    }
                    className="h-7 w-[195px] text-[11px]"
                  >
                    <option value="ask">{t('extPermAsk')}</option>
                    <option value="auto">{t('extPermAuto')}</option>
                  </Select>
                </div>

                <div className="py-1">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--faint)]">
                      {t('extModelSection')}
                      {selectConfigOptions.length > 0
                        ? ` · ${t('extModelOptionCount', {
                            count: String(selectConfigOptions.length)
                          })}`
                        : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      {extensionModelsUpdatedAt[ext.id] ? (
                        <span className="text-[10px] tabular-nums text-[var(--faint)]">
                          {new Date(extensionModelsUpdatedAt[ext.id]).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit'
                          })}
                        </span>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 gap-1 px-1.5 text-[10px]"
                        loading={Boolean(loadingModels[ext.id])}
                        disabled={!installed || Boolean(loadingModels[ext.id])}
                        onClick={() => void loadExtensionModels(ext.id)}
                      >
                        <RefreshCw className="h-3 w-3" />
                        {selectConfigOptions.length > 0
                          ? t('extRefreshModelsBtn')
                          : t('extLoadModelsBtn')}
                      </Button>
                    </div>
                  </div>
                  {selectConfigOptions.length === 0 ? (
                    <div className="flex items-center gap-2 text-[11px] leading-5 text-[var(--muted)]">
                      {loadingModels[ext.id] ? (
                        <>
                          <Spinner className="h-3 w-3" />
                          {t('extModelsLoading')}
                        </>
                      ) : ext.configValues?.model ? (
                        <span>
                          {t('extCurrentModel')}:{' '}
                          <span className="code-font">{ext.configValues.model}</span>
                        </span>
                      ) : (
                        <span>{t('extModelsNotLoaded')}</span>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {selectConfigOptions.map((option) => {
                        const values = flattenOptionValues(option.options)
                        const selected = configOptionValue(ext, option)
                        return (
                          <div
                            key={option.id}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="text-[11px] text-[var(--muted)]">
                              {option.name}
                            </span>
                            <ConfigPicker
                              size="sm"
                              value={selected}
                              values={values}
                              onChange={(next) =>
                                void saveExtension({
                                  ...ext,
                                  configValues: {
                                    ...(ext.configValues ?? {}),
                                    [option.id]: next
                                  }
                                })
                              }
                              className="w-[240px] shrink-0"
                              searchPlaceholder={t('agentModelSearch')}
                              emptyText={t('agentModelNoMatch')}
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}
                  {extensionModelsError[ext.id] ? (
                    <div className="mt-1 whitespace-pre-wrap break-words text-[10px] leading-4 text-[var(--warning)]">
                      {extensionModelsError[ext.id]}
                    </div>
                  ) : null}
                </div>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border)] pt-2.5">
                {(!installed || brokenShim) && ext.installCommand ? (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void runInTerminal(ext.installCommand)}
                  >
                    <Download className="h-3.5 w-3.5" />
                    {t('extInstallBtn')}
                  </Button>
                ) : null}

                {installed && agentAuthMethods.length > 0 ? (
                  <Button
                    size="sm"
                    variant={loggedIn ? 'ghost' : 'secondary'}
                    loading={isAuthenticating}
                    disabled={!installed || isAuthenticating || isProbing}
                    title={autoLoginHint}
                    onClick={() => void authenticateExtensionAcp(ext.id)}
                  >
                    <LogIn className="h-3.5 w-3.5" />
                    {t('extAutoLoginBtn')}
                  </Button>
                ) : null}

                {acpLoginCommand && installed ? (
                  <Button
                    size="sm"
                    variant={loggedIn ? 'ghost' : 'secondary'}
                    title={acpLoginCommand}
                    onClick={() => void runInTerminal(acpLoginCommand)}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    {loggedIn ? t('extReloginBtn') : t('extLoginBtn')}
                  </Button>
                ) : null}

                {ext.allowAutoTest ? (
                  <Button
                    size="sm"
                    variant={ext.acpConfigured ? 'secondary' : 'primary'}
                    loading={isProbing}
                    disabled={!installed}
                    onClick={() => void probeExtensionAcp(ext.id, true)}
                  >
                    <Wrench className="h-3.5 w-3.5" />
                    {ext.acpConfigured ? t('extProbeAcpBtn') : t('extConfigAcpBtn')}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void saveExtension({ ...ext, acpConfigured: !ext.acpConfigured })
                    }
                  >
                    <Wrench className="h-3.5 w-3.5" />
                    {t('extConfigAcpBtn')}
                  </Button>
                )}

                {ext.enabled ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setAgentDispatchOpen(false, `@${ext.alias} `)
                      setAgentHubTab('workbench')
                      setActivePage('agent')
                    }}
                  >
                    <Play className="h-3.5 w-3.5 text-[var(--accent)]" />
                    {t('extDispatchNowBtn')}
                  </Button>
                ) : null}

                <Button
                  size="icon"
                  variant="ghost"
                  className="ml-auto h-7 w-7"
                  title={t('extEditBtn')}
                  onClick={() => openEditDialog(ext)}
                >
                  <Settings2 className="h-3.5 w-3.5" />
                </Button>
                {!ext.builtin ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-[var(--faint)] hover:text-[var(--danger)]"
                    title={t('extDeleteBtn')}
                    onClick={() => void deleteExtension(ext.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      <Dialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title={t('extCustomTitle')}
        width="max-w-lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialogOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={!draft.alias.trim() || !draft.command.trim()}
              onClick={() => void handleSaveDraft()}
            >
              {t('save')}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('extAliasLabel')}>
              <Input
                value={draft.alias}
                onChange={(e) => setDraft((d) => ({ ...d, alias: e.target.value }))}
                placeholder="opencode / dsh / devin"
                className="code-font"
              />
            </Field>
            <Field label={t('extNameLabel')}>
              <Input
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="My ACP Agent"
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('extCommandLabel')}>
              <Input
                value={draft.command}
                onChange={(e) => setDraft((d) => ({ ...d, command: e.target.value }))}
                placeholder="opencode / npx"
                className="code-font"
              />
            </Field>
            <Field label={t('extAcpArgsLabel')}>
              <Input
                value={draft.acpArgsText}
                onChange={(e) => setDraft((d) => ({ ...d, acpArgsText: e.target.value }))}
                placeholder="acp / --profile acp"
                className="code-font"
              />
            </Field>
          </div>
          <Field label={t('extInstallInputLabel')}>
            <Input
              value={draft.installCommand}
              onChange={(e) => setDraft((d) => ({ ...d, installCommand: e.target.value }))}
              placeholder="npm install -g ..."
              className="code-font"
            />
          </Field>
          <Field label={t('extLoginInputLabel')}>
            <Input
              value={draft.loginCommand}
              onChange={(e) => setDraft((d) => ({ ...d, loginCommand: e.target.value }))}
              placeholder="opencode auth login"
              className="code-font"
            />
          </Field>
          <Field label={t('extDescLabel')}>
            <Input
              value={draft.description}
              onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
            />
          </Field>
        </div>
      </Dialog>
    </div>
  )
}
