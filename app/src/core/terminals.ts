// One xterm.js Terminal per session, kept alive across pane mounts so the
// scrollback survives tab switches. Raw PTY bytes fan out from a single
// session-data listener; keystrokes go straight back to the PTY.
import { noteTyping } from './typing'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { SerializeAddon } from '@xterm/addon-serialize'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import { onSessionData, openExternal, resizeSession, writeSession } from './native'
import { filePathMatches, oscLinkTarget, urlLinksAt } from './terminal-links'
import { TerminalInputBuffer } from './terminal-input'
import { runTerminalSearch } from './terminal-search'

export interface Entry {
  term: Terminal
  fit: FitAddon
  /** lazily loaded — only when something (the mobile companion) serializes */
  serializer?: SerializeAddon
  /** lazily loaded — only when the pane opens the find bar */
  search?: SearchAddon
  /** GPU renderer, held only while the terminal's pane is mounted */
  gl?: WebglAddon
  onPlainLine: ((line: string) => void) | null
  onUserInput: (() => void) | null
  /** Enter pressed — the text reconstructed from user keystrokes is submitted */
  onUserSubmit: ((text: string) => void) | null
  input: TerminalInputBuffer
  /** called on every raw output chunk — TUI redraws often contain no newlines */
  onActivity: (() => void) | null
  /** the mounted pane's find bar opener (Cmd/Ctrl+F inside the terminal) */
  onSearchOpen: (() => void) | null
  /** the mounted pane's file-link handler (ctrl/cmd+click on a path) */
  onOpenFile: ((path: string, line?: number) => void) | null
  /** the find bar's current match state */
  onSearchResults: ((index: number, count: number) => void) | null
  pending: string
  /** per-session streaming decoder — partial UTF-8 must not mix across PTYs */
  decoder: TextDecoder
}

const entries = new Map<string, Entry>()

// ── theme-aware terminal palettes ────────────────────────────────────────────
// xterm paints to canvas, so CSS variables don't resolve — each app theme
// carries a literal ANSI palette. Dark/midnight share the dark palette; light
// and paper get legible-on-light colors.

const DARK_TERM = {
  background: '#121317', foreground: '#CBCED6', cursor: '#F5C451',
  selectionBackground: 'var(--accent-border)',
  black: '#1a1e26', red: '#FF7A7A', green: '#3DDC97', yellow: '#F5C451',
  blue: '#7FD1FF', magenta: '#C77DFF', cyan: '#7FE3B0', white: '#E7E9F0',
  brightBlack: '#4a5262', brightRed: '#FF9B9B', brightGreen: '#7FE3B0',
  brightYellow: '#FFD98A', brightBlue: '#A8DFFF', brightMagenta: '#DCA9FF',
  brightCyan: '#A5F0CC', brightWhite: '#FFFFFF',
}

const LIGHT_TERM = {
  background: '#FAFBFC', foreground: '#24292F', cursor: '#B07D10',
  selectionBackground: 'rgba(176,125,16,.25)',
  black: '#24292F', red: '#C62828', green: '#1A7F37', yellow: '#9A6700',
  blue: '#0550AE', magenta: '#8250DF', cyan: '#1B7C83', white: '#8C959F',
  brightBlack: '#57606A', brightRed: '#A40E26', brightGreen: '#2DA44E',
  brightYellow: '#7D4E00', brightBlue: '#218BFF', brightMagenta: '#A475F9',
  brightCyan: '#3192AA', brightWhite: '#6E7781',
}

const PAPER_TERM = {
  ...LIGHT_TERM,
  background: '#F4EFE4', foreground: '#3A342A', cursor: '#8A6D1F',
  selectionBackground: 'rgba(138,109,31,.22)',
  black: '#3A342A', white: '#8A8069', brightWhite: '#6E6553',
}

const FOREST_TERM = {
  ...DARK_TERM,
  background: '#09110C', cursor: '#5FD68B',
  selectionBackground: 'rgba(95,214,139,.28)',
}

const SAKURA_TERM = {
  ...LIGHT_TERM,
  background: '#FBF5F6', foreground: '#2B2126', cursor: '#C14E6E',
  selectionBackground: 'rgba(193,78,110,.22)',
  black: '#2B2126',
}

