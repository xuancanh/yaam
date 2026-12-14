// Full history for GUI threads. State keeps each thread's newest items (the
// live window, rewritten on every streamed token); items that fall off its
// front are appended to the thread's history file and paged back in when you
// scroll up. Writes per thread run in order on one chain.
import type { AcpItem, AppState } from '../../core/types'
import { durableFeedItem } from '../../core/session-record'
import { threadHistoryAppend, threadHistoryClear, threadHistoryPrune, threadHistoryRead, threadHistorySearch, type HistoryFound } from '../../infrastructure/native/thread-history'

export interface ThreadHistoryPort {
  append: (id: string, items: string[]) => Promise<void>
  clear: (id: string) => Promise<void>
  prune: (keep: string[]) => Promise<number>
  read: typeof threadHistoryRead
}

const nativePort: ThreadHistoryPort = { append: threadHistoryAppend, clear: threadHistoryClear, prune: threadHistoryPrune, read: threadHistoryRead }

const chains = new Map<string, Promise<void>>()
function enqueue(id: string, job: () => Promise<unknown>): Promise<void> {
  const next = (chains.get(id) ?? Promise.resolve()).then(job).then(() => {}, e => console.warn('[yaam] thread history:', e))
  chains.set(id, next)
  return next
}

/** Items that left the window's front between two snapshots of a feed. */
export function droppedFront(prev: readonly AcpItem[], next: readonly AcpItem[]): AcpItem[] {
  if (!prev.length || !next.length || prev[0].id === next[0].id) return []
  const at = prev.findIndex(i => i.id === next[0].id)
  // Not found: the feed was replaced, not trimmed.
  return at > 0 ? prev.slice(0, at) : []
}

/** Forget a thread's history: it now shows a different conversation. */
export function clearThreadHistory(id: string, port: ThreadHistoryPort = nativePort): Promise<void> {
  return enqueue(id, () => port.clear(id))
}

/** Archive what falls off GUI feeds. Main window only: it is the one writer. */
export function createThreadHistory({ get, subscribe, port = nativePort }: {
  get: () => AppState
  subscribe: (fn: (s: AppState) => void) => () => void
  port?: ThreadHistoryPort
}) {
  const seen = new Map<string, readonly AcpItem[]>()
  let agents: AppState['agents'] | undefined
  let pruned = false
  let off: (() => void) | undefined
  const observe = (s: AppState) => {
    if (s.agents !== agents) {
      agents = s.agents
      for (const id of seen.keys()) if (!s.agents.some(a => a.id === id)) seen.delete(id)
    }
    for (const a of s.agents) {
      if (!a.acp) continue
      const feed = a.acpFeed ?? []
      const prev = seen.get(a.id)
      if (prev === feed) continue
      seen.set(a.id, feed)
      // First sighting (boot, hydration) has nothing to compare against.
      if (!prev) continue
      const items = droppedFront(prev, feed).flatMap(i => {
        const kept = durableFeedItem(i)
        return kept ? [JSON.stringify(kept)] : []
      })
      if (items.length) void enqueue(a.id, () => port.append(a.id, items))
    }
    if (!pruned && s.bootStatus === 'ready') {
      pruned = true
      const keep = [...s.agents, ...(s.archivedWorkspaces ?? []).flatMap(w => w.agents ?? [])].map(a => a.id)
      void port.prune(keep).catch(() => {})
    }
  }
  return {
    start() {
      if (off) return
      observe(get())
      off = subscribe(observe)
    },
    dispose() { off?.(); off = undefined },
  }
}

/** One page of a thread's older items, oldest first. `start` reads the page above. */
export async function readThreadHistory(id: string, before: number | undefined, limit = 120, port: ThreadHistoryPort = nativePort): Promise<{ items: AcpItem[]; start: number }> {
  await chains.get(id) // include what is still being written
  const page = await port.read(id, before, limit)
  const items: AcpItem[] = []
  for (const line of page.items) {
    try {
      const item = JSON.parse(line) as AcpItem
      if (item && typeof item.id === 'string' && typeof item.kind === 'string' && typeof item.text === 'string') items.push(item)
    } catch { /* a torn line from a crash mid-write */ }
  }
  return { items, start: page.start }
}

/** Search the text of a thread's history before byte `before` (all of it when omitted). */
export async function searchThreadHistory(id: string, query: string, before?: number): Promise<HistoryFound> {
  await chains.get(id)
  return threadHistorySearch(id, query, before)
}
