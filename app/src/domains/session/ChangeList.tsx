import { memo, useLayoutEffect, useMemo, useState } from 'react'
import { Icon, IC } from '../../components/ui'
import { buildTree } from './git-tree'
import type { FileRow, TreeRow } from './git-tree'
import { useListWindow } from './use-list-window'

const STATUS_COLORS: Record<string, string> = {
  A: 'var(--green)', '?': 'var(--green)', M: 'var(--amber)', R: 'var(--amber)', D: 'var(--red-soft)', U: 'var(--red-soft)',
}

type Header = { key: string; staged: boolean; files: FileRow[] }
const HEIGHT = 24

/** Staged and working copies share a scroll area, but have independent
 *  selection, collapsed directories and bulk actions. */
export const ChangeList = memo(function ChangeList({ staged, changes, selected, busy, onSelect, onToggle, onBulk }: {
  staged: FileRow[]
  changes: FileRow[]
  selected?: FileRow
  busy: boolean
  onSelect: (file: FileRow) => void
  onToggle: (file: FileRow) => void
  onBulk: (files: FileRow[], op: 'stage' | 'unstage') => void
}) {
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState(() => new Set<string>())
  const query = filter.trim().toLowerCase()
  const rows = useMemo(() => {
    const out: (Header | TreeRow)[] = []
    for (const group of [staged, changes]) {
      const files = query ? group.filter(f => f.path.toLowerCase().includes(query)) : group
      const key = group === staged ? 'STAGED' : 'CHANGES'
      out.push({ key, staged: group === staged, files })
      if (files.length) {
        for (const row of buildTree(files, query ? undefined : collapsed)) out.push(row)
      } else if (!query) {
        out.push({ key: key + ':empty', label: 'Nothing here', depth: 0, isDir: false })
      }
    }
    return out
  }, [staged, changes, collapsed, query])

  const { ref, list, items } = useListWindow(rows.length, () => HEIGHT)
  useLayoutEffect(() => { if (ref.current) ref.current.scrollTop = 0 }, [ref, query])
  const selectedIndex = useMemo(() => selected ? rows.findIndex(r => 'file' in r && r.file === selected) : -1, [selected, rows])
  useLayoutEffect(() => {
    if (selectedIndex >= 0 && !query && ref.current?.clientHeight) list.scrollToIndex(selectedIndex)
  }, [selectedIndex, list, query, ref])

  const move = (i: number, step: 1 | -1) => {
    while (rows[i]) {
      const row = rows[i]
      if ('file' in row && row.file) {
        list.scrollToIndex(i)
        onSelect(row.file)
        break
      }
      i += step
    }
  }
  const toggleDirectory = (key: string) => setCollapsed(prev => {
    const next = new Set(prev)
    if (!next.delete(key)) next.add(key)
    return next
  })

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      onKeyDown={e => {
        if (e.metaKey || e.ctrlKey || e.altKey) return
        if (e.key === 'ArrowDown') move(selectedIndex + 1, 1)
        else if (e.key === 'ArrowUp') move(selectedIndex < 0 ? rows.length - 1 : selectedIndex - 1, -1)
        else if (e.key === 'Enter' && e.target === ref.current) move(Math.max(selectedIndex, 0), 1)
        else return
        // A moving selection should not leave Enter targeting a previous
        // row's stage/unstage button once it has scrolled out of view.
        if (!(e.target instanceof HTMLInputElement)) ref.current?.focus({ preventScroll: true })
        e.preventDefault()
        e.stopPropagation()
      }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '0 9px', height: 32, flexShrink: 0, color: 'var(--dim)', borderBottom: '1px solid var(--line)' }}>
        <Icon paths={['M11 4a7 7 0 100 14 7 7 0 000-14z', 'M21 21l-4.8-4.8']} size={12} stroke={1.8} />
        <input aria-label="Filter changed files" placeholder="Filter changed files…" spellCheck={false} value={filter}
          onChange={e => setFilter(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') { setFilter(''); e.stopPropagation() }
            if (e.key === 'Enter') { e.preventDefault(); move(Math.max(selectedIndex, 0), 1) }
          }}
          style={{ flex: 1, minWidth: 0, height: 26, fontSize: 12, outlineOffset: 1, border: 'none', background: 'transparent', color: 'var(--text)' }} />
        {filter && <button className="icon-btn" title="Clear filter" onClick={() => setFilter('')} style={{ width: 18, height: 18 }}>
          <Icon paths={IC.close} size={10} />
        </button>}
      </div>
      <div ref={ref} role="region" aria-label="Changed files" tabIndex={0} style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
        <div style={{ height: list.getTotalSize(), position: 'relative' }}>
          {items.map(({ index, start }) => {
            const row = rows[index]
            const style = { position: 'absolute', top: start, width: '100%', height: HEIGHT, display: 'flex', alignItems: 'center', gap: 6 } as const
            if ('files' in row) {
              const op = row.staged ? 'unstage' : 'stage'
              return (
                <div key={row.key} className="mono" style={{ ...style, padding: '0 10px', fontSize: 10, color: 'var(--dim)', borderTop: row.staged ? undefined : '1px solid var(--line-soft)' }}>
                  <span style={{ fontWeight: 700, letterSpacing: 0.6 }}>{row.key}</span>
                  {row.files.length}
                  {row.files.length > 0 &&
                    <button className="mono" disabled={busy} onClick={() => onBulk(row.files, op)}
                      title={`${row.staged ? 'Unstage' : 'Stage'} ${row.files.length} ${query ? 'matching ' : ''}files`}
                      style={{ marginLeft: 'auto', border: 0, background: 'none', fontSize: 10, fontWeight: 600, color: 'var(--accent)', padding: 0 }}>
                      {op} {query ? 'shown' : 'all'}
                    </button>}
                </div>
              )
            }
            const paddingLeft = 9 + row.depth * 12
            const file = row.file
            if (row.isDir) {
              const open = !!query || !collapsed.has(row.key)
              return <button className="mono palette-item change-directory" key={row.key} aria-expanded={open} disabled={!!query}
                onClick={() => toggleDirectory(row.key)}
                style={{ ...style, paddingLeft, fontSize: 11, color: 'var(--mut)', border: 0 }}>
                <span aria-hidden>{open ? '▾' : '▸'}</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.label}/</span>
              </button>
            }
            if (!file) return <div key={row.key} style={{ ...style, paddingLeft, color: 'var(--dim)', fontSize: 11 }}>{row.label}</div>
            const active = file === selected
            const c = file.status[0] || 'M'
            return (
              <div key={row.key} className="palette-item" style={{ ...style, paddingLeft, paddingRight: 6, borderRadius: 5, background: active ? 'var(--accent-soft)' : undefined }}>
                <button className="icon-btn" title={file.staged ? 'Unstage file' : 'Stage file'}
                  aria-label={`${file.staged ? 'Unstage' : 'Stage'} ${file.path}`} disabled={busy}
                  onClick={() => onToggle(file)} style={{ width: 18, height: 18, borderRadius: 4, flexShrink: 0, borderColor: 'var(--line2)' }}>
                  <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>{file.staged ? '−' : '+'}</span>
                </button>
                <button title={file.path} aria-pressed={active} onClick={() => onSelect(file)}
                  style={{ flex: 1, minWidth: 0, height: '100%', padding: 0, display: 'flex', gap: 6, alignItems: 'center', background: 'none', border: 0, color: active ? 'var(--text)' : 'var(--text2)', fontSize: 12.5 }}>
                  <span className="mono" aria-hidden title={file.status} style={{ width: 12, flexShrink: 0, fontSize: 10.5, fontWeight: 700, color: STATUS_COLORS[c] ?? 'var(--mut)' }}>{c}</span>
                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{row.label}</span>
                </button>
              </div>
            )
          })}
        </div>
        {query && rows.length === 2 && <div style={{ padding: '8px 10px', fontSize: 12, color: 'var(--dim)' }}>No matching files</div>}
      </div>
    </div>
  )
})
