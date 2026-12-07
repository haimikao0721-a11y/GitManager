import { useMemo, useState } from 'react'
import { KeyRound, Pencil, Plus, Star, Trash2, Users, Wrench } from 'lucide-react'
import { useAppStore } from '@/store/app'
import { useI18n } from '@/lib/i18n'
import type { Account, AuthType } from '@/types/api'
import {
  Badge,
  Button,
  Card,
  Dialog,
  EmptyState,
  Field,
  Input,
  Switch,
  Textarea,
  Tooltip
} from '@/components/ui'
import { cn, initials } from '@/lib/utils'

function emptyAccount(configAccounts: number): Account {
  return {
    id: '',
    name: '',
    githubUser: '',
    gitName: '',
    email: '',
    httpsUser: '',
    sshHost: 'github.com',
    sshKey: '',
    defaultOwner: '',
    note: '',
    authType: 'https',
    isDefault: configAccounts === 0,
    worktreeRoot: '',
    branchPrefix: '',
    quickMode: 'safe'
  }
}

export function AccountsPage() {
  const { t } = useI18n()
  const config = useAppStore((state) => state.config)
  const saveAccount = useAppStore((state) => state.saveAccount)
  const deleteAccount = useAppStore((state) => state.deleteAccount)
  const setDefaultAccount = useAppStore((state) => state.setDefaultAccount)
  const setActivePage = useAppStore((state) => state.setActivePage)
  const setEnvSetupOpen = useAppStore((state) => state.setEnvSetupOpen)

  const accounts = config?.accounts ?? []
  const [editing, setEditing] = useState<Account | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null)
  const [saving, setSaving] = useState(false)

  const summary = useMemo(() => {
    const https = accounts.filter((account) => account.authType !== 'ssh').length
    const ssh = accounts.filter((account) => account.authType === 'ssh').length
    return { https, ssh }
  }, [accounts])

  const handleSave = async () => {
    if (!editing) return
    if (!editing.name.trim()) {
      useAppStore.getState().toast('error', t('accountNameRequired'))
      return
    }
    setSaving(true)
    const ok = await saveAccount(editing, editing.isDefault)
    setSaving(false)
    if (ok) setEditing(null)
  }

  return (
    <div className="mx-auto max-w-[1160px] px-6 py-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-[var(--text-strong)]">
            {t('accountsPageTitle')}
          </h1>
          {accounts.length > 0 ? (
            <span className="text-xs text-[var(--muted)]">
              {t('accountsSummary', { total: accounts.length, https: summary.https, ssh: summary.ssh })}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => setEnvSetupOpen(true)}>
            <Wrench className="h-3.5 w-3.5" />
            {t('envWizardBtn')}
          </Button>
          <Button variant="secondary" onClick={() => setActivePage('settings')}>
            <KeyRound className="h-3.5 w-3.5" />
            {t('credsAndSsh')}
          </Button>
          <Button variant="primary" onClick={() => setEditing(emptyAccount(accounts.length))}>
            <Plus className="h-3.5 w-3.5" />
            {t('newAccount')}
          </Button>
        </div>
      </div>

      {accounts.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Users className="h-5 w-5" />}
            title={t('noAccountsTitle')}
            description={t('noAccountsDesc')}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button variant="secondary" onClick={() => setEnvSetupOpen(true)}>
                  <Wrench className="h-3.5 w-3.5" /> {t('envOpenWizardBtn')}
                </Button>
                <Button variant="primary" onClick={() => setEditing(emptyAccount(0))}>
                  <Plus className="h-3.5 w-3.5" /> {t('newAccount')}
                </Button>
              </div>
            }
          />
        </Card>
      ) : (
        <Card className="divide-y divide-[var(--border)]">
          {accounts.map((account) => {
            const authHost =
              account.authType === 'ssh'
                ? `git@${account.sshHost || 'github.com'}`
                : account.httpsUser
                  ? `${account.httpsUser}@github.com`
                  : 'https://github.com'
            return (
              <div
                key={account.id}
                className={cn(
                  'relative flex flex-wrap items-center gap-4 px-4 py-3 transition-colors hover:bg-[var(--panel-soft)]',
                  account.isDefault && 'bg-[var(--accent-soft)]/60'
                )}
              >
                {account.isDefault ? (
                  <span className="pointer-events-none absolute inset-y-2 left-0 w-[2.5px] rounded-r bg-[var(--accent)]" />
                ) : null}

                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] text-xs font-semibold text-[var(--accent)]">
                  {initials(account.githubUser || account.name)}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[13.5px] font-semibold text-[var(--text-strong)]">
                      {account.name}
                    </span>
                    {account.isDefault ? <Badge variant="accent">{t('defaultBadge')}</Badge> : null}
                    <Badge variant={account.authType === 'ssh' ? 'success' : 'outline'}>
                      {account.authType === 'ssh' ? 'SSH' : 'HTTPS'}
                    </Badge>
                    <Badge variant={account.quickMode === 'fast' ? 'accent' : 'muted'}>
                      {account.quickMode === 'fast' ? t('quickModeFast') : t('quickModeSafe')}
                    </Badge>
                    {account.branchPrefix ? (
                      <Badge variant="outline" className="code-font">
                        {account.branchPrefix}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-[var(--muted)]">
                    <span className="truncate">{account.githubUser || t('noGithubUser')}</span>
                    {account.email ? (
                      <>
                        <span className="text-[var(--faint)]">·</span>
                        <span className="truncate text-[var(--faint)]">{account.email}</span>
                      </>
                    ) : null}
                  </div>
                </div>

                <div className="hidden min-w-[160px] flex-col items-end gap-0.5 text-right md:flex">
                  <span className="code-font truncate text-xs text-[var(--text)]">{authHost}</span>
                  <span className="text-[11px] text-[var(--faint)]">
                    {t('ownerPrefix', { owner: account.defaultOwner || account.githubUser || '-' })}
                    {account.gitName ? ` · ${account.gitName}` : ''}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {!account.isDefault ? (
                    <Button size="sm" variant="ghost" onClick={() => setDefaultAccount(account.id)}>
                      <Star className="h-3.5 w-3.5" /> {t('setDefault')}
                    </Button>
                  ) : null}
                  <Button size="sm" variant="secondary" onClick={() => setEditing({ ...account })}>
                    <Pencil className="h-3.5 w-3.5" /> {t('edit')}
                  </Button>
                  <Tooltip content={t('delete')}>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="text-[var(--faint)] hover:text-[var(--danger)]"
                      onClick={() => setDeleteTarget(account)}
                      aria-label={t('deleteAccountAria')}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </Tooltip>
                </div>
              </div>
            )
          })}
        </Card>
      )}

      <Dialog
        open={Boolean(editing)}
        onOpenChange={(open) => !open && setEditing(null)}
        title={editing?.id ? t('editAccountTitle') : t('newAccountTitle')}
        width="max-w-xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              {t('cancel')}
            </Button>
            <Button variant="primary" loading={saving} onClick={handleSave}>
              {t('save')}
            </Button>
          </>
        }
      >
        {editing ? (
          <div className="space-y-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('accountNameLabel')}>
                <Input
                  value={editing.name}
                  onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                  placeholder={t('accountNamePlaceholder')}
                />
              </Field>
              <Field label={t('githubUserLabel')}>
                <Input
                  value={editing.githubUser}
                  onChange={(event) => setEditing({ ...editing, githubUser: event.target.value })}
                  placeholder={t('githubUserPlaceholder')}
                />
              </Field>
              <Field label={t('gitNameLabel')}>
                <Input
                  value={editing.gitName}
                  onChange={(event) => setEditing({ ...editing, gitName: event.target.value })}
                  placeholder={t('gitNamePlaceholder')}
                />
              </Field>
              <Field label={t('gitEmailLabel')}>
                <Input
                  value={editing.email}
                  onChange={(event) => setEditing({ ...editing, email: event.target.value })}
                  placeholder="name@users.noreply.github.com"
                />
              </Field>
              <Field label={t('httpsUserLabel')}>
                <Input
                  value={editing.httpsUser}
                  onChange={(event) => setEditing({ ...editing, httpsUser: event.target.value })}
                  placeholder={t('httpsUserPlaceholder')}
                />
              </Field>
              <Field label={t('defaultOwnerLabel')}>
                <Input
                  value={editing.defaultOwner}
                  onChange={(event) => setEditing({ ...editing, defaultOwner: event.target.value })}
                  placeholder={t('gitNamePlaceholder')}
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('authMethodLabel')}>
                <div className="flex gap-2">
                  {(['https', 'ssh'] as AuthType[]).map((type) => (
                    <button
                      key={type}
                      type="button"
                      onClick={() => setEditing({ ...editing, authType: type })}
                      className={cn(
                        'focus-ring h-9 flex-1 rounded-md border text-xs font-medium transition-colors',
                        editing.authType === type
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border)] bg-[var(--panel-soft)] text-[var(--muted)] hover:border-[var(--border-strong)]'
                      )}
                    >
                      {type === 'https' ? 'HTTPS' : 'SSH'}
                    </button>
                  ))}
                </div>
              </Field>
              <Field label={t('sshHostLabel')}>
                <Input
                  value={editing.sshHost}
                  onChange={(event) => setEditing({ ...editing, sshHost: event.target.value })}
                  placeholder="github.com"
                  className="code-font"
                />
              </Field>
            </div>

            <Field label={t('sshKeyPathLabel')}>
              <Input
                value={editing.sshKey}
                onChange={(event) => setEditing({ ...editing, sshKey: event.target.value })}
                placeholder={t('sshKeyPathPlaceholder')}
                className="code-font"
              />
            </Field>

            <div className="space-y-3 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] p-3">
              <div className="text-[11px] font-medium text-[var(--muted)]">{t('workflowPresetHint')}</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={t('branchPrefixLabel')}>
                  <Input
                    value={editing.branchPrefix ?? ''}
                    onChange={(event) => setEditing({ ...editing, branchPrefix: event.target.value })}
                    placeholder={t('branchPrefixPlaceholder')}
                    className="code-font"
                  />
                </Field>
                <Field label={t('worktreeRootLabel')}>
                  <Input
                    value={editing.worktreeRoot ?? ''}
                    onChange={(event) => setEditing({ ...editing, worktreeRoot: event.target.value })}
                    placeholder={t('worktreeRootPlaceholder')}
                    className="code-font"
                  />
                </Field>
              </div>
              <Field label={t('quickModeLabel')}>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(['safe', 'fast'] as const).map((mode) => {
                    const active = (editing.quickMode ?? 'safe') === mode
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setEditing({ ...editing, quickMode: mode })}
                        className={cn(
                          'focus-ring rounded-md border px-3 py-2 text-left transition-colors',
                          active
                            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-strong)]'
                            : 'border-[var(--border)] bg-[var(--panel)] text-[var(--muted)] hover:border-[var(--border-strong)]'
                        )}
                      >
                        <div className="text-xs font-semibold">
                          {mode === 'fast' ? t('quickModeFast') : t('quickModeSafe')}
                        </div>
                        <div className="mt-0.5 text-[11px] opacity-80">
                          {mode === 'fast' ? t('quickModeFastDesc') : t('quickModeSafeDesc')}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </Field>
            </div>

            <Field label={t('noteLabel')}>
              <Textarea
                value={editing.note}
                onChange={(event) => setEditing({ ...editing, note: event.target.value })}
                className="min-h-[64px]"
              />
            </Field>

            <div className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-2.5">
              <span className="text-xs font-medium text-[var(--text)]">{t('setAsDefaultSwitch')}</span>
              <Switch
                checked={editing.isDefault}
                onCheckedChange={(checked) => setEditing({ ...editing, isDefault: checked })}
              />
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t('deleteAccountTitle')}
        description={deleteTarget ? t('deleteAccountDesc', { name: deleteTarget.name }) : undefined}
        width="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t('cancel')}
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                if (deleteTarget) await deleteAccount(deleteTarget.id)
                setDeleteTarget(null)
              }}
            >
              {t('delete')}
            </Button>
          </>
        }
      >
        {null}
      </Dialog>
    </div>
  )
}
