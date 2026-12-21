// Real code editing for the file viewer and the git workbench: CodeMirror 6
// with lazy language support, ⌘S/Ctrl+S save through the session's fs adapter
// (local native or SSH), dirty tracking, and a save bar. The host decides where
// the edited file lives and how to refresh after a save.
import { useEffect, useRef, useState } from 'react'
import { EditorView, basicSetup } from 'codemirror'
import { keymap } from '@codemirror/view'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import { indentWithTab } from '@codemirror/commands'
import { languages } from '@codemirror/language-data'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'

/** CodeMirror language extension for a filename, resolved lazily. */
function languageDesc(name: string) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return languages.find(l => l.extensions.includes(ext))
    ?? languages.find(l => l.name.toLowerCase() === ext)
}
async function languageFor(name: string) {
  const desc = languageDesc(name)
  return desc ? await desc.load() : null
}

// Everything reads app CSS variables, so the editor restyles live with the
// theme and the Settings → Appearance viewer palette — no oneDark, whose fixed
// blue-gray background used to sit as a hazy mismatched slab in the chrome.
// Prec.high keeps these rules above any language/extension defaults.
const baseTheme = Prec.high(EditorView.theme({
  '&': { height: '100%', fontSize: '12px', backgroundColor: 'var(--bg3)', color: 'var(--text2)' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
  // The gutter shares the code's background, as in the read-only viewer, so
  // switching View / Edit does not shift the page.
  '.cm-gutters': { backgroundColor: 'var(--bg3)', color: 'var(--faint)', border: 'none', paddingRight: '4px' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px', minWidth: '28px' },
  '.cm-foldGutter .cm-gutterElement': { color: 'var(--faint)', width: '12px' },
  '.cm-activeLine': { backgroundColor: 'rgba(128,128,128,.07)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text2)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'rgba(128,128,128,.22)', outline: 'none' },
  '.cm-tooltip': { backgroundColor: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '8px', color: 'var(--text2)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--text)' },
  '.cm-content': { caretColor: 'var(--accent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection':
    { backgroundColor: 'var(--selection) !important' },
  '.cm-selectionMatch': { backgroundColor: 'rgba(128,128,128,.18)' },
  '.cm-panels': { backgroundColor: 'var(--panel)', color: 'var(--text)', borderTop: '1px solid var(--line)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--line)', borderTop: 'none' },
  '.cm-panels input, .cm-panels button': { fontFamily: 'inherit' },
  '.cm-search': { fontSize: '11.5px', padding: '6px 10px' },
  '.cm-search input.cm-textfield': { background: 'var(--bg2)', border: '1px solid var(--line2)', borderRadius: '6px', color: 'var(--text)', padding: '3px 7px' },
  '.cm-search button.cm-button': { background: 'var(--panel2)', backgroundImage: 'none', border: '1px solid var(--line2)', borderRadius: '6px', color: 'var(--text2)', padding: '2px 9px' },
  '.cm-searchMatch': { backgroundColor: 'rgba(245,196,81,.18)', outline: '1px solid rgba(245,196,81,.35)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgba(245,196,81,.38)' },
  '&.cm-focused': { outline: 'none' },
}))

// Token colors from the shared --hl-* variables (same source as the read-only
// viewer's regex highlighter), so both surfaces always agree.
const varHighlight = syntaxHighlighting(HighlightStyle.define([
  { tag: [t.comment, t.blockComment, t.lineComment], color: 'var(--hl-comment)', fontStyle: 'italic' },
  { tag: [t.string, t.special(t.string), t.regexp, t.docString], color: 'var(--hl-string)' },
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.bool, t.null, t.self], color: 'var(--hl-keyword)' },
  { tag: [t.number, t.integer, t.float, t.atom], color: 'var(--hl-number)' },
  { tag: [t.typeName, t.tagName, t.className, t.namespace], color: 'var(--hl-tag)' },
  { tag: [t.attributeName, t.propertyName, t.labelName], color: 'var(--hl-attr)' },
  { tag: [t.heading], color: 'var(--text)', fontWeight: '700' },
  { tag: [t.link, t.url], color: 'var(--hl-tag)', textDecoration: 'underline' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: '700' },
]))

export function CodeEditor({ path, initial, baseline, onSave, onClose, onDocChange, reveal, closable = true }: {
  path: string
  /** put the cursor on this 1-based line and center it; a new `seq` repeats it */
  reveal?: { line: number; seq: number }
  initial: string
  /** the text considered "saved" for dirty tracking — defaults to `initial`.
   *  Differs from it when the host restores an unsaved draft over the disk
   *  snapshot, so the editor opens already dirty. */
  baseline?: string
  /** persist the buffer (fs adapter write); throw to surface the error */
  onSave: (text: string) => Promise<void>
  /** leave the editor (host returns to its viewer) */
  onClose: () => void
  /** show the status bar's Close button; hosts with their own View / Edit
   *  switch turn it off */
  closable?: boolean
  /** fired on every doc change (and after a save) with the current text and
   *  whether it differs from the saved baseline — hosts mirror this into
   *  per-tab draft state */
  onDocChange?: (text: string, dirty: boolean) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [note, setNote] = useState<string | null>(null)
  const [cursor, setCursor] = useState({ line: 1, col: 1, selected: 0 })
  const language = languageDesc(path.slice(path.lastIndexOf('/') + 1))?.name ?? 'Plain text'
  const savedRef = useRef(baseline ?? initial)
  const onDocChangeRef = useRef(onDocChange)
  onDocChangeRef.current = onDocChange

  const save = async () => {
    const view = viewRef.current
    if (!view || busyRef.current) return
    const text = view.state.doc.toString()
    busyRef.current = true
    setBusy(true)
    setNote(null)
    try {
      await onSave(text)
      if (viewRef.current === view) {
        savedRef.current = text
        const nowDirty = view.state.doc.toString() !== text
        setDirty(nowDirty)
        onDocChangeRef.current?.(view.state.doc.toString(), nowDirty)
        setNote('saved')
        window.setTimeout(() => {
          if (viewRef.current === view) setNote(null)
        }, 1800)
      }
    } catch (e) {
      if (viewRef.current === view) setNote(e instanceof Error ? e.message : String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save

  /** Put back the saved text, staying in the editor. */
  const revert = () => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: savedRef.current } })
    view.focus()
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const langCompartment = new Compartment()
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initial,
        extensions: [
          basicSetup,
          keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => { void saveRef.current(); return true } },
            indentWithTab,
          ]),
          langCompartment.of([]),
          varHighlight,
          baseTheme,
          EditorView.updateListener.of(u => {
            if (u.selectionSet || u.docChanged) {
              const sel = u.state.selection.main
              const line = u.state.doc.lineAt(sel.head)
              setCursor({ line: line.number, col: sel.head - line.from + 1, selected: Math.abs(sel.to - sel.from) })
            }
            if (u.docChanged) {
              const text = u.state.doc.toString()
              const nowDirty = text !== savedRef.current
              setDirty(nowDirty)
              onDocChangeRef.current?.(text, nowDirty)
            }
          }),
        ],
      }),
    })
    viewRef.current = view
    savedRef.current = baseline ?? initial
    setDirty(view.state.doc.toString() !== savedRef.current)
    void languageFor(path.slice(path.lastIndexOf('/') + 1)).then(lang => {
      if (lang && viewRef.current === view) view.dispatch({ effects: langCompartment.reconfigure(lang) })
    })
    view.focus()
    return () => {
      view.destroy()
      if (viewRef.current === view) viewRef.current = null
    }
    // Same-file prop refreshes can follow a save. Keep the live buffer intact;
    // opening another path (or remounting this editor) loads a fresh snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  const revealedRef = useRef(0)
  useEffect(() => {
    const view = viewRef.current
    if (!view || !reveal || revealedRef.current === reveal.seq) return
    revealedRef.current = reveal.seq
    const doc = view.state.doc
    const pos = doc.line(Math.min(Math.max(1, reveal.line), doc.lines)).from
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) })
    view.focus()
  }, [reveal])

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg3)' }}>
      <div ref={hostRef} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }} />
      <div className="editor-status mono">
        <span title="Line and column">Ln {cursor.line}, Col {cursor.col}{cursor.selected ? ` (${cursor.selected} selected)` : ''}</span>
        <span>{language}</span>
        {note && (
          <span title={note} style={{ color: note === 'saved' ? 'var(--green)' : 'var(--red-soft)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {note === 'saved' ? 'Saved' : note}
          </span>
        )}
        <div style={{ flex: 1 }} />
        {dirty && <span style={{ color: 'var(--amber)' }}>● Unsaved</span>}
        {dirty && <button className="es-btn" onClick={revert} disabled={busy} title="Put back the saved text">Revert</button>}
        {closable && <button className="es-btn" onClick={onClose} title={dirty ? 'Discard the changes and close the editor' : 'Close the editor'}>{dirty ? 'Discard & close' : 'Close'}</button>}
        {(dirty || busy) && (
          <button className="es-btn primary" disabled={!dirty || busy} title="Save (⌘S)" onClick={() => { void save() }}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        )}
      </div>
    </div>
  )
}
