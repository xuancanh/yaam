// Subagents as the thread's children: each child session (Claude, OpenCode)
// or child thread (Codex) keeps its own small feed, built from the same
// session updates as the thread itself. Runtime only, and bounded.
import type { AcpItem, GuiChild } from '../../core/types'

export const MAX_CHILDREN = 64
const ENDED = new Set(['idle', 'completed', 'failed', 'interrupted', 'shutdown', 'cancelled', 'errored', 'notFound'])
export const childRunning = (c: GuiChild) => !ENDED.has(c.status)

const str = (v: unknown): string => typeof v === 'string' ? v : ''
const record = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const clip = (text: string, max: number) => text.length <= max ? text : text.slice(0, max) + '…'
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

export interface ChildDeps {
  /** One session update as a feed item (the thread's own mapping). */
  item: (update: Record<string, unknown>, key: string) => AcpItem | undefined
  /** Add an item to a feed the way the thread's feed takes it. */
  append: (feed: AcpItem[], item: AcpItem, replace: boolean, replaceOutput: boolean) => AcpItem[]
  key: string
  now?: number
}

/** The children after one `child_session` update. Every field but the id is a patch. */
export function applyChildSession(children: Record<string, GuiChild> | undefined, update: Record<string, unknown>, deps: ChildDeps): Record<string, GuiChild> | undefined {
  const id = clip(str(update.childId), 512)
  if (!id) return children
  const now = deps.now ?? Date.now()
  const all = { ...children }
  const old = all[id]
  if (!old && Object.keys(all).length >= MAX_CHILDREN) {
    // make room by forgetting the oldest finished child; a full list of running ones keeps them
    const gone = Object.values(all).filter(c => !childRunning(c)).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))[0]
    if (!gone) return children
    delete all[gone.id]
  }
  const source = (['acp', 'codex', 'opencode'] as const).find(s => s === update.source) ?? old?.source ?? 'acp'
  let child: GuiChild = old ?? { id, name: 'Subagent', status: 'running', source, startedAt: now, feed: [] }
  const status = clip(str(update.status), 40)
  child = {
    ...child,
    ...('parentId' in update && { parentId: str(update.parentId) && update.parentId !== id ? clip(str(update.parentId), 512) : undefined }),
    ...(str(update.name) && { name: clip(str(update.name), 200) }),
    ...(str(update.role) && { role: clip(str(update.role), 80) }),
    ...(str(update.description) && { description: clip(str(update.description), 500) }),
    ...(str(update.model) && { model: clip(str(update.model), 120) }),
    ...(typeof update.canStop === 'boolean' && { canStop: update.canStop }),
    ...(str(update.prompt) && { prompt: clip(str(update.prompt), 8000) }),
    ...(str(update.report) && { report: clip(str(update.report), 16000) }),
  }
  if (status && status !== child.status) {
    const ended = ENDED.has(status)
    child = { ...child, status, endedAt: ended ? (child.endedAt ?? now) : undefined, ...(!ended && ENDED.has(child.status) && { startedAt: now }) }
  }
  const inner = record(update.update)
  if (str(inner.sessionUpdate)) child = applyInner(child, inner, deps)
  all[id] = child
  return all
}

function applyInner(child: GuiChild, update: Record<string, unknown>, deps: ChildDeps): GuiChild {
  switch (update.sessionUpdate) {
    case 'usage_update':
      return { ...child, usage: { ...child.usage, ...(num(update.used) != null && { used: num(update.used) }), ...(num(update.total) != null && { total: num(update.total) }), ...(num(update.size) != null && { size: num(update.size) }) } }
    case 'config_option_update': {
      const model = (Array.isArray(update.configOptions) ? update.configOptions : []).map(record).find(o => o.category === 'model' || (o.configId ?? o.id) === 'model')
      const value = str(model?.currentValue)
      if (!value) return child
      const named = (Array.isArray(model?.options) ? model.options : []).map(record).find(o => o.value === value)
      return { ...child, model: clip(str(named?.name) || value, 120) }
    }
    case 'status_update': case 'state_update': case 'cursor_update': case 'available_commands_update': case 'session_info_update':
      return child
    case 'user_message_chunk': case 'user_message': {
      const blocks = Array.isArray(update.content) ? update.content : [update.content]
      const text = blocks.map(b => str(record(b).text)).join('')
      if (!text) return child
      const last = child.feed.at(-1)
      if (last?.kind === 'user' && update.sessionUpdate === 'user_message_chunk' && last.id.startsWith('child-user')) {
        return { ...child, feed: [...child.feed.slice(0, -1), { ...last, text: clip(last.text + text, 32_768) }] }
      }
      return { ...child, feed: deps.append(child.feed, { id: 'child-user' + deps.key, kind: 'user', text: clip(text, 32_768), at: deps.now ?? Date.now() }, false, false) }
    }
  }
  const item = deps.item(update, deps.key)
  if (!item) return child
  const replace = update.sessionUpdate === 'agent_message' || update.sessionUpdate === 'agent_thought'
  return { ...child, feed: deps.append(child.feed, item, replace, Array.isArray(update.content)) }
}

/** What a child is doing now: its running step, else its newest thought heading. */
export function childStep(child: GuiChild): string | undefined {
  if (!childRunning(child)) return undefined
  for (let i = child.feed.length - 1; i >= 0; i--) {
    const it = child.feed[i]
    if (it.kind === 'tool' && it.status !== 'completed' && it.status !== 'failed') return it.text
    if (it.kind === 'thought' && it.title) return it.title
    if (it.kind === 'tool') return it.text
  }
}

/** Children in display order: running first, then newest; each followed by its own children. */
export function childTree(children: Record<string, GuiChild> | undefined): { child: GuiChild; depth: number }[] {
  const all = Object.values(children ?? {})
  const ids = new Set(all.map(c => c.id))
  const order = (list: GuiChild[]) => list.slice().sort((a, b) => Number(childRunning(b)) - Number(childRunning(a)) || b.startedAt - a.startedAt)
  const out: { child: GuiChild; depth: number }[] = []
  const seen = new Set<string>()
  const walk = (parent: string | undefined, depth: number) => {
    for (const c of order(all.filter(c => (c.parentId && ids.has(c.parentId) ? c.parentId : undefined) === parent))) {
      if (seen.has(c.id) || depth > 8) continue
      seen.add(c.id)
      out.push({ child: c, depth })
      walk(c.id, depth + 1)
    }
  }
  walk(undefined, 0)
  return out
}

/** Tokens a child used, as best the agent said. */
export const childTokens = (c: GuiChild) => c.usage?.total ?? c.usage?.used
