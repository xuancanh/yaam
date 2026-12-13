// A session ID alone cannot locate the workspace after a desktop switch.
// Only opaque IDs go into notification data. A truncated pair must fail closed.
export function guiLink(workspace: string, id: string) {
  const link = 'gui:' + JSON.stringify([workspace, id])
  return new TextEncoder().encode(link).length <= 300 ? link : 'agents'
}

export function readGuiLink(link: string) {
  if (!link.startsWith('gui:') || link.length > 300) return
  try {
    const ids: unknown = JSON.parse(link.slice(4))
    if (Array.isArray(ids) && ids.length === 2 && ids.every(id => typeof id === 'string' && id.length > 0)) {
      return { kind: 'session' as const, workspace: ids[0] as string, id: ids[1] as string }
    }
  } catch { /* ignore a truncated notification */ }
}
