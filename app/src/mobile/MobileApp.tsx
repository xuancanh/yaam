// The phone companion — Conductor Mobile design: Space Grotesk headers, agent
// cards with tinted avatars and pulsing status pills, inbox-style approvals,
// free-flowing assistant chat, and a pill composer with file attachments
// pulled from the working folder via the rpc bridge.
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Markdown } from '../components/Markdown'
import { reconcile } from './reconcile'

// Lazy-loaded heavy chunks (xterm+WebGL and file/office/git viewers) so cold
// boot stays small and fast; served as content-hashed immutable /assets/* files.
const TerminalView = lazy(() => import('./TerminalView').then(m => ({ default: m.TerminalView })))
const FilesBrowser = lazy(() => import('./FilesGit').then(m => ({ default: m.FilesBrowser })))
const GitReview = lazy(() => import('./FilesGit').then(m => ({ default: m.GitReview })))
import { SessionFlow } from './SessionFlow'
import { PushCard } from './PushCard'
import { useInstallOffer } from './pwa'
import { IconAgents, IconBack, IconChat, IconClose, IconDownload, IconInbox, IconKeys, IconMaster, IconMic, IconPhoto, IconPlus, IconSend, IconShare, IconStop, IconTasks } from './icons'
import { RECLAIM_EVENT, RECLAIM_AFTER_MS } from './reclaim'
import type { RemoteSnapshot } from '../domains/remote/snapshot'
import {
  deviceToken, ensureUrlToken, fetchState, forgetPairing, resetDevice, pairingStatus, pingStatus, rememberUrlToken, requestPairing, sendCommand, streamUrl, uploadImage, flushOutbox, onOutbox, discardOutbox, reportPresence, resyncPush, wsUrl,
} from './api'
import { wsClose, wsIsOpen, wsOpen } from './ws'

const POLL_MS = 2000
const WATCHDOG_MS = 15_000
/** under the desktop's 25s presence window */
const PRESENCE_EVERY_MS = 10_000
const ATT_CONTENT_CAP = 6000

type Pairing = 'checking' | 'bad-token' | 'unreachable' | 'unpaired' | 'waiting' | 'paired'
type Tab = 'sessions' | 'approvals' | 'tasks' | 'chats' | 'master'
type Detail = { kind: 'task' | 'chat' | 'session'; id: string } | null
interface Attachment { name: string; path: string; text: string }

/** Wide viewport → desktop-style icon rail + master-detail instead of tabs. */
function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia('(min-width: 880px)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 880px)')
    const on = () => setWide(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return wide
}

/** Real device + browser name from the user agent (e.g. "Pixel 8 · Chrome"). */
function detectDeviceName(): string {
  const ua = navigator.userAgent
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Browser'
  let device = 'Device'
  if (/iPhone/.test(ua)) device = 'iPhone'
  else if (/iPad/.test(ua)) device = 'iPad'
  else if (/Android/.test(ua)) {
    const m = ua.match(/Android [^;)]+; ([^;)]+)/)
    device = m ? m[1].replace(/ Build\/.*/, '').trim() : 'Android'
  } else if (/Macintosh/.test(ua)) {
    device = navigator.maxTouchPoints > 1 ? 'iPad' : 'Mac'
  } else if (/Windows/.test(ua)) device = 'Windows PC'
  else if (/Linux/.test(ua)) device = 'Linux'
  return `${device} · ${browser}`
}

interface UADataNavigator {
  userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }> }
}

/** Deterministic tint for an avatar, from the design's agent palette. */
const AVATAR_COLORS = ['#E8A87C', '#34D399', '#B692F6', '#6C8EF5', '#F5C451', '#7FD1FF']
function tint(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}
const soft = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},.14)`
}
const border = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},.4)`
}
const initials = (name: string) => (name.match(/[\p{L}\p{N}]+/gu) ?? []).map(w => w[0]).slice(0, 2).join('').toUpperCase() || '··'

function Avatar({ name, size = 40 }: { name: string; size?: number }) {
  const c = tint(name)
  return (
    <div className="avatar" style={{ width: size, height: size, background: soft(c), border: `1px solid ${border(c)}`, color: c }}>
      {initials(name)}
    </div>
  )
}

function StatusPill({ status }: { status: string }) {
  const label: Record<string, string> = { running: 'Running', needs: 'Blocked', idle: 'Idle', error: 'Failed', progress: 'In progress', review: 'Review', backlog: 'Backlog', done: 'Done', failed: 'Failed' }
  return (
    <span className={`statuspill ${status}`}>
      <span className="sdot" />
      {label[status] ?? status}
    </span>
  )
}

function MobileMasterMark({ size = 28 }: { size?: number }) {
  const bar = (h: number) => (
    <span style={{ width: Math.max(3, Math.round(size * 0.11)), height: h, borderRadius: 999, background: '#1A1400', display: 'block' }} />
  )
  return (
    <span
      className="mastermark"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.3), gap: Math.max(2, Math.round(size * 0.08)) }}
    >
      {bar(Math.round(size * 0.22))}
      {bar(Math.round(size * 0.38))}
      {bar(Math.round(size * 0.55))}
    </span>
  )
}

// ---------------------------------------------------------------- pairing

function PairScreen({ state, onPair }: { state: Pairing; onPair: (name: string) => void }) {
  const [name, setName] = useState(detectDeviceName())
  const edited = useRef(false)
  useEffect(() => {
    const uad = (navigator as UADataNavigator).userAgentData
    uad?.getHighEntropyValues?.(['model'])
      .then(v => {
        if (v.model?.trim() && !edited.current) {
          setName(cur => `${v.model!.trim()} · ${cur.split(' · ')[1] ?? 'Browser'}`)
        }
      })
      .catch(() => {})
  }, [])
  if (state === 'checking') return <div className="pairwrap"><div className="spinner" /></div>
  if (state === 'bad-token') {
    return (
      <div className="pairwrap">
        <h2>Link out of date</h2>
        <p>This connect link is no longer current (it was rotated). Open the newest link from Settings → Remote Control on your desktop to pair this device. Devices that are already paired keep working on old links.</p>
      </div>
    )
  }
  if (state === 'unreachable') {
    return (
      <div className="pairwrap">
        <h2>Can't reach your desktop</h2>
        <p>YAAM on your computer didn't answer. Check that it's running and that this phone can reach it (same network, or the tunnel link).</p>
        <button className="btn accent" onClick={() => location.reload()}>Try again</button>
      </div>
    )
  }
  if (state === 'waiting') {
    return (
      <div className="pairwrap">
        <div className="spinner" />
        <h2>Waiting for approval…</h2>
        <p>Approve this device in the dialog on your desktop. Pairing completes here automatically.</p>
      </div>
    )
  }
  return (
    <div className="pairwrap">
      <h2>Pair this device</h2>
      <p>YAAM pairs devices explicitly: send a request, then approve it on your desktop. The minted device token is stored on both ends until you revoke it.</p>
      <input value={name} onChange={e => { edited.current = true; setName(e.target.value) }} placeholder="Device name" maxLength={40} />
      <button className="btn accent" onClick={() => onPair(name.trim() || detectDeviceName())}>Request pairing</button>
    </div>
  )
}

/** Opened offline with nothing received yet (an installed app launched while
 *  the desktop sleeps): say so instead of an endless spinner. The connection
 *  loop keeps retrying and fills the screen in once the desktop answers. */
function OfflineHero() {
  return (
    <div className="emptyhero" style={{ flex: 1, justifyContent: 'center' }}>
      <span className="ehicon"><IconAgents size={26} /></span>
      <div className="ehtitle">Waiting for your desktop</div>
      <div className="ehsub">It isn't reachable right now. This screen fills in by itself once it is. Messages you send are kept and delivered then.</div>
      <div className="spinner" style={{ marginTop: 10, width: 20, height: 20, borderWidth: 2 }} />
    </div>
  )
}

// ---------------------------------------------------------------- shared

const DRAFT_PREFIX = 'yaam-remote-draft:'
function loadDraft(key?: string): string {
  if (!key) return ''
  try { return localStorage.getItem(DRAFT_PREFIX + key) ?? '' } catch { return '' }
}
function saveDraft(key: string | undefined, text: string) {
  if (!key) return
  try {
    if (text) localStorage.setItem(DRAFT_PREFIX + key, text)
    else localStorage.removeItem(DRAFT_PREFIX + key)
  } catch { /* private mode: drafts just do not survive */ }
}

/** Touch keyboards have no Shift+Enter, so Return must stay a newline there
 *  (multi-line prompts) and the send button sends. A real keyboard keeps
 *  Enter-to-send. */
const coarsePointer = (): boolean => {
  try { return window.matchMedia('(pointer: coarse)').matches } catch { return false }
}

type SpeechCtor = new () => {
  lang: string; interimResults: boolean; continuous: boolean
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onend: (() => void) | null; onerror: (() => void) | null
  start(): void; stop(): void
}
/** Web Speech needs a secure context, so over the plain-HTTP LAN link it is
 *  absent and the keyboard's own dictation key is the way; behind an HTTPS
 *  tunnel the composer gets its own mic button. */
