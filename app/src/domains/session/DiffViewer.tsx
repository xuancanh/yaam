import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { highlight, langForFile } from '../../core/highlight'
import type { HighlightLang } from '../../core/highlight'
import { Icon } from '../../components/ui'
import { addComment, matchesReview, removeComment, updateReviewDraft } from './review-comments'
import type { ReviewComment, ReviewDraft } from './review-comments'
import type { SplitCell, UnifiedRow } from './diff-split'
import { diffBlocks, HEADER_HEIGHT, LINE_HEIGHT, parsePatch } from './diff-model'
import type { DiffBlock, DiffSource, Patch } from './diff-model'
import { includeRows, useListWindow } from './use-list-window'
import { createReadQueue } from './read-queue'

export function SplitDiffToggle({ split, onToggle }: { split: boolean; onToggle: () => void }) {
  return (
    <button
      className="icon-btn" aria-pressed={split}
      title={split ? 'Side-by-side diff — click for unified' : 'Unified diff — click for side-by-side (old | new)'}
      onClick={onToggle}
      style={{ width: 25, height: 25, borderRadius: 7, color: split ? 'var(--accent)' : undefined }}
    >
      <Icon paths={['M4 5h16v14H4z', 'M12 5v14']} size={13} stroke={1.7} />
    </button>
  )
}

/** Inline editor for one review comment. */
function CommentBox({ initial, onChange, onSave, onCancel }: { initial?: string; onChange: (text: string) => void; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial ?? '')
  return (
    <div style={{ margin: '4px 14px 6px 28px', padding: 8, border: '1px solid var(--accent-border)', borderRadius: 8, background: 'var(--panel2)', fontFamily: 'var(--font-sans)' }}>
      <textarea
        autoFocus
        value={text}
        onChange={e => { setText(e.target.value); onChange(e.target.value) }}
        onKeyDown={e => {
          e.stopPropagation()
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) onSave(text)
          if (e.key === 'Escape') onCancel()
        }}
        rows={2}
        placeholder="Comment for the agent (⌘Enter adds)"
        style={{ width: '100%', resize: 'vertical', background: 'var(--bg)', border: '1px solid var(--line2)', borderRadius: 6, padding: '6px 8px', color: 'var(--text)', fontSize: 12.5, outline: 'none', fontFamily: 'var(--font-sans)' }}
      />
      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <button className="open-btn" disabled={!text.trim()} onClick={() => onSave(text)} style={{ padding: '3px 11px', fontSize: 12 }}>Add comment</button>
        <button className="open-btn" onClick={onCancel} style={{ padding: '3px 11px', fontSize: 12 }}>Cancel</button>
      </div>
    </div>
  )
}

const Code = memo(function Code({ text, lang }: { text: string; lang: HighlightLang }) {
  // Avoid running a regex tokenizer over minified bundles. React escapes
  // the fallback text and wrapping still exposes the entire line.
  if (lang === 'text' || !text || text.length > 2000) return <span className="diff-code">{text || ' '}</span>
  return <span className="diff-code" dangerouslySetInnerHTML={{ __html: highlight(text, lang) }} />
})

function SplitCellView({ cell, lang }: { cell: SplitCell; lang: HighlightLang }) {
  return (
    <div className={`diff-cell diff-${cell.kind}`}>
      <span className="diff-number">{cell.n}</span>
      <Code text={cell.text} lang={lang} />
    </div>
  )
}

interface Review {
  commentKey?: string
  comments?: ReviewComment[]
  draft?: ReviewDraft
}

export function UnavailableDraft({ commentKey, draft }: { commentKey: string; draft: ReviewDraft }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', padding: 8, gap: 8, fontSize: 12, borderBottom: '1px solid var(--line)' }}>
      <span style={{ color: 'var(--amber)', overflowWrap: 'anywhere' }}>
        Review line unavailable · {draft.path} L{draft.line}
      </span>
      <textarea aria-label="Original review draft" readOnly value={draft.text} rows={2}
        style={{ flex: '1 1 180px', minWidth: 0, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--line2)', padding: 4 }} />
      <button className="open-btn" onClick={() => updateReviewDraft(commentKey)}>Discard draft</button>
    </div>
  )
}

