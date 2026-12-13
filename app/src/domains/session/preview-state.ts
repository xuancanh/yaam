// Which dev-server preview a GUI thread shows. Kept outside React so it
// survives the pane remounting when you switch tabs.
import { useSyncExternalStore } from 'react'

const open = new Map<string, string>()
const declined = new Set<string>()
const offered = new Set<string>()
const listeners = new Set<() => void>()
const emit = () => { for (const fn of listeners) fn() }

export const isLoopback = (url: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?(\/|$)/.test(url)

export function setPreview(id: string, url: string | undefined) {
  if (url && !isLoopback(url)) return
  if (url) { open.set(id, url); declined.delete(id) } else { open.delete(id); declined.add(id) }
  emit()
}

/** Show a newly started server once, unless the user closed the preview here. */
export function offerPreview(id: string, url: string) {
  const key = id + ' ' + url
  if (offered.has(key) || declined.has(id) || open.get(id) === url) return
  offered.add(key)
  open.set(id, url)
  emit()
}

export function usePreview(id: string): string | undefined {
  return useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => open.get(id))
}
