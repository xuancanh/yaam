// Extracted session controls for the mobile companion:
// - DecisionBar (pending/error-safe Approve/Deny banner)
// - SessionKeyBar (docked non-blocking terminal accessory bar with sticky Ctrl,
//   arrows, Backspace, font size -/+, and Copy/Select mode toggle)
import { memo, useEffect, useState } from 'react'
import { sendCommand } from './api'

const TERM_FONT_KEY = 'yaam-remote-term-font'

export function loadTermFont(): number {
  try {
    const n = Number(localStorage.getItem(TERM_FONT_KEY))
    return Number.isFinite(n) && n >= 8 && n <= 18 ? Math.round(n) : 11
  } catch { return 11 }
}

export function persistTermFont(size: number): number {
  const clamped = Math.max(8, Math.min(18, Math.round(size)))
  try { localStorage.setItem(TERM_FONT_KEY, String(clamped)) } catch { /* private mode */ }
  return clamped
}

/** A session waiting on the user: its question plus one-tap answers, right
 *  where you are reading (terminal or flow) instead of only as a banner. */
export const DecisionBar = memo(function DecisionBar({ id, text }: { id: string; text: string }) {
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => { setBusy(null); setErr('') }, [id, text])
  const act = (which: 'approve' | 'deny') => {
    if (busy) return
    setBusy(which)
    setErr('')
    void sendCommand({ kind: which === 'approve' ? 'prompt_approve' : 'prompt_deny', id })
      .catch(e => { setErr(e instanceof Error ? e.message : 'Failed to send'); setBusy(null) })
  }
  return (
    <div className="decisionbar">
      <div className="dtext">⚠ {text}</div>
      {err && <div className="warn" style={{ margin: 0 }}>{err}</div>}
      <div className="dbtns">
        <button className="btn primary" disabled={busy !== null} onClick={() => act('approve')}>{busy === 'approve' ? 'Sending…' : 'Approve'}</button>
        <button className="btn ghost" disabled={busy !== null} onClick={() => act('deny')}>{busy === 'deny' ? 'Sending…' : 'Deny'}</button>
      </div>
    </div>
  )
})

/** Docked, non-blocking terminal accessory bar rendered above the composer. */
export const SessionKeyBar = memo(function SessionKeyBar({ sessionId, copyMode, onToggleCopy, fontSize, onFontDelta }: {
  sessionId: string
  copyMode: boolean
  onToggleCopy: () => void
  fontSize: number
  onFontDelta: (d: number) => void
}) {
  const [ctrl, setCtrl] = useState(false)
  const key = (name: string) => { void sendCommand({ kind: 'session_key', id: sessionId, text: name }).catch(() => {}) }
  const ctrlKey = (ch: string) => {
    setCtrl(false)
    key(`ctrl+${ch}`)
  }
  return (
    <div className="keybar" role="toolbar" aria-label="Terminal keys">
      {ctrl ? (
        <>
          <button className="wide on" onClick={() => setCtrl(false)}>Ctrl</button>
          {(['c', 'd', 'z', 'l', 'r', 'a', 'e'] as const).map(ch => (
            <button key={ch} className="wide" onClick={() => ctrlKey(ch)}>^{ch.toUpperCase()}</button>
          ))}
        </>
      ) : (
        <>
          <button onClick={() => key('esc')}>Esc</button>
          <button className="wide" onClick={() => setCtrl(true)}>Ctrl</button>
          <button className="wide" onClick={() => key('ctrl+c')}>^C</button>
          <button onClick={() => key('tab')}>Tab</button>
          <button className="wide" onClick={() => key('shift+tab')}>⇧Tab</button>
          <button onClick={() => key('left')} aria-label="Left">←</button>
          <button onClick={() => key('up')} aria-label="Up">↑</button>
          <button onClick={() => key('down')} aria-label="Down">↓</button>
          <button onClick={() => key('right')} aria-label="Right">→</button>
          <button className="wide" onClick={() => key('enter')}>⏎</button>
          <button onClick={() => key('backspace')} aria-label="Backspace">⌫</button>
          <button onClick={() => key('1')}>1</button>
          <button onClick={() => key('2')}>2</button>
          <button onClick={() => key('3')}>3</button>
          <button className={copyMode ? 'wide on' : ''} onClick={onToggleCopy} aria-pressed={copyMode}>{copyMode ? 'Done' : 'Copy'}</button>
          <button onClick={() => onFontDelta(-1)} disabled={fontSize <= 8} aria-label="Smaller font">A−</button>
          <button onClick={() => onFontDelta(1)} disabled={fontSize >= 18} aria-label="Larger font">A+</button>
        </>
      )}
    </div>
  )
})
