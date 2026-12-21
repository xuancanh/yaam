// File explorer + git change review for the companion, powered by the rpc
// bridge: the phone queues a request, the desktop answers with its normal
// native adapters (path-scoped to session working folders), and the result
// renders here. Markdown files render rich; diffs get the usual +/- coloring.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Markdown } from '../components/Markdown'
import { CodeLines, DiffLines, IMG_MIME, MEDIA_MIME, isMarkdown, isWorkbook, viewKind } from '../shared/file-preview'
import { renderWorkbook } from '../shared/office-render'
import type { OfficeRender } from '../shared/office-render'
import { unifiedLineNumbers } from '../domains/session/review-comments'
import { useMobileSelector } from './store'
import { rpc } from './api'
import { useHeadWindow } from './Windowed'

interface FsEntry { name: string; path: string; isDir: boolean }
interface PhoneStatus { root: string; branch: string; files: GitFile[]; repositories?: string[] }
interface GitFile { path: string; status: string; index: string; work: string }

function Crumbs({ root, path, onGo }: { root: string; path: string; onGo: (p: string) => void }) {
  const rel = path === root ? '' : path.slice(root.length + 1)
  const parts = rel ? rel.split('/') : []
  return (
    <div className="crumbs mono">
      <button onClick={() => onGo(root)}>{root.slice(root.lastIndexOf('/') + 1) || root}</button>
      {parts.map((p, i) => (
        <span key={i}>
          {' / '}
          <button onClick={() => onGo(`${root}/${parts.slice(0, i + 1).join('/')}`)}>{p}</button>
        </span>
      ))}
    </div>
  )
}

type FileKind = ReturnType<typeof viewKind>

/** Rich text/code rendering: shared markdown + windowed syntax-highlighted code
 *  so 2,000+ line files don't mount thousands of DOM nodes at once on mobile. */
function RichText({ name, text, line }: { name: string; text: string; /** a linked line: show the source and scroll to it */ line?: number }) {
  const lines = useMemo(() => (text ? text.split('\n') : []), [text])
  const { slice, remaining, showMore, showAll } = useHeadWindow(lines, name, Math.max(250, (line ?? 0) + 50), 300)
  const preRef = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (line) preRef.current?.querySelector('[data-mark]')?.scrollIntoView?.({ block: 'center' })
  }, [line, text])
  if (isMarkdown(name) && !line) return <div style={{ fontSize: 13.5, lineHeight: 1.6 }}><Markdown text={text} /></div>
  if (!text) return <pre className="filetext">(empty file)</pre>
  return (
    <>
      <pre ref={preRef} className="filetext"><CodeLines name={name} text={slice.join('\n')} mark={line} /></pre>
      {remaining > 0 && (
        <div className="btnrow" style={{ marginTop: 8 }}>
          <button className="btn ghost" onClick={showMore}>Show {Math.min(300, remaining)} more lines ({remaining} left)</button>
          <button className="btn ghost" onClick={showAll}>All</button>
        </div>
      )}
    </>
  )
}

interface ReviewTarget { workspace: string; id: string; connection?: string; turnId?: number; ready: boolean }

