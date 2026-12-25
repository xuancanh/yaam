// Which subagent's conversation a thread shows over its own. A small store
// outside the app state, so the rail, the background card, the step cards
// and the pane can open it without passing callbacks around.
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { AcpItem, Agent, GuiChild } from '../../core/types'
import { childRunning } from './child-sessions'
import { flowFor } from './session-flow'

const open = new Map<string, string>()
const listeners = new Set<() => void>()
const emit = () => { for (const fn of listeners) fn() }

export function openChildView(agentId: string, childId: string) { open.set(agentId, childId); emit() }
export function closeChildView(agentId: string) { if (open.delete(agentId)) emit() }
export function useOpenChild(agentId: string): string | undefined {
  return useSyncExternalStore(fn => { listeners.add(fn); return () => { listeners.delete(fn) } }, () => open.get(agentId))
}

const DONE = /^(completed|failed|cancelled|canceled)$/

/** Claude subagents on ACP v1 have no session of their own: their steps ride
 *  in the thread's feed under the task call that launched them. */
export function feedChildren(feed: AcpItem[]): GuiChild[] {
  const nested = new Map<string, AcpItem[]>()
  for (const i of feed) if (i.parent) nested.set(i.parent, [...(nested.get(i.parent) ?? []), i])
  const out: GuiChild[] = []
  for (const item of feed) {
    if (item.kind !== 'tool' || !item.callId || !nested.has(item.callId)) continue
    const steps = nested.get(item.callId)!
    out.push({ id: item.callId, name: item.text || 'Subagent', status: DONE.test(item.status ?? '') ? (item.status === 'failed' ? 'failed' : 'completed') : 'running',
      source: 'acp', startedAt: item.started ?? 0, ...(item.ms != null && item.started != null && { endedAt: item.started + item.ms }), feed: steps,
      ...(item.detail && { report: item.detail }) })
  }
  return out
}

/** Every subagent a thread knows: its child sessions, else the ones its feed nests. */
export function threadChildren(agent: Agent): Record<string, GuiChild> {
  const all: Record<string, GuiChild> = { ...agent.acpLive?.children }
  for (const c of feedChildren(agent.acpFeed ?? [])) if (!all[c.id]) all[c.id] = c
  return all
}

/** Whether a session has subagents worth a panel entry: a thread's children,
 *  or the subagent calls a terminal session's timeline recorded. */
export function hasSubagents(agent: Agent): boolean {
  if (agent.acp) return Object.keys(threadChildren(agent)).length > 0
  return flowFor(agent.id).some(s => s.type === 'tool' && s.kind === 'agent')
}

export const anyRunning = (children: Record<string, GuiChild>) => Object.values(children).some(childRunning)

const elapsedText = (ms: number) => ms < 60_000 ? Math.max(1, Math.round(ms / 1000)) + 's'
  : ms < 3_600_000 ? Math.floor(ms / 60_000) + 'm ' + Math.floor(ms % 60_000 / 1000) + 's'
  : Math.floor(ms / 3_600_000) + 'h ' + Math.floor(ms % 3_600_000 / 60_000) + 'm'

/** How long a subagent has run, ticking while it runs. */
export function useElapsed(child: Pick<GuiChild, 'startedAt' | 'endedAt'> | undefined, running: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [running])
  if (!child?.startedAt || (!running && child.endedAt == null)) return undefined
  return elapsedText(Math.max(0, (child.endedAt ?? now) - child.startedAt))
}
