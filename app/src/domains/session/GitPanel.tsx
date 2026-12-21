import { clearComments, commentRow, reviewDraft, commentsFor, onComments, reviewPrompt } from './review-comments'
import type { ReviewComment } from './review-comments'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { useActions, useConductorSelector } from '../../store'
import { worktreeDiff } from '../../core/native'
import type { GitStatusResult } from '../../core/native'
import { buildCfg, callApi, hasCreds } from '../../llm/client'
import type { Agent } from '../../core/types'
import { Icon } from '../../components/ui'
import { confirmAction } from '../../components/Confirm'
import { CodeEditor } from './lazy-editor'
import { ChangeList } from './ChangeList'
import type { FileRow } from './git-tree'
import { splitUnifiedDiff } from './diff-split'
import { onTurnReview, takeTurnReview } from './turn-diff'
import { DiffViewer, SplitDiffToggle, UnavailableDraft } from './DiffViewer'
import type { DiffJump } from './DiffViewer'
import { snapshotSources } from './diff-model'
import type { DiffSource } from './diff-model'
import { repoLabel } from '../../shared/git-repos'
import { WorktreeMergeBar } from './WorktreeMergeBar'
import { Divider } from './Divider'
import { FolderExplorer } from './FilesPane'
import { sessionFs } from './remote-native'
import type { SessionFs } from './remote-native'

// drag-adjusted file-list share of the workbench (per reviewed folder);
// absent = the fixed default width until the user first drags the divider
const fileColSplitCache = new Map<string, number>()

// Fork/GitKraken-style git workbench for one session: a tree of changed files
// on the left split into STAGED and CHANGES (stage/unstage per file or per
// section), the selected file's diff on the right (single-file or a
// continuous all-files scroll), and a commit box whose message can be
// AI-drafted. GitWorkbench is the shared body — the pane popup (GitPanel) and
// the agents → Review drawer both render it, so the two surfaces stay one
// component. Multi-repo folders group paths by repository.

export { splitUnifiedDiff }
export { buildTree } from './git-tree'

/** group rows by their repo root for the per-repo git commands */
function byRoot(rows: FileRow[]): Map<string, string[]> {
  const m = new Map<string, string[]>()
  for (const f of rows) {
    const root = f.root ?? ''
    const paths = m.get(root)
    if (paths) paths.push(f.rel ?? f.path)
    else m.set(root, [f.rel ?? f.path])
  }
  return m
}

const NO_COMMENTS: ReviewComment[] = []

/** The shared git body: toolbar (repo, view toggle, refresh), the
 *  staged/unstaged tree + commit box on the left, diffs on the right, and an
 *  optional host-supplied footer (the review drawer's merge/approve row). */
