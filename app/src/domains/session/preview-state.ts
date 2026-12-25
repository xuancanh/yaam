// Which dev-server preview a session shows. Kept outside React so it
// survives the pane remounting when you switch tabs. An empty address means
// the preview is open with nothing loaded yet (you pick a server).
import { useSyncExternalStore } from 'react'

const open = new Map<string, string>()
const declined = new Set<string>()
const offered = new Set<string>()
const listeners = new Set<() => void>()
const emit = () => { for (const fn of listeners) fn() }
// asked for by hand: the pane brings the preview into view
const focusers = new Map<string, () => void>()

export const isLoopback = (url: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?(\/|$)/.test(url)

/** Load an address (loopback only), or close the preview with undefined. */
export function setPreview(id: string, url: string | undefined) {
  if (url && !isLoopback(url)) return
  if (url) { open.set(id, url); declined.delete(id); focusers.get(id)?.() } else { open.delete(id); declined.add(id) }
  emit()
}

/** Open the preview, keeping whatever it last loaded. */
export function showPreview(id: string) {
  if (!open.has(id)) open.set(id, '')
  declined.delete(id)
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

/** The open preview's address ('' when nothing is loaded), or undefined when closed. */
export function usePreview(id: string): string | undefined {
  return useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => open.get(id))
}

/** The pane hosting a session listens for hand-picked addresses. */
export function onPreviewFocus(id: string, fn: () => void): () => void {
  focusers.set(id, fn)
  return () => { if (focusers.get(id) === fn) focusers.delete(id) }
}
