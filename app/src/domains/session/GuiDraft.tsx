import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Agent } from '../../core/types'
import { useActions, useConductorSelector, shallowEqual } from '../../store'
import { dispatch } from '../../core/store'
import { guiInstalled, isTauri, pickFolder } from '../../core/native'
import { ContextMenu } from '../../components/ContextMenu'
import { Icon } from '../../components/ui'
import { setGuiDraft } from './acp-events'
import { GuiMcpPicker } from './GuiMcpPicker'
import { InstallAdapter } from './InstallAdapter'
import { GuiLookButton } from './GuiLookMenu'
import { recentCwdsFor } from './recent-cwds'
import { guiSurfaceProps, useGuiLook } from './gui-look'
import { draftBlocker, threadAgents, withDraftAgent, withDraftFolder, withDraftMachine, type DraftChoices } from './thread-draft'

const FOLDER_ICON = ['M3 7a2 2 0 012-2h4l2 2h9a1 1 0 011 1v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z']
const BRANCH_ICON = ['M6 3v12', 'M6 15a3 3 0 103 3', 'M18 9a3 3 0 10-3-3', 'M18 9a9 9 0 01-9 9']
const SHIELD_ICON = ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z']
const SERVER_ICON = ['M4 5h16v6H4z', 'M4 13h16v6H4z', 'M8 8h.01', 'M8 16h.01']

function update(id: string, change: (a: Agent) => Agent) {
  dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id && a.guiDraft ? change(a) : a) }))
}
const choose = (id: string, patch: Partial<DraftChoices>) => update(id, a => ({ ...a, guiDraft: { ...a.guiDraft, ...patch } }))

/** A chip that opens a menu or toggles a choice. */
function Chip({ icon, label, title, pressed, color, onClick }: {
  icon?: string[]; label: ReactNode; title: string; pressed?: boolean; color?: string; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void
}) {
  return <button type="button" className="gui-chip" title={title} aria-pressed={pressed} onClick={onClick}
    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 8, fontSize: 12.5, border: '1px solid transparent',
      background: pressed ? 'var(--accent-soft)' : 'transparent', color: pressed ? 'var(--accent)' : 'var(--text2)', cursor: 'pointer', maxWidth: 260, minWidth: 0 }}>
    {color && <span style={{ width: 8, height: 8, borderRadius: 4, background: color, flex: 'none' }} />}
    {icon && <Icon size={13} stroke={1.7} paths={icon} />}
    <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
  </button>
}

/** A thread before its agent runs. Pick the agent and folder in place, type
 * the task, and the first message starts everything. */