/** Literal xterm palette for one app theme (pure — unit-testable). */
export function termThemeFor(theme: string): typeof DARK_TERM {
  if (theme === 'light') return LIGHT_TERM
  if (theme === 'paper') return PAPER_TERM
  if (theme === 'forest') return FOREST_TERM
  if (theme === 'sakura') return SAKURA_TERM
  return DARK_TERM // dark + midnight
}

// custom accent (Settings → Appearance): tints the cursor + selection of every
// terminal, current and future — xterm paints to canvas, so CSS vars can't
let termAccent: string | null = null

/** Remember the app's accent override for terminal palettes (null = theme default). */
export function setTerminalAccent(accent: string | null) {
  termAccent = accent && /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : null
}

/** A theme palette with the user's accent applied (pure given module state). */
export function accentedTermTheme(theme: string): typeof DARK_TERM {
  const base = termThemeFor(theme)
  if (!termAccent) return base
  // 8-digit hex alpha ≈ the app's --selection opacity
  return { ...base, cursor: termAccent, selectionBackground: `${termAccent}48` }
}

/** The TERMINAL theme stamped on <html> by the appearance system — separate
 *  from the app theme, since terminals default to dark on any app look. */
function currentAppTheme(): string {
  if (typeof document === 'undefined') return 'dark'
  const root = document.documentElement
  return root.getAttribute('data-term-theme') ?? root.getAttribute('data-theme') ?? 'dark'
}

// A tab can carry its own palette; those terminals ignore the global theme.
const sessionThemes = new Map<string, string>()

/** Give one session's terminal its own palette (undefined: follow Settings). */
export function setSessionTermTheme(id: string, theme: string | undefined) {
  if (theme) sessionThemes.set(id, theme)
  else sessionThemes.delete(id)
  const entry = entries.get(id)
  if (entry) entry.term.options.theme = accentedTermTheme(theme ?? currentAppTheme())
}

/** Repaint every open terminal for a theme change (xterm ignores CSS vars). */
export function applyTerminalTheme(theme: string) {
  const palette = accentedTermTheme(theme)
  for (const [id, entry] of entries) entry.term.options.theme = sessionThemes.has(id) ? accentedTermTheme(sessionThemes.get(id)!) : palette
}
let listenerStarted = false
let oscListener: ((id: string, code: number, data: string) => void) | undefined

/** Receive the status (7501) and resume (7577) reports programs print. */
export function onTerminalOsc(cb: (id: string, code: number, data: string) => void): () => void {
  oscListener = cb
  return () => { if (oscListener === cb) oscListener = undefined }
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]|[\x00-\x08\x0b-\x1f\x7f]/g

/** Install the single native-data listener that routes PTY bytes to registered terminals. */
function ensureListener() {
  if (listenerStarted) return
  listenerStarted = true
  onSessionData(e => {
    const entry = entries.get(e.id)
    if (!entry) return
    entry.term.write(e.bytes)
    entry.onActivity?.()
    if (entry.onPlainLine) {
      entry.pending += entry.decoder.decode(e.bytes, { stream: true })
      const parts = entry.pending.split(/\r\n|\n|\r/)
      entry.pending = parts.pop() ?? ''
      for (const raw of parts) {
        const line = raw.replace(ANSI_RE, '').trimEnd()
        if (line) entry.onPlainLine(line)
      }
      if (entry.pending.length > 4000) entry.pending = entry.pending.slice(-2000)
    }
  })
}

/** Return an existing terminal or create and wire one for a session id. */
/** Addon link handlers: returns true when an addon took the URL. Installed by
 *  the app runtime so this registry stays free of store/addon imports. */
let linkInterceptor: ((sessionId: string, url: string) => boolean) | null = null
export function setTerminalLinkInterceptor(fn: ((sessionId: string, url: string) => boolean) | null) {
  linkInterceptor = fn
}

/** Whether the program in the terminal enabled bracketed paste (Claude Code,
 *  Codex, zsh and most TUIs do): multi-line text can then go in as one paste. */
export function bracketedPasteOn(id: string): boolean {
  try { return Boolean(entries.get(id)?.term.modes.bracketedPasteMode) } catch { return false }
}

