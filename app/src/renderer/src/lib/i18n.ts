import { useSyncExternalStore } from 'react'
import type {
  CommitFileChange,
  Language,
  StatusFile
} from '@/types/api'
import { zhCN } from './i18n/zh-CN'
import { en } from './i18n/en'
import type { MessageKey, Messages } from './i18n/types'

export type { MessageKey, Messages } from './i18n/types'

const LANGUAGE_STORAGE_KEY = 'gitmanager.language.v1'
let activeLanguage: Language | null = null
const languageListeners = new Set<() => void>()

export function normalizeLanguage(value: unknown): Language {
  return value === 'en' ? 'en' : 'zh-CN'
}

export function getStoredLanguage(): Language {
  try {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
      if (saved === 'en' || saved === 'zh-CN') return saved
    }
  } catch {
    // Ignore storage restrictions.
  }
  return 'zh-CN'
}

export function applyLanguage(language: Language): void {
  const normalized = normalizeLanguage(language)
  const changed = activeLanguage !== normalized
  activeLanguage = normalized
  try {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = normalized
      document.title = normalized === 'en' ? 'Git Manager' : 'Git管理器'
    }
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, normalized)
    }
  } catch {
    // Ignore DOM/storage errors in non-browser environments.
  }
  if (changed) {
    for (const listener of languageListeners) listener()
  }
}

const dictionaries: Record<Language, Messages> = {
  'zh-CN': zhCN,
  en
}

export function translate(
  language: Language,
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  const dict = dictionaries[normalizeLanguage(language)]
  let text = dict[key] ?? zhCN[key]
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      text = text.replaceAll(`{${paramKey}}`, String(value))
    }
  }
  return text
}

export function getActiveLanguage(): Language {
  return activeLanguage ?? getStoredLanguage()
}

export function tStatic(key: MessageKey, params?: Record<string, string | number>): string {
  return translate(getActiveLanguage(), key, params)
}

export function subscribeLanguage(listener: () => void): () => void {
  languageListeners.add(listener)
  return () => {
    languageListeners.delete(listener)
  }
}

export function useI18n() {
  const language = useSyncExternalStore(subscribeLanguage, getActiveLanguage, getActiveLanguage)
  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    translate(language, key, params)
  return { language, t }
}

function indexStatusCodeLabel(code: string, language: Language): string {
  const enMode = language === 'en'
  switch (code) {
    case 'A':
      return enMode ? 'Added' : '新增'
    case 'M':
      return enMode ? 'Modified' : '修改'
    case 'D':
      return enMode ? 'Deleted' : '删除'
    case 'R':
      return enMode ? 'Renamed' : '重命名'
    case 'C':
      return enMode ? 'Copied' : '复制'
    default:
      return ''
  }
}

export function formatStatusFileLabel(file: StatusFile, language: Language): string {
  if (language === 'zh-CN' && file.label) return file.label
  const xy = file.xy || ''
  if (xy === '??' || file.untracked) return language === 'en' ? 'Untracked' : '未跟踪'
  if (file.conflicted || ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(xy)) {
    return language === 'en' ? 'Conflict' : '冲突'
  }
  const x = xy.charAt(0)
  const y = xy.charAt(1)
  const parts: string[] = []
  if (x && x !== ' ' && x !== '?') {
    const base = indexStatusCodeLabel(x, language)
    if (base) parts.push(language === 'en' ? `${base} (Staged)` : `${base}（已暂存）`)
  }
  if (y && y !== ' ' && y !== '?') {
    const base = indexStatusCodeLabel(y, language)
    if (base) parts.push(language === 'en' ? `${base} (Unstaged)` : `${base}（未暂存）`)
  }
  return parts.length > 0 ? parts.join(' + ') : file.label || xy
}

export function formatCommitFileLabel(file: CommitFileChange, language: Language): string {
  if (language === 'zh-CN' && file.label) return file.label
  const code = (file.status || '').charAt(0).toUpperCase()
  switch (code) {
    case 'A':
      return language === 'en' ? 'Added' : '新增'
    case 'M':
      return language === 'en' ? 'Modified' : '修改'
    case 'D':
      return language === 'en' ? 'Deleted' : '删除'
    case 'R':
      return language === 'en' ? 'Renamed' : '重命名'
    case 'C':
      return language === 'en' ? 'Copied' : '复制'
    case 'T':
      return language === 'en' ? 'Type' : '类型'
    default:
      return file.label || (language === 'en' ? 'Changed' : '变更')
  }
}

export function formatCredentialTypeLabel(type: string, language: Language): string {
  switch (type) {
    case 'generic':
      return translate(language, 'credTypeGeneric')
    case 'domain-password':
      return translate(language, 'credTypeDomainPwd')
    case 'domain-certificate':
      return translate(language, 'credTypeDomainCert')
    case 'domain-visible-password':
      return translate(language, 'credTypeDomainVisPwd')
    default:
      return translate(language, 'credTypeUnknown')
  }
}
