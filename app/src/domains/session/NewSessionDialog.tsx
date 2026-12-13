import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useActions, useConductorSelector, shallowEqual } from '../../store'
import { isTauri, listDir, pickFolder, guiInstalled } from '../../core/native'
import { SHELLS } from '../../core/data'
import { filterRecent, recentCwdsFor, splitPath } from './recent-cwds'
import { GuiMcpPicker } from './GuiMcpPicker'
import { guiAgents } from './gui-agents'
import { InstallAdapter } from './InstallAdapter'
import { sortByUsage } from './type-usage'
import { folderSuggestions, splitForComplete } from './path-complete'

const FIELD_STYLE = {
  width: '100%', background: 'var(--bg)', border: '1px solid var(--line2)', borderRadius: 9,
  padding: '9px 12px', color: 'var(--text)', outline: 'none', fontSize: 13,
  fontFamily: 'var(--font-mono)',
} as const

/** Section label for session-launch fields. */
function FieldLabel({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 7 }}>
      <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--mut)', letterSpacing: 0.8, textTransform: 'uppercase' }}>{children}</span>
      {aside && <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--dim)' }}>{aside}</span>}
    </div>
  )
}

/** Selectable chip used for agent types. */
function Chip({ active, color, label, title, onClick, disabled }: { active: boolean; color?: string; label: string; title?: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      style={{
        display: 'flex', alignItems: 'center', gap: 7, padding: '7px 11px', borderRadius: 9, fontSize: 12.5,
        fontWeight: active ? 600 : 500, cursor: 'pointer', textAlign: 'left', minWidth: 0,
        background: active ? 'var(--accent-faint)' : 'var(--bg)',
        border: `1px solid ${active ? 'var(--accent-border)' : 'var(--line)'}`,
        color: active ? 'var(--text)' : 'var(--mut2, var(--mut))',
        transition: 'border-color .12s, background .12s',
      }}
    >
      <span style={{ width: 8, height: 8, borderRadius: 3, flex: 'none', background: color ?? 'var(--faint)' }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
    </button>
  )
}

/** Checkbox row with a title and a one-line explanation. */
function Toggle({ checked, onChange, title, detail, tip, disabled }: { checked: boolean; onChange: (v: boolean) => void; title: string; detail: string; tip?: string; disabled?: boolean }) {
  return (
    <label title={tip} style={{ display: 'flex', alignItems: 'flex-start', gap: 9, cursor: 'pointer', userSelect: 'none' }}>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} disabled={disabled} style={{ marginTop: 2 }} />
      <span>
        <span style={{ fontSize: 12.5, fontWeight: 600 }}>{title}</span>
        <span style={{ display: 'block', fontSize: 11, color: 'var(--dim)', marginTop: 2, lineHeight: 1.45 }}>{detail}</span>
      </span>
    </label>
  )
}

