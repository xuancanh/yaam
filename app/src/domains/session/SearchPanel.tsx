// Search in files: every line under the session's folder that matches a
// literal or a regex, grouped by file. A match opens in the Files panel at its
// line. Runs on the session's own machine (native walk locally, grep over SSH).
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Agent } from '../../core/types'
import type { SearchOptions, SearchResult } from '../../core/native'
import { FileIcon } from '../../components/FileIcon'
import { Icon } from '../../components/ui'
import { sessionFs } from './remote-native'
import { requestOpenFile } from './open-file-bus'

interface SearchState {
  query: string
  opts: Required<Pick<SearchOptions, 'regex' | 'caseSensitive' | 'wholeWord'>>
  result?: SearchResult
  error?: string
  /** files the user folded */
  folded: string[]
}

// the last search per session, so the panel comes back as it was left
const memory = new Map<string, SearchState>()
const BLANK: SearchState = { query: '', opts: { regex: false, caseSensitive: false, wholeWord: false }, folded: [] }
const DEBOUNCE_MS = 300
const MIN_CHARS = 2

const join = (dir: string, rel: string) => (dir ? dir.replace(/\/+$/, '') + '/' : '') + rel

/** The match inside a line, found the way the search found it. */
function highlight(text: string, query: string, opts: SearchState['opts'], col: number): [string, string, string] {
  try {
    const src = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(opts.wholeWord ? `\\b(?:${src})\\b` : src, opts.caseSensitive ? 'g' : 'gi')
    // the column the backend reported is authoritative; take the match at it,
    // else the first one in the (possibly clipped) line
    let hit: RegExpExecArray | null = null
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!hit) hit = m
      if (m.index === col - 1) { hit = m; break }
      if (!m[0]) re.lastIndex++
    }
    if (hit && hit[0]) return [text.slice(0, hit.index), hit[0], text.slice(hit.index + hit[0].length)]
  } catch { /* an invalid pattern never reaches results */ }
  return [text, '', '']
}

