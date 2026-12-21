import { useEffect, useState } from 'react'
import { cliSkillInstall, cliSkillStatus } from '../../core/native'
import type { SkillInstall } from '../../core/native'

/** The `yaam` command agents use, and its skill for Claude Code and Codex. */
export function AgentSkillRow() {
  const [status, setStatus] = useState<SkillInstall[] | null>(null)
  const [note, setNote] = useState('')
  useEffect(() => { void cliSkillStatus().then(setStatus) }, [])
  const current = !!status?.length && status.every(s => s.current)
  const stale = !!status?.some(s => s.installed && !s.current)
  const install = () => {
    setNote('')
    void cliSkillInstall()
      .then(paths => { setNote('Installed in ' + paths.map(p => p.replace(/^.*?\/\.(claude|codex)\//, '~/.$1/')).join(' and ')); return cliSkillStatus() })
      .then(s => { if (s) setStatus(s) })
      .catch(e => setNote(String(e)))
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '14px 0', borderBottom: '1px solid var(--line-soft)' }}>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600 }}>The <span className="mono">yaam</span> command</div>
        <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: 2 }}>
          Every session YAAM launches can run <span className="mono">yaam</span> to report its state, ask you a question and finish its task
          (<span className="mono">yaam done</span>). With the setting above it can also coordinate sessions and the board. Install its guide as a
          skill so Claude Code and Codex use it; <span className="mono">yaam skill</span> prints it for any other agent.
        </div>
        {note && <div style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 4 }}>{note}</div>}
      </div>
      <button className="open-btn" style={{ flex: 'none', padding: '5px 12px', fontSize: 12 }} disabled={current} onClick={install}>
        {current ? 'Skill installed' : stale ? 'Update skill' : 'Install skill'}
      </button>
    </div>
  )
}
