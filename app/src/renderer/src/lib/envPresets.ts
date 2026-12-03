export interface EnvInstallPreset {
  id: 'git' | 'gh' | 'gh-auth' | 'ssh-test'
  command: string
  downloadUrl?: string
  requiresWinget?: boolean
  requiresGh?: boolean
  requiresSsh?: boolean
}

export const ENV_INSTALL_PRESETS: EnvInstallPreset[] = [
  {
    id: 'git',
    command:
      'winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements',
    downloadUrl: 'https://git-scm.com/download/win',
    requiresWinget: true
  },
  {
    id: 'gh',
    command:
      'winget install --id GitHub.cli -e --source winget --accept-package-agreements --accept-source-agreements',
    downloadUrl: 'https://cli.github.com/',
    requiresWinget: true
  },
  {
    id: 'gh-auth',
    command: 'gh auth login -h github.com -p https -w',
    requiresGh: true
  },
  {
    id: 'ssh-test',
    command: 'ssh -T git@github.com',
    requiresSsh: true
  }
]

export const GITHUB_CREATE_PAT_URL =
  'https://github.com/settings/tokens/new?scopes=repo,read:user,workflow&description=GitManager'

export const GITHUB_ADD_SSH_KEY_URL = 'https://github.com/settings/ssh/new'