function UnifiedLine({ row, file, lang, commentKey, draft, comments }: Review & {
  row: UnifiedRow; file: DiffSource; lang: HighlightLang
}) {
  const side = row.kind === 'del' ? 'old' : 'new'
  const line = (row.next ?? row.old)!
  const matches = (note: ReviewDraft) => note.path === file.path && note.baseline === file.baseline && matchesReview(row, note)
  return (
    <>
      <div className={`diff-line diff-${row.kind}`}>
        {commentKey && (
          <button className="diff-comment-btn" title={`Comment on line ${line}`}
            aria-label={`Comment on ${side} line ${line}`} disabled={!!draft}
            onClick={() => updateReviewDraft(commentKey, { baseline: file.baseline, path: file.path, line, side, code: row.text, text: '' })}>+</button>
        )}
        <span className="diff-number diff-old">{row.old}</span>
        <span className="diff-number">{row.next}</span>
        <span className="diff-sign">{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}</span>
        <Code text={row.text} lang={lang} />
      </div>
      {commentKey && comments?.filter(matches).map(c => (
        <div key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', margin: '3px 14px 5px 28px', padding: '6px 9px', borderRadius: 7, border: '1px solid var(--line2)', background: 'var(--panel2)', fontFamily: 'var(--font-sans)', fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
          <span style={{ color: 'var(--accent)', fontWeight: 700, fontSize: 11 }}>review</span>
          <span className="selectable" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', color: 'var(--text)' }}>{c.text}</span>
          <button className="icon-btn" title="Remove comment" style={{ width: 18, height: 18, borderRadius: 4 }} onClick={() => removeComment(commentKey, c.id)}>
            <Icon paths={['M6 6l12 12', 'M18 6L6 18']} size={9} stroke={2} />
          </button>
        </div>
      ))}
      {commentKey && draft && matches(draft) && (
        <CommentBox initial={draft.text}
          onChange={text => updateReviewDraft(commentKey, { ...draft, text })}
          onCancel={() => updateReviewDraft(commentKey)}
          onSave={text => { addComment(commentKey, { ...draft, text: text.trim() }); updateReviewDraft(commentKey) }} />
      )}
    </>
  )
}

const DiffLines = memo(function DiffLines({ block, commentKey, draft, comments }: Review & { block: DiffBlock }) {
  const lang = langForFile(block.file.path)
  return block.rows.map((row, i) => {
    const cell = 'left' in row ? row.left : row
    if (cell.kind === 'meta' || cell.kind === 'hunk') {
      return <div key={i} className={`diff-${cell.kind}`}>{cell.text}</div>
    }
    if ('left' in row) return (
      <div key={i} style={{ display: 'flex' }}>
        <SplitCellView cell={row.left} lang={lang} />
        <SplitCellView cell={row.right} lang={lang} />
      </div>
    )
    return <UnifiedLine key={i} row={row} file={block.file} lang={lang} commentKey={commentKey} draft={draft} comments={comments} />
  })
})

/** A status refresh supplies new source objects. Keep the last patch for
 *  the same file and side visible until its replacement arrives, so a
 *  refresh does not collapse the document and reset the scroll position. */
function usePatches(files: DiffSource[]) {
  const [loaded, setLoaded] = useState(() => new Map<string, { source: DiffSource; patch: Patch }>())
  const byKey = useMemo(() => new Map(files.map(file => [file.key, file])), [files])
  const fixed = useMemo(() => {
    const map = new Map<DiffSource, Patch>()
    for (const file of files) {
      if (!file.load) map.set(file, { ...parsePatch(file.diff ?? ''), error: file.error })
    }
    return map
  }, [files])
  const patches = useMemo(() => {
    const map = new Map(fixed)
    for (const [key, { patch }] of loaded) {
      const file = byKey.get(key)
      if (file?.load) map.set(file, patch)
    }
    return map
  }, [fixed, loaded, byKey])
  const request = useMemo(() => {
    return createReadQueue<Patch>(3, async key => {
      try { return parsePatch(await byKey.get(key)!.load!()) }
      catch (e) { return { lines: [], additions: 0, deletions: 0, error: e instanceof Error ? e.message : String(e) } }
    }, (key, patch) => {
      const source = byKey.get(key)!
      setLoaded(prev => new Map(prev).set(key, { source, patch }))
    })
  }, [byKey])
  useEffect(() => {
    setLoaded(prev => prev.size ? new Map([...prev].filter(([key]) => byKey.has(key))) : prev)
    return () => request(new Set())
  }, [request, byKey])
  return { patches, request, loaded }
}

