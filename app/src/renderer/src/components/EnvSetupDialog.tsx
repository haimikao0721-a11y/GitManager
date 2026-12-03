import { useEffect, useState } from 'react'
import {
  CheckCircle2,
  ClipboardCopy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Terminal as TerminalIcon,
  Wrench,
  XCircle
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import {
  ENV_INSTALL_PRESETS,
  GITHUB_ADD_SSH_KEY_URL,
  GITHUB_CREATE_PAT_URL,
  type EnvInstallPreset
} from '@/lib/envPresets'
import type { AuthType } from '@/types/api'
import { Badge, Button, Dialog, Field, Input, Switch } from '@/components/ui'
import { cn } from '@/lib/utils'

type WizardTab = 'doctor' | 'login'

const PRESET_LABELS: Record<
  EnvInstallPreset['id'],
  { titleKey: 'envPresetGitTitle' | 'envPresetGhTitle' | 'envPresetGhAuthTitle' | 'envPresetSshTestTitle'; descKey: 'envPresetGitDesc' | 'envPresetGhDesc' | 'envPresetGhAuthDesc' | 'envPresetSshTestDesc' }
> = {
  git: { titleKey: 'envPresetGitTitle', descKey: 'envPresetGitDesc' },
  gh: { titleKey: 'envPresetGhTitle', descKey: 'envPresetGhDesc' },
  'gh-auth': { titleKey: 'envPresetGhAuthTitle', descKey: 'envPresetGhAuthDesc' },
  'ssh-test': { titleKey: 'envPresetSshTestTitle', descKey: 'envPresetSshTestDesc' }
}

function StatusRow({
  label,
  value,
  ready,
  readyLabel,
  missingLabel,
  action
}: {
  label: string
  value: string
  ready: boolean
  readyLabel: string
  missingLabel: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex items-start justify-between gap-2.5 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {ready ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
          )}
          <span className="text-xs font-medium text-[var(--text-strong)]">{label}</span>
          <Badge variant={ready ? 'success' : 'outline'} className="ml-auto shrink-0">
            {ready ? readyLabel : missingLabel}
          </Badge>
        </div>
        <div className="code-font mt-1 truncate text-[11px] text-[var(--muted)]" title={value}>
          {value}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

export function EnvSetupDialog() {
  const { t } = useI18n()
  const open = useAppStore((state) => state.envSetupOpen)
  const setOpen = useAppStore((state) => state.setEnvSetupOpen)
  const config = useAppStore((state) => state.config)
  const envStatus = useAppStore((state) => state.envStatus)
  const loadingEnv = useAppStore((state) => Boolean(state.loading.env))
  const loadEnvStatus = useAppStore((state) => state.loadEnvStatus)
  const setupGitDefaults = useAppStore((state) => state.setupGitDefaults)
  const quickSetupAccount = useAppStore((state) => state.quickSetupAccount)
  const testSsh = useAppStore((state) => state.testSsh)
  const runInTerminal = useAppStore((state) => state.runInTerminal)
  const toast = useAppStore((state) => state.toast)

  const accountsCount = config?.accounts.length ?? 0
  const [tab, setTab] = useState<WizardTab>('doctor')
  const [authType, setAuthType] = useState<AuthType>('https')
  const [accountName, setAccountName] = useState('')
  const [githubUser, setGithubUser] = useState('')
  const [gitName, setGitName] = useState('')
  const [email, setEmail] = useState('')
  const [token, setToken] = useState('')
  const [sshHost, setSshHost] = useState('github.com')
  const [applyGlobal, setApplyGlobal] = useState(true)
  const [generatedPubKey, setGeneratedPubKey] = useState('')
  const [setupHost, setSetupHost] = useState('github.com')

  useEffect(() => {
    if (!open) return
    if (envStatus && envStatus.git.installed && accountsCount === 0) {
      setTab('login')
    } else if (envStatus && !envStatus.git.installed) {
      setTab('doctor')
    }
    if (envStatus?.gitGlobal.userName && !gitName) {
      setGitName(envStatus.gitGlobal.userName)
    }
    if (envStatus?.gitGlobal.userEmail && !email) {
      setEmail(envStatus.gitGlobal.userEmail)
    }
  }, [accountsCount, email, envStatus, gitName, open])

  const copyCommand = async (text: string, labelKey: 'envCommandCopied' | 'pubKeyCopiedToast') => {
    try {
      await navigator.clipboard.writeText(text)
      toast('success', t(labelKey))
    } catch {
      // Ignore clipboard permission errors cleanly.
    }
  }

  const handleQuickSetup = async () => {
    const result = await quickSetupAccount({
      authType,
      name: accountName,
      githubUser,
      gitName,
      email,
      token: authType === 'https' ? token : undefined,
      verifyToken: authType === 'https' && token.trim().length > 0,
      sshHost: authType === 'ssh' ? sshHost : 'github.com',
      applyGlobal,
      makeDefault: true
    })
    if (!result) return
    setToken('')
    if (authType === 'ssh' && result.publicKey) {
      setGeneratedPubKey(result.publicKey)
      setSetupHost(result.account.sshHost || 'github.com')
      void copyCommand(result.publicKey, 'pubKeyCopiedToast')
    } else {
      setGeneratedPubKey('')
      setOpen(false)
    }
  }

  const gitInstalled = Boolean(envStatus?.git.installed)
  const wingetInstalled = Boolean(envStatus?.winget.installed)
  const ghInstalled = Boolean(envStatus?.gh.installed)
  const sshInstalled = Boolean(envStatus?.ssh.installed)
  const identityReady = Boolean(envStatus?.summary.identityReady)
  const helperReady = Boolean(envStatus?.summary.helperReady)

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title={t('envWizardTitle')}
      width="max-w-2xl"
      footer={
        <Button variant="ghost" onClick={() => setOpen(false)}>
          {t('close')}
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
          <div className="flex items-center gap-1.5">
            {(
              [
                { id: 'doctor', label: t('envWizardTabDoctor'), icon: Wrench },
                { id: 'login', label: t('envWizardTabLogin'), icon: KeyRound }
              ] as const
            ).map((item) => {
              const Icon = item.icon
              const active = tab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    'focus-ring flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors',
                    active
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-transparent text-[var(--muted)] hover:bg-[var(--panel-soft)] hover:text-[var(--text)]'
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              )
            })}
          </div>
          <Button
            size="sm"
            variant="secondary"
            loading={loadingEnv}
            onClick={() => void loadEnvStatus(true)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('envRecheckBtn')}
          </Button>
        </div>

        {tab === 'doctor' ? (
          <div className="space-y-4">
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-strong)]">
                  {t('envCheckStatusTitle')}
                </span>
                {gitInstalled && (!helperReady || !envStatus?.gitGlobal.defaultBranch) ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={loadingEnv}
                    onClick={() => void setupGitDefaults({ applyRecommended: true })}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {t('envQuickGitDefaultsBtn')}
                  </Button>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <StatusRow
                  label="Git"
                  value={envStatus?.git.version || t('notDetected')}
                  ready={gitInstalled}
                  readyLabel={t('envReadyBadge')}
                  missingLabel={t('envMissingBadge')}
                />
                <StatusRow
                  label={t('envItemGitGlobalId')}
                  value={
                    identityReady
                      ? `${envStatus?.gitGlobal.userName} <${envStatus?.gitGlobal.userEmail}>`
                      : t('envUnsetBadge')
                  }
                  ready={identityReady}
                  readyLabel={t('envReadyBadge')}
                  missingLabel={t('envUnsetBadge')}
                />
                <StatusRow
                  label={t('envItemCredentialHelper')}
                  value={
                    envStatus?.gitGlobal.credentialHelper
                      ? `${envStatus.gitGlobal.credentialHelper} · branch=${envStatus.gitGlobal.defaultBranch || 'default'}`
                      : t('envUnsetBadge')
                  }
                  ready={helperReady}
                  readyLabel={t('envReadyBadge')}
                  missingLabel={t('envUnsetBadge')}
                />
                <StatusRow
                  label="GitHub CLI (gh) / winget"
                  value={`winget: ${wingetInstalled ? envStatus?.winget.version || 'OK' : t('notDetected')} · gh: ${ghInstalled ? envStatus?.gh.account || envStatus?.gh.version || 'OK' : t('notDetected')}`}
                  ready={wingetInstalled && ghInstalled}
                  readyLabel={t('envReadyBadge')}
                  missingLabel={wingetInstalled ? 'gh ' + t('envMissingBadge') : t('envMissingBadge')}
                />
                <StatusRow
                  label="OpenSSH / Credentials"
                  value={`SSH keys: ${envStatus?.ssh.keyCount ?? 0} · GitHub Creds: ${envStatus?.credentials.githubCount ?? 0}`}
                  ready={Boolean(envStatus?.summary.authReady)}
                  readyLabel={t('envReadyBadge')}
                  missingLabel={t('envUnsetBadge')}
                />
                <StatusRow
                  label={t('envItemFonts')}
                  value={
                    envStatus?.fonts.installed.length
                      ? envStatus.fonts.installed.join(', ')
                      : 'Consolas'
                  }
                  ready={Boolean(envStatus && envStatus.fonts.installed.length > 0)}
                  readyLabel={t('envReadyBadge')}
                  missingLabel={t('envMissingBadge')}
                />
              </div>
            </div>

            <div>
              <div className="mb-2 text-xs font-semibold text-[var(--text-strong)]">
                {t('envQuickCommandsTitle')}
              </div>
              <div className="space-y-2">
                {ENV_INSTALL_PRESETS.map((preset) => {
                  const labels = PRESET_LABELS[preset.id]
                  const blockedByMissingTool =
                    (preset.requiresWinget && !wingetInstalled) ||
                    (preset.requiresGh && !ghInstalled) ||
                    (preset.requiresSsh && !sshInstalled)
                  return (
                    <div
                      key={preset.id}
                      className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-[var(--text-strong)]">
                            {t(labels.titleKey)}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                            {t(labels.descKey)}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {preset.downloadUrl ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void window.api.openExternal(preset.downloadUrl!)}
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                              {t('envDownloadOfficial')}
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => void copyCommand(preset.command, 'envCommandCopied')}
                          >
                            <ClipboardCopy className="h-3.5 w-3.5" />
                            {t('envCopyCommand')}
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={blockedByMissingTool}
                            onClick={() => void runInTerminal(preset.command)}
                          >
                            <TerminalIcon className="h-3.5 w-3.5" />
                            {t('envRunInTerminal')}
                          </Button>
                        </div>
                      </div>
                      <div className="code-font mt-2 overflow-x-auto rounded border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[11px] text-[var(--text)]">
                        {preset.command}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            <div className="flex gap-2">
              {(['https', 'ssh'] as AuthType[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    setAuthType(mode)
                    setGeneratedPubKey('')
                  }}
                  className={cn(
                    'focus-ring h-9 flex-1 rounded-md border text-xs font-medium transition-colors',
                    authType === mode
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)]'
                  )}
                >
                  {mode === 'https' ? 'HTTPS (GitHub Token)' : 'SSH (Ed25519 Key)'}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('accountNameLabel')}>
                <Input
                  value={accountName}
                  onChange={(event) => setAccountName(event.target.value)}
                  placeholder={t('accountNamePlaceholder')}
                />
              </Field>
              <Field label={t('githubUserLabel')}>
                <Input
                  value={githubUser}
                  onChange={(event) => setGithubUser(event.target.value)}
                  placeholder={t('githubUserPlaceholder')}
                />
              </Field>
              <Field label={t('gitNameLabel')}>
                <Input
                  value={gitName}
                  onChange={(event) => setGitName(event.target.value)}
                  placeholder={t('gitNamePlaceholder')}
                />
              </Field>
              <Field label={t('gitEmailLabel')}>
                <Input
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="name@users.noreply.github.com"
                />
              </Field>
            </div>

            {authType === 'https' ? (
              <Field label={t('envQuickLoginPatLabel')}>
                <div className="space-y-1.5">
                  <div className="flex gap-2">
                    <Input
                      type="password"
                      value={token}
                      onChange={(event) => setToken(event.target.value)}
                      placeholder="ghp_... / github_pat_..."
                      className="code-font flex-1"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void window.api.openExternal(GITHUB_CREATE_PAT_URL)}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {t('envCreatePatLink')}
                    </Button>
                  </div>
                  <p className="text-[11px] text-[var(--faint)]">{t('envQuickLoginPatHint')}</p>
                </div>
              </Field>
            ) : (
              <Field label={t('sshHostLabel')}>
                <Input
                  value={sshHost}
                  onChange={(event) => setSshHost(event.target.value)}
                  placeholder="github.com"
                  className="code-font"
                />
              </Field>
            )}

            <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
              <span className="text-xs font-medium text-[var(--text)]">
                {t('envApplyGlobalSwitch')}
              </span>
              <Switch checked={applyGlobal} onCheckedChange={setApplyGlobal} />
            </div>

            <div className="flex justify-end">
              <Button variant="primary" loading={loadingEnv} onClick={() => void handleQuickSetup()}>
                <ShieldCheck className="h-3.5 w-3.5" />
                {authType === 'https'
                  ? t('envQuickSetupSubmitHttps')
                  : t('envQuickSetupSubmitSsh')}
              </Button>
            </div>

            {generatedPubKey ? (
              <div className="space-y-2 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3">
                <div className="text-xs font-medium text-[var(--text-strong)]">
                  {t('envSshPubKeyReady')}
                </div>
                <div className="code-font break-all rounded border border-[var(--border)] bg-[var(--bg)] p-2 text-[11px] text-[var(--text)]">
                  {generatedPubKey}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void copyCommand(generatedPubKey, 'pubKeyCopiedToast')}
                  >
                    <ClipboardCopy className="h-3.5 w-3.5" />
                    {t('copyPublicKey')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void window.api.openExternal(GITHUB_ADD_SSH_KEY_URL)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {t('envOpenGithubSshPage')}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => void testSsh(setupHost)}>
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {t('envTestSshNow')}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </Dialog>
  )
}
