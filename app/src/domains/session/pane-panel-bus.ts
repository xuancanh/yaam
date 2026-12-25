// Outsiders (global shortcuts, the palette) ask the pane hosting a session to
// show one of its panels; the pane owns the panel state.
const handlers = new Map<string, (panel: 'search') => void>()

export function onPanelRequest(agentId: string, fn: (panel: 'search') => void): () => void {
  handlers.set(agentId, fn)
  return () => { if (handlers.get(agentId) === fn) handlers.delete(agentId) }
}

/** Returns whether a mounted pane took the request. */
export function requestPanel(agentId: string, panel: 'search'): boolean {
  const fn = handlers.get(agentId)
  fn?.(panel)
  return !!fn
}
