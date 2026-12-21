import { useState } from 'react'
import type { Agent, GuiTask } from '../../core/types'
import { backgroundEntries } from './background-entries'
import { acpBackgroundStop, acpTaskStop, readTextFile } from '../../core/native'
import { guiError } from './acp-events'

const row = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12.5, color: 'var(--text2)' } as const
const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } as const
const dot = (on: boolean) => ({ width: 7, height: 7, borderRadius: 4, flex: 'none', background: on ? 'var(--accent)' : 'var(--faint)',
  animation: on ? 'cpulse 1.1s ease-in-out infinite' : undefined }) as const

export function BackgroundCard({ agent, Card }: { agent: Agent; Card: (p: { title: string; aside?: React.ReactNode; children: React.ReactNode }) => React.ReactNode }) {
  // Subagents have their own card above, where they open.
  const entries = backgroundEntries(agent).filter(e => !e.child)
  const [open, setOpen] = useState<string>()
  const [output, setOutput] = useState('')
  if (!entries.length) return null
  const live = entries.filter(e => e.live).length
  const show = async (task: GuiTask) => {
    if (open === task.id) { setOpen(undefined); return }
    setOpen(task.id)
    setOutput('Reading…')
    try {
      const text = await readTextFile(task.outputFile!)
      setOutput(text.split('\n').slice(-40).join('\n') || '(no output yet)')
    } catch (e) { setOutput(String(e)) }
  }
  return <Card title="BACKGROUND" aside={<span className="mono">{live ? live + ' running' : 'done'}</span>}>
    {entries.map(e => <div key={e.id} style={{ display: 'grid', gap: 4 }}>
      <div style={row} title={e.title}>
        <span style={dot(e.live)} />
        <span style={{ ...ellipsis, flex: 1, color: e.live ? 'var(--text2)' : 'var(--dim)' }}>{e.title}</span>
        <span style={{ fontSize: 10.5, color: 'var(--dim)', flex: 'none' }}>{e.kind}</span>
      </div>
      {e.detail && <div className="mono" style={{ ...ellipsis, fontSize: 11, color: 'var(--dim)', paddingLeft: 15 }}>{e.detail}</div>}
      {e.task && (e.task.outputFile || (e.live && e.task.canStop !== false)) && <div style={{ display: 'flex', gap: 10, paddingLeft: 15 }}>
        {e.task.outputFile && <button className="link-btn" style={{ fontSize: 11.5, color: 'var(--accent)' }} onClick={() => void show(e.task!)}>
          {open === e.task.id ? 'Hide output' : 'Output'}</button>}
        {e.live && e.task.canStop !== false && <button className="link-btn" style={{ fontSize: 11.5, color: 'var(--red-soft)' }}
          onClick={() => void (e.task!.stop ? acpBackgroundStop(agent.id, e.task!.stop) : acpTaskStop(agent.id, e.task!.id)).catch(err => guiError(agent.id, err))}>Stop</button>}
      </div>}
      {e.task && open === e.task.id && <pre className="mono" style={{ margin: 0, fontSize: 10.5, maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap',
        background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 6, padding: 6, color: 'var(--text2)' }}>{output}</pre>}
    </div>)}
  </Card>
}
