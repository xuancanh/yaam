// Full GUI thread history on disk (sessions/<id>.history.jsonl). The live
// thread keeps its newest items in state; older ones are appended here and
// paged back in on scroll. The browser build keeps nothing.
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './base'

export interface HistoryPage { items: string[]; start: number }

export function threadHistoryAppend(id: string, items: string[]): Promise<void> {
  return isTauri && items.length ? invoke('thread_history_append', { id, items }) : Promise.resolve()
}

/** Up to `limit` items before byte `before` (the end when omitted), oldest first. */
export function threadHistoryRead(id: string, before: number | undefined, limit: number): Promise<HistoryPage> {
  return isTauri ? invoke('thread_history_read', { id, before, limit }) : Promise.resolve({ items: [], start: 0 })
}

export function threadHistoryClear(id: string): Promise<void> {
  return isTauri ? invoke('thread_history_clear', { id }) : Promise.resolve()
}

/** Remove the history of sessions that no longer exist. */
export function threadHistoryPrune(keep: string[]): Promise<number> {
  return isTauri ? invoke('thread_history_prune', { keep }) : Promise.resolve(0)
}

export interface HistoryFound { matches: number; newest: number | null }

/** Count matches in item text before byte `before`; `newest` is the offset of the newest one. */
export function threadHistorySearch(id: string, query: string, before?: number): Promise<HistoryFound> {
  return isTauri ? invoke('thread_history_search', { id, query, before }) : Promise.resolve({ matches: 0, newest: null })
}
