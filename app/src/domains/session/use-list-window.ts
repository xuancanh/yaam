import { useRef } from 'react'
import { defaultRangeExtractor, observeElementRect, useVirtualizer } from '@tanstack/react-virtual'
import type { Range } from '@tanstack/react-virtual'

// Keep inline editors, selections and sticky headers mounted when scrolled
// off screen, without rendering the gap to the current viewport.
export function includeRows(range: Range, ...pinned: number[]) {
  const visible = new Set(defaultRangeExtractor(range))
  for (const i of pinned) {
    if (i >= 0 && i < range.count) visible.add(i)
  }
  return [...visible].sort((a, b) => a - b)
}

/** The tree and change list have fixed rows. Diffs measure wrapped text and
 *  comments. With no layout observer, give an unmeasured pane one screen. */
export function useListWindow(
  count: number,
  estimateSize: (index: number) => number,
  options: {
    rangeExtractor?: (range: Range) => number[]
    getItemKey?: (index: number) => string
    overscan?: number
    anchorTo?: 'start' | 'end'
  } = {},
) {
  const ref = useRef<HTMLDivElement>(null)
  const list = useVirtualizer({
    count, getScrollElement: () => ref.current, estimateSize, overscan: 10, ...options,
    observeElementRect: (instance, notify) =>
      observeElementRect(instance, rect => notify(!rect.height && typeof ResizeObserver === 'undefined'
        ? { ...rect, height: 600 } : rect)),
  })
  return { ref, list, items: list.getVirtualItems() }
}
