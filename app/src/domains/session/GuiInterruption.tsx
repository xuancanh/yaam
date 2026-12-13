import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { confirmAction } from '../../components/Confirm'
import type { Agent } from '../../core/types'
import { endCancellingAgent } from '../../core/native'
import { useAppStore } from '../../core/store'
import { isDetachedAgent } from '../workspace/state'
import { guiError, reviewInterrupted } from './acp-events'

const style = { fontSize: 12, color: 'var(--mut)', padding: 10, border: '1px solid var(--line2)', borderRadius: 10 }
const button = { fontSize: 12, padding: '6px 11px' }

export function WaitingForStop({ agent }: { agent: Agent }) {
  const { connection, turnId } = agent.acpLive ?? {}
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [slow, setSlow] = useState(false)
  const [ending, setEnding] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 10000)
    return () => window.clearTimeout(timer)
  }, [])
  if (!slow || !connection || turnId == null) return null
  const current = () => {
    const state = useAppStore.getState()
    if (!mounted.current || isDetachedAgent(state, agent) || (agent.workspaceId ?? state.activeWorkspace) !== state.activeWorkspace) return false
    const live = state.agents.find(a => a.id === agent.id && !a.archived)?.acpLive
    return live?.connection === connection && live.turnId === turnId && live.cancelling
  }
  async function end() {
    if (!connection || turnId == null || !current()) return
    const ok = await confirmAction({
      title: 'End the agent process?',
      detail: agent.name + ' did not confirm the stop. Ending the process may leave partial changes.',
      confirmLabel: 'End process',
    })
    if (!ok || !current()) return
    setEnding(true)
    try { await endCancellingAgent(agent.id, connection, turnId) }
    catch (err) {
      if (current()) guiError(agent.id, err)
      setEnding(false)
    }
  }
  return <div style={style}>
    <div role="status">Still stopping. Keep waiting or end the process.</div>
    <button className="deny-btn" style={{ ...button, marginTop: 8 }} disabled={ending} onClick={() => void end()}>
      {ending ? 'Ending…' : 'End process'}
    </button>
  </div>
}

export function InterruptedQueue({ agent, onRestore }: { agent: Agent; onRestore: () => void }) {
  const entries = agent.acpLive?.interruptedQueue
  if (!entries?.length) return null
  return <div style={style}>
    Unsent after the agent stopped
    {entries.map((entry, i) => <div key={i} style={{ marginTop: 6 }}>
      <details>
        <summary style={{ cursor: 'pointer' }}>{entry.text.slice(0, 80)}{entry.uncertain ? ' · may have been sent' : ''}</summary>
        <div style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{entry.text}</div>
      </details>
      <button className="open-btn" disabled={!!agent.acpDraft || !!agent.acpLive?.context?.length}
        style={button} title={entry.hadContext ? 'Attachments are not restored' : undefined} onClick={() => { reviewInterrupted(agent, i, true); onRestore() }}>Restore</button>
      <button className="open-btn" style={button} onClick={() => reviewInterrupted(agent, i, false)}>Discard</button>
    </div>)}
  </div>
}
