import { useState } from 'react'
import { worktreeCheck } from '../../core/native'

export function WorktreeCheck({ root }: { root: string }) {
  const [reports, setReports] = useState<string[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 12, padding: '6px 12px', color: 'var(--mut)' }}>
    <button className="open-btn" style={{ fontSize: 12, padding: '5px 9px' }} disabled={busy} onClick={async () => {
      setBusy(true); setReports([]); setError('')
      try { setReports(await worktreeCheck(root)) }
      catch (e) { setError(String(e)) }
      finally { setBusy(false) }
    }}>{busy ? 'Checking…' : 'Check for conflicts'}</button>
    {error && <span role="alert" style={{ color: 'var(--red-soft)' }}>{error}</span>}
    {reports.length > 0 && <span role="status">{reports.join(' · ')} · Checked again at merge</span>}
  </div>
}
