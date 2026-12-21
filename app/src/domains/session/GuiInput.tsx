import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { dropClientPoint } from '../../infrastructure/native/windows'
import { isTauri } from '../../infrastructure/native/base'
import { useConductorSelector } from '../../store'
import { useAppStore } from '../../core/store'
import { listFilesRecursive } from '../../core/native'
import type { Agent, GuiAttachment, Skill } from '../../core/types'
import { addGuiContext, guiError, setGuiDraft } from './acp-events'
import { filterPaths } from './quick-open'
import { maxAttachments, projectAttachment, screenshotAttachment, skillAttachment } from './gui-context'

type Choice = { label: string; detail: string } & (
  | { kind: 'File'; path: string }
  | { kind: 'Agent' }
  | { kind: 'Skill'; skill: Skill }
  | { kind: 'YAAM'; run: () => void }
)

/** A YAAM action offered in the `/` menu next to the agent's own commands. */
export interface GuiAction { name: string; description: string; run: () => void }

function trigger(draft: string, caret: number) {
  const prefix = draft.slice(0, caret)
  const match = /(?:^|\s)(@[^\s@]*$)|^(\/[^\s/]*$)/u.exec(prefix)
  const token = match?.[1] || match?.[2]
  if (!token || (draft[caret] && !/\s/.test(draft[caret]))) return
  return { files: token[0] === '@', query: token.slice(1), start: caret - token.length }
}

function useProjectFiles(root: string | undefined) {
  const [index, setIndex] = useState<{ root: string; paths: string[]; error?: string }>()
  useEffect(() => {
    if (!root) return
    let live = true
    listFilesRecursive(root, root).then(paths => {
      if (live) setIndex({ root, paths })
    }).catch(() => {
      if (live) setIndex({ root, paths: [], error: 'Could not list project files.' })
    })
    return () => { live = false }
  }, [root])
  return root && index?.root === root ? index : undefined
}

// Native drops are broadcast to every pane in this webview. Only the
// composer under the pointer owns the drop, even if a different pane has focus.
function useProjectDrop(agent: Agent, enabled: boolean, box: RefObject<HTMLDivElement | null>, onReading: (value: boolean) => void) {
  const [over, setOver] = useState(false)
  const { id, cwd, acpLive } = agent
  const latest = useRef({ agent, enabled })
  useLayoutEffect(() => { latest.current = { agent, enabled } }, [agent, enabled])
  useEffect(() => {
    if (!isTauri || !cwd) return
    let live = true
    let off: (() => void) | undefined
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!live) return
      if (!latest.current.enabled || payload.type === 'leave') { setOver(false); return }
      const { x, y } = dropClientPoint(payload.position)
      const target = document.elementFromPoint(x, y)
      const inside = !!target && !!box.current?.contains(target)
      setOver(inside && payload.type !== 'drop')
      if (!inside || payload.type !== 'drop') return
      const source = latest.current.agent
      const paths = [...new Set(payload.paths)]
      if (paths.length + (source.acpLive?.context?.length ?? 0) > maxAttachments) {
        guiError(id, 'Attach up to eight items per prompt.')
        return
      }
      onReading(true)
      void Promise.all(paths.map(p => projectAttachment(cwd, p, !!source.acpLive?.images)))
        .then(items => { if (live) addGuiContext(source, items) })
        .catch(err => { if (live) guiError(id, err) })
        .finally(() => { if (live) onReading(false) })
    }).then(unlisten => { if (live) off = unlisten; else unlisten() })
      .catch(() => { if (live) guiError(id, 'File drop unavailable. Choose files with + Context.') })
    return () => { live = false; off?.(); onReading(false) }
  }, [id, cwd, acpLive?.connection, onReading, box])
  return over && enabled
}

