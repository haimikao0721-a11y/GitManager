import type { RepoInfo } from '@/types/api'

const OPEN_REPOS_STORAGE_KEY = 'gitmanager.openRepos.v1'
let tabsClosedPreference = false

export function loadPersistedOpenRepos(): { openRepoPaths: string[]; selectedRepoPath: string } {
  try {
    const raw = window.localStorage.getItem(OPEN_REPOS_STORAGE_KEY)
    if (!raw) return { openRepoPaths: [], selectedRepoPath: '' }
    const parsed = JSON.parse(raw) as {
      openRepoPaths?: unknown
      selectedRepoPath?: unknown
      tabsClosed?: unknown
    }
    const openRepoPaths = Array.isArray(parsed.openRepoPaths)
      ? parsed.openRepoPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : []
    const selectedRepoPath = typeof parsed.selectedRepoPath === 'string' ? parsed.selectedRepoPath : ''
    tabsClosedPreference = parsed.tabsClosed === true
    const uniqueOpen = [...new Set(openRepoPaths)]
    if (selectedRepoPath && !uniqueOpen.includes(selectedRepoPath)) {
      uniqueOpen.push(selectedRepoPath)
    }
    return { openRepoPaths: uniqueOpen, selectedRepoPath }
  } catch {
    tabsClosedPreference = false
    return { openRepoPaths: [], selectedRepoPath: '' }
  }
}

export function persistOpenRepos(
  openRepoPaths: string[],
  selectedRepoPath: string,
  tabsClosed = false
): void {
  tabsClosedPreference = tabsClosed
  try {
    window.localStorage.setItem(
      OPEN_REPOS_STORAGE_KEY,
      JSON.stringify({ openRepoPaths, selectedRepoPath, tabsClosed })
    )
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

const REPOS_CACHE_KEY = 'gitmanager.repos.v1'
const cancelledAgentPlans = new Set<string>()
const cancelledCoordinators = new Set<string>()

export function isCachedRepo(value: unknown): value is RepoInfo {
  if (!value || typeof value !== 'object') return false
  const repo = value as Partial<RepoInfo>
  return typeof repo.path === 'string' && typeof repo.name === 'string'
}

export function loadCachedRepos(): RepoInfo[] {
  try {
    const raw = window.localStorage.getItem(REPOS_CACHE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(isCachedRepo) : []
  } catch {
    return []
  }
}

export function persistRepos(repos: RepoInfo[]): void {
  try {
    window.localStorage.setItem(REPOS_CACHE_KEY, JSON.stringify(repos))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function isTabsClosedPreference(): boolean {
  return tabsClosedPreference
}