export function GuiDraft({ agent: initial }: { agent: Agent }) {
  const { startThread } = useActions()
  // The pane's copy skips some field changes; the draft text needs every keystroke.
  const agent = useConductorSelector(x => x.agents.find(a => a.id === initial.id)) ?? initial
  const s = useConductorSelector(x => ({ agentTypes: x.agentTypes, settings: x.settings, agents: x.agents }), shallowEqual)
  const { id, cwd = '', guiDraft = {} } = agent
  const draft = agent.acpDraft ?? ''
  const types = threadAgents(s.agentTypes)
  const type = types.find(t => t.id === agent.typeId)
  const [menu, setMenu] = useState<{ kind: 'agent' | 'folder' | 'machine'; x: number; y: number }>()
  const machines = (s.settings.machines ?? []).filter(m => m.host?.trim() && m.user?.trim())
  const remote = agent.machine
  const [path, setPath] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  const look = useGuiLook()
  const shell = s.settings.shell || 'zsh'
  const executable = (agent.cmd ?? '').trim().split(/\s+/)[0]
  const [missing, setMissing] = useState('')
  useEffect(() => {
    if (!isTauri || agent.machine || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(executable)) return
    let live = true
    guiInstalled(executable, shell).then(ok => { if (live) setMissing(ok ? '' : executable) }, () => {})
    return () => { live = false }
  }, [executable, shell, agent.machine])
  useLayoutEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight + 2, 240) + 'px'
  }, [draft])
  useEffect(() => {
    const el = field.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
    el.scrollTop = el.scrollHeight
  }, [])
  const blocked = draftBlocker(agent)
  const startError = agent.log.at(-1)?.t === 'err' ? agent.log.at(-1)!.x : undefined
  const send = () => {
    if (blocked || !draft.trim()) return
    if (startThread(id, draft)) setGuiDraft(id, '')
  }
  const open = (kind: 'agent' | 'folder' | 'machine') => (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    setPath('')
    setMenu({ kind, x: r.left, y: r.bottom + 6 })
  }
  const close = () => { setMenu(undefined); field.current?.focus({ preventScroll: true }) }
  const setFolder = (dir: string) => { if (dir.trim()) update(id, a => withDraftFolder(a, dir)); close() }
  const recent = recentCwdsFor(s.settings, s.agents.filter(a => !a.guiDraft), agent.machineId, 8)
  const folder = cwd.split('/').filter(Boolean).at(-1) || cwd

  const surface = guiSurfaceProps(agent.paneTheme ? { ...look, theme: agent.paneTheme } : look)
  return <div {...surface} style={{ ...surface.style, overflow: 'auto', flexDirection: 'column', padding: '24px clamp(16px, 4%, 40px)' }}>
    <div style={{ width: '100%', maxWidth: 'min(760px, var(--gui-width))', margin: 'auto', display: 'grid', gap: 14 }}>
      <div style={{ textAlign: 'center', marginBottom: 6 }}>
        <div className="grotesk" style={{ fontSize: 26, fontWeight: 600, letterSpacing: -0.3 }}>What should we build?</div>
        <div style={{ color: 'var(--mut)', fontSize: 13, marginTop: 6 }}>
          {type?.name ?? 'Choose an agent'}{folder ? <> in <span className="mono" style={{ color: 'var(--text2)' }}>{folder}</span></> : null}
        </div>
        <div style={{ marginTop: 4 }}><GuiLookButton id={id} /></div>
      </div>
      <div className="gui-composer" style={{ background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 18, padding: '8px 10px 8px', boxShadow: '0 8px 30px rgba(0,0,0,.18)' }}>
        <textarea ref={field} rows={3} value={draft} aria-label="Describe a task"
          placeholder="Describe a task. Enter starts the agent; Shift+Enter adds a line."
          onChange={e => setGuiDraft(id, e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
            e.preventDefault()
            send()
          }}
          style={{ width: '100%', resize: 'none', border: 'none', outline: 'none', background: 'transparent', color: 'var(--text)', font: 'inherit', fontSize: 15, lineHeight: 1.55, minHeight: 72, maxHeight: 240, padding: '6px 6px 4px' }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <Chip color={type?.color} label={type?.name ?? 'Agent'} title="Agent" onClick={open('agent')} />
          <Chip icon={FOLDER_ICON} label={folder || 'Choose folder'} title={cwd || 'Choose the folder to work in'} onClick={open('folder')} />
          {machines.length > 0 && <Chip icon={SERVER_ICON} label={remote ? remote.label || remote.host : 'This Mac'} title="Run the agent here or on a saved machine over SSH" onClick={open('machine')} />}
          {!remote && <Chip icon={BRANCH_ICON} label="Worktree" pressed={!!guiDraft.isolate}
            title="Work in an isolated git worktree, so other sessions in this folder are untouched" onClick={() => choose(id, { isolate: !guiDraft.isolate })} />}
          <Chip icon={SHIELD_ICON} label="Sandbox" pressed={!!guiDraft.sandbox}
            title={remote ? 'Limit file writes to this folder with bwrap on the machine (it must have bubblewrap installed)' : 'Limit file writes to this folder with the OS sandbox'} onClick={() => choose(id, { sandbox: !guiDraft.sandbox })} />
          <span style={{ flex: 1 }} />
          <button type="button" className="icon-btn" aria-label="Start" title={blocked ?? 'Start (Enter)'} disabled={!!blocked || !draft.trim()} onClick={send}
            style={{ width: 32, height: 32, borderRadius: 16, display: 'grid', placeItems: 'center', padding: 0,
              background: blocked || !draft.trim() ? 'var(--line2)' : 'var(--accent)', color: blocked || !draft.trim() ? 'var(--mut)' : '#1a1405' }}>
            <Icon size={15} stroke={2.2} paths={['M12 19V5', 'M5 12l7-7 7 7']} />
          </button>
        </div>
      </div>
      <div style={{ display: 'grid', gap: 8, padding: '0 6px', fontSize: 12.5, color: 'var(--mut)' }}>
        {blocked && <div role="status">{blocked}.</div>}
        {startError && <div role="alert" style={{ color: 'var(--red-soft)' }}>Couldn’t start {type?.name ?? 'the agent'}: {startError}</div>}
        {missing && missing === executable && <div role="alert" style={{ color: 'var(--amber)' }}>
          Couldn’t find {executable} in the login shell.
          <InstallAdapter key={executable} executable={executable} shell={shell} onInstalled={() => setMissing('')} />
        </div>}
        {remote && <div>Runs on {remote.host} over SSH. The agent and its sign-in must be set up there; worktree, MCP servers, previews and pull requests are local only, and the sandbox uses bwrap there.</div>}
        {agent.typeId !== 'codex-app-server' && !remote && <GuiMcpPicker selected={guiDraft.mcp ?? []} onChange={mcp => choose(id, { mcp })} />}
      </div>
    </div>
    {menu?.kind === 'agent' && <ContextMenu x={menu.x} y={menu.y} width={240} label="Agent" onClose={close}>
      {types.map(t => <button key={t.id} role="menuitem" className="context-menu-item" onClick={() => { update(id, a => withDraftAgent(a, t)); close() }}
        title={t.desc} style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: t.id === agent.typeId ? 600 : undefined }}>
        <span style={{ width: 8, height: 8, borderRadius: 4, background: t.color, flex: 'none' }} />{t.name}
      </button>)}
    </ContextMenu>}
    {menu?.kind === 'machine' && <ContextMenu x={menu.x} y={menu.y} width={260} label="Run on" onClose={close}>
      <button role="menuitem" className="context-menu-item" style={{ fontWeight: !remote ? 600 : undefined }}
        onClick={() => { update(id, a => withDraftMachine(a, undefined, s.settings.defaultCwd || '')); close() }}>This Mac</button>
      {machines.map(m => <button key={m.id} role="menuitem" className="context-menu-item" style={{ fontWeight: remote?.id === m.id ? 600 : undefined }}
        title={m.user + '@' + m.host} onClick={() => { update(id, a => withDraftMachine(a, m, '')); close() }}>
        {m.label || m.host} <span className="mono" style={{ color: 'var(--dim)', fontSize: 11 }}>{m.user}@{m.host}</span>
      </button>)}
    </ContextMenu>}
    {menu?.kind === 'folder' && <ContextMenu x={menu.x} y={menu.y} width={320} label="Folder" onClose={close}
      header={<input className="mono" aria-label="Folder path" placeholder="/path/to/project · Enter" value={path} spellCheck={false}
        onChange={e => setPath(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') setFolder(path) }}
        style={{ width: '100%', padding: '6px 8px', fontSize: 12, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--line2)', borderRadius: 6 }} />}>
      {recent.map(dir => <button key={dir} role="menuitem" className="context-menu-item mono" title={dir} onClick={() => setFolder(dir)}
        style={{ fontSize: 12, fontWeight: dir === cwd ? 600 : undefined, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dir}</button>)}
      {isTauri && !remote && <button role="menuitem" className="context-menu-item" onClick={() => void pickFolder(cwd || undefined).then(dir => dir ? setFolder(dir) : close())}>Choose folder…</button>}
    </ContextMenu>}
  </div>
}
