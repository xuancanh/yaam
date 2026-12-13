import { describe, expect, it } from 'vitest'
import type { McpSession } from '../../core/mcp'
import { ALWAYS_ASK_TOOLS, mcpToolBindings, toolNeedsApproval } from './agent'

describe('chat tool approval policy', () => {
  it('allows read-only local and web tools without prompting', () => {
    for (const name of ['list_dir', 'read_file', 'grep_files', 'fetch_url', 'list_board_tasks']) {
      expect(toolNeedsApproval(name), name).toBe(false)
    }
  })

  it('lets agents ASK for capabilities without an approval gate — the request itself is the review artifact', () => {
    expect(toolNeedsApproval('request_capability')).toBe(false)
  })

  it('routes colliding MCP names to the advertised server and original tool', () => {
    const server = (serverId: string, serverName: string): McpSession => ({
      serverId, serverName, transport: 'http', headers: {}, sessionId: null, url: '',
      tools: ['list-files', 'list_files', 'a'.repeat(100)].map(name => ({ name, description: '', inputSchema: {} })),
    })
    const servers = [server('a', 'repo__test'), server('b', 'repo--test')]
    const { definitions, routes } = mcpToolBindings(servers)
    expect(routes.size).toBe(6)
    definitions.forEach(({ name }, i) => {
      const session = servers[Math.floor(i / 3)]
      expect(name.length).toBeLessThanOrEqual(64)
      expect(toolNeedsApproval(name)).toBe(true)
      expect(routes.get(name)).toEqual({ session, toolName: session.tools[i % 3].name })
    })
  })

  it('gates mutations, process execution, raw HTTP, and MCP tools', () => {
    for (const name of ['write_file', 'edit_file', 'run_command', 'http_request', 'add_board_task', 'save_skill', 'mcp__github__create_issue']) {
      expect(toolNeedsApproval(name), name).toBe(true)
    }
  })

  it('reviews self-modification even in auto mode — the user owns the charter', () => {
    expect(ALWAYS_ASK_TOOLS.has('update_my_profile')).toBe(true)
    // every always-ask tool must also be gated, or the review never triggers
    for (const name of ALWAYS_ASK_TOOLS) expect(toolNeedsApproval(name), name).toBe(true)
  })
})
