import type { GuiMcpServer } from './gui-mcp'
import type { Agent } from '../../core/types'
import type { SessionProcessPort } from './ports'
import { envPrefix } from './command'
import { sandboxLocalWrap } from './sandbox'

/** Both launch and restart go through the same fail-closed wrapper, using the
 * actual worktree directory. Never persist the environment-expanded command. */
export async function startGuiAgent(port: SessionProcessPort, agent: Agent, cwd: string, shell?: string, env?: string, resume?: string, mcpServers?: GuiMcpServer[]) {
  if (!agent.cmd || !cwd.startsWith('/') || agent.machine) throw new Error('Choose a local absolute folder for YAAM GUI.')
  const connection = agent.acpLive?.connection
  if (!connection) throw new Error('Missing GUI session identity.')
  const prefix = envPrefix(env)
  const command = prefix ? 'env ' + prefix + agent.cmd : agent.cmd
  const sandbox = agent.sandbox
  const launch = sandbox
    ? sandboxLocalWrap(await port.sandboxWrapper(agent.id, cwd, sandbox.extraPaths ?? [], !!sandbox.denyNetwork, agent.typeId ?? 'custom-acp'), command)
    : command
  const codex = agent.typeId === 'codex-app-server'
  if (codex && mcpServers?.length) throw new Error('Direct Codex uses its own MCP configuration.')
  await port.acpStart(agent.id, launch, cwd, shell, {
    connection, ...(codex && { codex }), ...(resume && { resume }), ...(mcpServers?.length && { mcpServers }),
    ...(codex && agent.acpLive?.bootApproval && { approval: agent.acpLive.bootApproval }),
  })
}
