import type { GuiMcpServer } from './gui-mcp'
import type { Agent } from '../../core/types'
import type { SessionProcessPort } from './ports'
import { envPrefix } from './command'
import { sandboxLocalWrap, sandboxRemoteWrap } from './sandbox'
import { wrapAcpRemote } from './remote-machine'
import { useAppStore } from '../../core/store'

/** Both launch and restart go through the same fail-closed wrapper, using the
 * actual worktree directory. Never persist the environment-expanded command. */
export async function startGuiAgent(port: SessionProcessPort, agent: Agent, cwd: string, shell?: string, env?: string, resume?: string, mcpServers?: GuiMcpServer[]) {
  const machine = agent.machine
  if (!agent.cmd || (machine ? !cwd.trim() : !cwd.startsWith('/'))) throw new Error(machine ? 'Choose a folder on ' + (machine.label || machine.host) + '.' : 'Choose a local absolute folder for YAAM GUI.')
  const connection = agent.acpLive?.connection
  if (!connection) throw new Error('Missing GUI session identity.')
  const prefix = envPrefix(env)
  const command = prefix ? 'env ' + prefix + agent.cmd : agent.cmd
  const sandbox = agent.sandbox
  // On a machine the agent runs over an ssh pipe, inside bwrap there when
  // sandboxed (it refuses to start on a host without bwrap, never unsandboxed)
  const launch = machine
    ? sandbox
      ? wrapAcpRemote(machine, sandboxRemoteWrap(command, cwd, sandbox), agent.id, cwd, true)
      : wrapAcpRemote(machine, command, agent.id, cwd)
    : sandbox
    ? sandboxLocalWrap(await port.sandboxWrapper(agent.id, cwd, sandbox.extraPaths ?? [], !!sandbox.denyNetwork, agent.typeId ?? 'custom-acp'), command)
    : command
  const codex = agent.typeId === 'codex-app-server'
  if (codex && mcpServers?.length) throw new Error('Direct Codex uses its own MCP configuration.')
  await port.acpStart(agent.id, launch, cwd, shell, {
    connection, ...(codex && { codex }), ...(resume && { resume }),
    // An empty thread resuming a conversation (a past one was just picked)
    // shows its earlier turns.
    ...(resume && !agent.acpFeed?.length && { history: true }), ...(mcpServers?.length && { mcpServers }),
    ...(codex && agent.acpLive?.bootApproval && { approval: agent.acpLive.bootApproval }),
    ...(machine && { remote: true }),
    // experimental: the agent keeps running when YAAM quits (local ACP threads)
    ...(!machine && !codex && useAppStore.getState().settings?.guiKeepRunning && { persist: true }),
    // Claude's predicted next message (off: the agent is never asked for one)
    ...(useAppStore.getState().settings?.guiPromptSuggestions === false && { suggestions: false }),
  })
}