export function GitWorkbench({ cwd, worktree, footer, fs = sessionFs(undefined, ''), compact, agentId, turnDiff, turnOwner }: {
  cwd?: string
  /** what the session's last GUI turn changed, for the Last turn scope */
  turnDiff?: Agent['acpTurnDiff']
  /** the session whose turn reviews this panel should answer */
  turnOwner?: string
  /** the session that made the changes: review comments are sent to it */
  agentId?: string
  /** worktree info when the work happens in an isolated mirror */
  worktree?: { root: string; base: string; workdir: string }
  footer?: ReactNode
  /** local or remote (ssh) git adapter for the reviewed session */
  fs?: SessionFs
  /** narrow host (inline pane side panel): slimmer file column */
  compact?: boolean
}) {
  const settings = useConductorSelector(x => x.settings)
  /** every repo under the reviewed folder, loaded together — a folder of
   *  sub-repos reviews as ONE pane (no picker), paths prefixed per repo */
  const [statuses, setStatuses] = useState<{ dir: string; label: string; st: GitStatusResult }[]>([])
  /** the reviewed folder contains no git repository at all — fall back to a
   *  plain folder browse (rich file viewer) instead of an empty diff view */
  const [noRepo, setNoRepo] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // file-list/diff split — fixed default width until first dragged
  const [fileColShare, setFileColShare] = useState<number | null>(fileColSplitCache.get(cwd ?? '') ?? null)
  const [showFiles, setShowFiles] = useState(true)
  const [choice, setChoice] = useState<FileRow | null>(null)
  const [jump, setJump] = useState<DiffJump | null>(null)
  /** single = one file at a time · all = continuous scroll of every diff
   *  (worktree sessions review vs their fork point in all-files mode) */
  const [viewMode, setViewMode] = useState<'single' | 'all'>(() =>
    agentId && cwd && reviewDraft(JSON.stringify([agentId, cwd, worktree?.root]))?.baseline === 'fork' ? 'all' : 'single')
  /** side-by-side (old | new) instead of the unified diff */
  const [sideBySide, setSideBySide] = useState(false)
  /** every uncommitted change, or only what the last turn did */
  const [scope, setScope] = useState<'all' | 'turn'>(() => turnOwner && turnDiff && takeTurnReview(turnOwner) ? 'turn' : 'all')
  useEffect(() => turnOwner ? onTurnReview(turnOwner, () => setScope('turn')) : undefined, [turnOwner])
  const turnSections = useMemo(() => scope === 'turn' && turnDiff
    ? snapshotSources(turnDiff.diff) : [], [scope, turnDiff])
  const showTurn = scope === 'turn' && !!turnDiff
  // review comments (unified view): keyed by the reviewed folder; only when
  // a session owns the changes, since the comments are sent to it
  const reviewKey = agentId && cwd ? JSON.stringify([agentId, cwd, worktree?.root]) : undefined
  const reviewComments = useSyncExternalStore(onComments, () => reviewKey ? commentsFor(reviewKey) : NO_COMMENTS)
  const draft = useSyncExternalStore(onComments, () => reviewKey ? reviewDraft(reviewKey) : undefined)
  const { sendPrompt } = useActions()
  /** editing the selected file in place of its diff */
  const [editor, setEditor] = useState<{ path: string; text: string; baseline: string } | null>(null)
  const [forkFiles, setForkFiles] = useState<DiffSource[] | null>(null)
  const requests = useRef({ status: 0, edit: 0 })

  const loadStatuses = useCallback(async (dirs: string[], initial?: GitStatusResult) => {
    const run = ++requests.current.status
    const loaded = await Promise.all(dirs.map(async dir => {
      try {
        return { dir, label: repoLabel(cwd ?? '', dir), st: initial ?? await fs.gitStatus(dir), err: null as string | null }
      } catch (e) {
        return { dir, label: repoLabel(cwd ?? '', dir), st: null, err: e instanceof Error ? e.message : String(e) }
      }
    }))
    if (run !== requests.current.status) return
    const ok = loaded.filter(r => r.st !== null) as { dir: string; label: string; st: GitStatusResult }[]
    setStatuses(ok)
    setError(ok.length ? null : loaded[0]?.err ?? 'no repository')
  }, [cwd, fs])

  const dirsRef = useRef<string[]>([])
  const refresh = useCallback(async () => {
    if (dirsRef.current.length) await loadStatuses(dirsRef.current)
  }, [loadStatuses])

  // resolve the repo (or, for a multi-repo folder cwd, the repo list) through the
  // session's adapter, so a remote folder of repos is detected on the host too
  useEffect(() => {
    let live = true
    const pending = requests.current
    dirsRef.current = []
    setNoRepo(false)
    setStatuses([])
    setChoice(null)
    setEditor(null)
    setJump(null)
    setError(null)
    let initial: GitStatusResult | undefined
    void fs.detectRepos(cwd ?? '', status => { initial = status }).then(candidates => {
      if (!live) return
      dirsRef.current = candidates
      if (candidates.length) void loadStatuses(candidates, candidates.length === 1 ? initial : undefined)
      else setNoRepo(true)
    }).catch(e => { if (live) setError(String(e)) })
    return () => { live = false; pending.status++; pending.edit++ }
  }, [cwd, fs, loadStatuses])

  // one file's diff for its side; untracked files show their contents
  const loadFileDiff = useCallback(async (f: FileRow): Promise<string> => {
    const root = f.root ?? cwd ?? ''
    const rel = f.rel ?? f.path
    if (!f.staged && f.status === '??') {
      const text = await fs.readTextFile(`${root}/${rel}`)
      if (text.includes('\0')) return 'Binary file'
      if (!text) return 'Empty file'
      const lines = text.replace(/\n$/, '').split('\n', 801)
      const truncated = lines.length > 800
      if (truncated) lines.length = 800
      return `${truncated ? 'Showing the first 800 lines of this untracked file.\n' : ''}@@ -0,0 +1,${lines.length} @@\n${lines.map(l => '+' + l).join('\n')}`
    }
    return await fs.gitFileDiffSide(root, rel, f.staged)
  }, [fs, cwd])

  // Rebuild the file lists only on a status change. In particular, typing
  // commit messages and receiving session output never re-sort the tree.
  const multi = statuses.length > 1
  const { stagedFiles, unstagedFiles, allRows } = useMemo(() => {
    const stagedFiles: FileRow[] = []
    const unstagedFiles: FileRow[] = []
    for (const { label, st } of statuses) {
      for (const f of st.files) {
        const file = { path: multi ? `${label}/${f.path}` : f.path, root: st.root, rel: f.path }
        if (f.index !== ' ' && f.index !== '?') stagedFiles.push({ ...file, status: f.index, staged: true })
        if (f.work !== ' ') unstagedFiles.push({ ...file, status: f.status === '??' ? '??' : f.work, staged: false })
      }
    }
    return { stagedFiles, unstagedFiles, allRows: [...stagedFiles, ...unstagedFiles] }
  }, [statuses, multi])

  // Follow the same file across stage/unstage. Prefer a parked draft when
  // opening the workbench, otherwise show the first changed file right away.
  const selected = useMemo(() => {
    const wanted = choice ?? (draft && { path: draft.path, staged: draft.baseline === 'staged' })
    if (!wanted) return allRows[0]
    return allRows.find(f => f.path === wanted.path && f.staged === wanted.staged)
      ?? allRows.find(f => f.path === wanted.path) ?? allRows[0]
  }, [allRows, choice, draft])

  const forkRoot = viewMode === 'all' && !showTurn ? worktree?.root : undefined
  useEffect(() => {
    setForkFiles(null)
    if (!forkRoot || !statuses.length) return
    let live = true
    void worktreeDiff(forkRoot).then(repos => {
      if (!live) return
      setForkFiles(repos.flatMap((repo): DiffSource[] => {
        if (repo.error) return [{ key: `wt:${repo.name}`, path: repo.name, error: repo.error }]
        const prefix = repos.length > 1 ? repo.name + '/' : ''
        return snapshotSources(repo.diff, prefix, true)
      }))
    }).catch(e => { if (live) setForkFiles([{ key: 'error', path: forkRoot, error: String(e) }]) })
    return () => { live = false }
  }, [forkRoot, statuses])

  const single = viewMode === 'single' ? selected : undefined
  const missingDraftFile = draft && statuses.length > 0 && (draft.baseline === 'fork'
    ? forkFiles !== null && !forkFiles.some(f => f.path === draft.path && f.baseline === 'fork')
    : !allRows.some(f => f.path === draft.path && f.staged === (draft.baseline === 'staged')))
  const files = useMemo<DiffSource[]>(() => {
    if (showTurn) return turnSections
    if (forkRoot) return forkFiles ?? []
    const rows = viewMode === 'all' ? allRows : single ? [single] : []
    return rows.map(f => ({
      key: `${f.staged}:${f.path}`, path: f.path, baseline: f.staged ? 'staged' : 'working', load: () => loadFileDiff(f),
    }))
  }, [showTurn, turnSections, forkRoot, forkFiles, viewMode, allRows, single, loadFileDiff])

  async function validateReview() {
    const fork = reviewComments.some(c => c.baseline === 'fork') && worktree ? await worktreeDiff(worktree.root) : []
    const forkFiles = fork.flatMap(r => snapshotSources(r.diff, fork.length > 1 ? r.name + '/' : '', true))
    const verified = new Map<FileRow, string>()
    for (const c of reviewComments) {
      let fresh: string | undefined
      if (c.baseline === 'fork') {
        fresh = forkFiles.find(f => f.baseline === 'fork' && f.path === c.path)?.diff
      } else {
        const row = allRows.find(r => r.path === c.path && r.staged === (c.baseline === 'staged'))
        if (!row) return c
        fresh = verified.get(row) ?? await loadFileDiff(row)
        verified.set(row, fresh)
      }
      if (!fresh || commentRow(fresh, c) < 0) return c
    }
  }

  // open the selected file in the inline editor (fix-as-you-review)
  const startEdit = useCallback(async () => {
    if (!selected?.root) return
    const run = ++requests.current.edit
    const path = `${selected.root}/${selected.rel ?? selected.path}`
    try {
      const text = await fs.readTextFile(path)
      if (requests.current.edit === run) setEditor({ path, text, baseline: text })
    } catch (e) {
      if (requests.current.edit === run) setNote(e instanceof Error ? e.message : String(e))
    }
  }, [fs, selected])

  const sectionKey = useCallback((f: FileRow) => {
    const prefix = worktree && multi && f.root ? f.root.slice(f.root.lastIndexOf('/') + 1) + '/' : ''
    return worktree ? `wt:${prefix}${f.rel ?? f.path}` : `${f.staged}:${f.path}`
  }, [worktree, multi])

  const unsavedPath = editor && editor.text !== editor.baseline ? editor.path : undefined
  const selectFile = useCallback(async (f: FileRow) => {
    if (unsavedPath && !await confirmAction({
      title: 'Discard unsaved changes?',
      detail: `Opening another diff will discard your edits to ${unsavedPath}. The file on disk stays unchanged.`,
      confirmLabel: 'Discard & open diff',
    })) return false
    requests.current.edit++
    setEditor(null)
    setChoice(f)
    setJump(viewMode === 'all' ? { key: sectionKey(f) } : null)
    return true
  }, [unsavedPath, sectionKey, viewMode])

  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [genBusy, setGenBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
      await refresh()
      setNote(null)
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [refresh])

  const toggle = useCallback((f: FileRow) => act(() =>
    f.staged ? fs.gitUnstage(f.root ?? cwd ?? '', [f.rel ?? f.path]) : fs.gitStage(f.root ?? cwd ?? '', [f.rel ?? f.path])), [act, cwd, fs])

  const bulk = useCallback((rows: FileRow[], op: 'stage' | 'unstage') => act(async () => {
    for (const [root, paths] of byRoot(rows)) {
      if (op === 'stage') await fs.gitStage(root, paths)
      else await fs.gitUnstage(root, paths)
    }
  }), [act, fs])

  // one message, committed into every repo that has something staged
  const commit = () => act(async () => {
    const roots = [...byRoot(stagedFiles).keys()]
    const summaries: string[] = []
    for (const root of roots) {
      const summary = await fs.gitCommit(root, message.trim())
      const line = summary.split('\n')[0] ?? 'committed'
      summaries.push(roots.length > 1 ? `${repoLabel(cwd ?? '', root)}: ${line}` : line)
    }
    setMessage('')
    setNote(summaries.join('\n') || 'committed')
  })

  const generate = async () => {
    if (!statuses.length) return
    setGenBusy(true)
    setNote(null)
    try {
      const staged = stagedFiles.length > 0
      const parts = await Promise.all(
        (staged ? stagedFiles : unstagedFiles).slice(0, 25).map(f => fs.gitFileDiffSide(f.root ?? cwd ?? '', f.rel ?? f.path, staged).catch(() => '')),
      )
      const diffText = parts.join('\n').slice(0, 24_000)
      if (!diffText.trim()) throw new Error('nothing to describe — stage some changes first')
      const res = await callApi(
        buildCfg(settings),
        'You write git commit messages. Reply with ONLY the message: an imperative-mood subject line under 65 characters; add a short body after a blank line only when the change genuinely needs explanation. No quotes, no markdown fences.',
        [{ role: 'user', content: `Write a commit message for this diff${staged ? '' : ' (unstaged working-tree changes)'}:\n\n${diffText}` }],
        [],
      )
      const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
      if (text) setMessage(text)
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setGenBusy(false)
    }
  }

  // no repository anywhere under the reviewed folder: there is no diff to
  // stage or commit, but the work is still reviewable — browse the whole
  // folder with the same rich viewer the terminal/chat explorer uses
  if (noRepo) {
    return (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', borderBottom: '1px solid var(--line)', flexShrink: 0, fontSize: 10.5, color: 'var(--dim)' }}>
          <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{cwd}</span>
          <span style={{ marginLeft: 'auto', flexShrink: 0, color: 'var(--amber)' }}>not a git repository — browsing files</span>
        </div>
        <FolderExplorer root={cwd ?? "~"} fs={fs} />
        {footer}
      </div>
    )
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '7px 10px', borderBottom: '1px solid var(--line)', flexShrink: 0 }}>
        {!showTurn && (
          <button className="icon-btn" aria-expanded={showFiles} title={showFiles ? 'Hide changed files' : 'Show changed files'}
            onClick={() => setShowFiles(v => !v)} style={{ width: 25, height: 25, borderRadius: 7 }}>
            <Icon paths={['M3 5h18v14H3z', 'M9 5v14', 'M5 9h2', 'M5 12h2']} size={14} stroke={1.7} />
          </button>
        )}
        <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: 'var(--dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {statuses.length === 1
            ? `${statuses[0].st.root} · ⎇ ${statuses[0].st.branch || 'detached'}`
            : statuses.length > 1 ? `${cwd} · ${statuses.length} repos` : cwd}
          {worktree ? ' · isolated worktree' : ''}
        </span>
        {turnDiff && <div role="radiogroup" aria-label="Changes to show" style={{ display: 'flex', gap: 2, background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 8, padding: 2, flex: 'none' }}>
          {([['all', 'All changes'], ['turn', 'Last turn · ' + turnDiff.files]] as const).map(([v, label]) => <button key={v} role="radio" aria-checked={scope === v}
            title={v === 'turn' ? 'Only what the agent changed in its last turn, from snapshots at its start and end' : 'Every uncommitted change in this folder'}
            onClick={() => setScope(v)} style={{ border: 'none', borderRadius: 6, padding: '2px 9px', fontSize: 11.5, cursor: 'pointer',
              background: scope === v ? 'var(--panel3)' : 'transparent', color: scope === v ? 'var(--text)' : 'var(--mut)' }}>{label}</button>)}
        </div>}
        <SplitDiffToggle split={sideBySide} onToggle={() => setSideBySide(v => !v)} />
        {!showTurn && <button
          className="icon-btn"
          title={viewMode === 'single'
            ? `Single-file view — click for a continuous scroll of all diffs${worktree ? ' (vs the worktree fork point)' : ''}`
            : 'All-files view — click for one file at a time'}
          onClick={() => {
            requests.current.edit++
            setJump(viewMode === 'single' && selected ? { key: sectionKey(selected) } : null)
            setViewMode(m => (m === 'single' ? 'all' : 'single'))
          }}
          style={{ width: 25, height: 25, borderRadius: 7, color: viewMode === 'all' ? 'var(--accent)' : undefined }}
        >
          {viewMode === 'all'
            ? <Icon paths={['M4 5h16', 'M4 9h16', 'M4 13h16', 'M4 17h16']} size={13} stroke={1.8} />
            : <Icon paths={['M5 4h14v16H5z', 'M9 9h6', 'M9 13h6']} size={13} stroke={1.7} />}
        </button>}
        {reviewKey && draft && <button className="open-btn" style={{ flex: 'none', padding: '4px 8px' }} title={draft.path + ' · ' + draft.text} onClick={async () => {
          if (draft.baseline === 'fork') setViewMode('all')
          else {
            const file = allRows.find(f => f.path === draft.path && f.staged === (draft.baseline === 'staged'))
            if (file && !await selectFile(file)) return
            if (file) setViewMode('single')
          }
          setScope('all')
          setJump({ key: draft.baseline === 'fork' ? `wt:${draft.path}` : `${draft.baseline === 'staged'}:${draft.path}`, draft: true })
          setSideBySide(false)
        }}>Draft · L{draft.line}</button>}
        {reviewKey && reviewComments.length > 0 && <>
          <button
            className="open-btn"
            title={reviewComments.map(c => `${c.path}:${c.line} ${c.text}`).join('\n')}
            onClick={async () => {
              try {
                const stale = await validateReview()
                if (stale) { setNote('Line changed · ' + stale.path + ' line ' + stale.line + '. Refresh and revise the comment.'); return }
                if (commentsFor(reviewKey) !== reviewComments) return
              } catch (err) { setNote('Could not verify review lines · ' + String(err)); return }
              const sent = await sendPrompt(agentId!, reviewPrompt(reviewComments), `Sent ${reviewComments.length} review comment${reviewComments.length > 1 ? 's' : ''}`)
              if (sent && commentsFor(reviewKey) === reviewComments) clearComments(reviewKey)
            }}
            style={{ flex: 'none', padding: '3px 10px', fontSize: 11.5, borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
          >
            Send {reviewComments.length} comment{reviewComments.length > 1 ? 's' : ''} to agent
          </button>
          <button className="icon-btn" title="Discard review comments" onClick={() => clearComments(reviewKey)} style={{ width: 25, height: 25, borderRadius: 7 }}>
            <Icon paths={['M6 6l12 12', 'M18 6L6 18']} size={11} stroke={2} />
          </button>
        </>}
        <button className="icon-btn" title="Refresh status" onClick={() => { void refresh() }} style={{ width: 25, height: 25, borderRadius: 7 }}>
          <Icon paths={['M21 12a9 9 0 11-2.6-6.4', 'M21 4v5h-5']} size={13} stroke={1.8} />
        </button>
      </div>

      {reviewKey && draft && missingDraftFile && <UnavailableDraft commentKey={reviewKey} draft={draft} />}
      {note && (!showFiles || showTurn) && <div role="status" style={{ padding: 8, fontSize: 12, color: 'var(--amber)', overflowWrap: 'anywhere' }}>{note}</div>}
      {showTurn ? <TurnChanges sections={turnSections} split={sideBySide} at={turnDiff!.at} /> :
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div style={{
          ...(fileColShare != null
            ? { flexBasis: `${fileColShare * 100}%`, flexGrow: 0, flexShrink: 1 }
            : { width: compact ? 200 : 280, maxWidth: 'max(150px, 46%)', flexShrink: 0 }),
          borderRight: '1px solid var(--line)', display: showFiles ? 'flex' : 'none', flexDirection: 'column', minHeight: 0,
          minWidth: fileColShare != null ? 150 : 0, background: 'var(--bg2)',
        }}>
          {error
            ? <div style={{ flex: 1, padding: 14, fontSize: 12, color: 'var(--red-soft)' }}>{error}</div>
            : <ChangeList staged={stagedFiles} changes={unstagedFiles} selected={selected} busy={busy}
                onSelect={selectFile} onToggle={toggle} onBulk={bulk} />}

          <div style={{ borderTop: '1px solid var(--line)', padding: 10, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 7 }}>
            <textarea
              value={message}
              onChange={e => setMessage(e.target.value)}
              placeholder="Commit message…"
              rows={3}
              style={{
                background: 'var(--bg)', border: '1px solid var(--line2)', borderRadius: 8, padding: '7px 9px',
                color: 'var(--text)', outline: 'none', resize: 'vertical', fontSize: 12, lineHeight: 1.5,
                fontFamily: 'var(--font-sans)',
              }}
            />
            {note && <div className="mono" style={{ fontSize: 10.5, color: 'var(--amber)', whiteSpace: 'pre-wrap', maxHeight: 60, overflowY: 'auto' }}>{note}</div>}
            <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
              <button
                className="open-btn"
                title={hasCreds(settings) ? `Draft a message from the ${stagedFiles.length ? 'staged' : 'unstaged'} diff` : 'Needs the Master Brain credentials (Settings)'}
                disabled={genBusy || !hasCreds(settings)}
                onClick={() => { void generate() }}
                style={{ flex: 'none', padding: '7px 11px', fontSize: 11.5, opacity: hasCreds(settings) ? 1 : 0.5 }}
              >
                {genBusy ? 'Drafting…' : '✨ Generate'}
              </button>
              <button
                className="approve-btn"
                disabled={busy || !message.trim() || stagedFiles.length === 0}
                onClick={commit}
                title={stagedFiles.length === 0 ? 'Stage files first' : `Commit ${stagedFiles.length} staged file${stagedFiles.length > 1 ? 's' : ''}`}
                style={{ flex: 1, padding: 7, fontSize: 12, opacity: busy || !message.trim() || stagedFiles.length === 0 ? 0.5 : 1 }}
              >
                {busy ? 'Working…' : `Commit${stagedFiles.length ? ` ${stagedFiles.length} file${stagedFiles.length > 1 ? 's' : ''}` : ''}`}
              </button>
            </div>
          </div>
        </div>
        {showFiles && <Divider dir="col" onRatio={r => { fileColSplitCache.set(cwd ?? '', r); setFileColShare(r) }} />}

        {viewMode === 'single' && editor ? (
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <div className="mono diff-file-header" style={{ minHeight: 32 }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{editor.path}</span> · editing
            </div>
            <CodeEditor
              path={editor.path}
              initial={editor.text}
              baseline={editor.baseline}
              onDocChange={text => setEditor(prev => prev?.path === editor.path ? { ...prev, text } : prev)}
              onSave={async text => {
                await fs.writeTextFile(editor.path, text)
                setEditor(prev => prev?.path === editor.path ? { ...prev, baseline: text } : prev)
                await refresh()
              }}
              onClose={() => { setEditor(null); void refresh() }}
            />
          </div>
        ) : files.length ? (
          <DiffViewer key={viewMode === 'single' ? files[0].key : 'all'} files={files} split={sideBySide}
            jump={jump} commentKey={reviewKey} comments={reviewComments} draft={draft}
            onEdit={viewMode === 'single' && selected?.status !== 'D' ? startEdit : undefined} />
        ) : (
          <div role="status" style={{ flex: 1, display: 'grid', placeItems: 'center', fontSize: 12, color: 'var(--dim)' }}>
            {error ? 'Could not load changes' : !statuses.length || (forkRoot && forkFiles == null) ? 'Loading changes…' : 'No changes'}
          </div>
        )}
      </div>}

      {footer}
    </div>
  )
}

/** The last turn's diff, every file in one scroll. Read-only: stage and
 *  comment from All changes, where lines stay current. */
function TurnChanges({ sections, split, at }: { sections: DiffSource[]; split: boolean; at: number }) {
  return <>
    <div style={{ padding: '8px 14px', fontSize: 11.5, color: 'var(--dim)', borderBottom: '1px solid var(--line)' }}>
      {sections.length ? `${sections.length} file${sections.length > 1 ? 's' : ''} changed in the turn that ended ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : 'The last turn changed no files.'}
    </div>
    <DiffViewer key={at} files={sections} split={split} />
  </>
}

/** Inline changes panel for one session (docked right or bottom of the pane):
 *  the shared workbench through the session's fs adapter, closing with a
 *  worktree merge bar when the session is isolated. `compact` slims the file
 *  column for narrow right-docked hosts. */
export function GitSidePanel({ agent, compact }: { agent: Agent; compact?: boolean }) {
  const fs = useMemo(() => sessionFs(agent.machine, agent.id), [agent.machine, agent.id])
  return (
    <GitWorkbench
      agentId={agent.kind !== 'chat' && (agent.status === 'running' || agent.status === 'needs') ? agent.id : undefined}
      cwd={agent.cwd}
      worktree={agent.worktree}
      fs={fs}
      compact={compact}
      turnDiff={agent.acpTurnDiff}
      turnOwner={agent.id}
      footer={agent.worktree ? <WorktreeMergeBar agent={agent} /> : undefined}
    />
  )
}

/** Full-size popup fallback for split layouts where the docked panel is too
 *  cramped: a modal shell around the same panel. */
export function GitPopup({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(4,5,8,.6)', zIndex: 48, display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '4vh 3vw' }}>
      <div onClick={e => e.stopPropagation()} style={{
        width: 1040, maxWidth: '100%', height: '86vh', display: 'flex', flexDirection: 'column',
        background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 15, boxShadow: '0 26px 70px rgba(0,0,0,.6)', overflow: 'hidden',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 15px', borderBottom: '1px solid var(--line)', flexShrink: 0 }}>
          <Icon paths={['M6 3v12', 'M6 15a3 3 0 103 3', 'M18 9a3 3 0 10-3-3', 'M18 9a9 9 0 01-9 9']} size={16} stroke={1.7} />
          <div className="grotesk" style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            Changes · {agent.name}
          </div>
          <button className="icon-btn" title="Close" onClick={onClose} style={{ width: 26, height: 26, borderRadius: 7 }}>
            <Icon paths={['M6 6l12 12', 'M18 6L6 18']} size={12} stroke={2} />
          </button>
        </div>
        <GitSidePanel agent={agent} />
      </div>
    </div>
  )
}
