import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  Github,
  KeyRound,
  Keyboard,
  LogOut,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  Wrench
} from 'lucide-react'
import { useAppStore } from '@/store/app'
import { formatCredentialTypeLabel, useI18n } from '@/lib/i18n'
import type { Credential, GitHubUser, Language } from '@/types/api'
import {
  Badge,
  Button,
  Card,
  Dialog,
  EmptyState,
  Field,
  Input,
  SectionTitle,
  Select,
  Switch,
  Tooltip
} from '@/components/ui'
import { cn, copyText, isImeComposing, shortPath } from '@/lib/utils'
import { readTerminalScreenReaderMode, writeTerminalScreenReaderMode } from '@/lib/terminalA11y'
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFINITIONS,
  eventToShortcutCombo,
  setShortcutRecording,
  useShortcuts,
  type ShortcutActionId
} from '@/lib/shortcuts'

interface ConfirmState {
  title: string
  description: string
  danger?: boolean
  confirmLabel: string
  action: () => Promise<void> | void
}

const languageOptions: Array<{ id: Language; labelKey: 'langZh' | 'langEn' }> = [
  { id: 'zh-CN', labelKey: 'langZh' },
  { id: 'en', labelKey: 'langEn' }
]
export function SettingsPage() {
  const { language, t } = useI18n()
  const config = useAppStore((state) => state.config)
  const system = useAppStore((state) => state.system)
  const version = useAppStore((state) => state.version)
  const credentials = useAppStore((state) => state.credentials)
  const ssh = useAppStore((state) => state.ssh)
  const gitProxy = useAppStore((state) => state.gitProxy)
  const systemProxy = useAppStore((state) => state.systemProxy)
  const loading = useAppStore((state) => state.loading)
  const envStatus = useAppStore((state) => state.envStatus)
  const loadEnvStatus = useAppStore((state) => state.loadEnvStatus)
  const setEnvSetupOpen = useAppStore((state) => state.setEnvSetupOpen)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const updateScanRoots = useAppStore((state) => state.updateScanRoots)
  const scanRepos = useAppStore((state) => state.scanRepos)
  const loadCredentials = useAppStore((state) => state.loadCredentials)
  const revealCredential = useAppStore((state) => state.revealCredential)
  const deleteCredential = useAppStore((state) => state.deleteCredential)
  const clearGithubCredentials = useAppStore((state) => state.clearGithubCredentials)
  const clearBinding = useAppStore((state) => state.clearBinding)
  const storeCredential = useAppStore((state) => state.storeCredential)
  const testGithub = useAppStore((state) => state.testGithub)
  const loadProxies = useAppStore((state) => state.loadProxies)
  const setGitProxy = useAppStore((state) => state.setGitProxy)
  const clearGitProxy = useAppStore((state) => state.clearGitProxy)
  const setSystemProxy = useAppStore((state) => state.setSystemProxy)
  const clearSystemProxy = useAppStore((state) => state.clearSystemProxy)
  const loadSsh = useAppStore((state) => state.loadSsh)
  const generateSshKey = useAppStore((state) => state.generateSshKey)
  const saveSshConfig = useAppStore((state) => state.saveSshConfig)
  const testSsh = useAppStore((state) => state.testSsh)
  const toast = useAppStore((state) => state.toast)

  const settings = config?.settings
  const accounts = config?.accounts ?? []
  const [gitProxyUrl, setGitProxyUrl] = useState('')
  const [systemServer, setSystemServer] = useState('')
  const [systemEnabled, setSystemEnabled] = useState(false)
  const [githubToken, setGithubToken] = useState('')
  const [githubUser, setGithubUser] = useState<GitHubUser | null>(null)
  const [secretVisibility, setSecretVisibility] = useState<Record<string, boolean>>({})
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [editorDraft, setEditorDraft] = useState('code')
  const [terminalDraft, setTerminalDraft] = useState('wt')
  const [screenReaderMode, setScreenReaderMode] = useState(readTerminalScreenReaderMode)
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false)
  const [sshOptimizeBusy, setSshOptimizeBusy] = useState(false)
  const { bindings, conflicts, setShortcut, resetShortcut, resetAllShortcuts } = useShortcuts()
  const [recordingShortcutId, setRecordingShortcutId] = useState<ShortcutActionId | null>(null)
  const [shortcutHint, setShortcutHint] = useState('')

  useEffect(() => {
    setShortcutRecording(recordingShortcutId !== null)
    return () => setShortcutRecording(false)
  }, [recordingShortcutId])

  useEffect(() => {
    if (!recordingShortcutId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setRecordingShortcutId(null)
        setShortcutHint('')
        return
      }
      if (event.key === 'Backspace' || event.key === 'Delete') {
        setShortcut(recordingShortcutId, '')
        setRecordingShortcutId(null)
        setShortcutHint('')
        return
      }
      const combo = eventToShortcutCombo(event)
      if (!combo) {
        setShortcutHint(t('shortcutsNeedModifier'))
        return
      }
      setShortcut(recordingShortcutId, combo)
      setRecordingShortcutId(null)
      setShortcutHint('')
    }
    const onWindowBlur = () => {
      setRecordingShortcutId(null)
      setShortcutHint('')
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [recordingShortcutId, setShortcut, t])

  const hasCustomShortcuts = useMemo(
    () => SHORTCUT_DEFINITIONS.some((def) => bindings[def.id] !== DEFAULT_SHORTCUTS[def.id]),
    [bindings]
  )

  useEffect(() => {
    setEditorDraft(settings?.editor ?? 'code')
  }, [settings?.editor])

  useEffect(() => {
    setTerminalDraft(settings?.terminal ?? 'wt')
  }, [settings?.terminal])

  const [tokenDialog, setTokenDialog] = useState(false)
  const [tokenTarget, setTokenTarget] = useState('GitAccountSwitcherV2:github')
  const [tokenUser, setTokenUser] = useState('')
  const [tokenSecret, setTokenSecret] = useState('')

  const [sshDialog, setSshDialog] = useState(false)
  const [keyPath, setKeyPath] = useState('')
  const [keyComment, setKeyComment] = useState('')
  const [keyOverwrite, setKeyOverwrite] = useState(false)

  const [configDialog, setConfigDialog] = useState(false)
  const [sshHost, setSshHost] = useState('github.com')
  const [sshHostName, setSshHostName] = useState('github.com')
  const [sshUser, setSshUser] = useState('git')
  const [sshIdentity, setSshIdentity] = useState('')

  useEffect(() => {
    loadCredentials()
    loadProxies()
    loadSsh()
  }, [loadCredentials, loadProxies, loadSsh])

  useEffect(() => {
    setGitProxyUrl(gitProxy.https || gitProxy.http || '')
  }, [gitProxy.http, gitProxy.https])

  useEffect(() => {
    setSystemServer(systemProxy.server)
    setSystemEnabled(systemProxy.enabled)
  }, [systemProxy.enabled, systemProxy.server])

  const defaultAccount = accounts.find((account) => account.isDefault) ?? accounts[0]
  const gitCredentials = useMemo(() => credentials.filter(isGitCredential), [credentials])

  const startGenerateKey = () => {
    const alias = defaultAccount?.githubUser || 'github'
    setKeyPath(`${ssh?.sshDir ?? '~/.ssh'}\\id_ed25519_${alias}`)
    setKeyComment(defaultAccount?.email || 'GitAccountSwitcherV2')
    setKeyOverwrite(false)
    setSshDialog(true)
  }

  const startSshConfig = (identityFile = '') => {
    setSshHost(defaultAccount?.sshHost || 'github.com')
    setSshHostName(defaultAccount?.sshHost || 'github.com')
    setSshUser('git')
    setSshIdentity(identityFile || ssh?.keys[0]?.path || '')
    setConfigDialog(true)
  }

  const addRoot = async () => {
    const folder = await window.api.pickFolder()
    if (!folder) return
    const roots = Array.from(new Set([...(config?.scanRoots ?? []), folder]))
    await updateScanRoots(roots)
  }

  const removeRoot = async (root: string) => {
    const roots = (config?.scanRoots ?? []).filter((item) => item !== root)
    await updateScanRoots(roots)
  }

  const exportDiagnostics = async () => {
    setDiagnosticsBusy(true)
    try {
      const result = await window.api.invoke<{ path: string; files: number }>('system.diagnostics')
      toast('success', t('diagnosticsExported'), `${result.files} · ${result.path}`)
      await window.api.openPath(result.path)
    } catch (error) {
      toast('error', t('diagnosticsFailed'), error instanceof Error ? error.message : String(error))
    } finally {
      setDiagnosticsBusy(false)
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1100px] px-6 py-6">
        <div className="mb-5 flex items-baseline justify-between">
          <h1 className="text-xl font-semibold tracking-tight text-[var(--text-strong)]">
            {t('settingsPageTitle')}
          </h1>
          <span className="text-xs text-[var(--faint)]">v{version}</span>
        </div>

        <div className="space-y-4">
          <Card className="p-4">
            <SectionTitle
              title={t('generalSection')}
              action={
                <Button size="sm" variant="ghost" onClick={() => setActivePage('theme')}>
                  <Palette className="h-3.5 w-3.5" /> {t('appearanceSettingsBtn')}
                </Button>
              }
            />
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              <Field label={t('languageLabel')}>
                <div className="grid grid-cols-2 gap-1.5">
                  {languageOptions.map((option) => {
                    const active = language === option.id
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => updateSettings({ language: option.id })}
                        className={cn(
                          'focus-ring flex h-9 items-center justify-center rounded-md border text-xs font-medium transition-colors',
                          active
                            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--text)]'
                        )}
                      >
                        {t(option.labelKey)}
                      </button>
                    )
                  })}
                </div>
              </Field>

              <Field label={t('historyLimitLabel')}>
                <Select
                  value={String(settings?.historyLimit ?? 2000)}
                  onChange={(event) =>
                    void updateSettings({ historyLimit: Number(event.target.value) })
                  }
                >
                  <option value="500">{t('historyLimitOption', { count: 500 })}</option>
                  <option value="1000">{t('historyLimitOption', { count: 1000 })}</option>
                  <option value="2000">{t('historyLimitOption', { count: 2000 })}</option>
                  <option value="5000">{t('historyLimitOption', { count: 5000 })}</option>
                  <option value="10000">{t('historyLimitOption', { count: 10000 })}</option>
                </Select>
              </Field>

              <Field label={t('terminalLimitLabel')}>
                <Select
                  value={String(settings?.terminalLimit ?? 4)}
                  onChange={(event) =>
                    void updateSettings({ terminalLimit: Number(event.target.value) })
                  }
                >
                  {[1, 2, 3, 4, 5, 6, 7, 8].map((count) => (
                    <option key={count} value={count}>
                      {count}
                    </option>
                  ))}
                </Select>
              </Field>

              <div className="flex items-center justify-between gap-4 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text)]">
                    {t('terminalScreenReaderLabel')}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-4 text-[var(--muted)]">
                    {t('terminalScreenReaderDesc')}
                  </div>
                </div>
                <Switch
                  checked={screenReaderMode}
                  onCheckedChange={(checked) => {
                    setScreenReaderMode(checked)
                    writeTerminalScreenReaderMode(checked)
                  }}
                />
              </div>

              <Field label={t('editorCmdLabel')}>
                <Input
                  value={editorDraft}
                  onChange={(event) => setEditorDraft(event.target.value)}
                  onBlur={() => {
                    const nextVal = editorDraft.trim() || 'code'
                    setEditorDraft(nextVal)
                    if (nextVal !== (settings?.editor ?? 'code')) {
                      void updateSettings({ editor: nextVal })
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !isImeComposing(event)) {
                      event.currentTarget.blur()
                    }
                  }}
                  placeholder="code"
                  className="code-font"
                />
              </Field>
              <Field label={t('terminalCmdLabel')}>
                <Input
                  value={terminalDraft}
                  onChange={(event) => setTerminalDraft(event.target.value)}
                  onBlur={() => {
                    const nextVal = terminalDraft.trim() || 'wt'
                    setTerminalDraft(nextVal)
                    if (nextVal !== (settings?.terminal ?? 'wt')) {
                      void updateSettings({ terminal: nextVal })
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !isImeComposing(event)) {
                      event.currentTarget.blur()
                    }
                  }}
                  placeholder="wt"
                  className="code-font"
                />
              </Field>

              <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
                <span className="text-xs font-medium text-[var(--text)]">
                  {t('confirmDestructiveLabel')}
                </span>
                <Switch
                  checked={settings?.confirmDestructive ?? true}
                  onCheckedChange={(checked) =>
                    void updateSettings({ confirmDestructive: checked })
                  }
                />
              </div>
            </div>
          </Card>

          <Card className="p-4">
            <SectionTitle
              title={t('shortcutsSection')}
              action={
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!hasCustomShortcuts}
                  onClick={() => {
                    setRecordingShortcutId(null)
                    setShortcutHint('')
                    resetAllShortcuts()
                    toast('info', t('shortcutsResetAllDone'))
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" /> {t('shortcutsResetAll')}
                </Button>
              }
            />
            <p className="mb-3 text-xs leading-5 text-[var(--muted)]">{t('shortcutsDesc')}</p>
            {conflicts.size > 0 ? (
              <div className="mb-3 flex items-center gap-2 rounded-md border border-[var(--warning)]/40 bg-[var(--warning-soft)] px-3 py-2 text-xs text-[var(--warning)]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{t('shortcutsConflictBanner')}</span>
              </div>
            ) : null}
            {shortcutHint ? (
              <div className="mb-3 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs text-[var(--accent)]">
                {shortcutHint}
              </div>
            ) : null}
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {SHORTCUT_DEFINITIONS.map((def) => {
                const combo = bindings[def.id]
                const isRecording = recordingShortcutId === def.id
                const isCustomized = combo !== DEFAULT_SHORTCUTS[def.id]
                const conflictIds = conflicts.get(def.id) ?? []
                const conflictNames = conflictIds
                  .map((otherId) => {
                    const otherDef = SHORTCUT_DEFINITIONS.find((item) => item.id === otherId)
                    return otherDef ? t(otherDef.labelKey) : otherId
                  })
                  .join(', ')
                return (
                  <div
                    key={def.id}
                    className={cn(
                      'flex items-center justify-between gap-2.5 rounded-md border px-3 py-2 transition-colors',
                      conflictIds.length > 0
                        ? 'border-[var(--warning)]/50 bg-[var(--warning-soft)]/40'
                        : isRecording
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]/50'
                          : 'border-[var(--border)] bg-[var(--panel-soft)]'
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <Keyboard className="h-3 w-3 shrink-0 text-[var(--faint)]" />
                        <span className="truncate text-xs font-medium text-[var(--text)]">
                          {t(def.labelKey)}
                        </span>
                      </div>
                      {conflictIds.length > 0 ? (
                        <div className="mt-0.5 truncate text-[10px] text-[var(--warning)]">
                          {t('shortcutsConflictWith', { actions: conflictNames })}
                        </div>
                      ) : isRecording ? (
                        <div className="mt-0.5 truncate text-[10px] text-[var(--accent)]">
                          {t('shortcutsRecordingHint')}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setShortcutHint('')
                          setRecordingShortcutId(isRecording ? null : def.id)
                        }}
                        className={cn(
                          'focus-ring code-font min-w-[92px] rounded border px-2 py-1 text-center text-[11px] font-medium transition-colors',
                          isRecording
                            ? 'animate-pulse border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                            : combo
                              ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-strong)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]'
                              : 'border-dashed border-[var(--border)] bg-transparent text-[var(--faint)] hover:border-[var(--accent-border)] hover:text-[var(--text)]'
                        )}
                        title={t('shortcutsClickToRecord')}
                      >
                        {isRecording
                          ? t('shortcutsRecording')
                          : combo || t('shortcutsUnbound')}
                      </button>
                      <Tooltip content={t('shortcutsResetOne')}>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-6 w-6 text-[var(--faint)] hover:text-[var(--text)]"
                          disabled={!isCustomized}
                          aria-label={t('shortcutsResetOne')}
                          onClick={() => {
                            if (isRecording) setRecordingShortcutId(null)
                            resetShortcut(def.id)
                          }}
                        >
                          <RotateCcw className="h-3 w-3" />
                        </Button>
                      </Tooltip>
                    </div>
                  </div>
                )
              })}
            </div>
          </Card>

          <Card className="p-4">
            <SectionTitle
              title={t('scanRootsSection')}
              action={
                <div className="flex gap-1.5">
                  <Button size="sm" variant="secondary" onClick={addRoot}>
                    <FolderPlus className="h-3.5 w-3.5" /> {t('add')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={loading.scan}
                    onClick={() => scanRepos()}
                  >
                    <RefreshCw className="h-3.5 w-3.5" /> {t('scan')}
                  </Button>
                </div>
              }
            />
            <div className="space-y-1.5">
              {(config?.scanRoots ?? []).length === 0 ? (
                <EmptyState
                  icon={<FolderOpen className="h-5 w-5" />}
                  title={t('noScanRoots')}
                  className="py-6"
                />
              ) : (
                (config?.scanRoots ?? []).map((root) => (
                  <div
                    key={root}
                    className="flex items-center gap-2.5 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2"
                  >
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--faint)]" />
                    <span
                      className="code-font min-w-0 flex-1 truncate text-xs text-[var(--text)]"
                      title={root}
                    >
                      {root}
                    </span>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6 text-[var(--faint)] hover:text-[var(--danger)]"
                      onClick={() => removeRoot(root)}
                      title={t('removeTooltip')}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))
              )}
            </div>
          </Card>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card className="p-4">
              <SectionTitle title={t('gitProxySection')} />
              <div className="flex items-center gap-2">
                <div className="flex-1">
                  <Input
                    value={gitProxyUrl}
                    onChange={(event) => setGitProxyUrl(event.target.value)}
                    placeholder="http://127.0.0.1:7890"
                    className="code-font"
                  />
                </div>
                <Button size="sm" variant="secondary" onClick={() => setGitProxy(gitProxyUrl)}>
                  {t('save')}
                </Button>
                <Button size="sm" variant="ghost" onClick={clearGitProxy}>
                  {t('clear')}
                </Button>
              </div>
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <ProxyValue label={t('httpProxyLabel')} value={gitProxy.http} />
                <ProxyValue label={t('httpsProxyLabel')} value={gitProxy.https} />
              </div>
            </Card>

            <Card className="p-4">
              <SectionTitle
                title={t('systemProxySection')}
                action={
                  <Badge variant={systemProxy.enabled ? 'success' : 'muted'} dot>
                    {systemProxy.enabled ? t('enabledBadge') : t('disabledBadge')}
                  </Badge>
                }
              />
              <div className="flex items-center gap-2">
                <div className="flex-1">
                  <Input
                    value={systemServer}
                    onChange={(event) => setSystemServer(event.target.value)}
                    placeholder="127.0.0.1:7890"
                    className="code-font"
                  />
                </div>
                <Button
                  size="sm"
                  variant={systemEnabled ? 'secondary' : 'primary'}
                  onClick={async () => {
                    await setSystemProxy(systemServer)
                    setSystemEnabled(true)
                  }}
                >
                  {t('apply')}
                </Button>
                <Button size="sm" variant="ghost" onClick={clearSystemProxy}>
                  {t('close')}
                </Button>
              </div>
              <div className="mt-2.5 flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2 text-xs text-[var(--muted)]">
                <span className="flex items-center gap-1.5">
                  {systemProxy.enabled ? (
                    <Wifi className="h-3.5 w-3.5 text-[var(--success)]" />
                  ) : (
                    <WifiOff className="h-3.5 w-3.5 text-[var(--faint)]" />
                  )}
                  {systemProxy.server || t('notSet')}
                </span>
                {systemProxy.autoConfig ? (
                  <span className="truncate">
                    {t('autoConfigPrefix', { value: systemProxy.autoConfig })}
                  </span>
                ) : null}
              </div>
            </Card>
          </div>

          <Card className="p-4">
            <SectionTitle
              title={t('githubTokenTestSection')}
              action={
                githubUser ? (
                  <Badge variant="success" dot>
                    {githubUser.login}
                  </Badge>
                ) : null
              }
            />
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-[240px] flex-1">
                <Input
                  type="password"
                  value={githubToken}
                  onChange={(event) => setGithubToken(event.target.value)}
                  placeholder="ghp_… / github_pat_…"
                  className="code-font"
                />
              </div>
              <Button
                variant="secondary"
                loading={loading.github}
                disabled={!githubToken.trim()}
                onClick={async () => {
                  const user = await testGithub(githubToken.trim())
                  if (user) setGithubUser(user)
                }}
              >
                <Github className="h-3.5 w-3.5" /> {t('test')}
              </Button>
              <Button
                variant="ghost"
                disabled={!githubUser || !githubToken.trim()}
                onClick={async () => {
                  if (!githubUser) return
                  await storeCredential(
                    'GitAccountSwitcherV2:github',
                    githubUser.login,
                    githubToken.trim()
                  )
                }}
              >
                {t('saveAsCredential')}
              </Button>
            </div>
            {githubUser ? (
              <div className="mt-3 flex items-center gap-3 rounded-md border border-[var(--success-border)] bg-[var(--success-soft)] px-3.5 py-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded bg-[var(--panel)] text-xs font-semibold text-[var(--success)]">
                  {githubUser.login.slice(0, 2).toUpperCase()}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-strong)]">
                    {githubUser.name || githubUser.login}
                  </div>
                  <div className="text-[11px] text-[var(--muted)]">
                    {t('publicPrivateStats', {
                      login: githubUser.login,
                      pub: githubUser.publicRepos,
                      priv: githubUser.totalPrivateRepos
                    })}
                  </div>
                </div>
              </div>
            ) : null}
          </Card>

          <Card className="p-4">
            <SectionTitle
              title={t('gitCredentialsSection')}
              action={
                <div className="flex gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => setTokenDialog(true)}>
                    <Plus className="h-3.5 w-3.5" /> {t('add')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-[var(--muted)] hover:text-[var(--danger)]"
                    onClick={() =>
                      setConfirm({
                        title: t('clearGithubTitle'),
                        description: t('clearGithubDesc'),
                        danger: true,
                        confirmLabel: t('clear'),
                        action: clearGithubCredentials
                      })
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" /> {t('clearGithubBtn')}
                  </Button>
                </div>
              }
            />
            {gitCredentials.length === 0 ? (
              <EmptyState
                icon={<KeyRound className="h-5 w-5" />}
                title={loading.credentials ? t('loadingText') : t('noCredentials')}
                className="py-6"
              />
            ) : (
              <div className="space-y-1.5">
                {gitCredentials.map((credential) => (
                  <CredentialRow
                    key={`${credential.target}:${credential.userName}`}
                    credential={credential}
                    visible={Boolean(secretVisibility[credential.target])}
                    onToggleVisibility={async () => {
                      if (!credential.secret) await revealCredential(credential.target)
                      setSecretVisibility((state) => ({
                        ...state,
                        [credential.target]: !state[credential.target]
                      }))
                    }}
                    onCopy={async () => {
                      if (!credential.secret) await revealCredential(credential.target)
                      const secret = useAppStore
                        .getState()
                        .credentials.find((item) => item.target === credential.target)?.secret
                      if (secret) await copyText(secret)
                    }}
                    onDelete={() =>
                      setConfirm({
                        title: t('deleteCredentialTitle'),
                        description: t('deleteCredentialDesc', { target: credential.target }),
                        danger: true,
                        confirmLabel: t('delete'),
                        action: () => deleteCredential(credential.target)
                      })
                    }
                  />
                ))}
              </div>
            )}
          </Card>

          <Card className="p-4">
            <SectionTitle
              title={t('sshKeySection')}
              action={
                <div className="flex gap-1.5">
                  <Button size="sm" variant="secondary" onClick={startGenerateKey}>
                    <Plus className="h-3.5 w-3.5" /> {t('generateKeyBtn')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => startSshConfig()}>
                    <Terminal className="h-3.5 w-3.5" /> {t('writeConfigBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => testSsh(defaultAccount?.sshHost || 'github.com')}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" /> {t('test')}
                  </Button>
                </div>
              }
            />
            <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
              {(ssh?.keys ?? []).length === 0 ? (
                <div className="rounded-md border border-dashed border-[var(--border)] px-4 py-6 text-center text-xs text-[var(--faint)] lg:col-span-2">
                  {t('noPublicKeys')}
                </div>
              ) : (
                (ssh?.keys ?? []).map((key) => (
                  <div
                    key={key.path}
                    className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <KeyRound className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="truncate text-xs font-medium text-[var(--text-strong)]">
                          {key.name}
                        </span>
                        <Badge variant="outline">{key.type}</Badge>
                      </div>
                      <Tooltip content={t('copyPublicKey')}>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-6 w-6"
                          onClick={() => copyText(key.publicKey)}
                        >
                          <Copy className="h-3 w-3" />
                        </Button>
                      </Tooltip>
                    </div>
                    <div
                      className="code-font mt-1.5 truncate text-[11px] text-[var(--muted)]"
                      title={key.path}
                    >
                      {shortPath(key.path, 68)}
                    </div>
                    {key.comment ? (
                      <div className="mt-0.5 truncate text-[11px] text-[var(--faint)]">
                        {key.comment}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>
            {ssh?.configPath ? (
              <div className="mt-2.5 flex items-center gap-2 text-xs text-[var(--faint)]">
                <span className="code-font truncate">{ssh.configPath}</span>
                <span>·</span>
                <span>{t('privateKeysCount', { count: ssh.privateKeys.length })}</span>
              </div>
            ) : null}
            <div className="mt-3 space-y-2.5 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text)]">
                    {t('sshSpeedupTitle')}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted)]">
                    {t('sshSpeedupDesc')}
                  </div>
                </div>
                <Switch
                  checked={Boolean(ssh?.speedupEnabled)}
                  disabled={sshOptimizeBusy}
                  onCheckedChange={(checked) => {
                    const nextMultiplex = checked ? Boolean(ssh?.multiplexEnabled) : false
                    setSshOptimizeBusy(true)
                    void window.api
                      .invoke('ssh.config.optimize', {
                        enabled: checked,
                        multiplex: nextMultiplex
                      })
                      .then(async () => {
                        await loadSsh()
                        toast(
                          'success',
                          checked ? t('sshSpeedupSavedToast') : t('sshSpeedupDisabledToast')
                        )
                      })
                      .catch((error) => {
                        toast(
                          'error',
                          t('sshSpeedupFailedToast'),
                          error instanceof Error ? error.message : String(error)
                        )
                      })
                      .finally(() => setSshOptimizeBusy(false))
                  }}
                />
              </div>
              <div className="flex items-start justify-between gap-3 border-t border-[var(--border)]/60 pt-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text)]">
                    {t('sshMultiplexTitle')}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted)]">
                    {t('sshMultiplexDesc')}
                  </div>
                </div>
                <Switch
                  checked={Boolean(ssh?.speedupEnabled && ssh?.multiplexEnabled)}
                  disabled={sshOptimizeBusy || !ssh?.speedupEnabled}
                  onCheckedChange={(checked) => {
                    setSshOptimizeBusy(true)
                    void window.api
                      .invoke('ssh.config.optimize', {
                        enabled: true,
                        multiplex: checked
                      })
                      .then(async () => {
                        await loadSsh()
                        toast('success', t('sshSpeedupSavedToast'))
                      })
                      .catch((error) => {
                        toast(
                          'error',
                          t('sshSpeedupFailedToast'),
                          error instanceof Error ? error.message : String(error)
                        )
                      })
                      .finally(() => setSshOptimizeBusy(false))
                  }}
                />
              </div>
            </div>
          </Card>

          <Card className="p-4">
            <SectionTitle title={t('localResetSection')} />
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-3">
              <div className="text-xs text-[var(--text)]">{t('localResetDesc')}</div>
              <Button
                variant="danger"
                size="sm"
                loading={loading.credentials}
                onClick={() =>
                  setConfirm({
                    title: t('clearBindingTitle'),
                    description: t('clearBindingDesc'),
                    danger: true,
                    confirmLabel: t('clearAllConfirm'),
                    action: clearBinding
                  })
                }
              >
                <Trash2 className="h-3.5 w-3.5" /> {t('clearBindingBtn')}
              </Button>
            </div>
          </Card>

          <Card className="p-4">
            <SectionTitle
              title={t('envInfoSection')}
              action={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="sm" variant="primary" onClick={() => setEnvSetupOpen(true)}>
                    <Wrench className="h-3.5 w-3.5" /> {t('envWizardBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={Boolean(loading.env)}
                    onClick={() => void loadEnvStatus(true)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" /> {t('envRecheckBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => system?.dataDir && window.api.openPath(system.dataDir)}
                  >
                    <FolderOpen className="h-3.5 w-3.5" /> {t('dataDirBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={diagnosticsBusy}
                    onClick={() => void exportDiagnostics()}
                  >
                    <Download className="h-3.5 w-3.5" /> {t('diagnosticsBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-[var(--muted)] hover:text-[var(--danger)]"
                    onClick={() => window.api.quit()}
                  >
                    <LogOut className="h-3.5 w-3.5" /> {t('quit')}
                  </Button>
                </div>
              }
            />
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <AboutRow
                label={t('gitVersionLabel')}
                value={envStatus?.git.version || system?.git.version || t('notDetected')}
              />
              <AboutRow
                label={t('gitPathLabel')}
                value={envStatus?.git.path || system?.git.path || '-'}
                mono
              />
              <AboutRow
                label={t('envItemCredentialHelper')}
                value={envStatus?.gitGlobal.credentialHelper || t('envUnsetBadge')}
                mono
              />
              <AboutRow
                label="winget / GitHub CLI"
                value={`winget: ${envStatus?.winget.installed ? envStatus.winget.version || 'OK' : t('notDetected')} · gh: ${envStatus?.gh.installed ? envStatus.gh.version || 'OK' : t('notDetected')}`}
                mono
              />
              <AboutRow label={t('configFileLabel')} value={system?.configPath || '-'} mono />
              <AboutRow label={t('dataDirLabel')} value={system?.dataDir || '-'} mono />
            </div>
          </Card>
        </div>
      </div>

      <Dialog
        open={tokenDialog}
        onOpenChange={setTokenDialog}
        title={t('addCredentialTitle')}
        width="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTokenDialog(false)}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={async () => {
                if (!tokenTarget.trim() || !tokenSecret.trim()) {
                  useAppStore.getState().toast('error', t('credRequiredErr'))
                  return
                }
                await storeCredential(tokenTarget.trim(), tokenUser.trim(), tokenSecret.trim())
                setTokenSecret('')
                setTokenDialog(false)
              }}
            >
              {t('save')}
            </Button>
          </>
        }
      >
        <Field label={t('credTargetLabel')}>
          <Input
            value={tokenTarget}
            onChange={(event) => setTokenTarget(event.target.value)}
            className="code-font"
          />
        </Field>
        <Field label={t('credUserOptionalLabel')}>
          <Input
            value={tokenUser}
            onChange={(event) => setTokenUser(event.target.value)}
            placeholder={t('credUserPlaceholder')}
          />
        </Field>
        <Field label={t('credTokenLabel')}>
          <Input
            type="password"
            value={tokenSecret}
            onChange={(event) => setTokenSecret(event.target.value)}
            placeholder="ghp_… / github_pat_…"
            className="code-font"
          />
        </Field>
      </Dialog>

      <Dialog
        open={sshDialog}
        onOpenChange={setSshDialog}
        title={t('generateSshKeyTitle')}
        width="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setSshDialog(false)}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              loading={loading.ssh}
              onClick={async () => {
                const result = await generateSshKey(keyPath.trim(), keyComment.trim(), keyOverwrite)
                if (result) {
                  await copyText(result.publicKey)
                  setSshDialog(false)
                  useAppStore.getState().toast('success', t('pubKeyCopiedToast'))
                }
              }}
            >
              {t('create')}
            </Button>
          </>
        }
      >
        <Field label={t('privateKeyPathLabel')}>
          <div className="flex gap-2">
            <Input
              value={keyPath}
              onChange={(event) => setKeyPath(event.target.value)}
              className="code-font"
            />
            <Button
              variant="secondary"
              onClick={async () => {
                const file = await window.api.pickFile([
                  { name: t('allFilesFilter'), extensions: ['*'] }
                ])
                if (file) setKeyPath(file)
              }}
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </Button>
          </div>
        </Field>
        <Field label={t('commentEmailLabel')}>
          <Input value={keyComment} onChange={(event) => setKeyComment(event.target.value)} />
        </Field>
        <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
          <span className="text-xs font-medium text-[var(--text)]">{t('overwriteKeyLabel')}</span>
          <Switch checked={keyOverwrite} onCheckedChange={setKeyOverwrite} />
        </div>
      </Dialog>

      <Dialog
        open={configDialog}
        onOpenChange={setConfigDialog}
        title={t('writeSshConfigTitle')}
        width="max-w-lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfigDialog(false)}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={async () => {
                const ok = await saveSshConfig(sshHost, sshHostName, sshUser, sshIdentity)
                if (ok) setConfigDialog(false)
              }}
            >
              {t('write')}
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('sshAliasLabel')}>
            <Input
              value={sshHost}
              onChange={(event) => setSshHost(event.target.value)}
              className="code-font"
            />
          </Field>
          <Field label={t('sshHostNameLabel')}>
            <Input
              value={sshHostName}
              onChange={(event) => setSshHostName(event.target.value)}
              className="code-font"
            />
          </Field>
          <Field label={t('sshUserLabel')}>
            <Input
              value={sshUser}
              onChange={(event) => setSshUser(event.target.value)}
              className="code-font"
            />
          </Field>
          <Field label={t('sshIdentityLabel')}>
            <Input
              value={sshIdentity}
              onChange={(event) => setSshIdentity(event.target.value)}
              className="code-font"
            />
          </Field>
        </div>
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
          <pre className="code-font whitespace-pre-wrap text-[11px] leading-5 text-[var(--muted)]">{`Host ${sshHost}
    HostName ${sshHostName}
    User ${sshUser}
    IdentityFile ${sshIdentity || '~/.ssh/id_ed25519'}
    IdentitiesOnly yes`}</pre>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(confirm)}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={confirm?.title ?? ''}
        description={confirm?.description}
        width="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              {t('cancel')}
            </Button>
            <Button
              variant={confirm?.danger ? 'danger' : 'primary'}
              onClick={async () => {
                const action = confirm?.action
                setConfirm(null)
                if (action) await action()
              }}
            >
              {confirm?.confirmLabel ?? t('confirm')}
            </Button>
          </>
        }
      >
        {null}
      </Dialog>
    </div>
  )
}

function isGitCredential(credential: Credential): boolean {
  if (credential.isGitHub) return true
  const target = credential.target.toLowerCase()
  return (
    target.startsWith('git:') ||
    target.includes('github') ||
    target.includes('gitlab') ||
    target.includes('gitee') ||
    target.includes('bitbucket') ||
    target.includes('gitaccountswitcher')
  )
}

function ProxyValue({ label, value }: { label: string; value: string }) {
  const { t } = useI18n()
  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-1.5">
      <div className="text-[11px] text-[var(--faint)]">{label}</div>
      <div
        className={
          value
            ? 'code-font mt-0.5 truncate text-xs text-[var(--success)]'
            : 'mt-0.5 text-xs text-[var(--faint)]'
        }
      >
        {value || t('notSet')}
      </div>
    </div>
  )
}

function CredentialRow({
  credential,
  visible,
  onToggleVisibility,
  onCopy,
  onDelete
}: {
  credential: Credential
  visible: boolean
  onToggleVisibility: () => void
  onCopy: () => void
  onDelete: () => void
}) {
  const { language, t } = useI18n()
  const secret = credential.secret ?? ''
  return (
    <div className="flex flex-wrap items-center gap-2.5 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2">
      <KeyRound className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className="truncate text-xs font-medium text-[var(--text-strong)]"
            title={credential.target}
          >
            {credential.target}
          </span>
          {credential.isGitHub ? <Badge variant="accent">GitHub</Badge> : null}
          <Badge variant="outline">{formatCredentialTypeLabel(credential.type, language)}</Badge>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--faint)]">
          <span>{credential.userName || t('noUserName')}</span>
          {credential.lastWritten ? (
            <>
              <span>·</span>
              <span>{credential.lastWritten}</span>
            </>
          ) : null}
          {visible ? (
            <span className="code-font max-w-[360px] truncate text-[var(--warning)]" title={secret}>
              {secret || t('cannotReadSecret')}
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-0.5">
        <Tooltip content={visible ? t('hide') : t('show')}>
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onToggleVisibility}>
            {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </Button>
        </Tooltip>
        <Tooltip content={t('copy')}>
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onCopy}>
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <Tooltip content={t('delete')}>
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-[var(--faint)] hover:text-[var(--danger)]"
            onClick={onDelete}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
      </div>
    </div>
  )
}

function AboutRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2">
      <div className="text-[11px] text-[var(--faint)]">{label}</div>
      <div
        className={cn('mt-0.5 truncate text-xs text-[var(--text-strong)]', mono && 'code-font')}
        title={value}
      >
        {value}
      </div>
    </div>
  )
}