function FileHeader({ file, patch, refreshing, jump, onEdit }: {
  file: DiffSource; patch?: Patch; refreshing: boolean; jump?: (dir: 1 | -1) => void; onEdit?: () => void
}) {
  const tag = file.baseline === 'fork' ? 'vs fork point' : file.baseline === 'working' ? 'unstaged' : file.baseline
  const [copy, setCopy] = useState<'copied' | 'failed'>()
  useEffect(() => {
    if (!copy) return
    const timer = window.setTimeout(() => setCopy(undefined), 1800)
    return () => window.clearTimeout(timer)
  }, [copy])
  return (
    <div className="diff-file-header" style={{ height: HEADER_HEIGHT }}>
      <span title={file.path} style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, fontWeight: 600 }}>
        {file.path}
      </span>
      {refreshing ? <span role="status" style={{ color: 'var(--mut)' }}>Refreshing…</span>
        : tag && <span className="diff-baseline" style={{ color: 'var(--dim)' }}>{tag}</span>}
      {patch && (patch.additions > 0 || patch.deletions > 0) && (
        <span className="diff-counts">
          <span style={{ color: 'var(--green)' }}>+{patch.additions}</span>{' '}
          <span style={{ color: 'var(--red-soft)' }}>−{patch.deletions}</span>
        </span>
      )}
      {jump && <>
        <button className="icon-btn" title="Previous hunk" onClick={() => jump(-1)}>
          <Icon paths={['M6 15l6-6 6 6']} size={12} stroke={2} />
        </button>
        <button className="icon-btn" title="Next hunk" onClick={() => jump(1)}>
          <Icon paths={['M6 9l6 6 6-6']} size={12} stroke={2} />
        </button>
      </>}
      {patch?.raw && <button className="icon-btn" disabled={refreshing}
        title={copy === 'copied' ? 'Diff copied' : copy === 'failed' ? 'Copy failed' : 'Copy file diff with headers'}
        onClick={async () => {
          try { await navigator.clipboard.writeText(patch.raw!); setCopy('copied') }
          catch { setCopy('failed') }
        }}>
        {copy ? <span aria-live="polite" style={{ color: copy === 'copied' ? 'var(--green)' : 'var(--red-soft)' }}>
          {copy === 'copied' ? '✓' : '!'}
        </span> : <Icon paths={['M8 8h12v13H8z', 'M16 5V3H4v13h1']} size={12} stroke={1.7} />}
      </button>}
      {onEdit && <button className="icon-btn" title="Edit this file in place (⌘S saves and refreshes the diff)" onClick={onEdit}>
        <Icon paths={['M12 20h9', 'M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z']} size={12} stroke={1.7} />
      </button>}
    </div>
  )
}

export interface DiffJump { key: string; draft?: boolean }

// Removing either end of a native selection silently shortens the text
// copied to the clipboard. Keep the selected blocks until it is cleared.
function selectedBlocks(root: HTMLDivElement | null) {
  const selection = document.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return []
  const range = selection.getRangeAt(0)
  if (!root?.contains(range.commonAncestorContainer)) return []
  const index = (node: Node) => {
    const el = node instanceof Element ? node : node.parentElement
    return Number(el?.closest<HTMLElement>('[data-index]')?.dataset.index)
  }
  const first = index(range.startContainer)
  const last = index(range.endContainer)
  if (!Number.isFinite(first) || !Number.isFinite(last)) return []
  return Array.from({ length: last - first + 1 }, (_, i) => first + i)
}

/** A single scroll surface for one file, all changes, or a turn snapshot.
 *  Only visible runs are tokenized. Measure them after wrapping / comments,
 *  and keep the current file heading and any active comment editor mounted. */
