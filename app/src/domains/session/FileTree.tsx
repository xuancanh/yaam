import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createReadQueue } from './read-queue'
import { FileIcon } from '../../components/FileIcon'
import { Icon } from '../../components/ui'
import { buildFileTree, gitColor, sameListing } from './file-tree'
import type { DirectoryListing, GitInfo, TreeCrud, TreeRefresh } from './file-tree'
import type { SessionFs } from './remote-native'
import { includeRows, useListWindow } from './use-list-window'

const ROW_HEIGHT = 24
/** Horizontal step per tree level, and where a level's guide line sits. */
const INDENT = 12
const guideX = (level: number) => 13 + level * INDENT

/** Vertical lines marking each ancestor level, as VS Code draws them. */
function IndentGuides({ depth }: { depth: number }) {
  if (depth < 1) return null
  return <>{Array.from({ length: depth }, (_, level) => (
    <span key={level} aria-hidden className="tree-guide" style={{ left: guideX(level) }} />
  ))}</>
}

const CHEVRON = ['M9 6l6 6-6 6']

/** VSCode-style inline name input at tree-row height: Enter commits, Esc
 *  cancels, blur commits (VSCode behavior — a no-op commit is dropped by the
 *  caller). `selectStem` selects the basename minus its extension (rename). */
function TreeInputRow({ depth, isDir, name, initial, selectStem, onCommit, onCancel }: {
  depth: number
  isDir: boolean
  /** display name for the icon while typing (create rows use the typed value) */
  name: string
  initial: string
  selectStem?: boolean
  onCommit: (value: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const ref = useRef<HTMLInputElement>(null)
  const finished = useRef(false)
  const finish = (cancel = false) => {
    if (finished.current) return
    finished.current = true
    if (cancel) onCancel()
    else onCommit(value)
  }
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    if (selectStem) {
      const dot = initial.lastIndexOf('.')
      el.setSelectionRange(0, dot > 0 ? dot : initial.length)
    } else {
      el.select()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 5, height: '100%', padding: `0 8px 0 ${6 + depth * INDENT}px` }}>
      <span style={{ width: 12, flexShrink: 0 }} />
      <FileIcon name={name} path={name} isDir={isDir} size={14} system={false} />
      <input
        ref={ref}
        aria-label={initial ? `Rename ${initial}` : isDir ? 'New folder name' : 'New file name'}
        value={value}
        spellCheck={false}
        onChange={e => setValue(e.target.value)}
        onBlur={() => finish()}
        onKeyDown={e => {
          e.stopPropagation()
          if (e.key === 'Enter') finish()
          else if (e.key === 'Escape') finish(true)
        }}
        style={{
          flex: 1, minWidth: 0, fontSize: 12, padding: '1px 5px', borderRadius: 4,
          background: 'var(--panel)', border: '1px solid var(--accent)', outline: 'none',
          color: 'var(--text)', fontFamily: 'inherit',
        }}
      />
    </div>
  )
}

/** One scroll surface for the whole explorer. Listings are independent of
 *  which rows happen to be on screen, so scrolling never triggers I/O. */
