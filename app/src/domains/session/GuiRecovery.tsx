import { useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { useActions, useConductorSelector } from '../../store'
import { guiInstalled, isTauri } from '../../core/native'
import { adapterPackage } from './gui-agents'
import { InstallAdapter } from './InstallAdapter'
import { guiTranscript, setGuiDraft } from './acp-events'
import { GuiMcpPicker } from './GuiMcpPicker'

const button = { padding: '6px 11px', fontSize: 12 }
const field = { width: '100%', padding: 8, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--line2)', borderRadius: 6 }

/** Shown in place of the composer once the agent process has stopped. */
export function GuiRecovery({ agent }: { agent: Agent }) {
  const { resume } = useActions()
  const { id, cmd } = agent
  const [servers, setServers] = useState<string[]>([])
  const [editing, setEditing] = useState(false)
  const [command, setCommand] = useState(cmd ?? '')
  const resumable = agent.acpCanResume && agent.cliSessionId
  const selected = servers.length ? servers : undefined
  const shell = useConductorSelector(s => s.settings.shell) || 'zsh'
  const executable = (cmd ?? '').trim().split(/\s+/)[0]
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    if (!isTauri || agent.status !== 'error' || !adapterPackage(executable)) return
    let live = true
    guiInstalled(executable, shell).then(ok => { if (live) setMissing(!ok) }, () => {})
    return () => { live = false }
  }, [agent.status, executable, shell])
  return <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', background: 'var(--panel)',
    border: '1px solid var(--line2)', borderRadius: 12, padding: '10px 12px' }}>
    <span style={{ fontSize: 12, color: 'var(--mut)', flex: '1 1 160px' }}>
      {agent.status === 'error' ? 'The agent stopped. Check its install and sign-in.' : 'Session ended.'}
    </span>
    {editing ? <>
      <input className="mono" autoFocus aria-label="Launch command" value={command} spellCheck={false} autoComplete="off" style={field}
        onChange={e => setCommand(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') { e.stopPropagation(); setEditing(false); setCommand(cmd ?? '') }
          if (e.key === 'Enter' && command.trim()) resume(id, true, selected, command.trim())
        }} />
      <button className="approve-btn" style={button} disabled={!command.trim()} onClick={() => resume(id, true, selected, command.trim())}>Run</button>
      <button className="open-btn" style={button} onClick={() => { setEditing(false); setCommand(cmd ?? '') }}>Cancel</button>
    </> : <>
      {agent.typeId !== 'codex-app-server' && <GuiMcpPicker selected={servers} onChange={setServers} />}
      {resumable && <button className="approve-btn" style={button} onClick={() => resume(id, false, selected)}>Resume</button>}
      {!!agent.acpFeed?.length && <button className="open-btn" style={button} title="New conversation with a recap of this one in the draft" onClick={() => {
        setGuiDraft(id, [agent.acpDraft, 'Context from the previous conversation:', guiTranscript(agent, 12)].filter(Boolean).join('\n\n'))
        resume(id, true, selected)
      }}>New with recap</button>}
      <button className={resumable ? 'open-btn' : 'approve-btn'} style={button} onClick={() => resume(id, true, selected)}>New conversation</button>
      {cmd && <button className="open-btn" style={button} onClick={() => setEditing(true)}>Edit command</button>}
    </>}
    {missing && <div style={{ flexBasis: '100%', fontSize: 12, color: 'var(--amber)' }}>
      Couldn’t find {executable} in the login shell.
      <InstallAdapter executable={executable} shell={shell} onInstalled={() => setMissing(false)} />
    </div>}
  </div>
}
