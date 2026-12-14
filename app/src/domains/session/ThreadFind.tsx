import { useEffect, useRef, useState, type RefObject } from 'react'
import { Icon } from '../../components/ui'

// CSS Custom Highlight API: paints matches without touching the transcript DOM.
type HighlightApi = { highlights: Map<string, unknown> }
const api = () => (typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS as unknown as HighlightApi : undefined)
const Highlight = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight

/** Every case-insensitive match of `query` in the text under `root`. */
export function findRanges(root: HTMLElement, query: string): Range[] {
  const needle = query.toLowerCase()
  if (!needle) return []
  const out: Range[] = []
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walk.nextNode(); node && out.length < 1000; node = walk.nextNode()) {
    const text = node.textContent?.toLowerCase() ?? ''
    for (let at = text.indexOf(needle); at >= 0 && out.length < 1000; at = text.indexOf(needle, at + needle.length)) {
      const r = document.createRange()
      r.setStart(node, at)
      r.setEnd(node, at + needle.length)
      out.push(r)
    }
  }
  return out
}

/** ⌘F for a GUI thread: highlight every match, Enter and Shift+Enter step
 * through them, opening any folded block that holds the current one. */
export interface FindEarlier {
  /** Matches in history not loaded yet; `newest` is where the newest one is. */
  search: (query: string) => Promise<{ matches: number; newest: number | null }>
  /** Load history up to `offset` so its matches are in the thread. */
  reveal: (offset: number) => Promise<void>
}

export function ThreadFind({ root, onClose, earlier }: { root: RefObject<HTMLElement | null>; onClose: () => void; earlier?: FindEarlier }) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [count, setCount] = useState(0)
  const [version, setVersion] = useState(0)
  const [hidden, setHidden] = useState<{ query: string; matches: number; newest: number | null }>()
  const [revealing, setRevealing] = useState(false)
  // After loading history, land on the newest of the matches it revealed.
  const landOn = useRef<number | null>(null)
  // The pane rebuilds `earlier` on every render; searches key off its presence.
  const earlierRef = useRef(earlier)
  earlierRef.current = earlier
  const ranges = useRef<Range[]>([])
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { input.current?.focus(); input.current?.select() }, [])
  useEffect(() => () => { api()?.highlights.delete('gui-find'); api()?.highlights.delete('gui-find-current') }, [])
  useEffect(() => {
    const el = root.current
    const before = ranges.current.length
    ranges.current = el ? findRanges(el, query) : []
    setCount(ranges.current.length)
    const revealed = landOn.current != null ? ranges.current.length - before : 0
    landOn.current = null
    setIndex(revealed > 0 ? revealed - 1 : 0)
    const h = api()
    if (h && Highlight) {
      if (ranges.current.length) h.highlights.set('gui-find', new Highlight(...ranges.current))
      else h.highlights.delete('gui-find')
    }
  }, [query, root, version])
  useEffect(() => {
    const source = earlierRef.current
    if (!source || !query) { setHidden(undefined); return }
    let live = true
    const timer = setTimeout(() => {
      void source.search(query).then(r => { if (live) setHidden({ query, ...r }) }, () => {})
    }, 250)
    return () => { live = false; clearTimeout(timer) }
  }, [query, !!earlier, version]) // eslint-disable-line react-hooks/exhaustive-deps
  const reveal = async () => {
    const source = earlierRef.current
    if (!source || hidden?.newest == null || revealing) return
    setRevealing(true)
    try {
      await source.reveal(hidden.newest)
      landOn.current = 1
      setVersion(v => v + 1)
    } finally {
      setRevealing(false)
    }
  }
  const more = hidden && hidden.query === query && hidden.matches > 0 ? hidden.matches : 0
  useEffect(() => {
    const r = ranges.current[index]
    const h = api()
    if (!r) { h?.highlights.delete('gui-find-current'); return }
    // A match inside a folded recap or subagent opens it.
    for (let n: Node | null = r.startContainer; n; n = n.parentNode) if (n instanceof HTMLDetailsElement) n.open = true
    if (h && Highlight) h.highlights.set('gui-find-current', new Highlight(r))
    r.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [index, count])
  const step = (d: number) => { if (count) setIndex(i => (i + d + count) % count) }
  return <div role="search" style={{ position: 'absolute', top: 8, right: 16, zIndex: 5, display: 'flex', alignItems: 'center', gap: 4,
    background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 9, padding: '4px 6px', boxShadow: 'var(--shadow-float)' }}>
    <input ref={input} aria-label="Find in thread" placeholder="Find in thread" value={query} spellCheck={false}
      onChange={e => setQuery(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
      }}
      style={{ width: 200, fontSize: 12.5, padding: '4px 6px', background: 'transparent', border: 'none', outline: 'none', color: 'var(--text)' }} />
    <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', minWidth: 46, textAlign: 'right' }}>{query ? (count ? `${index + 1}/${count}` : '0/0') : ''}</span>
    {more > 0 && <button className="open-btn" onClick={() => void reveal()} disabled={revealing} title="Load earlier messages up to the newest of these matches"
      style={{ fontSize: 11, padding: '2px 8px', borderRadius: 7, whiteSpace: 'nowrap' }}>{revealing ? 'Loading…' : `+${more} earlier`}</button>}
    <button className="icon-btn" aria-label="Previous match" onClick={() => step(-1)} style={{ width: 22, height: 22, borderRadius: 6 }}><Icon size={12} paths={['M18 15l-6-6-6 6']} /></button>
    <button className="icon-btn" aria-label="Next match" onClick={() => step(1)} style={{ width: 22, height: 22, borderRadius: 6 }}><Icon size={12} paths={['M6 9l6 6 6-6']} /></button>
    <button className="icon-btn" aria-label="Close find" onClick={onClose} style={{ width: 22, height: 22, borderRadius: 6 }}><Icon size={11} stroke={2} paths={['M6 6l12 12', 'M18 6L6 18']} /></button>
  </div>
}
