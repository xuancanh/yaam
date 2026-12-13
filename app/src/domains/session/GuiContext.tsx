import { useRef, useState } from 'react'
import type { Agent, GuiAttachment } from '../../core/types'
import { useConductorSelector } from '../../store'
import { pickFiles } from '../../core/native'
import { addGuiContext, guiError } from './acp-events'
import { excerptAttachment, fileAttachment, screenshotAttachment } from './gui-context'

const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 } as const
const button = { flex: 'none', padding: '4px 9px', fontSize: 12 }
const field = { ...button, minWidth: 0, background: 'var(--bg)', border: '1px solid var(--line2)', color: 'var(--text)', borderRadius: 7 }
const preview = { fontSize: 12, maxHeight: 150, overflow: 'auto', whiteSpace: 'pre-wrap', background: 'var(--bg)', padding: 9, borderRadius: 7, margin: 0 } as const

function References({ agent, add }: { agent: Agent; add: (item: GuiAttachment) => void }) {
  const peers = useConductorSelector(s => s.agents.filter(a => a.id !== agent.id && a.acp && !a.archived &&
    (a.workspaceId ?? s.activeWorkspace) === s.activeWorkspace), (a, b) => a.length === b.length && a.every((v, i) => b[i] === v))
  const choices = [agent, ...peers].flatMap(source => (source.acpFeed ?? []).filter(item =>
    source.id === agent.id ? item.kind === 'tool' && item.detail : item.kind === 'assistant'
  ).slice(-12).reverse().map(item => ({ source, item })))
  if (!choices.length) return null
  return <select style={{ ...field, flex: '0 1 200px' }} aria-label="Attach output or message" value="" onChange={e => {
    const choice = choices.find(c => c.item.id === e.target.value)
    if (choice) add(excerptAttachment(choice.source, choice.item))
  }}>
    <option disabled value="">Output or reply…</option>
    {choices.map(({ source, item }) => <option key={item.id} value={item.id}>
      {source.id === agent.id ? '' : source.name + ' · '}{item.text.slice(0, 80)}
    </option>)}
  </select>
}

function RangeEditor({ agent, file, replace }: { agent: Agent; file: Extract<GuiAttachment, { kind: 'file' }>; replace: (next: GuiAttachment) => void }) {
  const [start, setStart] = useState(file.start)
  const [end, setEnd] = useState(file.end)
  const apply = () => void fileAttachment(agent.cwd ?? '', file.path, start, end).then(replace).catch(err => guiError(agent.id, err))
  return <div style={row}>
    Lines
    <input aria-label="First line" style={{ ...field, width: 64 }} type="number" min={1} value={start || ''} onChange={e => setStart(Number(e.target.value))} />
    to
    <input aria-label="Last line" style={{ ...field, width: 64 }} type="number" min={start} value={end || ''} onChange={e => setEnd(Number(e.target.value))}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); apply() } }} />
    of {file.total}
    <button className="open-btn" style={button} title="Reload these lines" onClick={apply}>Apply</button>
  </div>
}

/** Attachment tray above the composer: pickers when open, chips and a preview
 * of the selected attachment once anything is attached. */
export function GuiContext({ agent, open, disabled }: { agent: Agent; open: boolean; disabled: boolean }) {
  const [selected, setSelected] = useState<string>()
  const [collapsed, setCollapsed] = useState<string>()
  const fileInput = useRef<HTMLInputElement>(null)
  const attachments = agent.acpLive?.context ?? []
  // Preview the chosen attachment, else the newest. Collapsing hides only that one.
  const shown = attachments.find(a => a.id === selected) ?? attachments.at(-1)
  const active = shown?.id === collapsed ? undefined : shown
  const add = (items: GuiAttachment[], replaced?: string) => {
    try {
      addGuiContext(agent, items, replaced)
      if (items[0]) setSelected(items[0].id)
    } catch (err) { guiError(agent.id, err) }
  }
  const toggle = (item: GuiAttachment) => {
    if (active === item) { setCollapsed(item.id); return }
    setSelected(item.id)
    setCollapsed(undefined)
  }
  if (!open && !attachments.length) return null
  return <fieldset disabled={disabled} style={{ margin: 0, padding: '0 0 8px', border: 0, minWidth: 0, display: 'grid', gap: 8, fontSize: 12, color: 'var(--mut)' }}>
    {open && <div style={row}>
      <button className="open-btn" style={button} onClick={async () => {
        try {
          const files = await pickFiles()
          if (files.length) add(await Promise.all(files.map(path => fileAttachment(agent.cwd ?? '', path))))
        } catch (err) { guiError(agent.id, err) }
      }}>Files…</button>
      {agent.acpLive?.images && <button className="open-btn" style={button} title="Or paste an image into the message" onClick={() => fileInput.current?.click()}>Image…</button>}
      <input type="file" accept="image/png,image/jpeg,image/webp" ref={fileInput} hidden onChange={e => {
        const file = e.target.files?.[0]
        if (file) void screenshotAttachment(file).then(image => add([image])).catch(err => guiError(agent.id, err))
        e.target.value = ''
      }} />
      <References agent={agent} add={item => add([item])} />
    </div>}
    {!!attachments.length && <div style={row}>
      {attachments.map(item => <span key={item.id} style={{ ...row, gap: 0, flexWrap: 'nowrap', maxWidth: '100%', borderRadius: 7,
        background: item === active ? 'var(--accent-soft)' : 'var(--panel2)' }}>
        <button className="open-btn" title={item.label} aria-expanded={active === item} onClick={() => toggle(item)}
          style={{ ...button, border: 0, background: 'transparent', maxWidth: 230, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</button>
        <button className="open-btn" style={{ ...button, border: 0, background: 'transparent', paddingLeft: 2 }} aria-label={'Remove ' + item.label}
          onClick={() => add([], item.id)}>×</button>
      </span>)}
    </div>}
    {active?.kind === 'file' && <RangeEditor key={active.id} agent={agent} file={active} replace={next => add([next], active.id)} />}
    {active && (active.kind === 'image'
      ? <img alt={active.label} src={'data:' + active.mime + ';base64,' + active.data} style={{ maxWidth: '100%', maxHeight: 220, objectFit: 'contain', borderRadius: 7, justifySelf: 'start' }} />
      : <pre className="mono" style={preview}>{active.text}</pre>)}
  </fieldset>
}