function WindowedDiff({ diff, name, target, root, staged }: {
  diff: string; name: string; target?: ReviewTarget; root: string; staged: boolean
}) {
  const online = useMobileSelector(s => s.online)
  const [selection, setSelection] = useState<{ row: number; target: ReviewTarget }>()
  const [comment, setComment] = useState('')
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const numbers = useMemo(() => unifiedLineNumbers(diff), [diff])
  const stale = selection && (selection.target.connection !== target?.connection || selection.target.turnId !== target?.turnId ||
    selection.target.workspace !== target?.workspace)
  async function submit() {
    if (!target?.ready || !selection || stale || pending || !online || !comment.trim()) return
    const line = numbers[selection.row]
    if (!line) return
    const { id, workspace, connection, turnId } = target
    setPending(true)
    try {
      const reply = await rpc<{ ok: boolean }>('rpc_gui', JSON.stringify({
        action: 'review', id, workspace, connection, turnId, path: name, root, staged, ...line,
        code: lines[selection.row].slice(1), text: comment,
      }), 20_000)
      if (!reply?.ok) throw new Error('No confirmation.')
      setComment('')
      setSelection(undefined)
      setMessage('Sent to agent. Open Conversation to follow up.')
    } catch (e) {
      setMessage((e instanceof Error ? e.message : 'No confirmation.') + ' Check the conversation before retrying.')
    } finally { setPending(false) }
  }
  const lines = useMemo(() => diff.split('\n'), [diff])
  const { slice, remaining, showMore, showAll } = useHeadWindow(lines, `${name}:${diff.length}`, 250, 300)
  return (
    <>
      {target && <div className="meta">Tap a line number to comment · {staged ? 'Staged' : 'Working tree'}</div>}
      {message && <div role="status" className="guinote">{message}</div>}
      <DiffLines diff={slice.join('\n')} name={name}
        gutter={i => {
          const n = numbers[i]
          return target && n && lines[i].length <= 4001 && <button className="back"
            aria-label={'Comment on ' + n.side + ' line ' + n.line} disabled={pending || (!!selection && selection.row !== i)}
            style={{ minWidth: 44, minHeight: 36, fontSize: 12, color: 'var(--accent)' }}
            onClick={() => { setSelection({ row: i, target }); setMessage('') }}>{n.line}</button>
        }}
        below={i => selection?.row === i && <span className="guidraft" style={{ display: 'grid', gap: 6, whiteSpace: 'normal' }}>
          <textarea aria-label="Review comment" rows={3} maxLength={2000} value={comment} disabled={pending} onChange={e => setComment(e.target.value)} />
          {stale && <span>Turn changed. Recheck the line and select it again.</span>}
          <button className="btn primary" disabled={pending || stale || !comment.trim() || !target?.ready || !online}
            onClick={() => void submit()}>Send comment to agent</button>
          <button className="btn ghost" disabled={pending} onClick={() => { setSelection(undefined); setComment('') }}>Cancel</button>
        </span>} />
      {remaining > 0 && (
        <div className="btnrow" style={{ marginTop: 8 }}>
          <button className="btn ghost" onClick={showMore}>Show {Math.min(300, remaining)} more diff lines ({remaining} left)</button>
          <button className="btn ghost" onClick={showAll}>All</button>
        </div>
      )}
    </>
  )
}

interface Loaded { path: string; text?: string; b64?: string; office?: OfficeRender; kind: FileKind }

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** Rich workbook view: one scrollable HTML table per sheet, sheet tabs on top.
 *  Mirrors the desktop file viewer's `.sheet-html` rendering. */
function WorkbookView({ office }: { office: OfficeRender }) {
  const [ix, setIx] = useState(0)
  const sheets = office.sheets ?? []
  if (!sheets.length) return <div className="empty">Empty workbook.</div>
  const cur = sheets[Math.min(ix, sheets.length - 1)]
  return (
    <div>
      {sheets.length > 1 && (
        <div className="subtabs bar" style={{ marginBottom: 8, overflowX: 'auto' }}>
          {sheets.map((sh, i) => (
            <button key={i} className={i === ix ? 'on' : ''} onClick={() => setIx(i)}>{sh.name}</button>
          ))}
        </div>
      )}
      <div className="sheet-html" style={{ overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: cur.html }} />
    </div>
  )
}

