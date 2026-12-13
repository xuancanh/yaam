import type { AgentType } from '../../core/types'

// These are local commands, never an implicit install. Keep the ACP transport
// explicit even when its executable is also the interactive CLI.
const presets = [
  ['claude', 'Claude Code', 'claude-agent-acp', '@agentclientprotocol/claude-agent-acp'],
  ['codex', 'Codex via ACP', 'codex-acp', '@agentclientprotocol/codex-acp'],
  ['opencode', 'OpenCode', 'opencode acp'],
  ['gemini', 'Gemini CLI', 'gemini --acp'],
  ['agy', 'Antigravity', 'agy acp'],
  ['kiro', 'Kiro', 'kiro-cli acp'],
  ['omp', 'Oh My Pi', 'omp acp'],
  ['pi', 'Pi', 'pi-acp', 'pi-acp'],
  ['dsh', 'DeepSeek Harness', 'dsh --profile acp'],
] as const

/** The npm package YAAM can install for an adapter executable, if any. */
export function adapterPackage(executable: string): string | undefined {
  const preset = presets.find(p => p[2] === executable)
  return preset?.length === 4 ? preset[3] : undefined
}

export function guiAgents(types: AgentType[]): AgentType[] {
  const configured = types.filter(t => t.enabled && t.acp)
  const agents = presets.map(([base, name, model, pkg]): AgentType => {
    const id = base + '-acp'
    const saved = configured.find(t => t.id === id)
    return saved ? { ...saved, name } : {
      id, name, model, acp: true, enabled: true, tools: 0,
      color: types.find(t => t.id === base)?.color ?? '#7FD1FF',
      desc: pkg ? 'Requires the installed ' + pkg + ' adapter.' : 'Uses the local ' + name + ' installation.',
    }
  })
  const codex: AgentType = {
    id: 'codex-app-server', name: 'Codex', model: 'codex app-server', acp: true, enabled: true, tools: 0,
    color: types.find(t => t.id === 'codex')?.color ?? '#7FD1FF',
    desc: 'Uses the installed Codex CLI with workspace writes and on-request approvals.',
  }
  return [codex, ...agents, ...configured.filter(t => !agents.some(a => a.id === t.id)), {
    id: 'custom-acp', name: 'Custom ACP', model: '', acp: true, enabled: true, tools: 0,
    color: 'var(--mut)', desc: 'Enter a trusted ACP command that communicates over stdio.',
  }]
}
