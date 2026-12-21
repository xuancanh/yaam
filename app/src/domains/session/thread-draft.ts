// A GUI thread that exists before its agent process: the pane shows a blank
// page with the agent, folder and isolation as editable chips, and the first
// message starts the process with that message as its opening prompt.
import type { Agent, AgentType, AppState, Machine } from '../../core/types'
import { buildLaunch } from './launch'
import { guiAgents } from './gui-agents'
import { recentCwdsFor } from './recent-cwds'
import { sortByUsage } from './type-usage'

export type DraftChoices = NonNullable<Agent['guiDraft']>

/** GUI agents a thread can start with: presets plus configured ones, never the
 *  blank Custom ACP entry (that needs a command first). */
export function threadAgents(types: AgentType[]): AgentType[] {
  return guiAgents(types).filter(t => t.model.trim())
}

/** The folder a new thread opens in: the one asked for, else the most recent. */
export function defaultThreadCwd(s: Pick<AppState, 'settings' | 'agents'>, cwd?: string): string {
  return cwd?.trim() || recentCwdsFor(s.settings, s.agents, undefined, 1)[0] || s.settings.defaultCwd || ''
}

/** The agent a new thread uses: the most used GUI agent, else the first. */
export function defaultThreadType(s: Pick<AppState, 'settings' | 'agents' | 'agentTypes'>): AgentType | undefined {
  const types = threadAgents(s.agentTypes)
  const [first] = sortByUsage(types.map(t => t.id), s.settings, s.agents)
  return types.find(t => t.id === first)
}

/** A draft thread record. It has no process and no live connection yet. */
export function draftThread(s: Pick<AppState, 'settings' | 'agents' | 'agentTypes' | 'activeWorkspace'>, opts: { cwd?: string; typeId?: string } = {}): Agent | null {
  const type = threadAgents(s.agentTypes).find(t => t.id === opts.typeId) ?? defaultThreadType(s)
  if (!type) return null
  const plan = buildLaunch({ command: type.model, cwd: defaultThreadCwd(s, opts.cwd), typeId: type.id }, s.agentTypes, s.activeWorkspace)
  if (!plan) return null
  // Named after its agent until the agent titles the conversation or you rename it.
  return { ...plan.agent, status: 'idle', acpLive: undefined, guiDraft: {}, launchedAt: undefined, log: [], nameIsDefault: true }
}

/** Switch a draft to another agent. The name follows the agent. */
export function withDraftAgent(agent: Agent, type: AgentType): Agent {
  return { ...agent, typeId: type.id, cmd: type.model, model: type.model, name: type.name, short: type.name.slice(0, 2).toUpperCase() }
}

/** Move a draft to another folder. */
export function withDraftFolder(agent: Agent, cwd: string): Agent {
  const dir = cwd.trim().replace(/(.)\/+$/, '$1')
  return { ...agent, cwd: dir, repo: dir ? dir.split('/').pop() || dir : '~' }
}

/** Run the draft on a saved machine over ssh, or locally (undefined). */
export function withDraftMachine(agent: Agent, machine: Machine | undefined, localCwd: string): Agent {
  const next = withDraftFolder(agent, machine ? machine.remoteDir || '~' : localCwd)
  return { ...next, machine: machine ? { ...machine } : undefined, machineId: machine?.id,
    guiDraft: machine ? { ...agent.guiDraft, isolate: undefined, sandbox: undefined, mcp: undefined } : agent.guiDraft }
}

/** Why a draft can't start yet, or undefined when it can. */
export function draftBlocker(agent: Agent): string | undefined {
  if (!agent.cmd?.trim()) return 'Choose an agent'
  if (agent.machine ? !agent.cwd?.trim() : !agent.cwd?.startsWith('/')) return 'Choose a folder'
  if (agent.guiDraft?.sandbox && (agent.cwd === '/' || agent.cwd === '~')) return 'Sandboxed threads need a specific folder'
}
