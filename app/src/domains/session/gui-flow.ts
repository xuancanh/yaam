// The flow timeline for a GUI thread, read from its own history: prompts,
// tool calls by kind (with file paths where the title names one), subagents,
// replies and errors. Terminal sessions build theirs from the agent's
// transcript and hooks.
import type { AcpItem } from '../../core/types'
import type { FlowKind, FlowStep } from './session-flow'

const KIND: Record<string, FlowKind> = { read: 'read', edit: 'edit', delete: 'edit', move: 'edit', execute: 'run', search: 'search', fetch: 'web', think: 'agent' }

function kindOf(item: AcpItem, parents: Set<string>): FlowKind {
  if (item.callId && parents.has(item.callId)) return 'agent'
  if (item.tool && KIND[item.tool]) return KIND[item.tool]
  const t = item.text.toLowerCase()
  if (/^(edit|write|apply|patch|create)/.test(t)) return 'edit'
  if (/^(read|view|open)/.test(t)) return 'read'
  if (/^(search|grep|rg |find|glob)/.test(t)) return 'search'
  if (t.startsWith('mcp') || t.includes('__')) return 'mcp'
  return 'other'
}

/** A path the title names: "Edit src/a.ts", "Read `b.md`". */
function pathOf(text: string): string | undefined {
  const m = /^(?:edit|write|read|view|create|delete)\s+`?([^\s`,]+\.[\w]+)`?/i.exec(text)
  return m?.[1]
}

const oneLine = (s: string, n = 160) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

export function guiFlow(feed: AcpItem[]): FlowStep[] {
  const parents = new Set(feed.map(i => i.parent).filter(Boolean) as string[])
  let at = 0
  const steps: FlowStep[] = []
  for (const item of feed) {
    if (item.at) at = item.at
    if (item.kind === 'user') steps.push({ id: item.id, at, type: 'prompt', label: oneLine(item.text), text: item.text.trim().slice(0, 2000) })
    // a subagent's own words belong to its view, not the thread's timeline
    else if (item.kind === 'assistant' && !item.parent && item.text.trim()) steps.push({ id: item.id, at, type: 'say', label: oneLine(item.text), text: item.text.trim().slice(0, 2000) })
    else if (item.kind === 'error') steps.push({ id: item.id, at, type: 'tool', kind: 'other', tool: 'error', label: oneLine(item.text) || 'Error', status: 'error' })
    else if (item.kind === 'tool') {
      const kind = kindOf(item, parents)
      steps.push({ id: item.id, at, type: 'tool', kind, label: item.text || 'Tool call', callId: item.callId,
        ...(kind === 'read' || kind === 'edit' ? { path: pathOf(item.text) } : {}),
        status: item.status === 'failed' || item.exitCode ? 'error' : item.status === 'completed' ? 'ok' : 'running' })
    } else if (item.kind === 'plan') steps.push({ id: item.id, at, type: 'tool', kind: 'plan', label: 'Plan updated', status: 'ok' })
  }
  return steps
}
