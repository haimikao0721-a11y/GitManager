/** Native Win32 clipboard via core RPC, with browser fallbacks. */

async function nativeClipboardGet(): Promise<string | null> {
  try {
    if (!window.api?.invoke) return null
    const res = await window.api.invoke<{ text?: string }>('system.clipboard.get', {})
    return typeof res?.text === 'string' ? res.text : ''
  } catch {
    return null
  }
}

async function nativeClipboardSet(text: string): Promise<boolean> {
  try {
    if (!window.api?.invoke) return false
    await window.api.invoke('system.clipboard.set', { text })
    return true
  } catch {
    return false
  }
}

function execCommandCopy(text: string): boolean {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let ok: boolean
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  document.body.removeChild(textarea)
  return ok
}

export async function writeClipboardText(text: string): Promise<void> {
  if (await nativeClipboardSet(text)) return
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    if (!execCommandCopy(text)) {
      throw new Error('clipboard write failed')
    }
  }
}

export async function readClipboardText(): Promise<string> {
  const native = await nativeClipboardGet()
  if (native !== null) return native
  try {
    return await navigator.clipboard.readText()
  } catch {
    throw new Error('clipboard read failed')
  }
}
