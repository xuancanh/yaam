// Minimal MCP client over two transports: streamable HTTP (JSON-RPC POSTs,
// accepting plain-JSON and SSE-framed responses) and stdio (a local server
// process owned by the Rust backend). Covers what chat agents need —
// initialize, tools/list, tools/call — with per-server headers/env.
import { httpPostText, mcpStdioNotify, mcpStdioRequest, mcpStdioStart, mcpStdioStop } from './native'
import type { McpServer } from './types'

export interface McpToolDef {
  name: string
  description: string
  /** JSON schema of the tool arguments */
  inputSchema: Record<string, unknown>
}

export interface McpSession {
  transport: 'http' | 'stdio'
  /** Each reconnect creates a new capability for this settings entry. */
  generation?: number
  lifetime?: AbortController
  serverId: string
  url: string
  headers: Record<string, string>
  sessionId: string | null
  tools: McpToolDef[]
  serverName: string
}

/** "KEY: value" lines → header map. */
export function parseHeaderLines(text?: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of (text ?? '').split('\n')) {
    const i = line.indexOf(':')
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}

/** "KEY=value" lines → env map. */
export function parseEnvLines(text?: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of (text ?? '').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}

interface RpcResponse {
  result?: unknown
  error?: { code?: number; message?: string }
  id?: unknown
}

/** Extract the JSON-RPC response from a plain-JSON or SSE body. */
function parseRpcBody(text: string, contentType: string, id: number): RpcResponse | null {
  if (contentType.includes('text/event-stream')) {
    // take the last data: event carrying our response id (servers may stream
    // notifications first)
    let found: RpcResponse | null = null
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue
      try {
        const msg = JSON.parse(line.slice(5).trim()) as RpcResponse
        if (msg && (msg.result !== undefined || msg.error) && (msg.id === id || msg.id === String(id))) found = msg
      } catch { /* keep-scanning: partial or non-JSON SSE line */ }
    }
    return found
  }
  if (!text.trim()) return null
  const response = JSON.parse(text) as RpcResponse
  return response && (response.id === id || response.id === String(id)) &&
    (response.result !== undefined || response.error) ? response : null
}

let rpcId = 0

/** One JSON-RPC call (or fire-and-forget notification when method starts with
 *  "notifications/") over the session's transport. */
async function rpc(s: McpSession, method: string, params?: unknown): Promise<unknown> {
  const isNotification = method.startsWith('notifications/')
  const id = ++rpcId
  const body = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}), ...(isNotification ? {} : { id }) })
  if (s.transport === 'stdio') {
    if (s.generation == null) throw new Error('Missing MCP process')
    if (isNotification) { await mcpStdioNotify(s.serverId, s.generation, body); return undefined }
    const line = await mcpStdioRequest(s.serverId, s.generation, body, 60_000)
    const res = parseRpcBody(line, 'application/json', id)
    if (!res) throw new Error('Invalid MCP response')
    if (res.error) throw new Error(res.error.message || `MCP error ${res.error.code}`)
    return res.result
  }
  const { text, contentType } = await httpPostText(s.url, body, {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(s.sessionId ? { 'mcp-session-id': s.sessionId } : {}),
    ...s.headers,
  }, s.lifetime?.signal)
  if (isNotification) return undefined
  const res = parseRpcBody(text, contentType, id)
  if (!res) throw new Error(`no JSON-RPC response for ${method}`)
  if (res.error) throw new Error(res.error.message || `MCP error ${res.error.code}`)
  return res.result
}

const INIT_PARAMS = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'yaam', version: '1.0' },
}

/** After initialize: announce readiness and pull the tool list. */
async function finishConnect(session: McpSession): Promise<McpSession> {
  await rpc(session, 'notifications/initialized').catch(() => { /* some servers reject notifications; not fatal */ })
  const seen = new Set<string>()
  const names = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await rpc(session, 'tools/list', cursor ? { cursor } : undefined) as { tools?: Partial<McpToolDef>[]; nextCursor?: string }
    if (!Array.isArray(page?.tools)) throw new Error('Invalid MCP tool list')
    for (const tool of page.tools) {
      if (typeof tool?.name !== 'string' || !tool.name || names.has(tool.name)) throw new Error('Invalid MCP tool name')
      names.add(tool.name)
      session.tools.push({
        name: tool.name, description: tool.description ?? '',
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
      })
    }
    cursor = page.nextCursor
    if (cursor) {
      if (typeof cursor !== 'string' || seen.has(cursor) || seen.size >= 64) throw new Error('Incomplete MCP tool list')
      seen.add(cursor)
    }
  } while (cursor)
  return session
}

