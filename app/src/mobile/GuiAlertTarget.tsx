import { useEffect, useState } from 'react'
import type { RemoteSnapshot } from '../domains/remote/snapshot'
import { getMobileState } from './store'
import { sendCommand } from './api'

export function GuiAlertTarget({ target, id, online, leave }: {
  target?: RemoteSnapshot['workspaces'][number]
  id: string
  online: boolean
  leave: () => void
}) {
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => {
      setWaiting(false)
      setError('No confirmation. Check whether this session still belongs to the workspace.')
    }, 15000)
    return () => clearTimeout(timer)
  }, [waiting])
  const open = async () => {
    const now = getMobileState()
    if (!target || waiting || !now.online || !now.snap?.workspaces.some(w =>
      w.id === target.id && w.windowed === target.windowed)) return
    setWaiting(true)
    setError('')
    try {
      // Delivery alone proves nothing. Wait for the host's workspace snapshot.
      await sendCommand({ kind: 'workspace_switch', id: target.id, agent_id: id, text: now.snap.workspaceId, ok: !!target.windowed })
    } catch {
      setWaiting(false)
      setError('Could not confirm the switch. Check your connection and try again.')
    }
  }

  return <div className="pairwrap">
    {target ? <>
      <h2 style={{ overflowWrap: 'anywhere' }}>Open session in {target.name}?</h2>
      <p>This also switches the workspace on your desktop.{target.windowed &&
        ' Its separate window will close and return to the main window.'}</p>
      <button className="btn accent" disabled={waiting || !online} onClick={() => void open()}>Switch workspace and open</button>
      {waiting && <p role="status">Waiting for desktop…</p>}
      {error && <p role="alert">{error}</p>}
    </> : <p role="status">This session is no longer available in its original workspace.</p>}
    <button className="btn ghost" onClick={leave}>Back to agents</button>
  </div>
}