export function FilesBrowser({ root, open, line, onAttach }: {
  root: string
  /** a file to show first (a path a reply linked to); its folder lists behind it */
  open?: string
  /** the line of `open` the link named */
  line?: number
  /** when provided, the preview offers "Add to chat" with the loaded content */
  onAttach?: (a: { name: string; path: string; text: string }) => void
}) {
  const [path, setPath] = useState(root)
  const [entries, setEntries] = useState<FsEntry[] | null>(null)
  const [file, setFile] = useState<Loaded | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const seqRef = useRef(0)
  const fileSeq = useRef(0)

  const load = useCallback((dir: string) => {
    const seq = ++seqRef.current
    setBusy(true)
    setErr('')
    setFile(null)
    rpc<{ entries: FsEntry[] }>('rpc_fs_list', dir)
      .then(r => { if (seq === seqRef.current) { setEntries(r.entries.filter(e => e.name !== '.git')); setPath(dir) } })
      .catch(e => { if (seq === seqRef.current) setErr(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (seq === seqRef.current) setBusy(false) })
  }, [])

  useEffect(() => { load(open ? open.slice(0, open.lastIndexOf('/')) || root : root) }, [root, open, load])
  useEffect(() => { if (open) openFile(open) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const openFile = (p: string) => {
    const seq = ++fileSeq.current
    setBusy(true)
    setErr('')
    const kind = viewKind(p)
    const name = p.slice(p.lastIndexOf('/') + 1)
    let req: Promise<void>
    if (kind === 'image' || kind === 'pdf' || kind === 'video' || kind === 'audio') {
      req = rpc<{ b64: string }>('rpc_fs_b64', p).then(r => { if (seq === fileSeq.current) setFile({ path: p, b64: r.b64, kind }) })
    } else if (kind === 'office' && isWorkbook(name)) {
      // rich workbook: fetch raw bytes and render sheet tables (dependency-free
      // parser); if that fails, fall back to the extracted-text view
      req = rpc<{ b64: string }>('rpc_fs_b64', p).then(async r => {
        try {
          const office = await renderWorkbook(b64ToBytes(r.b64))
          if (seq === fileSeq.current) setFile({ path: p, office, kind })
        } catch {
          const t = await rpc<{ text: string }>('rpc_fs_read', p)
          if (seq === fileSeq.current) setFile({ path: p, text: t.text, kind })
        }
      })
    } else {
      req = rpc<{ text: string }>('rpc_fs_read', p).then(r => { if (seq === fileSeq.current) setFile({ path: p, text: r.text, kind }) })
    }
    req.catch(e => { if (seq === fileSeq.current) setErr(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (seq === fileSeq.current) setBusy(false) })
  }

  if (file) {
    const name = file.path.slice(file.path.lastIndexOf('/') + 1)
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
    return (
      <div>
        <div className="row" style={{ marginBottom: 8 }}>
          <button className="back" onClick={() => setFile(null)}>‹ Files</button>
          <span className="name mono" style={{ fontSize: 12 }}>{name}</span>
        </div>
        {err && <div className="warn">{err}</div>}
        {file.kind === 'image' && file.b64 && (
          <img
            src={`data:${IMG_MIME[ext] ?? 'image/png'};base64,${file.b64}`}
            alt={name}
            style={{ maxWidth: '100%', borderRadius: 12, border: '1px solid var(--line-soft)', display: 'block', margin: '0 auto' }}
          />
        )}
        {file.kind === 'pdf' && file.b64 && (
          <div className="btnrow" style={{ marginTop: 4 }}>
            <button
              className="btn ghost"
              onClick={() => {
                const bytes = Uint8Array.from(atob(file.b64!), c => c.charCodeAt(0))
                const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
                window.open(url, '_blank')
                setTimeout(() => URL.revokeObjectURL(url), 60_000)
              }}
            >
              📄 Open PDF
            </button>
          </div>
        )}
        {file.kind === 'video' && file.b64 && (
          <video
            src={`data:${MEDIA_MIME[ext] ?? 'video/mp4'};base64,${file.b64}`}
            controls
            playsInline
            style={{ maxWidth: '100%', borderRadius: 12, display: 'block', margin: '0 auto' }}
          />
        )}
        {file.kind === 'audio' && file.b64 && (
          <audio src={`data:${MEDIA_MIME[ext] ?? 'audio/mpeg'};base64,${file.b64}`} controls style={{ width: '100%' }} />
        )}
        {file.office
          ? <WorkbookView office={file.office} />
          : (file.kind === 'text' || file.kind === 'office' || file.kind === 'html') && <RichText name={name} text={file.text ?? ''} line={file.path === open ? line : undefined} />}
        {onAttach && file.text !== undefined && (
          <div className="btnrow">
            <button
              className="btn accent"
              onClick={() => onAttach({ name, path: file.path, text: file.text ?? '' })}
            >
              ＋ Add to chat
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div>
      <Crumbs root={root} path={path} onGo={load} />
      {err && <div className="warn">{err}</div>}
      {busy && !entries && <div className="empty">Loading…</div>}
      {entries?.map(e => (
        <button key={e.path} className="card slim" onClick={() => (e.isDir ? load(e.path) : openFile(e.path))}>
          <div className="row">
            <span style={{ flexShrink: 0 }}>{e.isDir ? '📁' : '📄'}</span>
            <span className="name">{e.name}</span>
          </div>
        </button>
      ))}
      {entries && entries.length === 0 && <div className="empty">Empty folder.</div>}
    </div>
  )
}

const STATUS_COLOR: Record<string, string> = { '??': 'var(--green)', A: 'var(--green)', M: 'var(--amber)', D: 'var(--red-soft)' }

export function GitReview({ root, target }: { root: string; target?: ReviewTarget }) {
  const [status, setStatus] = useState<PhoneStatus | null>(null)
  const [repositories, setRepositories] = useState<string[]>([])
  const [diff, setDiff] = useState<{ root: string; path: string; text: string; staged: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const seqRef = useRef(0)

  const load = useCallback((path = root) => {
    const seq = ++seqRef.current
    setBusy(true)
    setErr('')
    rpc<PhoneStatus>('rpc_git_status', path)
      .then(r => {
        if (seq !== seqRef.current) return
        if (path === root) setRepositories(r.repositories ?? [])
        else if (r.root !== path) throw new Error('Repository changed. Refresh Changes.')
        setStatus(r)
      })
      .catch(e => { if (seq === seqRef.current) setErr(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (seq === seqRef.current) setBusy(false) })
  }, [root])

  useEffect(() => { load() }, [load])

  const openDiff = (f: GitFile, staged: boolean) => {
    if (!status) return
    const seq = ++seqRef.current
    setBusy(true)
    setErr('')
    rpc<{ diff: string }>('rpc_git_diff', JSON.stringify({ root: status.root, path: f.path, staged }))
      .then(r => { if (seq === seqRef.current) setDiff({ root: status.root, staged, path: f.path, text: r.diff || '(no diff)' }) })
      .catch(e => { if (seq === seqRef.current) setErr(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (seq === seqRef.current) setBusy(false) })
  }

  if (diff) {
    return (
      <div>
        <div className="row" style={{ marginBottom: 8 }}>
          <button className="back" onClick={() => setDiff(null)}>‹ Changes</button>
          <span className="name mono" style={{ fontSize: 12 }}>{diff.path}</span>
        </div>
        <WindowedDiff diff={diff.text} name={diff.path} target={target} root={diff.root} staged={diff.staged} />
      </div>
    )
  }

  if (err) return <div className="warn">{err} <button className="back" onClick={() => load()}>Reload Changes</button></div>
  if (!status) return <div className="empty">Loading…</div>

  const staged = status.files.filter(f => f.index !== ' ' && f.index !== '?')
  const unstaged = status.files.filter(f => f.work !== ' ')
  const row = (f: GitFile, isStaged: boolean) => (
    <button key={`${isStaged}:${f.path}`} className="card slim" disabled={busy} onClick={() => openDiff(f, isStaged)}>
      <div className="row">
        <span className="mono" style={{ fontSize: 10, fontWeight: 700, color: STATUS_COLOR[f.status === '??' ? '??' : (isStaged ? f.index : f.work)] ?? 'var(--amber)', flexShrink: 0, width: 20 }}>
          {f.status === '??' ? 'NEW' : isStaged ? f.index : f.work}
        </span>
        {/* the file name first, whole; its folder under it, so a deep path
            never hides which file changed */}
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="name mono" style={{ fontSize: 12 }}>{f.path.slice(f.path.lastIndexOf('/') + 1)}</span>
          {f.path.includes('/') && <span className="meta mono" style={{ fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.path.slice(0, f.path.lastIndexOf('/'))}</span>}
        </span>
      </div>
    </button>
  )

  return (
    <div>
      {repositories.length > 1 && <select aria-label="Review repository" disabled={busy} value={status.root}
        className="mono" style={{ width: '100%', minHeight: 44, marginBottom: 8 }}
        onChange={e => load(e.target.value)}>
        {repositories.map(repo => <option key={repo} value={repo}>{repo.slice(root.replace(/\/+$/, '').length + 1)}</option>)}
      </select>}
      <div className="row" style={{ marginBottom: 8 }}>
        <div className="meta mono" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{status.root} · ⎇ {status.branch || 'detached'}</div>
        <button className="back" style={{ fontSize: 12 }} disabled={busy} onClick={() => load(repositories.length ? status.root : root)}>{busy ? '…' : '↻ Refresh'}</button>
      </div>
      {busy && <div className="meta" style={{ marginBottom: 6 }}>Loading…</div>}
      <div className="section" style={{ marginTop: 4 }}>STAGED · {staged.length}</div>
      {staged.length ? staged.map(f => row(f, true)) : <div className="empty" style={{ padding: '8px 0' }}>nothing staged</div>}
      <div className="section">CHANGES · {unstaged.length}</div>
      {unstaged.length ? unstaged.map(f => row(f, false)) : <div className="empty" style={{ padding: '8px 0' }}>no unstaged changes</div>}
    </div>
  )
}
