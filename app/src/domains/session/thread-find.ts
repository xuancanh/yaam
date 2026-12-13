// Lets the pane's More menu open find in whichever GUI thread it belongs to.
const openers = new Map<string, () => void>()
export function onThreadFind(id: string, open: () => void): () => void {
  openers.set(id, open)
  return () => { if (openers.get(id) === open) openers.delete(id) }
}
export function openThreadFind(id: string) { openers.get(id)?.() }
