import { useEffect, useMemo, useState } from 'react'
import { useActions, useConductorSelector } from '../../store'
import { WorktreeCheck } from '../session/WorktreeCheck'
import { DiffViewer, SplitDiffToggle } from '../session/DiffViewer'
import { snapshotSources } from '../session/diff-model'
import type { DiffSource } from '../session/diff-model'
import { worktreeDiff } from '../../core/native'
import { multiRepoDiff } from '../../shared/git-repos'
import type { BoardTask } from '../../core/types'
import { IC, Icon } from '../../components/ui'

// Review queue: the modal behind a review-column card. Shows what the task
// actually changed — per-repo worktree diffs for isolated tasks, or the
// working-tree diff of the task folder otherwise — and closes the loop:
// Approve merges the worktree back (and cleans it up) before moving the card
// to done; Request changes bounces it to progress with the reviewer's comment
// as the watcher's next instruction.

interface RepoDiffView {
  name: string
  diff: string
  error?: string | null
}

export function ReviewPanel({ task, onClose }: { task: BoardTask; onClose: () => void }) {
  // just the worktree root, not the whole agents array (which changes on
  // every output flush)
  const worktreeRoot = useConductorSelector(x => (task.agentIds ?? [])
    .map(aid => x.agents.find(a => a.id === aid)?.worktree?.root)
    .find(Boolean))
  const { approveTaskReview, rejectTaskReview } = useActions()
  const [diffs, setDiffs] = useState<RepoDiffView[] | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [mergeErr, setMergeErr] = useState<string | null>(null)
  const [split, setSplit] = useState(false)

  useEffect(() => {
    let live = true
    setDiffs(null)
    setLoadErr(null)
    const load = async () => {
      try {
        if (worktreeRoot) {
          const res = await worktreeDiff(worktreeRoot)
          if (live) setDiffs(res)
        } else if (task.cwd) {
          // the task folder may itself be a folder of repos — diff each one
          const repos = await multiRepoDiff(task.cwd)
          if (live) setDiffs(repos.map(r => ({ name: r.name || task.cwd!, diff: r.diff })))
        } else {
          if (live) setLoadErr('This task has no worktree and no working folder — nothing to diff.')
        }
      } catch (e) {
        if (live) setLoadErr(e instanceof Error ? e.message : String(e))
      }
    }
    void load()
    return () => { live = false }
  }, [task.id, task.cwd, worktreeRoot])

  const approve = async () => {
    setBusy(true)
    setMergeErr(null)
    const err = await approveTaskReview(task.id)
    setBusy(false)
    if (err) setMergeErr(err)
    else onClose()
  }

  const reject = () => {
    rejectTaskReview(task.id, comment)
    onClose()
  }

  const files = useMemo(() => (diffs ?? []).flatMap((repo, _, repos): DiffSource[] => {
    // multiRepoDiff returns a per-repo failure as text, worktreeDiff as an error field.
    const error = repo.error || (repo.diff.startsWith('error: ') ? repo.diff : undefined)
    if (error) return [{ key: 'error:' + repo.name, path: repo.name, error }]
    const sections = snapshotSources(repo.diff, repos.length > 1 ? repo.name + '/' : '')
    if (sections.length || repos.length === 1) return sections
    return [{ key: 'clean:' + repo.name, path: repo.name, diff: '' }]
  }), [diffs])
  const changedFiles = files.filter(file => file.diff).length

  return (
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(4,5,8,.6)', zIndex: 48, display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '5vh 4vw' }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          width: 940, maxWidth: '100%', height: 'min(780px, 90vh)', display: 'flex', flexDirection: 'column',
          background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 15, boxShadow: '0 26px 70px rgba(0,0,0,.6)', overflow: 'hidden',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '13px 16px', borderBottom: '1px solid var(--line)' }}>
          <span style={{ width: 9, height: 9, borderRadius: 3, background: '#FFB020', flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="grotesk" style={{ fontSize: 14.5, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              Review · {task.title}
            </div>
            <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
              {worktreeRoot ? `worktree ${worktreeRoot}` : task.cwd ? `working tree ${task.cwd}` : 'no folder'}
              {diffs ? ` · ${changedFiles} file${changedFiles === 1 ? '' : 's'} changed` : ''}
            </div>
          </div>
          {changedFiles > 0 && <SplitDiffToggle split={split} onToggle={() => setSplit(v => !v)} />}
          <button className="icon-btn" title="Close" onClick={onClose} style={{ width: 26, height: 26 }}>
            <Icon paths={IC.close} size={12} stroke={2} />
          </button>
        </div>

        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg3)' }}>
          {worktreeRoot && <div style={{ maxHeight: '35%', overflowY: 'auto' }}>
            <WorktreeCheck key={worktreeRoot} root={worktreeRoot} />
          </div>}
          {loadErr ? (
            <div role="alert" style={{ padding: 18, fontSize: 12.5, color: 'var(--red-soft)' }}>{loadErr}</div>
          ) : files.length ? (
            <DiffViewer key={task.id} files={files} split={split} />
          ) : (
            <div role="status" style={{ padding: 18, fontSize: 12.5, color: 'var(--dim)' }}>{diffs ? 'No changes' : 'Loading diff…'}</div>
          )}
        </div>

        {mergeErr && (
          <div className="mono" style={{ padding: '9px 16px', fontSize: 11, color: 'var(--red-soft)', borderTop: '1px solid var(--line)', whiteSpace: 'pre-wrap', maxHeight: 110, overflowY: 'auto' }}>
            {mergeErr}
          </div>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', padding: '12px 16px', borderTop: '1px solid var(--line)' }}>
          <textarea
            value={comment}
            onChange={e => setComment(e.target.value)}
            placeholder="Feedback for “Request changes” — sent to the task's watcher…"
            rows={2}
            style={{
              flex: 1, background: 'var(--bg)', border: '1px solid var(--line2)', borderRadius: 9,
              padding: '8px 11px', color: 'var(--text)', outline: 'none', fontSize: 12.5, resize: 'vertical',
              fontFamily: 'var(--font-sans)',
            }}
          />
          <button className="deny-btn" style={{ padding: '9px 16px', flexShrink: 0 }} onClick={reject} disabled={busy}>
            Request changes
          </button>
          <button
            className="approve-btn"
            style={{ padding: '9px 18px', flexShrink: 0, opacity: busy ? 0.6 : 1 }}
            onClick={() => { void approve() }}
            disabled={busy}
            title={worktreeRoot ? 'Commit + merge each repo back into its original checkout, then move to done' : 'Move to done (changes were made in place)'}
          >
            {busy ? 'Merging…' : worktreeRoot ? 'Approve & merge' : 'Approve'}
          </button>
        </div>
      </div>
    </div>
  )
}
