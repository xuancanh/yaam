// Progressive windowing helpers for long mobile lists (messages, flows, diffs,
// and source files) so mobile Safari mounts tens of DOM nodes instead of thousands.
import { useState } from 'react'

/** Window size that snaps back to `initial` when `resetKey` changes, in the
 *  same render (an effect would first paint the old, expanded window). */
function useLimit(resetKey: string, initial: number) {
  const [win, setWin] = useState({ key: resetKey, limit: initial })
  const limit = win.key === resetKey ? win.limit : initial
  return [limit, (next: number) => setWin({ key: resetKey, limit: next })] as const
}

/** Render the last `initial` items of a tail-anchored list (chat, flow) and
 *  expand upward on demand so long histories stay fast on mobile. */
export function useTailWindow<T>(items: readonly T[], resetKey: string, initial = 50, step = 50) {
  const [limit, setLimit] = useLimit(resetKey, initial)
  const hidden = Math.max(0, items.length - limit)
  return {
    slice: hidden > 0 ? items.slice(hidden) : items,
    hidden,
    showMore: () => setLimit(limit + step),
  }
}

/** Render the first `initial` items of a top-anchored list (files, diffs) and
 *  expand downward on demand. */
export function useHeadWindow<T>(items: readonly T[], resetKey: string, initial = 250, step = 250) {
  const [limit, setLimit] = useLimit(resetKey, initial)
  const remaining = Math.max(0, items.length - limit)
  return {
    slice: remaining > 0 ? items.slice(0, limit) : items,
    remaining,
    showMore: () => setLimit(limit + step),
    showAll: () => setLimit(items.length),
  }
}
