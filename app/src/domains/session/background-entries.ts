import type { AcpItem, Agent, GuiTask } from '../../core/types'

const DONE = /^(completed|done|failed|killed|stopped|cancelled|canceled|error|shutdown|closed)$/i
export const running = (state?: string) => !DONE.test(state ?? '')
export interface Entry { id: string; title: string; kind: string; detail?: string; live: boolean; task?: GuiTask }

/** Everything working beside the conversation: subagents, background shells
 * and monitors, and commands still running after the turn. */
export function backgroundEntries(agent: Agent): Entry[] {
  const feed = agent.acpFeed ?? []
  const out: Entry[] = []
  const calls = new Set(feed.filter(i => i.parent).map(i => i.parent))
  // Claude subagents: a task call with nested calls.
  for (const item of feed) if (item.kind === 'tool' && item.callId && calls.has(item.callId) && running(item.status)) {
    const step = feed.findLast((i: AcpItem) => i.parent === item.callId)
    out.push({ id: item.id, title: item.text || 'Subagent', kind: 'subagent', detail: step?.text, live: true })
  }
  // Codex subagents.
  for (const item of feed) if (item.kind === 'tool' && item.children?.length && running(item.status)) {
    for (const c of item.children) if (running(c.status)) out.push({ id: item.id + c.id, title: c.name || 'Subagent', kind: 'subagent', detail: c.status, live: true })
  }
  // Background shells, monitors and tasks the agent reported.
  for (const task of [...(agent.acpLive?.tasks ?? [])].reverse()) {
    out.push({ id: task.id, title: task.description || task.name, kind: task.type || 'task', detail: task.lastTool ?? task.summary ?? task.state, live: running(task.state), task })
  }
  // Commands still running once the turn is over (dev servers, watchers).
  if (!agent.acpLive?.busy) for (const item of feed) if (item.kind === 'tool' && item.tool === 'execute' && item.status === 'in_progress' && !item.parent) {
    out.push({ id: item.id, title: item.text, kind: 'command', detail: item.detail?.split('\n').filter(Boolean).at(-1), live: true })
  }
  return out.sort((a, b) => Number(b.live) - Number(a.live)).slice(0, 12)
}