export function SearchPanel({ agent }: { agent: Agent }) {
  const cwd = agent.cwd ?? ''
  // scoped to the session folder like Files: the search never walks out of it
  const fs = useMemo(() => sessionFs(agent.machine, agent.id, cwd || undefined), [agent.machine, agent.id, cwd])
  const [st, setSt] = useState<SearchState>(() => memory.get(agent.id) ?? BLANK)
  const [busy, setBusy] = useState(false)
  const [cursor, setCursor] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const seq = useRef(0)
  const update = (patch: Partial<SearchState>) => setSt(cur => {
    const next = { ...cur, ...patch }
    memory.set(agent.id, next)
    return next
  })

  // the query and options the shown results belong to
  const ran = useRef(st.result ? JSON.stringify([st.query, st.opts]) : '')
  const run = (query: string, opts: SearchState['opts']) => {
    const id = ++seq.current
    ran.current = JSON.stringify([query, opts])
    if (query.length < MIN_CHARS || !cwd || !fs.searchText) {
      setBusy(false)
      update({ result: undefined, error: !fs.searchText && query ? 'Search is not available for this session.' : undefined })
      return
    }
    setBusy(true)
    fs.searchText(cwd, query, opts)
      .then(result => { if (id === seq.current) { update({ result, error: undefined }); setCursor(0) } })
      .catch(e => { if (id === seq.current) update({ result: undefined, error: e instanceof Error ? e.message : String(e) }) })
      .finally(() => { if (id === seq.current) setBusy(false) })
  }
  // typing searches after a pause; options apply at once
  const timer = useRef<number | undefined>(undefined)
  const schedule = (query: string, opts: SearchState['opts'], now = false) => {
    window.clearTimeout(timer.current)
    if (now) run(query, opts)
    else timer.current = window.setTimeout(() => run(query, opts), DEBOUNCE_MS)
  }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => { input.current?.focus(); input.current?.select() }, [])

  const groups = useMemo(() => {
    const out: { path: string; matches: SearchResult['matches'] }[] = []
    const at = new Map<string, number>()
    for (const m of st.result?.matches ?? []) {
      let i = at.get(m.path)
      if (i == null) { i = out.length; at.set(m.path, i); out.push({ path: m.path, matches: [] }) }
      out[i].matches.push(m)
    }
    return out
  }, [st.result])
  // matches in display order, skipping folded files (keyboard navigation)
  const visible = useMemo(() => groups.flatMap(g => st.folded.includes(g.path) ? [] : g.matches), [groups, st.folded])
  const order = useMemo(() => new Map(visible.map((m, i) => [m, i])), [visible])
  const open = (m: SearchResult['matches'][number]) => requestOpenFile(agent.id, join(cwd, m.path), m.line)

  useEffect(() => {
    list.current?.querySelector('[data-cursor="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [cursor])

  const toggle = (key: keyof SearchState['opts']) => {
    const opts = { ...st.opts, [key]: !st.opts[key] }
    update({ opts })
    schedule(st.query, opts, true)
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!visible.length) return
      e.preventDefault()
      setCursor(c => Math.max(0, Math.min(visible.length - 1, c + (e.key === 'ArrowDown' ? 1 : -1))))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const m = visible[cursor]
      // Enter in the box runs a pending search first; once results show, it opens the selected one
      const stale = ran.current !== JSON.stringify([st.query, st.opts])
      if (e.target === input.current && (busy || !st.result || stale)) schedule(st.query, st.opts, true)
      else if (m) open(m)
      else schedule(st.query, st.opts, true)
    }
  }

  const total = st.result?.matches.length ?? 0
  const status = st.error
    ? null
    : busy ? 'Searching…'
    : st.result ? (total ? `${total} result${total === 1 ? '' : 's'} in ${groups.length} file${groups.length === 1 ? '' : 's'}${st.result.truncated ? ` · showing the first ${total}` : ''}` : 'No results')
    : null

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--panel)' }} onKeyDown={onKey}>
      <div style={{ padding: '8px 10px 6px', borderBottom: '1px solid var(--line)', display: 'grid', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'var(--bg2)', border: '1px solid var(--line2)', borderRadius: 7, padding: '0 4px 0 8px' }}>
          <Icon paths={['M11 4a7 7 0 100 14 7 7 0 000-14z', 'M20 20l-4-4']} size={12} stroke={1.8} />
          <input
            ref={input}
            aria-label="Search in files"
            placeholder="Search in files"
            spellCheck={false}
            value={st.query}
            onChange={e => { update({ query: e.target.value }); schedule(e.target.value, st.opts) }}
            style={{ flex: 1, minWidth: 0, background: 'transparent', border: 'none', outline: 'none', color: 'var(--text)', fontSize: 12, padding: '5px 2px' }}
          />
          {([['caseSensitive', 'Aa', 'Match case'], ['wholeWord', 'ab', 'Match whole word'], ['regex', '.*', 'Use regular expression']] as const).map(([key, glyph, label]) => (
            <button key={key} className="mono" title={label} aria-label={label} aria-pressed={st.opts[key]} onClick={() => toggle(key)}
              style={{
                width: 22, height: 20, borderRadius: 5, fontSize: 10.5, cursor: 'pointer', padding: 0, flexShrink: 0,
                border: `1px solid ${st.opts[key] ? 'var(--accent)' : 'transparent'}`,
                background: st.opts[key] ? 'var(--accent-soft)' : 'transparent', color: st.opts[key] ? 'var(--accent)' : 'var(--dim)',
                textDecoration: key === 'wholeWord' ? 'underline' : undefined,
              }}>{glyph}</button>
          ))}
        </div>
        {(status || st.error) && (
          <div className="mono" role="status" style={{ fontSize: 10.5, color: st.error ? 'var(--red-soft)' : 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={st.error}>
            {st.error ?? status}
          </div>
        )}
      </div>
      <div ref={list} role="tree" aria-label="Search results" className="selectable" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 0 10px' }}>
        {!st.result && !st.error && !busy && (
          <div style={{ padding: '22px 16px', textAlign: 'center', color: 'var(--dim)', fontSize: 12, lineHeight: 1.55 }}>
            Search every file in {cwd ? <span className="mono" style={{ color: 'var(--mut)' }}>{cwd.split('/').filter(Boolean).pop()}</span> : 'the session folder'}.
            <br />Dependencies, build output and binaries are skipped. ↑ ↓ to move, Enter to open.
          </div>
        )}
        {groups.map(g => {
          const folded = st.folded.includes(g.path)
          const name = g.path.split('/').pop() ?? g.path
          const dir = g.path.slice(0, g.path.length - name.length).replace(/\/$/, '')
          return (
            <div key={g.path} role="treeitem" aria-expanded={!folded} aria-label={g.path}>
              <button
                onClick={() => update({ folded: folded ? st.folded.filter(p => p !== g.path) : [...st.folded, g.path] })}
                title={g.path}
                style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '3px 10px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text2)', fontSize: 12, textAlign: 'left', minWidth: 0 }}
              >
                <span className="tree-chevron" data-open={!folded || undefined} style={{ width: 10, display: 'inline-flex', flexShrink: 0, color: 'var(--dim)', transform: folded ? undefined : 'rotate(90deg)', transition: 'transform .12s' }}>
                  <Icon paths={['M9 6l6 6-6 6']} size={10} stroke={2} />
                </span>
                <FileIcon name={name} path={join(cwd, g.path)} isDir={false} size={14} system={false} />
                <span style={{ flexShrink: 0 }}>{name}</span>
                {dir && <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dir}</span>}
                {!dir && <span style={{ flex: 1 }} />}
                <span className="mono" style={{ fontSize: 10, color: 'var(--dim)', background: 'var(--bg3)', borderRadius: 8, padding: '0 6px', flexShrink: 0 }}>{g.matches.length}</span>
              </button>
              {!folded && g.matches.map(m => {
                const i = order.get(m) ?? -1
                const [pre, hit, post] = highlight(m.text, st.query, st.opts, m.col)
                const on = i === cursor
                return (
                  <button
                    key={`${m.line}:${m.col}`}
                    data-cursor={on}
                    data-search-match={`${m.path}:${m.line}`}
                    onClick={() => { setCursor(i); open(m) }}
                    title={`${m.path}:${m.line}`}
                    style={{
                      display: 'flex', gap: 8, width: '100%', padding: '2px 10px 2px 38px', border: 'none', cursor: 'pointer', textAlign: 'left',
                      background: on ? 'var(--bg3)' : 'none', color: 'var(--text2)', fontSize: 11.5, minWidth: 0,
                    }}
                  >
                    <span className="mono" style={{ width: 30, flexShrink: 0, textAlign: 'right', color: 'var(--faint)', fontSize: 10.5, paddingTop: 1 }}>{m.line}</span>
                    <span className="mono" style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {pre.trimStart()}
                      {hit && <mark style={{ background: 'var(--accent-soft)', color: 'var(--text)', borderRadius: 3, padding: '0 1px' }}>{hit}</mark>}
                      {post}
                    </span>
                  </button>
                )
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
}