// Only these diagnostics may reach the panel, a chat transcript or a model.
// Arbitrary server messages and network errors can contain credentials.
export function mcpFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error)
  if (/\b401\b|unauthorized|not authenticated|authentication required|invalid (api key|token)/i.test(reason))
    return 'MCP sign-in required. Check the server credentials and reconnect.'
  if (/\b403\b|forbidden/i.test(reason)) return 'MCP access denied. Check the account permissions and reconnect.'
  if (/timeout|timed out/i.test(reason)) return 'The MCP server did not answer in time.'
  if (/failed to start|needs a command/i.test(reason)) return 'Could not start the MCP server. Check its command and working directory.'
  if (/MCP tool (list|name)/i.test(reason)) return 'The MCP server returned an invalid or incomplete tool list.'
  return 'MCP request failed. Check the server settings and reconnect.'
}

/** Connect one configured MCP server (http or stdio): initialize + list tools. */
export async function mcpConnect(server: Pick<McpServer, 'id' | 'name' | 'url' | 'headers' | 'transport' | 'command' | 'args' | 'env' | 'cwd'>): Promise<McpSession> {
  if (server.transport === 'stdio') {
    if (!server.command?.trim()) throw new Error('stdio server needs a command')
    const generation = await mcpStdioStart(server.id, server.command.trim(), server.args ?? [], parseEnvLines(server.env), server.cwd)
    const session: McpSession = { transport: 'stdio', generation, lifetime: new AbortController(), serverId: server.id, url: '', headers: {}, sessionId: null, tools: [], serverName: server.name }
    try {
      const init = await rpc(session, 'initialize', INIT_PARAMS)
      if (init === undefined) throw new Error('server sent no initialize response')
      return await finishConnect(session)
    } catch (err) {
      await mcpDisconnect(session)
      throw err
    }
  }
  const headers = parseHeaderLines(server.headers)
  const id = ++rpcId
  const initBody = JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: INIT_PARAMS })
  const { text, contentType, mcpSessionId } = await httpPostText(server.url, initBody, {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...headers,
  })
  const init = parseRpcBody(text, contentType, id)
  if (!init) throw new Error('server sent no initialize response')
  if (init.error) throw new Error(init.error.message || 'initialize failed')
  const session: McpSession = { transport: 'http', lifetime: new AbortController(), serverId: server.id, url: server.url, headers, sessionId: mcpSessionId, tools: [], serverName: server.name }
  return await finishConnect(session)
}

/** Tear a session down (stops the stdio process; http sessions just drop). */
export async function mcpDisconnect(session: McpSession): Promise<void> {
  session.lifetime?.abort()
  if (session.transport === 'stdio' && session.generation != null) {
    await mcpStdioStop(session.serverId, session.generation).catch(() => {})
  }
}

/** Call one MCP tool; flattens the content blocks into text for the LLM. */
export async function mcpCallTool(session: McpSession, name: string, args: Record<string, unknown>): Promise<string> {
  const expired = 'The MCP connection changed. Review the current tools before trying again.'
  if (session.lifetime?.signal.aborted) throw new Error(expired)
  const res = await rpc(session, 'tools/call', { name, arguments: args }).catch(e => {
    throw new Error(session.lifetime?.signal.aborted ? expired : mcpFailure(e))
  }) as {
    content?: { type: string; text?: string; data?: string; mimeType?: string }[]
    isError?: boolean
  }
  if (session.lifetime?.signal.aborted) throw new Error(expired)
  const text = (res?.content ?? [])
    .map(c => c.type === 'text' ? (c.text ?? '') : `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ''}]`)
    .filter(Boolean)
    .join('\n')
  return res?.isError ? `tool error: ${text || 'unknown error'}` : (text || '(empty result)')
}