function speechCtor(): SpeechCtor | null {
  if (typeof window === 'undefined' || !window.isSecureContext) return null
  const w = window as unknown as { SpeechRecognition?: SpeechCtor; webkitSpeechRecognition?: SpeechCtor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

interface Photo { key: string; preview: string; path?: string; error?: string }

function Composer({ placeholder, onSend, onAttach, children, lead, draftKey, photos, terminal }: {
  placeholder: string
  onSend: (text: string) => void
  onAttach?: () => void
  children?: React.ReactNode
  /** accessory rendered at the left of the input row (e.g. the terminal keys) */
  lead?: React.ReactNode
  /** keeps the unsent draft across navigation and reloads */
  draftKey?: string
  /** offer a photo button; uploaded images are sent as desktop file paths
   *  (CLI agents read an image when its path is in the prompt) */
  photos?: boolean
  /** disable mobile autocorrect/autocapitalize for CLI terminal prompts */
  terminal?: boolean
}) {
  const [draft, setDraftState] = useState(() => loadDraft(draftKey))
  const [shots, setShots] = useState<Photo[]>([])
  const [listening, setListening] = useState(false)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const recRef = useRef<InstanceType<SpeechCtor> | null>(null)
  const draftRef = useRef(draft)
  const setDraft = (v: string) => { draftRef.current = v; setDraftState(v); saveDraft(draftKey, v) }

  // switching conversations swaps in that conversation's draft
  const keyRef = useRef(draftKey)
  useEffect(() => {
    if (keyRef.current === draftKey) return
    keyRef.current = draftKey
    const d = loadDraft(draftKey)
    draftRef.current = d
    setDraftState(d)
    shotsRef.current.forEach(p => URL.revokeObjectURL(p.preview))
    setShots([])
  }, [draftKey])

  // grow with the text up to the CSS max-height, then scroll inside
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${ta.scrollHeight}px`
  }, [draft])

  const shotsRef = useRef(shots)
  shotsRef.current = shots
  useEffect(() => () => {
    recRef.current?.stop()
    shotsRef.current.forEach(p => URL.revokeObjectURL(p.preview))
  }, [])

  const uploading = shots.some(p => !p.path && !p.error)
  const ready = shots.filter(p => p.path)
  const canSend = !uploading && (!!draft.trim() || ready.length > 0 || !!children)
  const send = () => {
    if (!canSend) return
    const text = [draft.trim(), ...ready.map(p => p.path)].filter(Boolean).join(' ')
    onSend(text)
    setDraft('')
    shots.forEach(p => URL.revokeObjectURL(p.preview))
    setShots([])
  }

  const pick = (files: FileList | null) => {
    for (const f of Array.from(files ?? []).slice(0, 4)) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setShots(cur => cur.concat([{ key, preview: URL.createObjectURL(f) }]))
      uploadImage(f).then(
        path => setShots(cur => cur.map(p => (p.key === key ? { ...p, path } : p))),
        (e: unknown) => setShots(cur => cur.map(p => (p.key === key ? { ...p, error: e instanceof Error ? e.message : 'upload failed' } : p))),
      )
    }
  }
  const dropShot = (key: string) => setShots(cur => cur.filter(p => {
    if (p.key === key) URL.revokeObjectURL(p.preview)
    return p.key !== key
  }))

  const Speech = speechCtor()
  const toggleMic = () => {
    if (!Speech) return
    if (recRef.current) { recRef.current.stop(); return }
    const rec = new Speech()
    rec.lang = navigator.language || 'en-US'
    rec.interimResults = false
    rec.continuous = true
    rec.onresult = e => {
      let said = ''
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) said += e.results[i][0].transcript
      said = said.trim()
      if (!said) return
      const cur = draftRef.current
      setDraft(cur ? `${cur}${/\s$/.test(cur) ? '' : ' '}${said}` : said)
    }
    rec.onend = rec.onerror = () => { recRef.current = null; setListening(false) }
    recRef.current = rec
    setListening(true)
    try { rec.start() } catch { recRef.current = null; setListening(false) }
  }

  return (
    <div className="composerwrap">
      {(children || shots.length > 0) && (
        <div className="attbar">
          {children}
          {shots.map(p => (
            <div key={p.key} className={`photochip${p.error ? ' err' : ''}`} title={p.error ?? p.path ?? 'Uploading…'}>
              <img src={p.preview} alt="" />
              {!p.path && !p.error && <span className="pspin" />}
              {p.error && <span className="perr">!</span>}
              <button className="arm" onClick={() => dropShot(p.key)} aria-label="Remove photo">✕</button>
            </div>
          ))}
        </div>
      )}
      <div className="composer">
        {lead}
        {onAttach && <button className="attachbtn" title="Attach a file from the working folder" aria-label="Attach a file" onClick={onAttach}><IconPlus /></button>}
        {photos && (
          <>
            <button className="attachbtn" title="Send a photo" aria-label="Send a photo" onClick={() => fileRef.current?.click()}><IconPhoto /></button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={e => { pick(e.currentTarget.files); e.currentTarget.value = '' }}
            />
          </>
        )}
        <textarea
          ref={taRef}
          rows={1}
          value={draft}
          placeholder={placeholder}
          enterKeyHint={coarsePointer() ? 'enter' : 'send'}
          autoCorrect={terminal ? 'off' : undefined}
          autoCapitalize={terminal ? 'off' : undefined}
          spellCheck={terminal ? false : undefined}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !coarsePointer()) { e.preventDefault(); send() }
          }}
          onFocus={e => {
            // iOS overlays the keyboard without resizing the layout — nudge
            // the composer back into the visible viewport
            const el = e.currentTarget
            setTimeout(() => el.scrollIntoView({ block: 'end' }), 250)
          }}
        />
        {Speech && (
          <button className={`attachbtn${listening ? ' rec' : ''}`} title={listening ? 'Stop dictation' : 'Dictate'} aria-label="Dictate" onClick={toggleMic}><IconMic /></button>
        )}
        <button className="sendbtn" disabled={!canSend} onClick={send} aria-label="Send"><IconSend /></button>
      </div>
    </div>
  )
}

/** Follow new content only while the reader is at the bottom. Scrolling up
 *  to read history must not get yanked down by a streaming reply; instead a
 *  "new messages" pill offers the jump. Sending (`mine` grows) always
 *  follows. The scroller is the enclosing `.body`. */
function useStickToBottom(count: number, lastLen: number, mine: number) {
  const endRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const [unseen, setUnseen] = useState(false)
  const scroller = () => endRef.current?.closest('.body') as HTMLElement | null
  useEffect(() => {
    const sc = scroller()
    if (!sc) return
    const on = () => {
      const b = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 56
      atBottom.current = b
      if (b) setUnseen(false)
    }
    sc.addEventListener('scroll', on, { passive: true })
    return () => sc.removeEventListener('scroll', on)
  }, [])
  const prevMine = useRef(mine)
  useLayoutEffect(() => {
    const sc = scroller()
    if (!sc) return
    if (mine > prevMine.current) atBottom.current = true
    prevMine.current = mine
    if (atBottom.current) sc.scrollTop = sc.scrollHeight
    else setUnseen(true)
  }, [count, lastLen, mine])
  const jump = () => {
    const sc = scroller()
    if (sc) sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' })
    atBottom.current = true
    setUnseen(false)
  }
  return { endRef, unseen, jump }
}

function NewBelow({ show, onJump }: { show: boolean; onJump: () => void }) {
  if (!show) return null
  return <button className="newpill" onClick={onJump}>↓ New messages</button>
}

type ChatMsg = { id: string; role: string; text: string }

const MsgRow = memo(function MsgRow({ m, botWho, botAvatar }: { m: ChatMsg; botWho?: string; botAvatar?: React.ReactNode }) {
  if (m.role === 'user') return <div className="bubble-user">{m.text}</div>
  if (m.role === 'system' || m.role === 'tool') return <div className="sysline">· {m.text.slice(0, 200)} ·</div>
  return (
    <div className="botrow">
      <div className="botavatar" title={botWho}>{botAvatar ?? '⚡'}</div>
      <div className="botbody"><Markdown text={m.text} /></div>
    </div>
  )
})

/** Chat transcript in the assistant design: user bubbles right, bot content
 *  free-flowing beside a small avatar, system lines centered mono. */
function Messages({ msgs, echoes, botWho, botAvatar }: {
  msgs: ChatMsg[]
  echoes: string[]
  botWho?: string
  botAvatar?: React.ReactNode
}) {
  const count = msgs.length + echoes.length
  const lastLen = msgs.length ? msgs[msgs.length - 1].text.length : 0
  const { endRef, unseen, jump } = useStickToBottom(count, lastLen, echoes.length)
  return (
    <div className="msgs">
      {msgs.filter(m => m.text).map(m => <MsgRow key={m.id} m={m} botWho={botWho} botAvatar={botAvatar} />)}
      {echoes.map((text, i) => (
        <div key={`echo-${i}`} className="bubble-user" style={{ opacity: 0.55 }}>{text}</div>
      ))}
      <div ref={endRef} />
      <NewBelow show={unseen} onJump={jump} />
    </div>
  )
}

const watcherRows = new WeakMap<object, { role: string; text: string }>()
function asAssistant<T extends { role: string; text: string }>(m: T): T {
  if (m.role !== 'watcher') return m
  let row = watcherRows.get(m)
  if (!row) { row = { ...m, role: 'assistant' }; watcherRows.set(m, row) }
  return row as T
}

// Shared empty list for a detail whose entity is gone: a fresh `[]` per render
// re-ran the echo effect every render and looped the phone at 100% CPU.
const NO_MSGS: { role: string; text: string }[] = []

/** Track optimistic sends per target until the snapshot reflects them. */
function useEchoes(msgs: { role: string; text: string }[]) {
  // each echo remembers how many user messages existed when it was sent, so an
  // attachment-only send (echoed as "(attached …)", never verbatim in the
  // transcript) settles once any newer user message lands
  const [pending, setPending] = useState<{ text: string; base: number }[]>([])
  const users = msgs.reduce((n, m) => n + (m.role === 'user' ? 1 : 0), 0)
  const usersRef = useRef(users)
  usersRef.current = users
  useEffect(() => {
    setPending(cur => {
      if (!cur.length) return cur
      const left = cur.filter(e => e.text.startsWith('(attached')
        ? users <= e.base
        : !msgs.some(m => m.role === 'user' && m.text.startsWith(e.text.slice(0, 80))))
      return left.length === cur.length ? cur : left
    })
  }, [msgs, users])
  const echoes = useMemo(() => pending.map(e => e.text), [pending])
  return { echoes, addEcho: (text: string) => setPending(cur => cur.concat([{ text, base: usersRef.current }])) }
}

/** Slide-in files sheet for browsing + attaching from a working folder. */
function FilesSheet({ root, onClose, onAttach }: { root: string; onClose: () => void; onAttach?: (a: Attachment) => void }) {
  return (
    <>
      <div className="sheetveil" onClick={onClose} />
      <div className="sheet">
        <div className="sheethead">
          <span style={{ width: 26, height: 26, borderRadius: 7, background: 'var(--accent-soft)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>📁</span>
          <span className="stitle">{root.slice(root.lastIndexOf('/') + 1) || root}</span>
          <button className="sclose" onClick={onClose}>✕</button>
        </div>
        <div className="sheetbody">
          <Suspense fallback={<div className="empty"><div className="spinner" /></div>}>
            <FilesBrowser root={root} onAttach={onAttach && (a => { onAttach(a); onClose() })} />
          </Suspense>
        </div>
      </div>
    </>
  )
}

// ---------------------------------------------------------------- screens

function TaskDetail({ snap, id }: { snap: RemoteSnapshot; id: string }) {
  const t = snap.tasks.find(x => x.id === id)
  const { echoes, addEcho } = useEchoes(t?.chat ?? NO_MSGS)
  // per-message cache over the reconciled (identity-stable) chat entries, so
  // MsgRow's memo holds for every unchanged message across pushes
  const chat = t?.chat
  const msgs = useMemo(() => (chat ?? []).map(asAssistant), [chat])
  if (!t) return <div className="empty">This task is gone.</div>
  return (
    <>
      <div className="body">
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <span className="name" style={{ fontSize: 17, whiteSpace: 'normal', fontFamily: 'var(--font-title)' }}>{t.title}</span>
          <StatusPill status={t.col} />
        </div>
        {t.description && <p style={{ color: 'var(--text2)', fontSize: 13.5, marginTop: 8, lineHeight: 1.55 }}>{t.description}</p>}
        {t.criteria.length > 0 && <div className="section">ACCEPTANCE CRITERIA</div>}
        {t.criteria.map((c, i) => <div key={i} className="crit"><span style={{ color: 'var(--green)' }}>✓</span>{c}</div>)}
        {t.watcherNote && <div className="warn">⌁ {t.watcherNote}</div>}
        {(t.col === 'backlog' || t.col === 'failed') && (
          <div className="btnrow">
            <button className="btn primary" onClick={() => void sendCommand({ kind: 'task_start', id: t.id })}>
              {t.col === 'failed' ? 'Retry task' : 'Start task'}
            </button>
          </div>
        )}
        <div className="section">WATCHER</div>
        <Messages msgs={msgs} echoes={echoes} botWho="watcher" />
      </div>
      <Composer placeholder="Message the watcher…" draftKey={`task:${t.id}`} onSend={text => { if (!text) return; addEcho(text); void sendCommand({ kind: 'task_chat', id: t.id, text }) }} />
    </>
  )
}

function ChatDetail({ snap, id }: { snap: RemoteSnapshot; id: string }) {
  const c = snap.chats.find(x => x.id === id)
  const { echoes, addEcho } = useEchoes(c?.msgs ?? NO_MSGS)
  const [atts, setAtts] = useState<Attachment[]>([])
  const [filesOpen, setFilesOpen] = useState(false)
  const folder = c?.cwd ?? ''
  if (!c) return <div className="empty">This chat is gone.</div>
  const pending = c.msgs.find(m => m.approval === 'pending')
  const send = (text: string) => {
    if (!text && atts.length === 0) return
    const payload = atts.length
      ? `${text}\n\n${atts.map(a => `Attached file \`${a.path}\`:\n\`\`\`\n${a.text.slice(0, ATT_CONTENT_CAP)}\n\`\`\``).join('\n\n')}`
      : text
    addEcho(text || `(attached ${atts.map(a => a.name).join(', ')})`)
    setAtts([])
    void sendCommand({ kind: 'chat_send', id: c.id, text: payload })
  }
  return (
    <>
      <div className="body">
        {c.msgs.length === 0 && echoes.length === 0 && (
          <div style={{ textAlign: 'center', padding: '56px 20px 24px' }}>
            <div className="botavatar" style={{ width: 50, height: 50, borderRadius: 15, margin: '0 auto 16px', fontSize: 24 }}>⚡</div>
            <div style={{ fontFamily: 'var(--font-title)', fontSize: 20, fontWeight: 600 }}>How can I help?</div>
            {folder && <div style={{ fontSize: 13, color: 'var(--mut)', marginTop: 6 }}>Working in <span className="mono" style={{ color: 'var(--text2)' }}>{folder.slice(folder.lastIndexOf('/') + 1)}</span></div>}
          </div>
        )}
        <Messages msgs={c.msgs} echoes={echoes} botWho={c.name} />
        {c.busy && <div className="sysline">· thinking… ·</div>}
        {(() => {
          // quick-reply chips + 👍/👎 on the latest reply, mirroring desktop
          const last = [...c.msgs].reverse().find(m => m.role === 'assistant')
          if (!last || c.busy || echoes.length) return null
          return (
            <>
              {!!last.suggestions?.length && (
                <div className="btnrow" style={{ flexWrap: 'wrap' }}>
                  {last.suggestions.map(r => (
                    <button key={r} className="btn ghost" onClick={() => { addEcho(r); void sendCommand({ kind: 'chat_reply', id: last.id, agent_id: c.id, text: r }) }}>
                      {r}
                    </button>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 14, justifyContent: 'flex-end', padding: '2px 14px 6px' }}>
                <button
                  style={{ background: 'none', border: 'none', fontSize: 15, opacity: last.feedback === 'up' ? 1 : 0.4, padding: 4 }}
                  onClick={() => void sendCommand({ kind: 'chat_rate', id: last.id, agent_id: c.id, ok: true })}
                >
                  👍
                </button>
                <button
                  style={{ background: 'none', border: 'none', fontSize: 15, opacity: last.feedback === 'down' ? 1 : 0.4, padding: 4 }}
                  onClick={() => void sendCommand({ kind: 'chat_rate', id: last.id, agent_id: c.id, ok: false })}
                >
                  👎
                </button>
              </div>
            </>
          )
        })()}
        {pending && (
          <div className="btnrow">
            <button className="btn ghost" onClick={() => void sendCommand({ kind: 'approve_chat', id: pending.id, agent_id: c.id, ok: false })}>Deny</button>
            <button className="btn primary" onClick={() => void sendCommand({ kind: 'approve_chat', id: pending.id, agent_id: c.id, ok: true })}>Allow</button>
          </div>
        )}
      </div>
      <Composer
        placeholder="Ask anything"
        draftKey={`chat:${c.id}`}
        onSend={send}
        onAttach={folder ? () => setFilesOpen(true) : undefined}
      >
        {atts.length > 0 && atts.map((a, i) => (
          <div key={i} className="attchip">
            <span className="aicon">📄</span>
            <span className="aname">{a.name}</span>
            <button className="arm" onClick={() => setAtts(cur => cur.filter((_, idx) => idx !== i))}>✕</button>
          </div>
        ))}
      </Composer>
      {filesOpen && folder && (
        <FilesSheet root={folder} onClose={() => setFilesOpen(false)} onAttach={a => setAtts(cur => cur.concat([a]))} />
      )}
    </>
  )
}

const TERM_FONT_KEY = 'yaam-remote-term-font'
function loadTermFont(): number {
  try {
    const n = Number(localStorage.getItem(TERM_FONT_KEY))
    return Number.isFinite(n) && n >= 8 && n <= 18 ? Math.round(n) : 11
  } catch { return 11 }
}
function persistTermFont(size: number): number {
  const clamped = Math.max(8, Math.min(18, Math.round(size)))
  try { localStorage.setItem(TERM_FONT_KEY, String(clamped)) } catch { /* private mode */ }
  return clamped
}

/** Docked, non-blocking terminal accessory bar rendered above the composer:
 *  Esc, Tab, sticky Ctrl modifier (C/D/Z/L/R/A/E), arrows, Enter, Backspace,
 *  font size -/+, and a Copy/Select toggle that yields touch events for native
 *  text selection. Never mounts a modal veil over the terminal. */
function SessionKeyBar({ sessionId, copyMode, onToggleCopy, fontSize, onFontDelta }: {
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
}

type SessionView = 'flow' | 'term' | 'files' | 'git'
const VIEW_KEY = 'yaam-remote-session-view'
const SESSION_VIEWS: [SessionView, string][] = [['term', 'Terminal'], ['flow', 'Flow'], ['files', 'Files'], ['git', 'Changes']]
function savedView(): SessionView {
  try {
    const v = localStorage.getItem(VIEW_KEY)
    return v === 'flow' || v === 'term' ? v : 'term'
  } catch { return 'term' }
}

/** A session waiting on the user: its question plus one-tap answers, right
 *  where you are reading (terminal or flow) instead of only as a banner. */
function DecisionBar({ id, text }: { id: string; text: string }) {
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
}

function SessionDetail({ snap, id }: { snap: RemoteSnapshot; id: string }) {
  const [view, setViewState] = useState<SessionView>(savedView)
  const [keysOpen, setKeysOpen] = useState(false)
  const [copyMode, setCopyMode] = useState(false)
  const [fontSize, setFontSize] = useState(loadTermFont)
  const setView = (v: SessionView) => {
    setViewState(v)
    if (v === 'flow' || v === 'term') { try { localStorage.setItem(VIEW_KEY, v) } catch { /* private mode */ } }
  }
  const bumpFont = (d: number) => setFontSize(cur => persistTermFont(cur + d))
  const s = snap.sessions.find(x => x.id === id)
  if (!s) return <div className="empty">This session is gone.</div>
  const live = s.status === 'running' || s.status === 'needs'
  const reading = view === 'term' || view === 'flow'
  return (
    <>
      <div className="subtabs bar">
        {SESSION_VIEWS.map(([v, label]) => (
          <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{label}</button>
        ))}
      </div>
      {reading ? (
        <>
          {view === 'term'
            ? (
              <div className="termarea">
                <Suspense fallback={<div className="empty"><div className="spinner" /></div>}>
                  <TerminalView
                    sessionId={s.id}
                    data={s.term}
                    cols={s.cols}
                    rows={s.rows}
                    appScroll={s.appScroll}
                    copyMode={copyMode}
                    fontSize={fontSize}
                    onFontSize={setFontSize}
                  />
                </Suspense>
              </div>
              )
            : <SessionFlow sessionId={s.id} flow={s.flow} />}
          {live && s.actionNeeded && <DecisionBar id={s.id} text={s.actionNeeded} />}
          {live && view === 'term' && keysOpen && (
            <SessionKeyBar
              sessionId={s.id}
              copyMode={copyMode}
              onToggleCopy={() => setCopyMode(v => !v)}
              fontSize={fontSize}
              onFontDelta={bumpFont}
            />
          )}
          {live
            ? (
              <Composer
                placeholder="Message this agent…"
                draftKey={`session:${s.id}`}
                photos
                terminal
                onSend={text => { if (text) void sendCommand({ kind: 'session_input', id: s.id, text }) }}
                lead={view === 'term' ? (
                  <button
                    className={`keytoggle${keysOpen ? ' on' : ''}`}
                    title="Terminal keys"
                    aria-label="Terminal keys"
                    aria-expanded={keysOpen}
                    onClick={() => setKeysOpen(v => !v)}
                  >
                    <IconKeys />
                  </button>
                ) : undefined}
              />
              )
            : (
              <div className="composerwrap">
                <button className="btn primary" style={{ width: '100%' }} onClick={() => void sendCommand({ kind: 'session_resume', id: s.id })}>Resume session</button>
              </div>
            )}
        </>
      ) : (
        <div className="body">
          {s.cwd
            ? (
              <Suspense fallback={<div className="empty"><div className="spinner" /></div>}>
                {view === 'files' ? <FilesBrowser root={s.cwd} /> : <GitReview root={s.cwd} />}
              </Suspense>
              )
            : <div className="empty">No working folder.</div>}
        </div>
      )}
    </>
  )
}

type MasterMsg = RemoteSnapshot['master']['msgs'][number]

function MasterThinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const steps = text.split('\n').filter(Boolean).length
  return (
    <div className="mthink">
      <button onClick={() => setOpen(v => !v)}>
        <span style={{ transform: open ? 'rotate(90deg)' : undefined }}>▸</span>
        thinking · {steps} step{steps === 1 ? '' : 's'}
      </button>
      {open && <pre>{text}</pre>}
    </div>
  )
}

function MasterRouteCard({ msg }: { msg: MasterMsg }) {
  return (
    <div className="mcard">
      <div className="mcardlabel">AUTO-ROUTED</div>
      {msg.text && <div className="mcardtext"><Markdown text={msg.text} /></div>}
      {(msg.routes ?? []).map((r, i) => (
        <div className="mroute" key={`${r.name}-${i}`}>
          <span className="rdot" style={{ background: r.color }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="rname">{r.name}</div>
            <div className="rrepo">{r.repo}</div>
          </div>
          <span className="raction" style={{ color: r.color }}>{r.action}</span>
        </div>
      ))}
    </div>
  )
}

function MasterEscalationCard({ msg }: { msg: MasterMsg }) {
  const esc = msg.esc
  if (!esc) return <div className="mcard"><Markdown text={msg.text} /></div>
  const sid = msg.escFor ?? ''
  const choose = (num: number) => sid && sendCommand({ kind: 'prompt_answer', id: sid, text: String(num) })
  const approve = () => sid && sendCommand({ kind: 'prompt_approve', id: sid })
  const deny = () => sid && sendCommand({ kind: 'prompt_deny', id: sid })
  return (
    <div className={`mcard warncard${esc.resolved ? '' : ' live'}`}>
      <div className="mcardlabel amber">NEEDS YOUR DECISION</div>
      <div className="magent">
        <span className="rdot" style={{ background: esc.color }} />
        <strong>{esc.name}</strong>
        <span>{esc.repo}</span>
      </div>
      <div className="mcardtext">{esc.reason}</div>
      {!esc.resolved ? (
        esc.options?.length ? (
          <div className="moptions">
            {esc.options.map(o => (
              <button key={o.num} onClick={() => void choose(o.num)}>
                <span>{o.num}.</span>
                {o.label}
              </button>
            ))}
            <button className="dangerline" onClick={() => void deny()}>Dismiss (Esc)</button>
          </div>
        ) : (
          <div className="btnrow">
            <button className="btn primary" onClick={() => void approve()} disabled={!sid}>Approve</button>
            <button className="btn ghost" onClick={() => void deny()} disabled={!sid}>Deny</button>
          </div>
        )
      ) : (
        <div className={`mdecision ${esc.decision === 'denied' ? 'bad' : ''}`}>
          {esc.decision === 'denied' ? 'Denied · dismissed'
            : esc.decision === 'approved' ? (esc.choice ? `Chose ${esc.choice}` : 'Approved · agent resumed')
            : esc.choice ?? 'resolved'}
        </div>
      )}
    </div>
  )
}

function MasterBuildCard({ msg }: { msg: MasterMsg }) {
  const b = msg.build
  if (!b) return <div className="mcard"><Markdown text={msg.text} /></div>
  return (
    <div className="mcard">
      <div className="mcardlabel">BUILT A {b.kind === 'tool' ? 'TOOL' : 'SCHEDULE'}</div>
      <div className="mbuildtitle">{b.title}</div>
      <div className="mcardtext">{b.detail}</div>
    </div>
  )
}

const BUILD_STEPS_MOBILE = ['Planning', 'Generating', 'Wiring data', 'Mounting']

function MasterBuildUICard({ msg }: { msg: MasterMsg }) {
  const b = msg.buildUI
  if (!b) return <div className="mcard"><Markdown text={msg.text || 'Built a view'} /></div>
  return (
    <div className="mcard">
      <div className="mcardlabel">SELF-BUILDING · {b.title}</div>
      <div className="msteps">
        {BUILD_STEPS_MOBILE.map((label, i) => {
          const done = b.stage > i + 1 || b.done
          const active = b.stage === i + 1 && !b.done
          return (
            <span key={label} className={done ? 'done' : active ? 'active' : ''}>
              <i />{label}
            </span>
          )
        })}
      </div>
      {b.done && (
        <div className="mbars">
          {b.bars.map((v, i) => <span key={i} style={{ height: `${Math.round(16 + v * 42)}px` }} />)}
        </div>
      )}
    </div>
  )
}

function MasterPayload({ msg }: { msg: MasterMsg }) {
  if (msg.kind === 'route') return <MasterRouteCard msg={msg} />
  if (msg.kind === 'escalate') return <MasterEscalationCard msg={msg} />
  if (msg.kind === 'build') return <MasterBuildCard msg={msg} />
  if (msg.kind === 'buildui') return <MasterBuildUICard msg={msg} />
  return (
    <div className="botbody">
      {msg.thinking && <MasterThinking text={msg.thinking} />}
      <Markdown text={msg.text} />
    </div>
  )
}

const MasterRow = memo(function MasterRow({ m }: { m: MasterMsg }) {
  if (m.role === 'user') return <div className="bubble-user">{m.text}</div>
  return (
    <div className="botrow masterrow">
      <div className="botavatar masteravatar" title="Master"><MobileMasterMark size={24} /></div>
      <div className="masterbody"><MasterPayload msg={m} /></div>
    </div>
  )
})

function MasterMessages({ msgs, echoes }: { msgs: MasterMsg[]; echoes: string[] }) {
  const count = msgs.length + echoes.length
  const lastLen = msgs.length ? msgs[msgs.length - 1].text.length : 0
  const { endRef, unseen, jump } = useStickToBottom(count, lastLen, echoes.length)
  return (
    <div className="msgs">
      {msgs.map(m => <MasterRow key={m.id} m={m} />)}
      {echoes.map((text, i) => (
        <div key={`echo-${i}`} className="bubble-user" style={{ opacity: 0.55 }}>{text}</div>
      ))}
      <div ref={endRef} />
      <NewBelow show={unseen} onJump={jump} />
    </div>
  )
}

function MasterApprovals({ snap }: { snap: RemoteSnapshot }) {
  const approvals = snap.approvals.filter(a => a.kind === 'master')
  if (!approvals.length) return null
  return (
    <div className="mdecisionbox">
      <div className="mcardlabel amber">MASTER TOOL APPROVALS</div>
      {approvals.map(a => (
        <div key={a.id} className="mtoolapproval">
          <div>
            <strong>{a.label}</strong>
            <span>{a.detail}</span>
          </div>
          <div className="btnrow">
            <button className="btn primary" onClick={() => void sendCommand({ kind: 'approve_master', id: a.id, ok: true })}>Approve</button>
            <button className="btn ghost" onClick={() => void sendCommand({ kind: 'approve_master', id: a.id, ok: false })}>Deny</button>
          </div>
        </div>
      ))}
    </div>
  )
}

/** Master orchestrator conversation — the mobile default view. Shares the same
 *  `s.messages` the desktop sidebar reads, so both stay in step. */
function MasterView({ snap }: { snap: RemoteSnapshot }) {
  const m = snap.master ?? { busy: false, brain: false, msgs: [] }
  const { echoes, addEcho } = useEchoes(m.msgs)
  const send = (text: string) => {
    if (!text) return
    addEcho(text)
    void sendCommand({ kind: 'master_send', id: 'master', text })
  }
  return (
    <>
      <div className="body">
        {m.msgs.length === 0 && echoes.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '56px 20px 24px' }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}><MobileMasterMark size={50} /></div>
            <div style={{ fontFamily: 'var(--font-title)', fontSize: 20, fontWeight: 600 }}>Master</div>
            <div style={{ fontSize: 13, color: 'var(--mut)', marginTop: 6, lineHeight: 1.5 }}>
              {m.brain ? 'Route work, launch sessions, and ask about your fleet.' : 'No Master Brain configured — enable it in desktop Settings → Master Brain.'}
            </div>
          </div>
        ) : (
          !m.brain && <div className="warn" style={{ margin: '0 0 12px' }}>⚠ Master Brain is off — enable it in desktop Settings → Master Brain to get replies.</div>
        )}
        <MasterApprovals snap={snap} />
        <MasterMessages msgs={m.msgs} echoes={echoes} />
      </div>
      <Composer placeholder={m.brain ? 'Message Master…' : 'Message Master (brain off)'} draftKey="master" onSend={send} />
    </>
  )
}

/** Workspace pill: shows the active workspace; with several workspaces it
 *  opens a dropdown that switches the WHOLE app (desktop follows — the fleet,
 *  board, and Master conversation are all per-workspace). */
function WorkspaceSwitcher({ snap, onSwitched }: { snap: RemoteSnapshot; onSwitched?: () => void }) {
  const [open, setOpen] = useState(false)
  const list = snap.workspaces ?? []
  const multi = list.length > 1
  if (!snap.workspace) return null
  return (
    <div className="wswrap">
      <button
        className={`wsbtn${open ? ' on' : ''}`}
        disabled={!multi}
        title={multi ? 'Switch workspace — the desktop switches too' : 'Workspace'}
        onClick={() => multi && setOpen(v => !v)}
      >
        <span className="wsglyph">▣</span>
        <span className="wsname">{snap.workspace}</span>
        {multi && <span className="wscaret">▾</span>}
      </button>
      {open && (
        <>
          <div className="keypop-veil" onClick={() => setOpen(false)} />
          <div className="wsmenu">
            {list.map(w => (
              <button
                key={w.id}
                className={w.id === snap.workspaceId ? 'on' : ''}
                title={w.windowed ? 'Open in its own desktop window — switching pulls it back into the main window' : undefined}
                onClick={() => {
                  setOpen(false)
                  if (w.id === snap.workspaceId) return
                  void sendCommand({ kind: 'workspace_switch', id: w.id })
                  onSwitched?.()
                }}
              >
                <span className="wsdot" style={{ opacity: w.id === snap.workspaceId ? 1 : 0 }}>●</span>
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{w.name}</span>
                {w.windowed && <span style={{ marginLeft: 'auto', fontSize: 10, opacity: 0.65, flexShrink: 0 }}>⧉ window</span>}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** Top-bar stop control: first tap arms it, second tap within 3s confirms. */
function StopButton({ onStop }: { onStop: () => void }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const to = setTimeout(() => setArmed(false), 3000)
    return () => clearTimeout(to)
  }, [armed])
  return (
    <button
      onClick={() => { if (armed) { onStop(); setArmed(false) } else setArmed(true) }}
      style={{
        flexShrink: 0, border: `1px solid ${armed ? 'var(--red)' : 'rgba(255,92,92,.32)'}`, borderRadius: 999,
        background: armed ? 'var(--red)' : 'rgba(255,92,92,.1)', color: armed ? '#fff' : 'var(--red-soft)',
        padding: '7px 13px', fontSize: 12.5, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6,
      }}
    >
      {armed ? 'Confirm stop' : <><IconStop /> Stop</>}
    </button>
  )
}

// ---------------------------------------------------------------- lists

const COL_ORDER = ['progress', 'review', 'backlog', 'done', 'failed']

type Open = (d: Detail) => void
const cardCls = (sel: boolean, attn = false) => `card${sel ? ' sel' : ''}${attn ? ' attn' : ''}`

// Memoized cards: with reconciled snapshots an unchanged session/chat/task is
// the same object push after push, so only the cards that changed render.
const TaskCard = memo(function TaskCard({ t, sel, open }: { t: RemoteSnapshot['tasks'][number]; sel: boolean; open: Open }) {
  return (
    <button className={cardCls(sel, t.awaitingUser)} onClick={() => open({ kind: 'task', id: t.id })}>
      <div className="row">
        <span className="name">{t.title}</span>
        <StatusPill status={t.col} />
      </div>
      {t.watcherNote && <div className="lastline">⌁ {t.watcherNote}</div>}
      <div className="cardmeta">
        {t.chat.length > 0 && <span>{t.chat.length} message{t.chat.length === 1 ? '' : 's'}</span>}
        {t.criteria.length > 0 && <span>{t.criteria.length} criteria</span>}
        {t.awaitingUser && <span style={{ color: 'var(--amber)' }}>waiting on you</span>}
      </div>
    </button>
  )
})

const ChatCard = memo(function ChatCard({ c, sel, open }: { c: RemoteSnapshot['chats'][number]; sel: boolean; open: Open }) {
  return (
    <button className={cardCls(sel)} onClick={() => open({ kind: 'chat', id: c.id })}>
      <div className="row">
        <Avatar name={c.name} size={34} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="name">
            {c.pinned && <span style={{ color: 'var(--accent)', fontSize: 10, marginRight: 5 }}>◆</span>}
            {c.name}
          </div>
          {c.busy
            ? <div className="meta" style={{ color: 'var(--accent)' }}>thinking…</div>
            : c.msgs.length > 0 && <div className="meta">{c.msgs[c.msgs.length - 1].text.slice(0, 80)}</div>}
        </div>
        <span className="pill">{c.model}</span>
      </div>
    </button>
  )
})

type SessionRow = RemoteSnapshot['sessions'][number]
type Triage = 'needs' | 'running' | 'idle'
const triageOf = (s: SessionRow): Triage =>
  (s.status === 'needs' || s.actionNeeded ? 'needs' : s.status === 'running' ? 'running' : 'idle')

/** One agent, triage-first: what state it is in at a glance, and when it is
 *  waiting on you, the question with one-tap answers right on the card. */
const SessionCard = memo(function SessionCard({ s, sel, open }: { s: SessionRow; sel: boolean; open: Open }) {
  const t = triageOf(s)
  const tone = t === 'needs' ? 'needs' : t === 'running' ? 'running' : s.status === 'error' ? 'error' : s.attention ? 'done' : 'idle'
  const label = { needs: 'Needs you', running: 'Running', error: 'Failed', done: 'Finished', idle: 'Idle' }[tone]
  const sub = [s.repo, s.task].filter(Boolean).join(' · ')
  return (
    <div className={`acard ${tone}${sel ? ' sel' : ''}`}>
      <button className="amain" onClick={() => open({ kind: 'session', id: s.id })}>
        <span className="aav"><Avatar name={s.name} size={40} /><span className={`adot ${tone}`} /></span>
        <span className="abody">
          <span className="atop">
            <span className="aname">{s.name}</span>
            <span className={`astate ${tone}`}>{label}</span>
          </span>
          {sub && <span className="asub">{sub}</span>}
          {t !== 'needs' && s.summary && <span className="aline">{s.summary}</span>}
        </span>
      </button>
      {t === 'needs' && (
        <div className="aask">
          <div className="aq">{s.actionNeeded || 'Waiting for your input'}</div>
          <div className="aacts">
            <button className="pbtn go" onClick={() => void sendCommand({ kind: 'prompt_approve', id: s.id })}>Approve</button>
            <button className="pbtn" onClick={() => void sendCommand({ kind: 'prompt_deny', id: s.id })}>Deny</button>
            <button className="pbtn ghost" onClick={() => open({ kind: 'session', id: s.id })}>Open</button>
          </div>
        </div>
      )}
    </div>
  )
})

/** Install nudge: one tap on Android/desktop Chrome, the Share instruction on
 *  iPhone (which has no install API). Dismissal is remembered. */
function InstallCard() {
  const { offer, dismiss } = useInstallOffer()
  if (!offer) return null
  return (
    <div className="installcard">
      <img src="/icon-192.png" alt="" width={40} height={40} />
      <div className="itext">
        <div className="ititle2">Install YAAM</div>
        <div className="isub">
          {offer.kind === 'prompt'
            ? 'Open it like an app, full screen, with lock-screen alerts.'
            : <>Tap <span className="ishare"><IconShare size={13} /></span> then <b>Add to Home Screen</b>.</>}
        </div>
      </div>
      {offer.kind === 'prompt' && <button className="ibtn" onClick={offer.install}><IconDownload size={16} /> Install</button>}
      <button className="iclose" aria-label="Dismiss" onClick={dismiss}><IconClose size={14} /></button>
    </div>
  )
}

function Lists({ tab, snap, open, selected, onNewChat }: {
  tab: Tab
  snap: RemoteSnapshot
  open: (d: Detail) => void
  selected?: string
  /** start a fresh conversation with a durable agent */
  onNewChat?: (durableAgentId: string) => void
}) {
  // design pickups: status filter chips on Agents, live search on Chat
  const [filter, setFilter] = useState<'all' | Triage>('all')
  const [query, setQuery] = useState('')
  if (tab === 'tasks') {
    const tasks = [...snap.tasks].sort((a, b) => COL_ORDER.indexOf(a.col) - COL_ORDER.indexOf(b.col))
    return (
      <div className="body">
        {tasks.length === 0 && <div className="empty">No tasks on the board.</div>}
        {tasks.map(t => <TaskCard key={t.id} t={t} sel={selected === t.id} open={open} />)}
      </div>
    )
  }
  if (tab === 'chats') {
    const q = query.trim().toLowerCase()
    const chatRow = (c: RemoteSnapshot['chats'][number]) => <ChatCard key={c.id} c={c} sel={selected === c.id} open={open} />
    if (q) {
      const chats = snap.chats.filter(c => (c.name + ' ' + (c.msgs[c.msgs.length - 1]?.text ?? '')).toLowerCase().includes(q))
      return (
        <div className="body">
          <div className="composer" style={{ borderRadius: 12, marginBottom: 12, padding: '2px 6px 2px 12px' }}>
            <textarea rows={1} value={query} placeholder="Search chats" onChange={e => setQuery(e.target.value.replace(/\n/g, ''))} style={{ maxHeight: 24 }} />
          </div>
          {chats.length === 0 && <div className="empty">No chats match.</div>}
          {chats.map(chatRow)}
        </div>
      )
    }
    // conversations grouped under their durable agents, mirroring the desktop
    // chat sidebar: pinned first, then most recent activity
    const byRecency = (a: RemoteSnapshot['chats'][number], b: RemoteSnapshot['chats'][number]) =>
      Number(b.pinned) - Number(a.pinned) || b.lastAt - a.lastAt
    const durables = snap.durables ?? []
    const groups = durables.map(d => ({ d, items: snap.chats.filter(c => c.durableAgentId === d.id).sort(byRecency) }))
    // snapshots from an older desktop have no durables — flat recency list
    const orphans = snap.chats.filter(c => !durables.some(d => d.id === c.durableAgentId)).sort(byRecency)
    return (
      <div className="body">
        <div className="composer" style={{ borderRadius: 12, marginBottom: 12, padding: '2px 6px 2px 12px' }}>
          <textarea rows={1} value={query} placeholder="Search chats" onChange={e => setQuery(e.target.value.replace(/\n/g, ''))} style={{ maxHeight: 24 }} />
        </div>
        {groups.length === 0 && orphans.length === 0 && <div className="empty">No chat conversations.</div>}
        {groups.map(({ d, items }) => (
          <div key={d.id}>
            <div className="section" style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 14 }}>
              <span style={{ width: 8, height: 8, borderRadius: 3, background: d.color, flexShrink: 0 }} />
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name.toUpperCase()}</span>
              {d.role && <span style={{ fontWeight: 400, color: 'var(--faint)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', letterSpacing: 0 }}>{d.role}</span>}
              <button
                title={`New conversation with ${d.name}`}
                onClick={() => onNewChat?.(d.id)}
                style={{ marginLeft: 'auto', flexShrink: 0, width: 24, height: 24, borderRadius: 7, border: '1px solid var(--line)', background: 'var(--panel2)', color: 'var(--mut2)', fontSize: 14, lineHeight: 1 }}
              >
                ＋
              </button>
            </div>
            {items.length
              ? items.map(chatRow)
              : <div style={{ fontSize: 12, color: 'var(--faint)', padding: '2px 4px 6px' }}>no conversations yet</div>}
          </div>
        ))}
        {orphans.map(chatRow)}
      </div>
    )
  }
  if (tab === 'sessions') {
    const counts: Record<Triage, number> = { needs: 0, running: 0, idle: 0 }
    for (const x of snap.sessions) counts[triageOf(x)]++
    const sessions = filter === 'all' ? snap.sessions : snap.sessions.filter(x => triageOf(x) === filter)
    // triage order mirrors the desktop Runs rail: waiting on you, live, rest
    const groups = ([['needs', 'Needs you'], ['running', 'Running'], ['idle', 'Idle']] as const)
      .map(([id, label]) => ({ id, label, items: sessions.filter(x => triageOf(x) === id) }))
      .filter(g => g.items.length > 0)
    return (
      <div className="body">
        <InstallCard />
        {snap.sessions.length > 0 && (
          <div className="stats" role="tablist" aria-label="Filter agents">
            {([['needs', 'Needs you'], ['running', 'Running'], ['idle', 'Idle']] as const).map(([id, label]) => (
              <button
                key={id} role="tab" aria-selected={filter === id}
                className={`stat ${id}${filter === id ? ' on' : ''}`}
                onClick={() => setFilter(f => (f === id ? 'all' : id))}
              >
                <b>{counts[id]}</b>
                <span>{label}</span>
              </button>
            ))}
          </div>
        )}
        {snap.sessions.length === 0 && (
          <div className="emptyhero">
            <span className="ehicon"><IconAgents size={26} /></span>
            <div className="ehtitle">No agents yet</div>
            <div className="ehsub">Start a session on the desktop and it shows up here, live.</div>
          </div>
        )}
        {snap.sessions.length > 0 && sessions.length === 0 && <div className="empty">Nothing {filter === 'needs' ? 'needs you' : `is ${filter}`} right now.</div>}
        {groups.map(g => (
          <section key={g.id}>
            {(groups.length > 1 || filter === 'all') && (
              <div className={`group ${g.id}`}>{g.label}<span>{g.items.length}</span></div>
            )}
            {g.items.map(x => <SessionCard key={x.id} s={x} sel={selected === x.id} open={open} />)}
          </section>
        ))}
      </div>
    )
  }
  // one inbox for everything waiting on the user: blocked sessions (answer
  // in place), tool approvals, and tasks whose watcher asked a question
  const blocked = snap.sessions.filter(x => x.actionNeeded || x.status === 'needs')
  const waitingTasks = snap.tasks.filter(t => t.awaitingUser)
  return (
    <div className="body">
      {inboxCount(snap) === 0 && <div className="empty">All clear. Nothing is waiting on you.</div>}
      {blocked.map(x => (
        <div key={`s:${x.id}`} className="inboxcard">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="tag">SESSION</span>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--mut2)' }}>{x.name} · {x.repo}</span>
          </div>
          <div className="ititle">{x.actionNeeded || 'Waiting for input'}</div>
          {x.summary && <div className="icmd">{x.summary}</div>}
          <div className="btnrow">
            <button className="btn primary" onClick={() => void sendCommand({ kind: 'prompt_approve', id: x.id })}>Approve</button>
            <button className="btn ghost" onClick={() => void sendCommand({ kind: 'prompt_deny', id: x.id })}>Deny</button>
            <button className="btn ghost" onClick={() => open({ kind: 'session', id: x.id })}>Open</button>
          </div>
        </div>
      ))}
      {waitingTasks.map(t => (
        <button key={`t:${t.id}`} className="inboxcard" style={{ width: '100%', textAlign: 'left', color: 'inherit' }} onClick={() => open({ kind: 'task', id: t.id })}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="tag">TASK</span>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--mut2)' }}>watcher asked</span>
          </div>
          <div className="ititle">{t.title}</div>
          {t.watcherNote && <div className="icmd">{t.watcherNote}</div>}
        </button>
      ))}
      {snap.approvals.map(a => (
        <div key={`${a.kind}:${a.id}`} className="inboxcard">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="tag">DECISION</span>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--mut2)' }}>{a.kind === 'master' ? 'Master' : 'Chat agent'}</span>
          </div>
          <div className="ititle">{a.label}</div>
          <div className="icmd">{a.detail}</div>
          <div className="btnrow">
            <button className="btn primary" onClick={() => void sendCommand({ kind: a.kind === 'master' ? 'approve_master' : 'approve_chat', id: a.id, agent_id: a.agentId, ok: true })}>Approve</button>
            <button className="btn ghost" onClick={() => void sendCommand({ kind: a.kind === 'master' ? 'approve_master' : 'approve_chat', id: a.id, agent_id: a.agentId, ok: false })}>Deny</button>
          </div>
        </div>
      ))}
      <PushCard />
    </div>
  )
}

// ---------------------------------------------------------------- app

/** Everything waiting on the user, for the Inbox badge and header. */
function inboxCount(s: RemoteSnapshot): number {
  return s.approvals.length
    + s.sessions.filter(x => x.actionNeeded || x.status === 'needs').length
    + s.tasks.filter(t => t.awaitingUser).length
}

const ALL_TABS: { id: Tab; label: string; Icon: (p: { size?: number }) => React.ReactNode }[] = [
  { id: 'sessions', label: 'Agents', Icon: IconAgents },
  { id: 'approvals', label: 'Inbox', Icon: IconInbox },
  { id: 'tasks', label: 'Tasks', Icon: IconTasks },
  { id: 'chats', label: 'Chat', Icon: IconChat },
  { id: 'master', label: 'Master', Icon: IconMaster },
]
/** Master is optional: its tab exists only while the desktop has a Master
 *  brain configured. Agents is home either way. */
const tabsFor = (snap: RemoteSnapshot | null) => ALL_TABS.filter(t => t.id !== 'master' || !!snap?.master?.brain)

const HEAD_SUB: Record<Tab, (s: RemoteSnapshot) => string> = {
  master: s => (s.master?.brain ? (s.master.busy ? 'thinking…' : 'orchestrator') : 'brain off'),
  tasks: s => `${s.tasks.length} on the board`,
  chats: s => `${s.chats.length} conversations`,
  sessions: s => {
    const needs = s.sessions.filter(x => triageOf(x) === 'needs').length
    const running = s.sessions.filter(x => triageOf(x) === 'running').length
    if (!s.sessions.length) return 'nothing running'
    return [needs && `${needs} need${needs === 1 ? 's' : ''} you`, running && `${running} running`].filter(Boolean).join(' · ') || 'all idle'
  },
  approvals: s => (inboxCount(s) ? `${inboxCount(s)} waiting on you` : 'all clear'),
}

function ago(t: number): string {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`
}

/** Says out loud what the red dot only hints at: the screen is a frozen copy,
 *  and typed messages are waiting rather than gone. */
function ConnBanner({ online, updatedAt }: { online: boolean; updatedAt: number }) {
  const [queued, setQueued] = useState(0)
  useEffect(() => onOutbox(setQueued), [])
  const [, setNow] = useState(0)
  useEffect(() => {
    if (online) return
    const iv = setInterval(() => setNow(n => n + 1), 15_000)
    return () => clearInterval(iv)
  }, [online])
  if (online && !queued) return null
  return (
    <div className={`connbar${online ? ' sending' : ''}`} role="status">
      <span className="ctext">
        {online
          ? `Sending ${queued} waiting message${queued === 1 ? '' : 's'}…`
          : `Desktop unreachable${updatedAt ? ` · last update ${ago(updatedAt)}` : ''}${queued ? ` · ${queued} message${queued === 1 ? '' : 's'} will send on reconnect` : ''}`}
      </span>
      {!online && queued > 0 && <button className="cbtn" onClick={discardOutbox}>Discard</button>}
    </div>
  )
}

export function MobileApp() {
  const [pairing, setPairing] = useState<Pairing>('checking')
  const [snap, setSnap] = useState<RemoteSnapshot | null>(null)
  const [online, setOnline] = useState(true)
  const [updatedAt, setUpdatedAt] = useState(0)
  const [tab, setTab] = useState<Tab>('sessions')
  const [detail, setDetail] = useState<Detail>(null)
  const wide = useWide()

  // native back button: tab + detail live in history state, so the browser's
  // back gesture closes a detail (or steps back a tab switch) instead of
  // leaving the app
  useEffect(() => {
    history.replaceState({ tab: 'sessions', d: null }, '')
    const onPop = (e: PopStateEvent) => {
      const st = e.state as { tab?: Tab; d?: Detail } | null
      if (!st) return
      if (st.tab) setTab(st.tab)
      setDetail(st.d ?? null)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const pickTab = (t: Tab) => {
    history.replaceState({ tab: t, d: null }, '')
    setTab(t)
    setDetail(null)
  }
  // stable identity so memoized list cards don't re-render on every push
  const tabRef = useRef(tab)
  tabRef.current = tab
  const openDetail = useCallback((d: Detail) => {
    if (d) history.pushState({ tab: tabRef.current, d }, '')
    setDetail(d)
  }, [])
  const closeDetail = () => history.back()

  // a tapped alert says where to go: ?open= on a cold start, or a message
  // from the service worker when the app was already running
  const goRef = useRef<(open: string) => void>(() => {})
  goRef.current = (open: string) => {
    const i = open.indexOf(':')
    const kind = i < 0 ? open : open.slice(0, i)
    const id = i < 0 ? '' : open.slice(i + 1)
    const tabFor: Record<string, Tab> = { session: 'sessions', agents: 'sessions', task: 'tasks', chat: 'chats', master: 'master', inbox: 'approvals' }
    if (!tabFor[kind]) return
    pickTab(tabFor[kind])
    if (id && (kind === 'session' || kind === 'task' || kind === 'chat')) openDetail({ kind, id })
  }
  useEffect(() => {
    if (pairing !== 'paired') return
    const want = new URLSearchParams(location.search).get('open')
    if (want) {
      const url = new URL(location.href)
      url.searchParams.delete('open')
      history.replaceState(history.state, '', url.toString())
      goRef.current(want)
    }
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { type?: string; open?: unknown } | null
      if (d?.type === 'yaam-open' && typeof d.open === 'string') goRef.current(d.open)
    }
    navigator.serviceWorker?.addEventListener('message', onMsg)
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg)
  }, [pairing])
  // Master is optional: when its brain is off (or turned off while open), the
  // Master tab does not exist, so land on Agents instead
  const brainOn = !!snap?.master?.brain
  useEffect(() => {
    if (snap && !brainOn && tab === 'master') {
      history.replaceState({ tab: 'sessions', d: null }, '')
      setTab('sessions')
    }
  }, [snap, brainOn, tab])
  // workspace switched: the open detail's entity lives in the OLD workspace —
  // drop back to the list without touching the history stack direction
  const leaveDetail = () => {
    history.replaceState({ tab, d: null }, '')
    setDetail(null)
  }

  // "new conversation" is fire-and-forget over the command queue — remember
  // the chats we already know for that agent and open the one that appears
  const pendingNew = useRef<{ agentId: string; known: Set<string> } | null>(null)
  const newChat = (durableAgentId: string) => {
    pendingNew.current = { agentId: durableAgentId, known: new Set(snap?.chats.map(c => c.id) ?? []) }
    void sendCommand({ kind: 'chat_new', id: durableAgentId })
  }
  useEffect(() => {
    const p = pendingNew.current
    if (!p || !snap) return
    const fresh = snap.chats.find(c => c.durableAgentId === p.agentId && !p.known.has(c.id))
    if (fresh) {
      pendingNew.current = null
      openDetail({ kind: 'chat', id: fresh.id })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap])

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => {
      document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`)
      if (window.scrollY) window.scrollTo(0, 0)
    }
    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      document.documentElement.style.removeProperty('--vvh')
    }
  }, [])

  useEffect(() => {
    void (async () => {
      // no token on the URL → fall back to the last one that worked (a bare
      // bookmark reconnects instead of dead-ending on "link out of date").
      // A paired phone can also authenticate with its device token alone even
      // if no URL token was saved or the URL token rotated.
      const token = ensureUrlToken()
      if (!token && !deviceToken()) { setPairing('bad-token'); return }
      const st = await pingStatus()
      // unreachable is not a bad link: a paired phone opens (offline banner,
      // queued messages, automatic reconnect) instead of "link out of date"
      if (st === 'unreachable' && deviceToken()) { setOnline(false); setPairing('paired'); return }
      if (st !== 'ok') { setPairing(st === 'unreachable' ? 'unreachable' : 'bad-token'); return }
      if (token) rememberUrlToken(token) // known-good — reuse it if the URL is ever blank
      setPairing(deviceToken() ? 'paired' : 'unpaired')
    })()
  }, [])

  const pair = useCallback((name: string) => {
    setPairing('waiting')
    void requestPairing(name).then(status => {
      if (status !== 'already-paired') return
      if (deviceToken()) { setPairing('paired'); return }
      // paired on the desktop but this phone never got its token: ask again
      // as a new device rather than waiting on a token that will not come
      resetDevice()
      void requestPairing(name)
    })
  }, [])

  useEffect(() => {
    if (pairing === 'waiting') {
      const iv = setInterval(() => {
        void pairingStatus().then(s => {
          if (s === 'paired') setPairing('paired')
          if (s === 'unknown') setPairing('unpaired')
          if (s === 'lost') { resetDevice(); setPairing('unpaired') }
        }).catch(() => {})
      }, 1500)
      return () => clearInterval(iv)
    }
    if (pairing === 'paired') {
      let dead = false
      let es: EventSource | null = null
      let wsActive = false
      let wsBlockedFails = 0
      let iv: ReturnType<typeof setInterval> | null = null
      let lastRaw = ''
      let lastHeard = 0
      let sseFails = 0
      let nextSseAt = 0
      // structural sharing: unchanged sessions/chats/messages keep their
      // object identity, so memoized rows skip re-rendering on each push
      const apply = (next: RemoteSnapshot) => setSnap(prev => (prev ? reconcile(prev, next) : next))
      const applyPatch = (patch: Partial<RemoteSnapshot>) => setSnap(prev => (prev ? reconcile(prev, { ...prev, ...patch }) : prev))
      const heard = (fresh = false) => {
        const gap = Date.now() - lastHeard
        lastHeard = Date.now()
        setOnline(true) // a no-op render while already online
        // The desktop forgets a phone's open views (flow watch, terminal
        // focus) after ~15s without it, and they are only claimed on mount:
        // after a gap or a new stream, ask open views to claim again.
        if (fresh || gap > RECLAIM_AFTER_MS) window.dispatchEvent(new Event(RECLAIM_EVENT))
        void flushOutbox()
      }
      const stopPolling = () => { if (iv) { clearInterval(iv); iv = null } }
      const startPolling = () => {
        if (iv || dead) return
        iv = setInterval(tick, POLL_MS)
      }
      const dropStream = () => {
        es?.close(); es = null
        wsActive = false
        wsClose()
      }
      // Prefer the unified multiplexed WebSocket (/api/ws: snapshot deltas,
      // gzip, binary PTY, commands, RPCs on one socket). If a proxy blocks WS
      // upgrades twice in a row, fall back transparently to SSE + HTTP.
      const openSse = () => {
        if (es || dead) return
        try {
          const src = new EventSource(streamUrl())
          es = src
          let first = true
          src.addEventListener('ping', () => {
            sseFails = 0
            stopPolling()
            heard(false)
          })
          src.onmessage = e => {
            sseFails = 0
            stopPolling()
            heard(first)
            first = false
            const raw = String(e.data)
            if (raw === lastRaw) return // keep-alive resend of the same state
            try { apply(JSON.parse(raw) as RemoteSnapshot); lastRaw = raw } catch { /* partial frame */ }
          }
          src.onerror = () => {
            if (es !== src) return
            es?.close(); es = null
            sseFails++
            nextSseAt = Date.now() + Math.min(60_000, 2_000 * 2 ** sseFails)
            startPolling()
          }
        } catch {
          startPolling()
        }
      }
      const openStream = () => {
        if (wsActive || es || dead || Date.now() < nextSseAt) return
        if (wsBlockedFails < 2) {
          wsActive = true
          let first = true
          const ok = wsOpen(wsUrl(), {
            onOpen: () => {
              wsBlockedFails = 0
              sseFails = 0
              stopPolling()
              heard(true)
              reportPresence(document.visibilityState === 'visible')
            },
            onSnap: next => {
              apply(next)
              heard(first)
              first = false
            },
            onPatch: patch => {
              applyPatch(patch)
              heard(false)
            },
            onHeartbeat: () => {
              sseFails = 0
              stopPolling()
              heard(false)
            },
            onClose: hadOpened => {
              if (dead) return
              wsActive = false
              if (!hadOpened) {
                wsBlockedFails++
                if (wsBlockedFails >= 2) { openSse(); return }
              }
              sseFails++
              nextSseAt = Date.now() + Math.min(60_000, 1_500 * 2 ** sseFails)
              startPolling()
            },
          })
          if (ok) return
          wsActive = false
        }
        openSse()
      }
      let tickInFlight = false
      function tick() {
        if (tickInFlight || dead) return
        tickInFlight = true
        fetchState()
          .then(st => {
            if (dead) return
            apply(st)
            heard()
            openStream()
          })
          .catch(e => {
            if (dead) return
            setOnline(false)
            setUpdatedAt(lastHeard) // shown only while offline
            // a sleeping laptop leaves the stream open but silent; once a
            // direct fetch fails, stop trusting it and poll until it is back
            dropStream()
            startPolling()
            if (!String(e).includes('403')) return
            void pairingStatus()
              .then(async st => {
                if (st === 'lost') { resetDevice(); setPairing('unpaired'); setSnap(null); return }
                if (st !== 'unknown') return
                await new Promise(r => setTimeout(r, 1500))
                const again = await pairingStatus().catch(() => 'pending' as const)
                if (again === 'unknown') { forgetPairing(); setPairing('unpaired'); setSnap(null) }
              })
              .catch(() => setPairing('bad-token'))
          })
          .finally(() => { tickInFlight = false })
      }
      // an idle fleet pushes nothing, so silence alone proves nothing: after
      // a quiet spell (missed WS/SSE pings too), ask directly
      const watchdog = setInterval(() => {
        if ((wsIsOpen() || es) && Date.now() - lastHeard > WATCHDOG_MS) tick()
      }, WATCHDOG_MS)
      // phones suspend background tabs and silently kill their TCP sockets
      // without firing EventSource.onerror: tear down the stale stream on wake
      // so openStream() opens a fresh live socket immediately
      const wake = () => {
        if (document.visibilityState !== 'visible') return
        nextSseAt = 0
        wsBlockedFails = 0
        dropStream()
        tick()
      }
      const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) wake() }
      document.addEventListener('visibilitychange', wake)
      window.addEventListener('online', wake)
      window.addEventListener('pageshow', onPageShow)
      // "on screen" heartbeat: the desktop holds lock-screen alerts while the
      // companion is open in front of the user, and resumes the moment it hides
      const beat = () => reportPresence(document.visibilityState === 'visible')
      const beatTimer = setInterval(() => { if (document.visibilityState === 'visible') beat() }, PRESENCE_EVERY_MS)
      document.addEventListener('visibilitychange', beat)
      beat()
      void resyncPush().catch(() => {})
      openStream()
      if (!wsActive && !es) tick()
      return () => {
        dead = true
        clearInterval(beatTimer)
        document.removeEventListener('visibilitychange', beat)
        reportPresence(false)
        dropStream()
        stopPolling()
        clearInterval(watchdog)
        document.removeEventListener('visibilitychange', wake)
        window.removeEventListener('online', wake)
        window.removeEventListener('pageshow', onPageShow)
      }
    }
  }, [pairing])

  if (pairing !== 'paired') {
    return (
      <div className="shell">
        <div className="pagehead"><div className="titlerow"><h1>YAAM</h1><span className="sub">remote</span><span className={`dot${pairing === 'bad-token' ? ' off' : ''}`} /></div></div>
        <PairScreen state={pairing} onPair={pair} />
      </div>
    )
  }

  const detailTitle = detail
    ? (detail.kind === 'task' ? snap?.tasks.find(t => t.id === detail.id)?.title
      : detail.kind === 'chat' ? snap?.chats.find(c => c.id === detail.id)?.name
      : snap?.sessions.find(s => s.id === detail.id)?.name) ?? '…'
    : ''
  const detailSub = detail?.kind === 'session'
    ? snap?.sessions.find(s => s.id === detail.id)?.repo ?? ''
    : detail?.kind === 'chat'
      ? snap?.chats.find(c => c.id === detail.id)?.model ?? ''
      : ''
  const detailStatus = detail?.kind === 'session' ? snap?.sessions.find(s => s.id === detail.id)?.status : undefined

  const detailView = !snap ? null
    : detail?.kind === 'task' ? <TaskDetail snap={snap} id={detail.id} />
    : detail?.kind === 'chat' ? <ChatDetail snap={snap} id={detail.id} />
    : detail?.kind === 'session' ? <SessionDetail snap={snap} id={detail.id} />
    : null

  const tabs = tabsFor(snap)
  const inbox = snap ? inboxCount(snap) : 0
  const navButtons = tabs.map(t => (
    <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => pickTab(t.id)} aria-label={t.label} aria-current={tab === t.id ? 'page' : undefined}>
      <span className="glyph">
        <t.Icon size={22} />
        {t.id === 'approvals' && inbox > 0 && <span className="badge">{inbox > 99 ? '99+' : inbox}</span>}
      </span>
      <span className="tlabel">{t.label}</span>
    </button>
  ))

  if (wide) {
    return (
      <div className="shell">
        <div className="topbar">
          <span className="brand">YAAM REMOTE</span>
          {snap && <WorkspaceSwitcher snap={snap} onSwitched={leaveDetail} />}
          <span style={{ flex: 1 }} />
          <span className={`dot${online ? '' : ' off'}`} />
        </div>
        <ConnBanner online={online} updatedAt={updatedAt} />
        <div className="cols">
          <nav className="rail">{navButtons}</nav>
          <div className="listcol">
            {!snap ? <div className="pairwrap"><div className="spinner" /></div>
              : tab === 'master' ? <div className="placeholder">Master orchestrates the whole fleet</div>
              : <Lists tab={tab} snap={snap} open={openDetail} selected={detail?.id} onNewChat={newChat} />}
          </div>
          <div className="detailcol">
            {snap && tab === 'master' ? <MasterView snap={snap} />
              : detailView ?? <div className="placeholder">{snap ? (tab === 'approvals' ? 'Decisions are answered directly in the list' : `Select a ${tab.slice(0, -1)} on the left`) : ''}</div>}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="shell">
      {detail ? (
        <div className="detailhead">
          <button className="back" onClick={closeDetail} aria-label="Back"><IconBack /></button>
          {detail.kind !== 'task' && <Avatar name={detailTitle} size={34} />}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="htitle">{detailTitle}</div>
            {detailSub && <div className="hsub">{detailSub}</div>}
          </div>
          {detail.kind === 'session' && (detailStatus === 'running' || detailStatus === 'needs')
            ? <StopButton onStop={() => void sendCommand({ kind: 'session_stop', id: detail.id })} />
            : detailStatus ? <StatusPill status={detailStatus} /> : null}
        </div>
      ) : (
        <div className="pagehead">
          <div className="titlerow">
            <h1>{ALL_TABS.find(t => t.id === tab)?.label}</h1>
            <span className="hright">
              {snap && <WorkspaceSwitcher snap={snap} onSwitched={leaveDetail} />}
              <span className={`dot${online ? '' : ' off'}`} title={online ? 'Connected' : 'Desktop unreachable'} />
            </span>
          </div>
          {snap && <div className="sub">{HEAD_SUB[tab](snap)}</div>}
        </div>
      )}
      <ConnBanner online={online} updatedAt={updatedAt} />
      {!snap ? (
        online ? <div className="pairwrap"><div className="spinner" /></div> : <OfflineHero />
      ) : tab === 'master' && !detail ? (
        <MasterView snap={snap} />
      ) : (
        detailView ?? <Lists tab={tab} snap={snap} open={openDetail} onNewChat={newChat} />
      )}
      {!detail && <div className="tabs">{navButtons}</div>}
    </div>
  )
}