/** Launch a terminal or a structured coding agent in the current workspace. */
export function NewSessionDialog({ onClose, initialCwd }: { onClose: () => void; initialCwd?: string }) {
  const s = useConductorSelector(x => ({ agentTypes: x.agentTypes, settings: x.settings, templates: x.templates, agents: x.agents }), shallowEqual)
  const { newRealSession, runTemplate } = useActions()

  const [gui, setGui] = useState(false)
  const cliTypes = useMemo(() => s.agentTypes.filter(t => t.enabled && !t.acp), [s.agentTypes])
  const guiTypes = useMemo(() => guiAgents(s.agentTypes), [s.agentTypes])
  const enabledTypes = gui ? guiTypes : cliTypes
  // most-used first; frozen at open so chips don't reshuffle under the cursor
  const [cliOrder] = useState(() => sortByUsage([...enabledTypes.map(t => t.id), 'shell', 'custom'], s.settings, s.agents))
  const [guiOrder] = useState(() => sortByUsage(guiTypes.map(t => t.id), s.settings, s.agents))
  const typeOrder = gui ? guiOrder : cliOrder
  const [typeId, setTypeId] = useState(typeOrder[0] ?? 'shell')
  const [showAllTypes, setShowAllTypes] = useState(false)
  const [templateId, setTemplateId] = useState('')
  const [shellOverride, setShellOverride] = useState('')
  const [command, setCommand] = useState(() => enabledTypes.find(t => t.id === typeOrder[0])?.model ?? '')
  const [firstPrompt, setFirstPrompt] = useState('')
  const [task, setTask] = useState('')

  const [cwd, setCwd] = useState(initialCwd || s.settings.defaultCwd || '')
  // folder autocomplete: listings cached per directory for the dialog's life
  const dirCache = useRef(new Map<string, string[]>())
  const [suggest, setSuggest] = useState<string[]>([])
  const [suggestIdx, setSuggestIdx] = useState(-1)
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [isolate, setIsolate] = useState(false)
  const [sandbox, setSandbox] = useState(false)
  // detached by default: sessions survive quitting YAAM unless opted out
  const [detached, setDetached] = useState(isTauri)

  // remote machine (ssh + tmux); '' = run locally
  const machines = s.settings.machines ?? []
  const [machineId, setMachineId] = useState('')
  const machine = machines.find(m => m.id === machineId)
  // switching machine prefills the working dir from its default (local ↔ remote
  // paths differ, so replace rather than keep)
  const selectMachine = (id: string) => {
    setMachineId(id)
    const m = machines.find(x => x.id === id)
    setCwd(m ? (m.remoteDir ?? '') : (s.settings.defaultCwd || ''))
  }

  const isShell = typeId === 'shell'
  const isCustom = typeId === 'custom'
  const shell = shellOverride || s.settings.shell || 'zsh'
  const executable = command.trim().split(/\s+/)[0]
  const [missing, setMissing] = useState('')
  useEffect(() => {
    if (!gui || !isTauri || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(executable)) return
    let live = true
    const timer = setTimeout(() => {
      void guiInstalled(executable, shell).then(ok => {
        if (live) setMissing(ok ? '' : executable)
      }).catch(() => { if (live) setMissing('') })
    }, 200)
    return () => { live = false; clearTimeout(timer) }
  }, [executable, gui, shell])
  const templates = s.templates ?? []
  const tpl = templateId ? templates.find(t => t.id === templateId) : undefined
  const effectiveCommand = isShell ? `${shell} -i` : command
  const [guiMcp, setGuiMcp] = useState<string[]>([])
  useEffect(() => setGuiMcp([]), [cwd, gui, typeId, effectiveCommand])

  // Select an agent type and synchronize its default command.
  const selectType = (id: string) => {
    setTypeId(id)
    if (id === 'custom') setCommand('')
    else if (id !== 'shell') {
      const t = enabledTypes.find(x => x.id === id)
      if (t) setCommand(t.model)
    }
  }

  function switchInterface(next: boolean) {
    if (next === gui) return
    const choices = next ? guiTypes : cliTypes
    const pairing = next ? (typeId === 'codex' ? 'codex-app-server' : typeId + '-acp') : typeId.replace(/-(acp|app-server)$/, '')
    const id = choices.some(t => t.id === pairing) ? pairing : (next ? guiOrder : cliOrder)[0]
    setGui(next)
    setTypeId(id)
    setCommand(choices.find(t => t.id === id)?.model ?? '')
    setShowAllTypes(false)
    if (tpl) { setTemplateId(''); setSandbox(false) }
    if (next && machineId) {
      setMachineId('')
      setCwd(initialCwd || s.settings.defaultCwd || '')
    }
  }

  useEffect(() => {
    const split = machine || !isTauri ? null : splitForComplete(cwd)
    if (!split) { setSuggest([]); return }
    let live = true
    const show = (names: string[]) => {
      if (!live) return
      setSuggest(folderSuggestions(split.dir, split.prefix, names).filter(p => p !== cwd))
      setSuggestIdx(-1)
    }
    const cached = dirCache.current.get(split.dir)
    if (cached) { show(cached); return () => { live = false } }
    const t = setTimeout(() => {
      listDir(split.dir)
        .then(entries => entries.filter(e => e.isDir).map(e => e.name))
        .catch(() => [] as string[])
        .then(names => { dirCache.current.set(split.dir, names); show(names) })
    }, 80)
    return () => { live = false; clearTimeout(t) }
  }, [cwd, machine])
  const accept = (path: string) => { setCwd(path); setSuggestOpen(true) }
  const showSuggest = suggestOpen && suggest.length > 0

  // Fill the working directory from the native folder picker.
  const browse = async () => {
    const dir = await pickFolder(cwd || undefined)
    if (dir) setCwd(dir)
  }

  const machineIncomplete = Boolean(machine && (!machine.host?.trim() || !machine.user?.trim()))
  const templateMachine = tpl?.machineId ? machines.find(m => m.id === tpl.machineId) : undefined
  const sandboxCwd = tpl
    ? (tpl.cwd || templateMachine?.remoteDir || (!templateMachine ? s.settings.defaultCwd : '') || '')
    : (cwd || machine?.remoteDir || '')
  const sandboxNeedsCwd = sandbox && (!sandboxCwd.trim() || sandboxCwd.trim() === '~' || sandboxCwd.trim() === '/')
  const needsCwd = !tpl && !cwd.trim()
  // dir is the folder a launch would use: the field, or a double-clicked recent
  const canLaunchIn = (dir: string) => {
    if (machineIncomplete || (gui && !dir.startsWith('/'))) return false
    if (tpl) return !sandboxNeedsCwd
    return Boolean(effectiveCommand.trim()) && Boolean(dir) && !(sandbox && !isShell && (dir === '~' || dir === '/'))
  }
  const canLaunch = canLaunchIn(cwd.trim())
  const recentAll = useMemo(() => recentCwdsFor(s.settings, s.agents, machineId || undefined, 40), [s.settings, s.agents, machineId])
  const [recentQ, setRecentQ] = useState('')
  const recent = useMemo(() => filterRecent(recentAll, recentQ), [recentAll, recentQ])
  const [showAdvanced, setShowAdvanced] = useState(false)
  const advancedOn = [tpl && 'template', isolate && !machine && 'worktree', sandbox && !(isShell && !tpl) && 'sandbox'].filter(Boolean) as string[]

  // Dispatch a template run or a real PTY session.
  const launch = (dir = cwd) => {
    const d = dir.trim()
    if (!isTauri || !canLaunchIn(d)) return
    if (tpl) {
      // sandbox: checked = the template's config (or defaults); unchecked = explicitly off
      runTemplate(tpl.id, task.trim() || undefined, isolate || undefined, sandbox ? (tpl.sandbox ?? {}) : false)
      onClose()
      return
    }
    // worktree isolation is local-only; detached = tmux on a machine, setsid host locally
    const tools = gui && typeId !== 'codex-app-server' && d === cwd.trim() && guiMcp.length ? [guiMcp] : []
    newRealSession(effectiveCommand, d, isShell ? shell : undefined, machine ? false : (isolate || undefined), (!gui && detached) || undefined, machineId || undefined, sandbox && !isShell ? {} : undefined, isShell || isCustom ? undefined : typeId, gui ? firstPrompt.trim() || undefined : undefined, ...tools)
    onClose()
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      if (e.key === 'Escape') { e.preventDefault(); onClose() }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); launch() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // one row (TYPE_COLS chips) by default; the last slot expands the rest.
  // The selected type always stays visible in the collapsed row.
  const TYPE_COLS = 4
  const chipFor = (id: string) => {
    if (id === 'shell') return <Chip key={id} active={isShell} color="var(--mut)" label="Terminal" title="A plain interactive shell" onClick={() => selectType('shell')} disabled={!isTauri} />
    if (id === 'custom') return <Chip key={id} active={isCustom} color="var(--faint)" label="Custom…" title="Any command, e.g. python3 -i, htop" onClick={() => selectType('custom')} disabled={!isTauri} />
    const t = enabledTypes.find(x => x.id === id)
    return t ? <Chip key={id} active={typeId === id} color={t.color} label={t.name} title={t.desc} onClick={() => selectType(id)} disabled={!isTauri} /> : null
  }
  const overflow = typeOrder.length > TYPE_COLS
  let visibleTypes = typeOrder
  if (overflow && !showAllTypes) {
    visibleTypes = typeOrder.slice(0, TYPE_COLS - 1)
    if (!visibleTypes.includes(typeId)) visibleTypes = [...visibleTypes.slice(0, -1), typeId]
  }
  const moreBtn = overflow && (
    <button
      type="button"
      onClick={() => setShowAllTypes(v => !v)}
      aria-expanded={showAllTypes}
      style={{ padding: '7px 11px', borderRadius: 9, fontSize: 12, fontWeight: 600, cursor: 'pointer', background: 'transparent', border: '1px dashed var(--line2)', color: 'var(--mut)' }}
    >
      {showAllTypes ? 'Show less' : `+${typeOrder.length - visibleTypes.length} more`}
    </button>
  )
  const typeChips = (
    <div style={{ display: 'grid', gridTemplateColumns: `repeat(${TYPE_COLS}, minmax(0, 1fr))`, gap: 6 }}>
      {visibleTypes.map(chipFor)}
      {moreBtn}
    </div>
  )

  return (
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(4,5,8,.6)', backdropFilter: 'blur(3px)', zIndex: 46, display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '10vh' }}
    >
      <div
        role="dialog"
        aria-label="New agent session"
        onClick={e => e.stopPropagation()}
        style={{ width: 560, maxWidth: '94vw', maxHeight: '82vh', display: 'flex', flexDirection: 'column', background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 16, boxShadow: '0 30px 80px rgba(0,0,0,.55)', overflow: 'hidden', animation: 'cfade .14s ease-out' }}
      >
        <div style={{ padding: '18px 20px 14px', borderBottom: '1px solid var(--line)' }}>
          <div className="grotesk" style={{ fontWeight: 600, fontSize: 16 }}>New agent session</div>
          <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: 3 }}>
            {isTauri ? 'Pick an agent and a folder to work in.' : 'Sessions need the desktop app; this browser build cannot spawn processes.'}
          </div>
        </div>

        <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 18, overflowY: 'auto' }}>
          <div>
            <FieldLabel>Interface</FieldLabel>
            <div role="group" aria-label="Session interface" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <Chip active={!gui} label="Native CLI" color={!gui ? 'var(--accent)' : undefined} onClick={() => switchInterface(false)} />
              <Chip active={gui} label="YAAM GUI" color={gui ? 'var(--accent)' : undefined} onClick={() => switchInterface(true)} />
            </div>
            <div style={{ fontSize: 12, marginTop: 7, color: 'var(--mut)' }}>
              {gui ? 'A chat view of a local coding agent, with approvals and diffs.' : 'The agent’s own terminal UI, locally or over SSH.'}
            </div>
          </div>
          {tpl ? (
            <div>
              <FieldLabel aside={<>{tpl.mode === 'ephemeral' ? 'one-shot' : 'interactive'}{tpl.cwd ? ` · ${tpl.cwd}` : ''}</>}>Task · {tpl.name}</FieldLabel>
              <textarea
                value={task}
                onChange={e => setTask(e.target.value)}
                placeholder={tpl.prompt.includes('{task}') ? 'What should it do? (fills {task} in the template prompt)' : 'Appended to the template prompt (optional)'}
                rows={3}
                autoFocus
                style={{ ...FIELD_STYLE, resize: 'vertical', fontFamily: 'inherit' }}
              />
            </div>
          ) : (
            <>
              <div>
                <FieldLabel>Agent</FieldLabel>
                {typeChips}
                <div style={{ marginTop: 8 }}>
                  {isShell ? (
                    <select value={shell} onChange={e => setShellOverride(e.target.value)} disabled={!isTauri} className="select-field" style={{ ...FIELD_STYLE, padding: '7px 10px', fontSize: 12 }}>
                      {SHELLS.map(sh => <option key={sh} value={sh}>{sh}</option>)}
                    </select>
                  ) : (
                    <input
                      value={command}
                      onChange={e => setCommand(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); launch() } }}
                      placeholder={isCustom ? 'e.g. python3 -i, node, htop' : 'command'}
                      aria-label="Command"
                      disabled={!isTauri}
                      autoFocus={isCustom}
                      style={{ ...FIELD_STYLE, padding: '7px 10px', fontSize: 12, color: 'var(--mut)' }}
                    />
                  )}
                </div>
              </div>

              {gui && <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: -10 }}>
                {guiTypes.find(t => t.id === typeId)?.desc}
                {missing && missing === executable && <div role="alert" style={{ color: 'var(--amber)', marginTop: 5 }}>
                  Couldn’t find {executable} in the login shell. Install it or enter its full path.
                  <InstallAdapter key={executable} executable={executable} shell={shell} onInstalled={() => setMissing('')} />
                </div>}
              </div>}
              {gui && <div>
                <FieldLabel aside="Editable before sending">First prompt</FieldLabel>
                <textarea rows={2} aria-label="First prompt" style={{ ...FIELD_STYLE, fontFamily: 'inherit', resize: 'vertical' }}
                  placeholder="What would you like to build?" value={firstPrompt} onChange={e => setFirstPrompt(e.target.value)} />
                {!isolate && cwd.trim() && s.agents.some(a => !a.archived && !a.machine && a.cwd === cwd.trim() && (a.status === 'running' || a.status === 'needs')) &&
                  <button className="open-btn" style={{ fontSize: 12 }} onClick={() => setIsolate(true)}>Another session uses this folder · Create an isolated worktree</button>}
              </div>}
              {!gui && machines.length > 0 && (
                <div>
                  <FieldLabel>Run on</FieldLabel>
                  <select value={machineId} onChange={e => selectMachine(e.target.value)} disabled={!isTauri} className="select-field" style={FIELD_STYLE}>
                    <option value="">This machine (local)</option>
                    {machines.map(m => {
                      const incomplete = !m.host?.trim() || !m.user?.trim()
                      return <option key={m.id} value={m.id} disabled={incomplete}>{m.label || 'Unnamed'}{incomplete ? ' · incomplete, set user@host in Settings' : ` · ${m.user}@${m.host}`}</option>
                    })}
                  </select>
                  {machine && (
                    <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 5, lineHeight: 1.5 }}>
                      Runs over SSH inside tmux on {machine.host}. The agent CLI and tmux must be installed there.
                    </div>
                  )}
                </div>
              )}

              <div>
                {gui && cwd.trim() && !cwd.trim().startsWith('/') && <div role="alert" style={{ color: 'var(--amber)', fontSize: 12 }}>Choose an absolute folder path for YAAM GUI.</div>}
                <FieldLabel aside={needsCwd ? <span style={{ color: 'var(--amber)' }}>required</span> : undefined}>{machine ? `Folder on ${machine.label || machine.host}` : 'Folder'}</FieldLabel>
                <div style={{ display: 'flex', gap: 8, position: 'relative' }}>
                  <input
                    value={cwd}
                    onChange={e => { setCwd(e.target.value); setSuggestOpen(true) }}
                    onFocus={() => setSuggestOpen(true)}
                    onBlur={() => setSuggestOpen(false)}
                    onKeyDown={e => {
                      if (showSuggest && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                        e.preventDefault()
                        const n = suggest.length, d = e.key === 'ArrowDown' ? 1 : -1
                        setSuggestIdx(i => (i + d + n + (i < 0 && d < 0 ? 1 : 0)) % n)
                      } else if (showSuggest && e.key === 'Tab' && !e.shiftKey) {
                        e.preventDefault()
                        accept(suggest[Math.max(0, suggestIdx)])
                      } else if (showSuggest && e.key === 'Escape') {
                        e.preventDefault(); e.stopPropagation()
                        setSuggestOpen(false)
                      } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        if (showSuggest && suggestIdx >= 0) { e.preventDefault(); accept(suggest[suggestIdx]) }
                        else launch()
                      }
                    }}
                    role="combobox"
                    aria-expanded={showSuggest}
                    aria-autocomplete="list"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={machine ? '/path/on/remote/host' : gui ? '/path/to/project' : '~/path/to/project'}
                    aria-label="Working folder"
                    aria-required
                    disabled={!isTauri}
                    style={FIELD_STYLE}
                  />
                  {showSuggest && (
                    <div role="listbox" style={{
                      position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 20,
                      background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 9,
                      boxShadow: '0 8px 24px rgba(0,0,0,.35)', overflow: 'hidden',
                    }}>
                      {suggest.map((path, i) => {
                        const name = path.replace(/\/$/, '').split('/').pop()
                        return (
                          <div
                            key={path}
                            role="option"
                            aria-selected={i === suggestIdx}
                            // mousedown, not click: the input's blur would close the list first
                            onMouseDown={e => { e.preventDefault(); accept(path) }}
                            onMouseEnter={() => setSuggestIdx(i)}
                            style={{
                              display: 'flex', alignItems: 'baseline', gap: 9, padding: '6px 12px', cursor: 'pointer',
                              background: i === suggestIdx ? 'var(--accent-faint)' : 'transparent',
                              boxShadow: i === suggestIdx ? 'inset 2px 0 0 var(--accent)' : 'none',
                            }}
                          >
                            <span style={{ fontSize: 12.5, fontWeight: 600 }}>{name}/</span>
                            <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{path}</span>
                          </div>
                        )
                      })}
                      <div style={{ padding: '4px 12px', fontSize: 10.5, color: 'var(--faint)', borderTop: '1px solid var(--line)' }}>↑↓ choose · Tab complete · Esc close</div>
                    </div>
                  )}
                  {!machine && (
                    <button className="open-btn" style={{ flex: 'none', padding: '0 14px' }} onClick={browse} disabled={!isTauri}>
                      Browse…
                    </button>
                  )}
                </div>
                {recentAll.length > 0 && (
                  <div style={{ marginTop: 8, border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px 4px 11px', background: 'var(--bg)', borderBottom: '1px solid var(--line)' }}>
                      <span style={{ fontSize: 10.5, color: 'var(--dim)', letterSpacing: 0.4 }}>RECENT</span>
                      {recentAll.length > 5 && (
                        <input
                          value={recentQ}
                          onChange={e => setRecentQ(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Escape' && recentQ) { e.preventDefault(); e.stopPropagation(); setRecentQ('') }
                            else if (e.key === 'Enter' && recent[0]) { e.preventDefault(); setCwd(recent[0]) }
                          }}
                          placeholder={`Search ${recentAll.length} folders`}
                          aria-label="Search recent folders"
                          spellCheck={false}
                          style={{ marginLeft: 'auto', width: 190, background: 'transparent', border: '1px solid var(--line2)', borderRadius: 6, padding: '3px 8px', color: 'var(--text)', fontSize: 11.5, outline: 'none' }}
                        />
                      )}
                    </div>
                    <div style={{ maxHeight: 200, overflowY: 'auto' }}>
                    {recent.length === 0 && (
                      <div style={{ padding: '8px 11px', fontSize: 12, color: 'var(--dim)' }}>No recent folder matches "{recentQ}"</div>
                    )}
                    {recent.map((path, i) => {
                      const { name, parent } = splitPath(path)
                      const active = cwd.trim().replace(/\/+$/, '') === path
                      return (
                        <button
                          key={path}
                          type="button"
                          title={`${path}\nDouble-click to launch here`}
                          onClick={() => setCwd(path)}
                          onDoubleClick={() => launch(path)}
                          disabled={!isTauri}
                          style={{
                            display: 'flex', alignItems: 'baseline', gap: 9, width: '100%', padding: '7px 11px', textAlign: 'left', cursor: 'pointer',
                            background: active ? 'var(--accent-faint)' : 'transparent', border: 'none',
                            borderTop: i ? '1px solid var(--line)' : 'none',
                            boxShadow: active ? 'inset 2px 0 0 var(--accent)' : 'none', color: 'var(--text)',
                          }}
                        >
                          <span style={{ fontSize: 12.5, fontWeight: 600, flex: 'none', maxWidth: '45%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
                          <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left', flex: 1, minWidth: 0 }}>{parent}</span>
                        </button>
                      )
                    })}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              aria-expanded={showAdvanced || !!tpl}
              style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--mut)', fontSize: 12, fontWeight: 600 }}
            >
              <span style={{ display: 'inline-block', width: 10, transform: showAdvanced || tpl ? 'rotate(90deg)' : 'none', transition: 'transform .12s' }}>›</span>
              Advanced
              <span style={{ fontWeight: 400, color: 'var(--dim)' }}>{gui ? 'worktree, sandbox' + (typeId === 'codex-app-server' ? '' : ', MCP') : 'template, worktree, sandbox'}</span>
              {advancedOn.length > 0 && (
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 5 }}>
                  {advancedOn.map(x => <span key={x} style={{ fontSize: 10.5, padding: '2px 7px', borderRadius: 99, background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600 }}>{x}</span>)}
                </span>
              )}
            </button>
            {(showAdvanced || tpl) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12, paddingLeft: 18 }}>
                {gui && typeId !== 'codex-app-server' && <GuiMcpPicker selected={guiMcp} onChange={setGuiMcp} />}
                {!gui && templates.length > 0 && (
                  <div>
                    <FieldLabel>Template</FieldLabel>
                    <select value={templateId} onChange={e => { setTemplateId(e.target.value); setSandbox(!!templates.find(t => t.id === e.target.value)?.sandbox) }} disabled={!isTauri} className="select-field" style={FIELD_STYLE}>
                      <option value="">None, configure manually</option>
                      {templates.map(t => <option key={t.id} value={t.id}>{t.name} · {t.mode === 'ephemeral' ? 'one-shot' : 'interactive'}</option>)}
                    </select>
                  </div>
                )}
                {/* worktree isolation is local-only */}
                {!machine && (
                  <Toggle
                    checked={isolate}
                    onChange={setIsolate}
                    disabled={!isTauri}
                    title="Isolate in a git worktree"
                    detail="Runs on a branch in a mirrored copy (multi-repo folders work too); review and merge when done."
                    tip="The working folder (a git repo, or a folder whose subfolders are repos) is mirrored into git worktrees on branch yaam/<session>; the session works there and your checkout stays untouched until you merge."
                  />
                )}
                {/* plain terminals spawn `shell -l -i` with no command string, so the
                    OS wrapper has nothing to wrap; the option only applies to commands */}
                {!(isShell && !tpl) && (
                  <Toggle
                    checked={sandbox}
                    onChange={setSandbox}
                    disabled={!isTauri}
                    title="Sandbox writes to the working folder"
                    detail="OS-enforced: writes limited to this folder, temp, and agent state dirs. If it can't be applied, the launch fails instead of running unprotected."
                    tip="sandbox-exec on macOS, bwrap on Linux, locally or on the remote host. The agent reads everything; network stays available. Templates can add writable paths or deny network."
                  />
                )}
                {gui && typeId === 'codex-app-server' && sandbox && (
                  <div role="status" style={{ fontSize: 12, color: 'var(--amber)' }}>
                    Codex has its own sandbox too. If they conflict, Codex asks before retrying outside it.
                  </div>
                )}
                {sandboxNeedsCwd && (
                  <div role="alert" style={{ fontSize: 11, color: 'var(--amber)' }}>
                    Choose a specific working folder (not home or /) before launching a sandboxed session.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 20px', borderTop: '1px solid var(--line)', background: 'var(--panel)' }}>
          {/* detached = durable lifecycle: a tmux session on a machine, a setsid
              host process locally. Off = the session ends when you disconnect. */}
          {gui ? <span style={{ fontSize: 12, color: 'var(--mut)' }}>Local · Ends on quit</span> : <label
            style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer', userSelect: 'none', fontSize: 12, color: 'var(--mut)', minWidth: 0 }}
            title={machine ? 'Runs the agent in a tmux session on the host; it keeps working after you disconnect or quit YAAM. Press ▶ to reattach; Stop ends the tmux session.' : "Runs in its own host process with its own lifecycle; it keeps working after you quit YAAM. Reopen the app and press ▶ to reattach; Stop ends it for real."}
          >
            <input type="checkbox" checked={detached} onChange={e => setDetached(e.target.checked)} disabled={!isTauri} />
            {machine ? 'Keep running in tmux' : 'Keep running after quit'}
          </label>}
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 11, color: 'var(--faint)' }} className="mono">⌘↵</span>
          <button className="deny-btn" style={{ padding: '8px 16px' }} onClick={onClose}>Cancel</button>
          <button
            className="approve-btn"
            style={{ padding: '8px 18px', opacity: isTauri && canLaunch ? 1 : 0.45, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            onClick={() => launch()}
            disabled={!isTauri || !canLaunch}
            title={needsCwd ? 'Choose a folder first' : undefined}
          >
            {gui ? 'Start GUI session' : 'Launch'}{tpl ? ` · ${tpl.name}` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