/** The text currently selected in a session's terminal ('' when none). */
// GUI sessions have no xterm. Their panes record the transcript selection here
// so {selection} prompts work the same for both.
const guiSelections = new Map<string, string>()
export function setGuiSelection(id: string, text: string) {
  if (text) guiSelections.set(id, text)
  else guiSelections.delete(id)
}

export function terminalSelection(id: string): string {
  try { return entries.get(id)?.term.getSelection() || guiSelections.get(id) || '' } catch { return '' }
}

export function getTerminal(
  id: string,
  onPlainLine?: (line: string) => void,
  onUserInput?: () => void,
  onActivity?: () => void,
  onUserSubmit?: (text: string) => void,
): Entry {
  ensureListener()
  let entry = entries.get(id)
  if (!entry) {
    const term = new Terminal({
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 5000,
      theme: accentedTermTheme(sessionThemes.get(id) ?? currentAppTheme()),
      // TUIs style themselves with the FIXED 256-color palette (dark-tuned
      // grays), which only xterm can rescue on a light background: this makes
      // it nudge any foreground below 4.5:1 contrast until it's readable
      // (VS Code ships the same value).
      minimumContrastRatio: 4.5,
      // OSC 8 hyperlinks (Claude Code wraps URLs and paths in them) win over
      // the link providers below; without this, xterm's default confirm() +
      // window.open() made ⌘-click on them do nothing
      linkHandler: {
        allowNonHttpProtocols: true,
        activate(ev, uri) {
          if (!(ev.ctrlKey || ev.metaKey)) return
          const target = oscLinkTarget(uri)
          if (target?.kind === 'file') entries.get(id)?.onOpenFile?.(target.path, target.line)
          else if (target && (ev.altKey || !linkInterceptor?.(id, target.url))) void openExternal(target.url)
        },
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    // Status and resume commands the program reports itself (OSC 7501 and
    // 7577, the protocols Herdr defined); consumed so nothing is drawn
    for (const code of [7501, 7577]) term.parser.registerOscHandler(code, data => { oscListener?.(id, code, data); return true })
    // ctrl/cmd+click a URL → default browser. Plain clicks fall through to the
    // terminal (TUIs get their mouse events; no accidental navigation).
    // Replaces the web-links addon, which only joins soft wraps and so broke
    // on URLs a TUI wrapped onto the next row itself.
    term.registerLinkProvider({
      provideLinks(y, cb) {
        const buf = term.buffer.active
        const row = (i: number) => {
          const line = buf.getLine(i)
          return line ? { text: line.translateToString(true), wrapped: line.isWrapped } : undefined
        }
        const links = urlLinksAt(row, y - 1, term.cols)
        cb(links.length ? links.map(link => ({
          range: { start: link.start, end: link.end },
          text: link.url,
          decorations: { pointerCursor: true, underline: true },
          activate(ev: MouseEvent) {
            if (!(ev.ctrlKey || ev.metaKey)) return
            // an addon link handler may claim it; holding ⌥/Alt always opens the browser
            if (!ev.altKey && linkInterceptor?.(id, link.url)) return
            void openExternal(link.url)
          },
        })) : undefined)
      },
    })
    // ctrl/cmd+click a file path → the session's Files viewer. The mounted
    // pane owns resolution (cwd join) via its onOpenFile callback.
    term.registerLinkProvider({
      provideLinks(y, cb) {
        const line = term.buffer.active.getLine(y - 1)
        if (!line || line.isWrapped) return cb(undefined)
        const text = line.translateToString(true)
        cb(filePathMatches(text).map(match => ({
          range: { start: { x: match.index + 1, y }, end: { x: match.index + match.length, y } },
          text: text.slice(match.index, match.index + match.length),
          decorations: { pointerCursor: true, underline: true },
          activate(ev: MouseEvent) {
            if (ev.ctrlKey || ev.metaKey) entries.get(id)?.onOpenFile?.(match.path, match.line)
          },
        })))
      },
    })
    // Cmd+F (mac) / Ctrl+Shift+F opens the pane's find bar. Plain Ctrl+F must
    // keep reaching the shell (readline forward-char).
    term.attachCustomKeyEventHandler(ev => {
      const findKey = ev.key.toLowerCase() === 'f' && (ev.metaKey || (ev.ctrlKey && ev.shiftKey))
      if (ev.type === 'keydown' && findKey) {
        entries.get(id)?.onSearchOpen?.()
        return false
      }
      return true
    })
    term.onData(data => {
      const entry = entries.get(id)
      // scroll/mouse/arrow escape sequences are not the user answering a prompt
      if (!data.startsWith('\x1b[')) {
        entry?.onUserInput?.()
        noteTyping(id)
      }
      for (const text of entry?.input.feed(data) ?? []) entry?.onUserSubmit?.(text)
      writeSession(id, data).catch(() => {})
    })
    entry = { term, fit, onPlainLine: onPlainLine ?? null, onUserInput: onUserInput ?? null, onActivity: onActivity ?? null, onUserSubmit: onUserSubmit ?? null, input: new TerminalInputBuffer(), onSearchOpen: null, onOpenFile: null, onSearchResults: null, pending: '', decoder: new TextDecoder() }
    entries.set(id, entry)
  } else {
    if (onPlainLine) entry.onPlainLine = onPlainLine
    if (onUserInput) entry.onUserInput = onUserInput
    if (onActivity) entry.onActivity = onActivity
    if (onUserSubmit) entry.onUserSubmit = onUserSubmit
  }
  return entry
}

/** Switch a mounted terminal to the WebGL renderer. The DOM renderer re-lays
 *  out a span per row on every frame, which stutters under fast TUI output and
 *  competes with keystroke handling. Contexts are a browser-capped resource
 *  (~16), so panes enable this on mount and release it on unmount. */
export function enableGpuRenderer(id: string) {
  const entry = entries.get(id)
  if (!entry || entry.gl || !entry.term.element) return
  try {
    const gl = new WebglAddon()
    gl.onContextLoss(() => {
      gl.dispose()
      if (entry.gl === gl) entry.gl = undefined
    }) // xterm falls back to DOM; don't clear a replacement renderer
    entry.term.loadAddon(gl)
    entry.gl = gl
  } catch { /* no WebGL — DOM renderer still works */ }
}

/** Release a pane's WebGL context (pane unmounted; terminal stays alive). */
export function disableGpuRenderer(id: string) {
  const entry = entries.get(id)
  if (!entry?.gl) return
  try { entry.gl.dispose() } catch { /* already lost */ }
  entry.gl = undefined
}

/** Read the currently rendered screen as normalized, non-empty visible rows. */
/** True when the user typed text into this terminal's line and has not
 *  pressed Enter yet (best effort: a TUI may clear its line itself). */
export function terminalHasDraft(id: string): boolean {
  return entries.get(id)?.input.hasText() ?? false
}

export function readScreen(id: string, maxRows = 30): string[] {
  const entry = entries.get(id)
  if (!entry) return []
  const buf = entry.term.buffer.active
  const lines: string[] = []
  const start = Math.max(0, buf.length - entry.term.rows)
  for (let y = start; y < buf.length; y++) {
    const l = buf.getLine(y)
    if (!l) continue
    const txt = l.translateToString(true).trimEnd()
    if (txt) lines.push(txt)
  }
  return lines.slice(-maxRows)
}

/** Report whether the session is showing a full-screen TUI buffer. */
export function isAltScreen(id: string): boolean {
  return entries.get(id)?.term.buffer.active.type === 'alternate'
}

/** Whether scrolling this session means telling the APP to scroll: a full-
 *  screen TUI (alternate buffer: no scrollback of its own) or an app that
 *  turned on mouse reporting. A plain shell scrolls its own scrollback. */
export function appScrolls(id: string): 'mouse' | 'keys' | null {
  const term = entries.get(id)?.term
  if (!term) return null
  if (term.modes.mouseTrackingMode !== 'none') return 'mouse'
  return term.buffer.active.type === 'alternate' ? 'keys' : null
}

/** Bytes that scroll the app by `lines` (negative = up), encoded exactly as
 *  xterm's own wheel handling would: mouse-wheel reports when the app enabled
 *  mouse tracking (SGR or legacy encoding), else arrow keys in the alternate
 *  buffer (honoring application-cursor mode). Null when the session scrolls
 *  its own scrollback instead. A phone drag can't go through xterm's wheel
 *  path (no DOM event on this machine), so it is encoded here. */
export function appScrollInput(id: string, lines: number): string | null {
  const term = entries.get(id)?.term
  if (!term || !appScrolls(id)) return null
  // the mouse encoding has no public API; SGR (1006) is what modern TUIs use
  const encoding = (term as unknown as { _core?: { coreMouseService?: { activeEncoding?: string } } })
    ._core?.coreMouseService?.activeEncoding ?? 'SGR'
  return encodeAppScroll({
    mouse: term.modes.mouseTrackingMode !== 'none',
    appCursor: term.modes.applicationCursorKeysMode,
    encoding, cols: term.cols, rows: term.rows,
  }, lines)
}

/** Pure encoder behind appScrollInput. */
export function encodeAppScroll(
  m: { mouse: boolean; appCursor: boolean; encoding: string; cols: number; rows: number },
  lines: number,
): string {
  const n = Math.min(30, Math.abs(Math.round(lines)))
  if (!n) return ''
  if (m.mouse) {
    const btn = lines < 0 ? 64 : 65
    const col = Math.max(1, Math.ceil(m.cols / 2))
    const row = Math.max(1, Math.ceil(m.rows / 2))
    const one = m.encoding === 'DEFAULT'
      ? `\x1b[M${String.fromCharCode(32 + btn, 32 + Math.min(col, 223), 32 + Math.min(row, 223))}`
      : `\x1b[<${btn};${col};${row}M`
    return one.repeat(n)
  }
  return `\x1b${m.appCursor ? 'O' : '['}${lines < 0 ? 'A' : 'B'}`.repeat(n)
}

/** Whether the session's xterm currently has DECCKM (application cursor keys)
 *  enabled — TUIs like vim, less, and opencode expect SS3 (`\x1bOA`) instead
 *  of CSI (`\x1b[A`) for arrow keys when this mode is active. */
export function isAppCursorMode(id: string): boolean {
  return entries.get(id)?.term.modes.applicationCursorKeysMode ?? false
}

/** Bytes for a remote tap at 1-based cell (`col`, `row`): a left-button
 *  press and release in the app's mouse protocol, so TUI buttons a phone taps
 *  work like a desktop click. Null when the app is not tracking the mouse. */
export function appClickInput(id: string, col: number, row: number): string | null {
  const term = entries.get(id)?.term
  if (!term || term.modes.mouseTrackingMode === 'none') return null
  const encoding = (term as unknown as { _core?: { coreMouseService?: { activeEncoding?: string } } })
    ._core?.coreMouseService?.activeEncoding ?? 'SGR'
  return encodeAppClick({ tracking: term.modes.mouseTrackingMode, encoding, cols: term.cols, rows: term.rows }, col, row)
}

/** Pure encoder behind appClickInput. X10 tracking reports presses only. */
export function encodeAppClick(
  m: { tracking: string; encoding: string; cols: number; rows: number },
  col: number, row: number,
): string {
  const c = Math.max(1, Math.min(m.cols, Math.round(col)))
  const r = Math.max(1, Math.min(m.rows, Math.round(row)))
  if (m.encoding === 'SGR') {
    const press = `\x1b[<0;${c};${r}M`
    return m.tracking === 'x10' ? press : press + `\x1b[<0;${c};${r}m`
  }
  const at = (btn: number) => `\x1b[M${String.fromCharCode(32 + btn, 32 + Math.min(c, 223), 32 + Math.min(r, 223))}`
  return m.tracking === 'x10' ? at(0) : at(0) + at(3)
}

/** Sessions whose size a remote device (the phone, in fit mode) owns. */
const remoteSized = new Set<string>()

/** A remote device takes terminal focus: size BOTH the desktop xterm and the
 *  PTY to the remote's dimensions so every device renders the same layout.
 *  Routine desktop refits (layout changes, pane remounts) leave that size
 *  alone; only reclaimTerminal (clicking the pane, the remote leaving) takes
 *  it back. They used to snap the PTY back to the desktop's size behind the
 *  phone's back, which left the phone with a mis-sized, half-empty screen. */
export function remoteResize(id: string, rows: number, cols: number) {
  const entry = entries.get(id)
  if (!entry) return
  remoteSized.add(id)
  const r = Math.min(120, Math.max(8, Math.round(rows)))
  const c = Math.min(400, Math.max(20, Math.round(cols)))
  try { entry.term.resize(c, r) } catch { /* not attached yet */ }
  resizeSession(id, r, c).catch(() => {})
}

/** Serialize a session's terminal buffer to ANSI text (colors, layout, and a
 *  bounded scrollback intact) so another xterm — the mobile companion's — can
 *  replay it pixel-faithfully. Empty string when the terminal doesn't exist. */
export function serializeScreen(id: string, scrollback = 80): string {
  const entry = entries.get(id)
  if (!entry) return ''
  if (!entry.serializer) {
    entry.serializer = new SerializeAddon()
    entry.term.loadAddon(entry.serializer)
  }
  try {
    return entry.serializer.serialize({ scrollback })
  } catch {
    return ''
  }
}

// ── find bar plumbing ────────────────────────────────────────────────────────

/** Lazily attach the search addon and forward its result counts. */
function ensureSearch(entry: Entry): SearchAddon {
  if (!entry.search) {
    const search = new SearchAddon()
    try {
      entry.term.loadAddon(search)
      entry.search = search
    } catch (error) {
      try { search.dispose() } catch { /* partially activated */ }
      throw error
    }
  }
  return entry.search
}

function discardSearch(entry: Entry) {
  try { entry.search?.clearDecorations() } catch { /* broken addon */ }
  try { entry.search?.dispose() } catch { /* already disposed */ }
  entry.search = undefined
  try { entry.term.clearSelection() } catch { /* disposed terminal */ }
  entry.onSearchResults?.(-1, 0)
}

/** Find bar search: select the next/previous match. Decoration mode is omitted
 *  deliberately because its async write/resize rescans can throw on live PTYs. */
export function findInTerminal(id: string, query: string, dir: 'next' | 'prev', incremental = false): boolean {
  const entry = entries.get(id)
  if (!entry) return false
  try {
    const found = runTerminalSearch(ensureSearch(entry), query, dir, incremental)
    // SearchAddon only calculates total counts in unsafe decoration mode. Keep
    // the UI honest: -1 means a current match exists but the total is unknown.
    entry.onSearchResults?.(found ? 0 : -1, found ? -1 : 0)
    return found
  } catch (error) {
    console.warn('[yaam] terminal search reset after addon failure:', error)
    discardSearch(entry)
    return false
  }
}

/** Close the find bar: drop highlights and the selection it left behind. */
export function clearTerminalSearch(id: string) {
  const entry = entries.get(id)
  if (!entry) return
  try {
    entry.search?.clearDecorations()
    entry.term.clearSelection()
    entry.onSearchResults?.(-1, 0)
  } catch (error) {
    console.warn('[yaam] terminal search cleanup reset after addon failure:', error)
    discardSearch(entry)
  }
}

/** Open the mounted pane's find bar (the pane header's search button). */
export function openTerminalSearch(id: string) {
  entries.get(id)?.onSearchOpen?.()
}

/** Current xterm dimensions, so a respawn can open its PTY at the pane's real
 *  size instead of the backend's 24×80 default. */
export function terminalSize(id: string): { rows: number; cols: number } | null {
  const term = entries.get(id)?.term
  return term ? { rows: term.rows, cols: term.cols } : null
}

/** The desktop takes a session's size back from a remote device. */
export function reclaimTerminal(id: string) {
  remoteSized.delete(id)
  fitTerminal(id)
}

/** Fit xterm to its container and propagate the resulting size to the PTY,
 *  unless a remote device currently owns the size. */
export function fitTerminal(id: string) {
  const entry = entries.get(id)
  if (!entry || !entry.term.element || remoteSized.has(id)) return
  // a mid-unmount ResizeObserver tick measures 0 height — fitting then would
  // clamp the terminal to one row and wreck the viewport (measure the host
  // container: the xterm element itself sizes from the last fit)
  const host = entry.term.element.parentElement
  if (host && !host.clientHeight) return
  try {
    const before = `${entry.term.rows}x${entry.term.cols}`
    entry.fit.fit()
    const changed = `${entry.term.rows}x${entry.term.cols}` !== before
    resizeSession(id, entry.term.rows, entry.term.cols)
    if (changed) {
      // A reflow invalidates any active selection's cell coordinates and can
      // leave the WebGL grid painted at the previous cell metrics — the symptom
      // being clicks/selection landing on the wrong glyph and typed input
      // appearing offset. Drop the stale selection and force a full repaint so
      // the renderer re-measures against the new size.
      entry.term.clearSelection()
      entry.term.refresh(0, entry.term.rows - 1)
    }
  } catch { /* pane not laid out yet */ }
}

/**
 * Force a running TUI to repaint with two SIGWINCHes after its pane remounts;
 * resizing is safe where injecting replayed terminal text would corrupt it.
 */
export function repaintSession(id: string) {
  const entry = entries.get(id)
  if (!entry || !entry.term.element) return
  const { rows, cols } = entry.term
  resizeSession(id, rows, Math.max(2, cols - 1)).then(() => {
    window.setTimeout(() => { resizeSession(id, rows, cols).catch(() => {}) }, 140)
  }).catch(() => {})
}

// A TUI killed mid-render (Ctrl+C, crash) never restores the terminal: the
// xterm stays in the alternate screen with mouse tracking, bracketed paste,
// application cursor keys, and a hidden cursor — which reads as "frozen /
// corrupted". These sequences undo those modes WITHOUT clearing the main
// buffer, so the session's scrollback survives.
const MODE_RESTORE =
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l' + // mouse tracking off
  '\x1b[?2004l' + // bracketed paste off
  '\x1b[?1l' + // application cursor keys off
  '\x1b[?25h' + // cursor visible
  '\x1b[0m' // SGR attributes reset

/** Undo the terminal modes a dead process left behind (scrollback kept).
 *
 *  The alt-screen exit is deliberately conditional: xterm's `?1049l` handler
 *  "restores" the cursor even when nothing was ever saved, which lands at the
 *  top-left — the next process then overwrites (or clears) the preserved
 *  history from row 0, leaving a mostly blank screen with only its own last
 *  lines. So: leave the alt screen only when we are actually in it, and then
 *  re-park the cursor just below the last real content line so new output
 *  appends after the history. */
export function restoreTerminalModes(id: string) {
  const entry = entries.get(id)
  if (!entry) return
  const { term } = entry
  term.options.cursorBlink = true // revive a terminal quiesced by an earlier exit
  if (term.buffer.active.type !== 'alternate') {
    term.write(MODE_RESTORE) // modes only — the cursor is already where it belongs
    return
  }
  term.write('\x1b[?1049l\x1b[?47l' + MODE_RESTORE, () => {
    // the buffer switch has been processed — find where the normal-buffer
    // content actually ends and put the cursor on the line after it
    const buf = term.buffer.active
    let last = buf.length - 1
    while (last >= 0 && !(buf.getLine(last)?.translateToString(true) ?? '').trim()) last--
    const base = Math.max(0, buf.length - term.rows)
    const target = last - base + 2 // 1-based viewport row after the content
    if (target <= term.rows) term.write(`\x1b[${Math.max(1, target)};1H`)
    else term.write(`\x1b[${term.rows};1H\r\n`) // content fills the screen: scroll one line open
  })
}

/** Put a dead session's terminal to rest: normalize whatever modes the
 *  process left behind, then hide the cursor and stop it blinking — a paused
 *  session has nothing to type into, so a live cursor just reads as broken.
 *  restoreTerminalModes (the resume path) undoes this. */
export function quiesceTerminal(id: string) {
  const entry = entries.get(id)
  if (!entry) return
  restoreTerminalModes(id)
  entry.term.options.cursorBlink = false
  entry.term.write('\x1b[?25l')
}

/** Full xterm reset (modes + buffers) — the clean slate before a respawn
 *  reuses this terminal (resume), so the new process never inherits state. */
export function resetTerminal(id: string) {
  entries.get(id)?.term.reset()
}

/** Dispose xterm resources and remove a session from the module registry. */
export function disposeTerminal(id: string) {
  const entry = entries.get(id)
  if (entry) {
    entry.term.dispose()
    entries.delete(id)
  }
  remoteSized.delete(id)
}