export function GuiInput({ agent, field, sending, loading, onReading, onSubmit, onForce, onEscape, actions = [] }: {
  agent: Agent
  field: RefObject<HTMLTextAreaElement | null>
  sending: boolean
  loading: boolean
  onReading: (reading: boolean) => void
  onSubmit: () => void
  /** ⌘/Ctrl+Enter while a turn runs: stop it and send now */
  onForce?: () => void
  /** Esc with no suggestion list open, as in the agents' own TUIs */
  onEscape?: () => void
  actions?: GuiAction[]
}) {
  const skills = useConductorSelector(s => s.skills)
  const { id, acpLive: live, acpDraft: draft = '', cwd = '' } = agent
  // The message the agent predicts you send next, while the composer is empty.
  const suggested = !live?.busy && !draft && live?.suggestion ? live.suggestion : undefined
  const [caret, setCaret] = useState(-1)
  const [index, setIndex] = useState(0)
  const [composing, setComposing] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const list = useId()
  const enabled = !!live?.ready && !sending && !loading
  const over = useProjectDrop(agent, enabled, box, onReading)
  const token = enabled && !composing && caret >= 0 ? trigger(draft, caret) : undefined
  const files = useProjectFiles(token?.files ? cwd : undefined)
  const query = token?.query.toLowerCase()
  const choices = useMemo((): Choice[] => {
    if (query == null) return []
    if (token?.files) return filterPaths(query, files?.paths ?? [], 30).map(path => ({
      kind: 'File', label: path, path: cwd.replace(/\/+$/, '') + '/' + path, detail: 'Attach from this project',
    }))
    const options: Choice[] = []
    const own = new Set((live?.commands ?? []).map(c => c.name))
    for (const command of live?.commands ?? []) {
      options.push({ kind: 'Agent', label: '/' + command.name, detail: [command.description, command.hint].filter(Boolean).join(' · ') })
    }
    // The agent's own command wins when both use a name.
    for (const action of actions) {
      if (!own.has(action.name)) options.push({ kind: 'YAAM', label: '/' + action.name, detail: action.description, run: action.run })
    }
    for (const skill of skills ?? []) {
      options.push({ kind: 'Skill', label: '/' + skill.name, detail: skill.description, skill })
    }
    return options.filter(o => o.label.slice(1).toLowerCase().startsWith(query))
  }, [query, token?.files, files, cwd, live?.commands, skills, actions])
  // Grow with the draft, like a chat box, up to a cap; then scroll.
  useLayoutEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight + 2, 240) + 'px'
  }, [draft, field])
  const selected = index < choices.length ? index : 0
  const active = choices[selected]
  const popup = !!token && (!!active || token.files)
  const optionId = list + '-' + selected
  useLayoutEffect(() => {
    if (popup) document.getElementById(optionId)?.scrollIntoView?.({ block: 'nearest' })
  }, [popup, optionId])
  const move = (el: HTMLTextAreaElement) => {
    setIndex(0)
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : -1)
  }
  const choose = async (choice: Choice) => {
    if (!token || !enabled) return
    setCaret(-1)
    if (choice.kind === 'YAAM') {
      // Runs at once; the typed `/name` is removed from the draft.
      setGuiDraft(id, draft.slice(0, token.start) + draft.slice(caret))
      choice.run()
      return
    }
    let insert = ''
    try {
      let item: GuiAttachment | undefined
      if (choice.kind === 'File') {
        onReading(true)
        item = await projectAttachment(cwd, choice.path, !!live?.images)
      } else if (choice.kind === 'Skill') {
        item = skillAttachment(choice.skill)
        insert = 'Use the attached skill ' + choice.skill.name + '. '
      } else insert = choice.label + ' '
      const current = useAppStore.getState().agents.find(a => a.id === id)
      if (!current?.acpLive?.ready || current.acpLive.connection !== live?.connection ||
          current.acpDraft !== agent.acpDraft || current.cwd !== agent.cwd) return
      if (item) addGuiContext(agent, [item])
      const next = draft.slice(0, token.start) + insert + draft.slice(caret)
      setGuiDraft(id, next)
      const position = token.start + insert.length
      requestAnimationFrame(() => {
        const el = field.current
        if (!el || el.value !== next) return
        el.focus({ preventScroll: true })
        el.setSelectionRange(position, position)
      })
    } catch (err) { guiError(id, err) }
    finally { onReading(false) }
  }

  return <div ref={box} style={{ minWidth: 0, outline: over ? '2px dashed var(--accent)' : undefined, borderRadius: 8 }}>
    {popup && <div style={{ border: '1px solid var(--line2)', borderRadius: 8, marginBottom: 6, background: 'var(--bg)', fontSize: 12 }}>
      <div style={{ padding: '6px 9px', color: 'var(--mut)' }}>
        {token.files ? 'Project files' : 'Commands and skills'} · {active ? '↑ ↓ · Enter · Esc'
          : !files ? 'Searching…' : files.error || 'No matches · Esc close'}
      </div>
      <div role="listbox" id={list} aria-label={token.files ? 'Project files' : 'Commands and skills'}
        style={{ maxHeight: '19vh', overflow: 'auto' }}>
        {choices.map((choice, i) => <button key={choice.kind + choice.label + i} type="button" role="option"
          id={list + '-' + i} aria-selected={selected === i} title={choice.detail}
          onMouseDown={e => e.preventDefault()} onClick={() => void choose(choice)} tabIndex={-1}
          style={{ width: '100%', display: 'grid', textAlign: 'left', gridTemplateColumns: '1fr auto', gap: 3,
            padding: '7px 9px', border: 0, cursor: 'pointer', background: selected === i ? 'var(--accent-soft)' : 'transparent',
            color: selected === i ? 'var(--accent)' : 'var(--text2)' }}>
          <span className="mono" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{choice.label}</span>
          <span style={{ color: 'var(--mut)' }}>{choice.kind}</span>
          {choice.kind !== 'File' && <span style={{ gridColumn: '1 / -1', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', color: 'var(--mut)' }}>{choice.detail}</span>}
        </button>)}
      </div>
    </div>}
    {(over || loading) && <div role="status" style={{ color: 'var(--accent)', fontSize: 12 }}>{over ? 'Drop project files here' : 'Attaching file…'}</div>}
    {suggested && <span id={id + '-suggestion'} hidden>Suggested next message: {suggested}. Press Tab to use it.</span>}
    <textarea ref={field} aria-label={'Message ' + agent.name} rows={2} value={draft} aria-describedby={suggested ? id + '-suggestion' : undefined}
      aria-controls={popup ? list : undefined} aria-activedescendant={popup && active ? optionId : undefined} aria-autocomplete="list"
      readOnly={sending || loading} placeholder={suggested ? suggested + '   ⇥ Tab' : live?.busy ? (live.steering ? 'Add to the running turn · ⌘Enter interrupts' : 'Queue a follow-up · ⌘Enter interrupts') : agent.acpFeed?.length ? 'Reply to ' + agent.name + '…' : 'Describe a task · @ to add files' + (skills?.length || live?.commands?.length ? ' · / for commands' : '')}
      onPaste={e => {
        const file = Array.from(e.clipboardData.files).find(f => f.type.startsWith('image/'))
        if (!file || !enabled) return
        e.preventDefault()
        onReading(true)
        void screenshotAttachment(file).then(item => addGuiContext(agent, [item]))
          .catch(err => guiError(id, err)).finally(() => onReading(false))
      }}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={e => { setComposing(false); move(e.currentTarget) }}
      onChange={e => { setGuiDraft(id, e.target.value); move(e.target) }}
      onClick={e => move(e.currentTarget)} onBlur={() => setCaret(-1)}
      onKeyUp={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) move(e.currentTarget) }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || composing || e.shiftKey) return
        if (popup && ['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(e.key)) {
          e.preventDefault()
          e.stopPropagation()
          if (e.key === 'Escape') setCaret(-1)
          else if (e.key === 'Enter') { if (active) void choose(active) }
          else if (choices.length) setIndex((selected + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length)
        } else if (e.key === 'Enter') {
          e.preventDefault()
          if (loading) return
          if ((e.metaKey || e.ctrlKey) && onForce) onForce()
          else onSubmit()
        } else if ((e.key === 'Tab' || e.key === 'ArrowRight') && suggested && !e.altKey && !e.metaKey && !e.ctrlKey && !e.currentTarget.readOnly) {
          // Take the predicted message, as Claude's terminal does.
          e.preventDefault()
          setGuiDraft(id, suggested)
        } else if (e.key === 'ArrowUp' && !draft && !e.altKey && !e.metaKey && !e.ctrlKey && !e.currentTarget.readOnly) {
          // Recall the last message, like shell history in the CLI.
          const last = agent.acpFeed?.findLast(item => item.kind === 'user')?.text
          if (last) { e.preventDefault(); setGuiDraft(id, last) }
        } else if (e.key === 'Escape' && onEscape) {
          e.preventDefault()
          onEscape()
        }
      }}
      style={{ color: 'var(--text)', font: 'inherit', fontSize: 'calc(var(--gui-size) - 1px)', lineHeight: 1.5, background: 'transparent', resize: 'none', minHeight: 48, maxHeight: 240, width: '100%', border: 'none', outline: 'none', padding: '6px 6px 2px' }} />
  </div>
}
