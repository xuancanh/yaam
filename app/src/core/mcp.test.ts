import { beforeEach, expect, it, vi } from 'vitest'
import * as native from './native'
import { mcpCallTool, mcpConnect, mcpDisconnect, mcpFailure, type McpSession } from './mcp'

vi.mock('./native', () => ({
  httpPostText: vi.fn(), mcpStdioStart: vi.fn(), mcpStdioRequest: vi.fn(), mcpStdioNotify: vi.fn(), mcpStdioStop: vi.fn(),
}))

beforeEach(() => vi.resetAllMocks())

const server = { id: 's', name: 'server', url: 'http://localhost' }
const reply = (id: number, result: unknown) => ({
  text: JSON.stringify({ id, result }), contentType: 'application/json', mcpSessionId: null,
})

it('revokes in-flight and queued HTTP calls even when the transport completes after disconnect', async () => {
  const session: McpSession = {
    transport: 'http', serverId: server.id, serverName: server.name, url: server.url,
    headers: {}, tools: [], sessionId: null, lifetime: new AbortController(),
  }
  let finish!: () => void
  vi.mocked(native.httpPostText).mockImplementationOnce((_, body) => new Promise(resolve => {
    finish = () => resolve(reply(JSON.parse(body).id, { content: [{ type: 'text', text: 'old result' }] }))
  }))
  const call = mcpCallTool(session, 'read', {})
  await mcpDisconnect(session)
  expect(vi.mocked(native.httpPostText).mock.calls[0][3]?.aborted).toBe(true)
  finish()
  await expect(call).rejects.toThrow('connection changed')
  await expect(mcpCallTool(session, 'read', {})).rejects.toThrow('connection changed')
  expect(native.httpPostText).toHaveBeenCalledTimes(1)
})

it('pins stdio requests, notifications and teardown to the exact process', async () => {
  vi.mocked(native.mcpStdioStart).mockResolvedValue(8)
  vi.mocked(native.mcpStdioStop).mockResolvedValue()
  vi.mocked(native.mcpStdioRequest).mockImplementation(async (_, generation, body) => {
    const { id, method } = JSON.parse(body)
    expect(generation).toBe(8)
    return reply(id, method === 'tools/list' ? { tools: [{ name: 'read' }] } : {}).text
  })
  const session = await mcpConnect({ ...server, transport: 'stdio', command: 'demo' })
  expect(session.tools[0].name).toBe('read')
  expect(native.mcpStdioNotify).toHaveBeenCalledWith('s', 8, expect.stringContaining('initialized'))
  await mcpCallTool(session, 'read', {})
  await mcpDisconnect(session)
  expect(native.mcpStdioStop).toHaveBeenCalledWith('s', 8)
  await expect(mcpCallTool(session, 'read', {})).rejects.toThrow('connection changed')
  expect(native.mcpStdioRequest).toHaveBeenCalledTimes(3)
})

it('refuses unrelated JSON-RPC responses and ambiguous discovery across pages', async () => {
  vi.mocked(native.httpPostText).mockResolvedValueOnce(reply(-1, {}))
  await expect(mcpConnect(server)).rejects.toThrow('initialize')
  vi.mocked(native.httpPostText).mockImplementation(async (_, body) => {
    const { id, method, params } = JSON.parse(body)
    return reply(id, method === 'tools/list' ? { tools: [{ name: 'read' }], nextCursor: params ? undefined : 'page2' } : {})
  })
  await expect(mcpConnect(server)).rejects.toThrow('tool name')
})

it('shows useful errors without exposing request data', () => {
  expect(mcpFailure(new Error('HTTP 401 Authorization: secret'))).toContain('sign-in required')
  expect(mcpFailure('403 secret')).toContain('access denied')
  expect(mcpFailure('POST https://example.org/?token=secret')).not.toContain('secret')
})