export const DiffViewer = memo(function DiffViewer({ files, split, jump, commentKey, draft, comments, onEdit }: Review & {
  files: DiffSource[]
  split?: boolean
  jump?: DiffJump | null
  onEdit?: () => void
}) {
  const { patches, request, loaded } = usePatches(files)
  const { blocks, headers, hunks } = useMemo(() => diffBlocks(files, patches, !!split), [files, patches, split])
  const [selected, setSelected] = useState<number[]>([])
  const draftBlock = useMemo(() => {
    if (split || !draft) return -1
    return blocks.findIndex(block => block.file.path === draft.path && block.file.baseline === draft.baseline
      && block.rows.some(row => 'kind' in row && matchesReview(row, draft)))
  }, [blocks, split, draft])
  const { ref, list, items } = useListWindow(blocks.length, i => {
    const block = blocks[i]
    if (block.header === i) return HEADER_HEIGHT
    return block.rows.length ? block.rows.length * LINE_HEIGHT : block.patch ? 46 : 180
  }, {
    overscan: 2,
    // Keep the top row stationary when a preceding placeholder resolves.
    anchorTo: files.length > 1 ? 'end' : 'start',
    getItemKey: useCallback(i => blocks[i].key, [blocks]),
    rangeExtractor: useCallback(range => includeRows(range, blocks[range.startIndex].header, draftBlock, ...selected), [blocks, draftBlock, selected]),
  })
  useEffect(() => {
    const changed = () => {
      const next = selectedBlocks(ref.current)
      setSelected(prev => prev[0] === next[0] && prev.length === next.length ? prev : next)
    }
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [ref])
  const first = list.range?.startIndex ?? 0
  const active = blocks[first]?.header
  useEffect(() => {
    const pending = new Set<string>()
    // An offscreen file above the viewport would push the target down
    // while it loads. Prefetch below and load upwards on entering a file.
    for (const item of items) {
      const { file, header } = blocks[item.index]
      if (header >= active && file.load && loaded.get(file.key)?.source !== file) pending.add(file.key)
    }
    request(pending)
  }, [request, items, blocks, active, loaded])

  const jumped = useRef<DiffJump | null>(null)
  useLayoutEffect(() => {
    if (!jump || jump === jumped.current) return
    const start = headers.get(jump.key)
    if (start == null) return
    if (!blocks[start].patch) {
      list.scrollToIndex(start, { align: 'start' })
      return
    }
    jumped.current = jump
    list.scrollToIndex(jump.draft && draftBlock >= 0 ? draftBlock : start, { align: jump.draft ? 'center' : 'start' })
  }, [jump, list, draftBlock, headers, blocks])

  const jumpHunk = (starts: number[], dir: 1 | -1) => {
    const top = (ref.current?.scrollTop ?? 0) + HEADER_HEIGHT
    const offsets = starts.map(i => list.measurementsCache[i].start)
    const next = dir === 1 ? offsets.find(y => y > top + 1) ?? offsets[0]
      : offsets.slice().reverse().find(y => y < top - 1) ?? offsets[offsets.length - 1]
    list.scrollToOffset(next - HEADER_HEIGHT)
  }

  const stale = draft && !split && draftBlock < 0 && files.some(file =>
    file.path === draft.path && file.baseline === draft.baseline && patches.has(file))
  return (
    <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      {commentKey && draft && stale && <UnavailableDraft commentKey={commentKey} draft={draft} />}
      <div ref={ref} className="mono diff-viewport" tabIndex={0} role="region" aria-label="File differences">
        <div style={{ position: 'relative', height: list.getTotalSize() }}>
          {items.map(item => {
            const block = blocks[item.index]
            const { file, patch } = block
            if (item.index === block.header) {
              const starts = hunks.get(file.key)!
              return (
                <div key={item.key} style={{ position: active === item.index ? 'sticky' : 'absolute',
                  top: active === item.index ? 0 : item.start, zIndex: active === item.index ? 2 : 1, width: '100%' }}>
                  <FileHeader file={file} patch={patch} onEdit={onEdit}
                    refreshing={!!patch && !!file.load && loaded.get(file.key)?.source !== file}
                    jump={starts.length > 1 ? dir => jumpHunk(starts, dir) : undefined} />
                </div>
              )
            }
            return (
              <div key={item.key} data-index={item.index} ref={typeof ResizeObserver === 'undefined' ? undefined : list.measureElement}
                style={{ position: 'absolute', top: item.start, width: '100%', display: 'flow-root', lineHeight: `${LINE_HEIGHT}px` }}>
                {block.rows.length ? (
                  <DiffLines block={block} commentKey={file.baseline ? commentKey : undefined} draft={draft} comments={comments} />
                ) : (
                  <div role="status" style={{ padding: '12px', height: !patch ? 180 : undefined, overflowWrap: 'anywhere',
                    color: patch?.error ? 'var(--red-soft)' : 'var(--dim)' }}>
                    {patch ? patch.error || 'No text changes' : 'Loading diff…'}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
})