export function FileTree({ root, expanded, toggleDir, openFile, selected, git, refresh, onAttachFile, onMenu, fs, crud, showHidden, reveal }: {
  root: string
  expanded: Set<string>
  toggleDir: (path: string) => void
  openFile: (path: string) => void
  selected: string | null
  git: GitInfo | null
  refresh: TreeRefresh
  onAttachFile?: (path: string) => void
  onMenu?: (ev: React.MouseEvent, path: string, isDir: boolean) => void
  fs: SessionFs
  crud: TreeCrud
  showHidden: boolean
  reveal: { path: string } | null
}) {
  const [listings, setListings] = useState(() => new Map<string, DirectoryListing>())
  const { rows, dirs, positions, inputIndex } = useMemo(() =>
    buildFileTree(root, listings, expanded, showHidden, crud.editing), [root, listings, expanded, showHidden, crud.editing])

  const request = useMemo(() => createReadQueue<DirectoryListing>(fs.remote ? 2 : 4, async dir => {
    try { return { entries: await fs.listDir(dir) } }
    catch (e) { return { entries: [], error: e instanceof Error ? e.message : String(e) } }
  }, (dir, next) => setListings(prev => sameListing(prev.get(dir), next) ? prev : new Map(prev).set(dir, next))), [fs])
  const lastRefresh = useRef(refresh)
  useEffect(() => () => request(new Set()), [request])
  useEffect(() => {
    request(dirs, lastRefresh.current === refresh ? undefined : refresh.dirs)
    lastRefresh.current = refresh
    // Drop collapsed subtrees, including stale rows under renamed directories.
    if (listings.size > dirs.size || [...listings.keys()].some(dir => !dirs.has(dir))) {
      setListings(prev => new Map([...prev].filter(([dir]) => dirs.has(dir))))
    }
  }, [dirs, listings, request, refresh])

  const [cursor, setCursor] = useState<string | null>(null)
  const id = useId()
  const active = positions.get(cursor ?? '') ?? positions.get(selected ?? '') ?? 0
  const { ref, list, items } = useListWindow(rows.length, () => ROW_HEIGHT, {
    rangeExtractor: useCallback(range => includeRows(range, inputIndex), [inputIndex]),
  })
  const revealed = useRef<typeof reveal>(null)
  const highlighted = useRef<typeof reveal>(null)
  const revealIndex = reveal ? positions.get(reveal.path) : undefined
  useLayoutEffect(() => {
    if (!reveal || reveal === revealed.current || revealIndex == null) return
    revealed.current = reveal
    setCursor(reveal.path)
    list.scrollToIndex(revealIndex, { align: 'center' })
  }, [reveal, revealIndex, list])
  useLayoutEffect(() => {
    if (!reveal || reveal === highlighted.current || revealIndex == null) return
    // The destination can mount on the next frame after scrollToIndex.
    const row = document.getElementById(`${id}-${revealIndex}`)
    if (!row) return
    highlighted.current = reveal
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    row.animate?.(
      [{ boxShadow: 'inset 0 0 0 1px var(--accent)' }, { boxShadow: 'inset 0 0 0 1px transparent' }],
      { duration: 1400, easing: 'ease-out' },
    )
  }, [reveal, revealIndex, id, items])
  useLayoutEffect(() => {
    if (inputIndex >= 0) list.scrollToIndex(inputIndex)
  }, [list, inputIndex])

  const activate = (index: number) => {
    const row = rows[index]
    if (row?.kind !== 'entry') return
    setCursor(row.entry.path)
    if (row.entry.isDir) toggleDir(row.entry.path)
    else openFile(row.entry.path)
  }
  const move = (index: number, step: number) => {
    while (rows[index] && rows[index].kind !== 'entry') index += step
    const row = rows[index]
    if (row?.kind !== 'entry') return
    setCursor(row.entry.path)
    list.scrollToIndex(index)
  }
  const onKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey || crud.editing) return
    const row = rows[active]
    if (row?.kind !== 'entry') return
    const { path, isDir } = row.entry
    switch (ev.key) {
      case 'ArrowDown': move(active + 1, 1); break
      case 'ArrowUp': move(active - 1, -1); break
      case 'Home': move(0, 1); break
      case 'End': move(rows.length - 1, -1); break
      case 'ArrowRight':
        if (isDir && !expanded.has(path)) toggleDir(path)
        else if (rows[active + 1]?.parent === path) move(active + 1, 1)
        break
      case 'ArrowLeft':
        if (isDir && expanded.has(path)) toggleDir(path)
        else if (positions.has(row.parent)) move(positions.get(row.parent)!, -1)
        break
      case 'F2': crud.beginRename(path, isDir); break
      case 'Enter': case ' ': activate(active); break
      default: return
    }
    ev.preventDefault()
    ev.stopPropagation()
  }

  return (
    <div ref={ref} className="file-tree" role="tree" aria-label="Files" tabIndex={0}
      aria-activedescendant={items.some(item => item.index === active) && rows[active]?.kind === 'entry' ? `${id}-${active}` : undefined}
      onKeyDown={onKeyDown}
      onContextMenu={onMenu ? ev => { if (!ev.defaultPrevented) onMenu(ev, root, true) } : undefined}
      style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', padding: '4px', outline: 'none' }}>
      <div style={{ position: 'relative', height: list.getTotalSize() }}>
        {items.map(({ index, start }) => {
          const row = rows[index]
          const style = { position: 'absolute', top: start, left: 0, width: '100%', height: ROW_HEIGHT } as const
          if (row.kind === 'input') return (
            <div key={`input:${row.parent}:${row.name}`} style={style}>
              <TreeInputRow depth={row.depth} name={row.name || (row.isDir ? 'new-folder' : 'new-file')}
                initial={row.name} isDir={row.isDir} selectStem={!row.isDir && !!row.name}
                onCommit={crud.commit} onCancel={() => { crud.cancel(); ref.current?.focus({ preventScroll: true }) }} />
            </div>
          )
          if (row.kind === 'notice') return (
            <div key={`notice:${row.parent}`} title={row.message} style={{ ...style, lineHeight: `${ROW_HEIGHT}px`, paddingLeft: 23 + row.depth * INDENT, fontSize: 11, fontStyle: 'italic',
              color: row.error ? 'var(--red-soft)' : 'var(--dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {row.message}
            </div>
          )
          const e = row.entry
          const color = e.isDir ? (git?.dirs.has(e.path) ? 'var(--amber)' : null) : gitColor(git?.byPath.get(e.path))
          const isSel = selected === e.path
          const isOpen = e.isDir && expanded.has(e.path)
          return (
            <div key={e.path} id={`${id}-${index}`} role="treeitem" aria-level={row.depth + 1}
              aria-expanded={e.isDir ? isOpen : undefined} aria-selected={isSel} data-tree-path={e.path}
              className="palette-item file-tree-row" data-active={active === index || undefined} data-selected={isSel || undefined}
              onClick={() => { ref.current?.focus({ preventScroll: true }); activate(index) }}
              onContextMenu={onMenu ? ev => onMenu(ev, e.path, e.isDir) : undefined}
              style={{ ...style, display: 'flex', alignItems: 'center', gap: 5, padding: `0 7px 0 ${6 + row.depth * INDENT}px`,
                color: color ?? (isSel ? 'var(--text)' : 'var(--mut2)'), fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden' }}
              title={e.path}>
              <IndentGuides depth={row.depth} />
              <span aria-hidden style={{ width: 12, flexShrink: 0, display: 'inline-flex', justifyContent: 'center', color: 'var(--dim)' }}>
                {e.isDir && <span className="tree-chevron" data-open={isOpen || undefined}><Icon paths={CHEVRON} size={10} stroke={2.2} /></span>}
              </span>
              <FileIcon name={e.name} path={e.path} isDir={e.isDir} size={14} system={false} open={isOpen} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: isSel ? 500 : undefined }}>{e.name}</span>
              {color && (e.isDir
                ? <span aria-label="contains changes" title="Contains changes" style={{ marginLeft: 'auto', width: 5, height: 5, borderRadius: 3, flexShrink: 0, background: color, opacity: 0.8 }} />
                : <span className="mono" style={{ marginLeft: 'auto', fontSize: 10, fontWeight: 600, flexShrink: 0, color }}>{git?.byPath.get(e.path) === '??' ? 'U' : git?.byPath.get(e.path)}</span>)}
              {!e.isDir && onAttachFile && (
                <button className="icon-btn" title="Attach to chat" aria-label={`Attach ${e.name} to chat`}
                  onKeyDown={ev => ev.stopPropagation()} onClick={ev => { ev.stopPropagation(); onAttachFile(e.path) }}
                  style={{ marginLeft: color ? 0 : 'auto', flexShrink: 0, width: 18, height: 18, borderRadius: 5,
                    background: 'var(--accent-soft)', color: 'var(--accent)', fontSize: 12, fontWeight: 700 }}>+</button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
