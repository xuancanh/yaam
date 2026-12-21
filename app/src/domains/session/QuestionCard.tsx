import { useEffect, useRef, useState } from 'react'
import type { GuiQuestion } from '../../core/types'
import { acpAnswerQuestion, openExternal } from '../../core/native'
import { answered, type QuestionAnswer } from './gui-question'
import { guiError } from './acp-events'

const card = { background: 'var(--panel)', border: '1px solid var(--accent-border)', borderRadius: 12, padding: '12px 14px', display: 'grid', gap: 12 } as const
const optionStyle = (on: boolean) => ({
  display: 'grid', gridTemplateColumns: '18px 1fr', gap: 8, alignItems: 'start', textAlign: 'left' as const, width: '100%',
  padding: '8px 10px', borderRadius: 9, cursor: 'pointer', fontSize: 13,
  background: on ? 'var(--accent-soft)' : 'var(--panel2)', border: `1px solid ${on ? 'var(--accent-border)' : 'var(--line2)'}`, color: 'var(--text)',
})

/** A question the agent is waiting on, answered with pickers like the CLI.
 * One single-choice question answers on click (or its number key). */
export function QuestionCard({ agentId, question, onDone }: { agentId: string; question: GuiQuestion; onDone: () => void }) {
  const [answer, setAnswer] = useState<QuestionAnswer>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const quick = question.fields.length === 1 && question.fields[0].kind === 'single' && !question.fields[0].other
  useEffect(() => { box.current?.focus() }, [question.requestId])
  const send = (value: QuestionAnswer | null) => {
    setSending(true)
    acpAnswerQuestion(agentId, question.requestId, value).then(onDone, err => { setSending(false); guiError(agentId, err) })
  }
  const final = () => {
    const out: QuestionAnswer = { ...answer }
    for (const [id, text] of Object.entries(other)) if (text.trim() && !out[id]) out[id] = text.trim()
    return out
  }
  const who = question.from ? question.from + ' asks' : question.server ? question.server + ' asks' : undefined
  if (question.source === 'url') {
    // An MCP server needs you on a web page (sign-in, consent), then says go on.
    return <div ref={box} role="group" aria-label={(who ?? 'The agent') + ': open a link'} tabIndex={-1} style={{ ...card, outline: 'none' }}>
      {who && <div style={{ fontSize: 11.5, color: 'var(--dim)', fontWeight: 600 }}>{who}</div>}
      <div style={{ fontWeight: 600, fontSize: 13.5 }}>{question.message || 'Open this link to continue.'}</div>
      <div className="mono" style={{ fontSize: 11.5, color: 'var(--mut)', overflowWrap: 'anywhere' }}>{question.url}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button className="link-btn" style={{ fontSize: 12.5, color: 'var(--accent)' }} onClick={() => void openExternal(question.url!)}>Open link</button>
        <span style={{ flex: 1 }} />
        <button className="deny-btn" style={{ padding: '6px 12px', fontSize: 12.5 }} disabled={sending} onClick={() => send(null)}>Decline</button>
        <button className="approve-btn" style={{ padding: '6px 14px', fontSize: 12.5 }} disabled={sending} onClick={() => send({})}>Done</button>
      </div>
    </div>
  }
  return <div ref={box} role="group" aria-label={who ? 'Question · ' + who : 'Question from the agent'} tabIndex={-1} style={{ ...card, outline: 'none' }}
    onKeyDown={e => {
      const f = question.fields[0]
      const pick = quick && !e.metaKey && !e.ctrlKey && !e.altKey ? f.options?.[Number(e.key) - 1] : undefined
      if (pick && !sending && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); send({ [f.id]: pick.value }) }
    }}>
    {who && <div style={{ fontSize: 11.5, color: 'var(--dim)', fontWeight: 600 }}>{who}</div>}
    {question.message && <div style={{ fontWeight: 600, fontSize: 13.5 }}>{question.message}</div>}
    {question.fields.map(f => <div key={f.id} style={{ display: 'grid', gap: 7 }}>
      <div>
        <div style={{ fontSize: 13.5, fontWeight: question.message ? 500 : 600, color: 'var(--text)' }}>{f.title}{f.required && question.fields.length > 1 ? ' *' : ''}</div>
        {f.description && <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: 2 }}>{f.description}</div>}
      </div>
      {(f.kind === 'single' || f.kind === 'multi') && <div role={f.kind === 'single' ? 'radiogroup' : 'group'} aria-label={f.title} style={{ display: 'grid', gap: 6 }}>
        {f.options?.map((o, i) => {
          const value = answer[f.id]
          const on = f.kind === 'multi' ? Array.isArray(value) && value.includes(o.value) : value === o.value
          return <button key={o.value} type="button" role={f.kind === 'single' ? 'radio' : 'checkbox'} aria-checked={on} disabled={sending}
            style={optionStyle(on)} onClick={() => {
              if (quick) { send({ [f.id]: o.value }); return }
              setAnswer(cur => {
                if (f.kind === 'single') return { ...cur, [f.id]: o.value }
                const list = Array.isArray(cur[f.id]) ? cur[f.id] as string[] : []
                return { ...cur, [f.id]: list.includes(o.value) ? list.filter(v => v !== o.value) : [...list, o.value] }
              })
            }}>
            <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', paddingTop: 2 }}>{f.kind === 'multi' ? (on ? '☑' : '☐') : i + 1}</span>
            <span><span style={{ fontWeight: 500 }}>{o.label}</span>{o.description && <span style={{ display: 'block', fontSize: 12, color: 'var(--mut)', marginTop: 1 }}>{o.description}</span>}</span>
          </button>
        })}
        {f.other && <input aria-label={f.title + ' · other'} placeholder="Other…" value={other[f.id] ?? ''} disabled={sending}
          onChange={e => { setOther(cur => ({ ...cur, [f.id]: e.target.value })); setAnswer(cur => { const next = { ...cur }; delete next[f.id]; return next }) }}
          style={{ padding: '7px 10px', fontSize: 13, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--line2)', borderRadius: 8 }} />}
      </div>}
      {f.kind === 'text' && <input aria-label={f.title} type={f.secret ? 'password' : 'text'} value={String(answer[f.id] ?? '')} disabled={sending}
        onChange={e => setAnswer(cur => ({ ...cur, [f.id]: e.target.value }))}
        style={{ padding: '7px 10px', fontSize: 13, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--line2)', borderRadius: 8 }} />}
      {f.kind === 'number' && <input aria-label={f.title} type="number" value={answer[f.id] === undefined ? '' : String(answer[f.id])} disabled={sending}
        onChange={e => setAnswer(cur => ({ ...cur, [f.id]: e.target.value === '' ? '' : Number(e.target.value) }))}
        style={{ width: 140, padding: '7px 10px', fontSize: 13, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--line2)', borderRadius: 8 }} />}
      {f.kind === 'boolean' && <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
        <input type="checkbox" checked={answer[f.id] === true} disabled={sending} onChange={e => setAnswer(cur => ({ ...cur, [f.id]: e.target.checked }))} /> Yes
      </label>}
    </div>)}
    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
      {quick && <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>Press a number to answer</span>}
      <span style={{ flex: 1 }} />
      <button className="deny-btn" style={{ padding: '6px 12px', fontSize: 12.5 }} disabled={sending} onClick={() => send(null)}>Skip</button>
      {!quick && <button className="approve-btn" style={{ padding: '6px 14px', fontSize: 12.5 }} disabled={sending || !answered(question, final())} onClick={() => send(final())}>Answer</button>}
    </div>
  </div>
}
