// Progressive windowing helpers for long mobile lists (messages, flows, diffs,
// and source files) so mobile Safari mounts tens of DOM nodes instead of thousands.
import { useEffect, useState } from 'react'

/** Render the last `initial` items of a tail-anchored list (chat, flow) and
 *  expand upward on demand so long histories stay fast on mobile. */
export function useTailWindow<T>(items: readonly T[], resetKey: string, initial = 50, step = 50) {
  const [limit, setLimit] = useState(initial)
  useEffect(() => { setLimit(initial) }, [resetKey, initial])
  const hidden = Math.max(0, items.length - limit)
  const slice = hidden > 0 ? items.slice(hidden) : items
  return {
    slice,
    hidden,
    showMore: () => setLimit(n => n + step),
  }
}

/** Render the first `initial` items of a top-anchored list (files, diffs) and
 *  expand downward on demand. */
export function useHeadWindow<T>(items: readonly T[], resetKey: string, initial = 250, step = 250) {
  const [limit, setLimit] = useState(initial)
  useEffect(() => { setLimit(initial) }, [resetKey, initial])
  const remaining = Math.max(0, items.length - limit)
  const slice = remaining > 0 ? items.slice(0, limit) : items
  return {
    slice,
    remaining,
    showMore: () => setLimit(n => n + step),
    showAll: () => setLimit(items.length),
  }
}
