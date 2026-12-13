import type { McpServer } from '../../core/types'

export type GuiMcpServer =
  | { name: string; command: string; args: string[]; env: never[] }
  | { name: string; type: 'http'; url: string; headers: never[] }

/** These declarations are visible to the local peer. Never copy YAAM's
 * stored credentials or silently change a server's working directory. */
export function guiMcpUnavailable(server: McpServer): string | undefined {
  if (!server.enabled) return 'Disabled in Settings'
  if (!server.name.trim()) return 'Give the server a name in Settings'
  if (server.transport === 'stdio') {
    if (!server.command?.trim()) return 'Missing executable'
    if (server.cwd?.trim()) return 'Requires a fixed working directory'
    if (server.storedEnv || server.env?.trim()) return 'Uses private environment settings'
  } else {
    if (server.storedHeaders || server.headers?.trim()) return 'Uses private headers'
    try {
      const url = new URL(server.url)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return 'Requires a plain HTTP or HTTPS endpoint'
    } catch { return 'Invalid URL' }
  }
}

export function guiMcpServers(ids: string[], servers: McpServer[]): GuiMcpServer[] {
  const names = new Set<string>()
  return ids.map(id => {
    const s = servers.find(server => server.id === id)
    if (!s || guiMcpUnavailable(s)) throw new Error('An MCP server is no longer available. Review the selection.')
    const name = s.name.trim()
    if (names.has(name)) throw new Error('Each selected MCP server needs a unique name.')
    names.add(name)
    if (s.transport === 'stdio') return { name, command: s.command!.trim(), args: [...(s.args ?? [])], env: [] }
    return { name, type: 'http', url: s.url, headers: [] }
  })
}
