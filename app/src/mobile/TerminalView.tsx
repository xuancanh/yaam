// Real terminal rendering for the companion: the SAME xterm.js the desktop
// uses. Preferred source is the LIVE raw PTY bytes served straight from the
// Rust PTY reader (binary frames on /api/ws, or the /api/term SSE when the
// socket is unavailable); fallback is replaying the serialized snapshot buffer.
// The terminal FITS its container (FitAddon + ResizeObserver) so lines wrap to
// the phone's width and the PTY-side layout reflows readably.
import { memo, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import { apiUrl, deviceToken, sendCommand } from './api'
import { useReclaim } from './reclaim'
import { loadTermFont, persistTermFont } from './SessionControls'
import { wsIsOpen, wsSubscribeTerm } from './ws'

// desktop dark terminal palette (core/terminals.ts DARK_TERM)
const THEME = {
  background: '#0A0B0F', foreground: '#C7CCD6', cursor: '#F5C451',
  selectionBackground: 'rgba(245,196,81,.28)',
  black: '#1a1e26', red: '#FF7A7A', green: '#3DDC97', yellow: '#F5C451',
  blue: '#7FD1FF', magenta: '#C77DFF', cyan: '#7FE3B0', white: '#E7E9F0',
  brightBlack: '#4a5262', brightRed: '#FF9B9B', brightGreen: '#7FE3B0',
  brightYellow: '#FFD98A', brightBlue: '#A8DFFF', brightMagenta: '#DCA9FF',
  brightCyan: '#A5F0CC', brightWhite: '#FFFFFF',
}

function b64Bytes(data: string): Uint8Array {
  const bin = atob(data)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

const BASE_FONT = 11
const MIN_FONT = 8
const MAX_FONT = 18
const LINE_HEIGHT = 1.25
const MIRROR_KEY = 'yaam-remote-term-mirror'
function savedMirror(): boolean {
  try { return localStorage.getItem(MIRROR_KEY) === '1' } catch { return false }
}

/** `cols`/`rows` are the desktop terminal's size from the snapshot. In FIT
 *  mode the phone claims the PTY at its own size (reflowed for the phone, but
 *  the desktop pane shrinks with it). In MIRROR mode the phone adopts the
 *  desktop's size and pans sideways, so watching never disturbs the desktop
 *  layout or the TUI running in it. */
// Memoized: in live mode the terminal drives itself from its own byte stream,
// so a whole-tree re-render on every state snapshot must not re-run this body.
export const TerminalView = memo(function TerminalView({ sessionId, data, cols, rows, appScroll, copyMode, fontSize, onFontSize }: {
  sessionId: string; data: string; cols: number; rows?: number
  /** from the desktop: a full-screen TUI / mouse-reporting app, which has no
   *  scrollback here; a drag asks the app itself to scroll */
  appScroll?: 'mouse' | 'keys'
  /** when true, yield touch events so native mobile text selection & copy work */
  copyMode?: boolean
  /** user-chosen base font size in Fit mode (8–18px) */
  fontSize?: number
  onFontSize?: (next: number) => void
}) {
  const appScrollRef = useRef(appScroll)
  appScrollRef.current = appScroll
  const copyModeRef = useRef(Boolean(copyMode))
  copyModeRef.current = Boolean(copyMode)
  const baseFontRef = useRef(fontSize ?? loadTermFont())
  baseFontRef.current = fontSize ?? loadTermFont()
  const onFontSizeRef = useRef(onFontSize)
  onFontSizeRef.current = onFontSize
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const lastRef = useRef<string>('')
  const [live, setLive] = useState(true)
  const [reconnectSeq, setReconnectSeq] = useState(0)
  const usingWsRef = useRef(false)
  const liveRef = useRef(live)
  liveRef.current = live
  const resetScrollRef = useRef<() => void>(() => {})
  // a finger is down or a fling is running: live output must not yank the
  // view to the bottom under it
  const gestureRef = useRef(false)
  const claimRef = useRef<(repaint?: boolean) => void>(() => {})
  const refitRef = useRef<() => void>(() => {})
  const [mirror, setMirrorState] = useState(savedMirror)
  const mirrorRef = useRef(mirror)
  mirrorRef.current = mirror
  const dimsRef = useRef({ cols, rows })
  dimsRef.current = { cols, rows }
  const setMirror = (v: boolean) => {
    setMirrorState(v)
    try { localStorage.setItem(MIRROR_KEY, v ? '1' : '0') } catch { /* private mode */ }
  }

  useEffect(() => {
    const term = new Terminal({
      disableStdin: true,
      cursorBlink: false,
      fontSize: baseFontRef.current,
      lineHeight: LINE_HEIGHT,
      fontFamily: "'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace",
      scrollback: 600,
      theme: THEME,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(hostRef.current!)
    // GPU rendering: the DOM renderer re-lays-out a span per row on every
    // scroll step, which is what made touch scrolling stutter. One terminal
    // is on screen at a time, so a single WebGL context is safe here.
    // On iOS Safari, backgrounding drops the WebGL context: re-attach on wake.
    let glLost = false
    const attachWebgl = () => {
      try {
        const gl = new WebglAddon()
        gl.onContextLoss(() => { glLost = true; gl.dispose() })
        term.loadAddon(gl)
        glLost = false
      } catch { /* no WebGL (old webview) — DOM renderer still works */ }
    }
    attachWebgl()
    const onVisWebgl = () => {
      if (document.visibilityState === 'visible' && glLost) attachWebgl()
    }
    document.addEventListener('visibilitychange', onVisWebgl)
    termRef.current = term
    // exclusive terminal focus: viewing this terminal steals it — the desktop
    // resizes the REAL PTY (and its own xterm) to our dimensions, so the byte
    // stream is laid out for this screen. Leaving hands it back (blur).
    let focusTimer: ReturnType<typeof setTimeout> | null = null
    let claimed = false
    const claimFocus = (repaint = false) => {
      if (focusTimer) clearTimeout(focusTimer)
      // the first claim goes out at once (the PTY resize and the app's
      // redraw then overlap the backlog download); later ones are debounced
      // because a keyboard or rotation animation refits many times
      focusTimer = setTimeout(() => {
        // When the virtual keyboard pops up in Fit mode, the terminal container
        // collapses to ~10–14 rows; forwarding that tiny height to the desktop
        // PTY crushes running TUIs (Claude/Codex/vim) only to reflow back 2s
        // later when the user taps Send. Keep the previous PTY size while typing.
        const focusedEl = document.activeElement?.tagName
        const keyboardOpen = (focusedEl === 'TEXTAREA' || focusedEl === 'INPUT')
          && (hostRef.current?.clientHeight ?? 999) < 200
        if (claimed && !mirrorRef.current && keyboardOpen && !repaint) return
        claimed = true
        // snap: the desktop serializes this screen into snapshots ONLY while
        // our live byte stream is down (it is the fallback, not the feed)
        const snap = !liveRef.current
        const claim = mirrorRef.current
          ? { snap, mirror: true, ...(repaint ? { repaint: true } : {}) }
          : { rows: term.rows, cols: term.cols, snap, ...(repaint ? { repaint: true } : {}) }
        void sendCommand({ kind: 'session_focus', id: sessionId, text: JSON.stringify(claim) }).catch(() => {})
      }, claimed && !repaint ? 250 : 0)
    }
    // mirror mode: the screen is wider than the phone; a sideways drag pans it
    let panX = 0
    let fracY = 0
    const screenOf = () => hostRef.current?.querySelector('.xterm-screen') as HTMLElement | null
    // Layout metrics, measured on refit and at each touch start, never per
    // frame: paint() writes a transform, and reading clientHeight/offsetHeight
    // after that forced a synchronous layout on every move event and frame.
    const m = { el: null as HTMLElement | null, cell: 13.75, lift: 0, minPan: 0 }
    const measure = () => {
      const el = screenOf()
      const host = hostRef.current
      m.el = el
      if (!el || !host) return
      const h = el.clientHeight
      m.cell = h > 0 && term.rows > 0 ? h / term.rows : 13.75
      // a mirrored screen taller than the phone even at the smallest font
      // stays anchored to its bottom rows, where the prompt and cursor live
      m.lift = mirrorRef.current ? Math.min(0, host.clientHeight - el.offsetHeight) : 0
      m.minPan = Math.min(0, host.clientWidth - el.offsetWidth)
    }
    const paint = () => {
      const el = m.el
      if (!el) return
      const y = m.lift - fracY * m.cell
      el.style.transform = panX || y ? `translate3d(${panX.toFixed(1)}px, ${y.toFixed(2)}px, 0)` : ''
    }
    const minPan = () => m.minPan
    const clampPan = () => {
      const next = mirrorRef.current ? Math.max(minPan(), Math.min(0, panX)) : 0
      if (next !== panX) { panX = next; paint() }
    }
    // FitAddon always reserves 14px for a desktop scrollbar when there is
    // scrollback; the phone draws none, so that was ~2 empty columns at the
    // right edge. Same rows, columns from the full width.
    const fitPhone = () => {
      const dims = fit.proposeDimensions()
      const host = hostRef.current
      if (!dims || !host) return
      const cellW = (term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number } } } } } })
        ._core?._renderService?.dimensions?.css?.cell?.width
      const cols = cellW && host.clientWidth ? Math.max(20, Math.floor(host.clientWidth / cellW)) : dims.cols
      const rows = Math.max(8, dims.rows)
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows)
    }
    const refit = () => {
      try {
        if (mirrorRef.current) {
          const d = dimsRef.current
          const c = Math.min(400, Math.max(20, d.cols || 80))
          const r = Math.min(120, Math.max(8, d.rows || term.rows))
          if (c !== term.cols || r !== term.rows) term.resize(c, r)
          // every desktop row has to be on screen (TUIs draw their input box
          // at the bottom): shrink the font until the rows fit the height
          const h = hostRef.current?.clientHeight ?? 0
          const size = h ? Math.max(7, Math.min(BASE_FONT, Math.floor(h / r / LINE_HEIGHT))) : BASE_FONT
          if (term.options.fontSize !== size) {
            term.options.fontSize = size
            // cell metrics settle next frame and xterm rounds row heights, so
            // measure and step down until the rows really fit
            const shrink = () => {
              const el = screenOf()
              const fs = term.options.fontSize ?? BASE_FONT
              if (mirrorRef.current && el && h && el.offsetHeight > h && fs > 7) {
                term.options.fontSize = fs - 1
                requestAnimationFrame(shrink)
                return
              }
              measure()
              clampPan()
              paint()
            }
            requestAnimationFrame(shrink)
          }
        } else {
          if (term.options.fontSize !== baseFontRef.current) term.options.fontSize = baseFontRef.current
          fitPhone()
        }
        term.scrollToBottom()
        measure()
        clampPan()
        paint()
      } catch { /* mid-unmount */ }
      claimFocus()
    }
    claimRef.current = claimFocus
    refitRef.current = refit
    refit()
    const ro = new ResizeObserver(refit)
    ro.observe(hostRef.current!)
    // Touch scrolling. xterm's canvas eats touches before its scrollable
    // viewport sees them, so vertical drags are handled here (Pointer Events
    // with capture: Android Chrome and iOS Safari 13+ both honor
    // touch-action: none for them).
    //
    // - Drag is 1:1 with the finger. xterm scrolls by whole rows; the
    //   fractional remainder is a GPU translate of the rendered screen, so
    //   the content tracks the finger pixel for pixel.
    // - Release velocity comes from the finger's last ~80ms of samples
    //   (coalesced events included), not a per-event average, which
    //   under-read quick flicks; a finger that stopped before lifting does
    //   not fling.
    // - The fling decays like iOS scroll views (0.998 per ms, ~500ms time
    //   constant; it used to die at ~325ms), time-based so 60 and 120Hz feel
    //   the same, and settles onto a row boundary.
    // - Full-screen TUIs (no scrollback of their own) get the same gesture:
    //   rows go to the app as session_scroll, one request in flight at a
    //   time with movement merged meanwhile, plus momentum after a flick.
    const host = hostRef.current!
    const DECEL = 0.998 // velocity kept per ms
    const MAX_V = 7 // px per ms
    let tracking = false
    let activePointer: number | null = null
    const pointers = new Map<number, { x: number; y: number }>()
    let pinchStartDist = 0
    let pinchStartFont = BASE_FONT
    let downAt = 0
    let axis: 'x' | 'y' | null = null
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastY = 0
    let carry = 0 // fractional lines not yet handed to xterm (-1, 1)
    let vel = 0 // lines per ms (positive: toward the bottom)
    let raf = 0
    let frameT = 0
    let pendingFrac: number | null = null
    const samples: { t: number; y: number }[] = []
    const sample = (t: number, y: number) => {
      samples.push({ t, y })
      while (samples.length > 2 && t - samples[0].t > 120) samples.shift()
    }
    /** finger speed at release, px/ms, positive = finger moving up */
    const releaseSpeed = (now: number): number => {
      const last = samples[samples.length - 1]
      if (!last || now - last.t > 60) return 0 // held still before lifting
      const first = samples.find(x => last.t - x.t <= 90) ?? samples[0]
      const dt = last.t - first.t
      if (dt < 10) return 0
      return Math.max(-MAX_V, Math.min(MAX_V, (first.y - last.y) / dt))
    }
    // App scrolling. A full-screen TUI lives in the alternate buffer, which
    // has no scrollback: on the desktop it is the APP that scrolls, fed wheel
    // reports or arrow keys by xterm. Rows go to the desktop, which encodes
    // them exactly as its own xterm would.
    const appMode = (): 'mouse' | 'keys' | null => {
      if (appScrollRef.current) return appScrollRef.current
      // our own copy of the stream is a fallback hint (an older desktop)
      if (term.modes.mouseTrackingMode !== 'none') return 'mouse'
      return term.buffer.active.type === 'alternate' ? 'keys' : null
    }
    // At most TWO scroll requests in flight, the second at least 30ms after
    // the first. Movement made meanwhile is merged into the next request, so
    // updates pace themselves to the network: firing every 35ms regardless
    // queued requests behind the browser's per-host connection limit and the
    // app only caught up after the finger lifted, while strictly one at a time
    // left the app a full round trip behind the finger. There is no fake
    // preview offset: the screen moves when the app redraws (a preview
    // "acknowledged" by every spinner redraw jagged the whole screen).
    let appAcc = 0 // app steps not yet sent
    let appInFlight = 0
    let appSentAt = 0
    let appRetry: ReturnType<typeof setTimeout> | null = null
    const sendAppScroll = () => {
      if (appInFlight >= 2 || appRetry) return
      const n = Math.trunc(appAcc)
      if (!n) return
      const wait = appInFlight ? 30 - (performance.now() - appSentAt) : 0
      if (wait > 0) { appRetry = setTimeout(() => { appRetry = null; sendAppScroll() }, wait); return }
      appAcc -= n
      appInFlight++
      appSentAt = performance.now()
      sendCommand({ kind: 'session_scroll', id: sessionId, text: String(n) })
        .catch(() => {})
        .finally(() => {
          appInFlight--
          if (Math.abs(appAcc) >= 1) sendAppScroll()
        })
    }
    const pushApp = (dRows: number) => {
      // a wheel report scrolls most TUIs ~3 lines; an arrow key, one
      appAcc += dRows / (appMode() === 'mouse' ? 3 : 1)
      if (Math.abs(appAcc) >= 1) sendAppScroll()
    }
    let appFlingRows = 0
    const setOffset = (frac: number) => { fracY = frac; paint() }
    // a whole-row scroll repaints on xterm's next frame: keep the old offset
    // until then, or the content jumps back a row for one frame
    const rendered = term.onRender(() => {
      if (pendingFrac !== null) { setOffset(pendingFrac); pendingFrac = null }
    })
    /** Move by `carry`: whole rows to xterm, the rest as a pixel offset,
     *  clamped at both ends of the buffer. Returns false at a hard edge. */
    const apply = (): boolean => {
      const buf = term.buffer.active
      const lines = carry > 0 ? Math.floor(carry) : Math.ceil(carry)
      let moved = false
      if (lines !== 0) {
        const before = buf.viewportY
        term.scrollLines(lines)
        moved = term.buffer.active.viewportY !== before
        carry -= lines
      }
      let edge = false
      const b = term.buffer.active
      if ((carry > 0 && b.viewportY >= b.baseY) || (carry < 0 && b.viewportY <= 0)) { carry = 0; edge = true }
      if (moved) pendingFrac = carry
      else setOffset(carry)
      return !edge
    }
    const flush = () => { raf = 0; apply() }
    const queue = () => { if (!raf) raf = requestAnimationFrame(flush) }
    const stopped = () => Math.abs(vel) * m.cell < 0.02 // px/ms
    const settle = (t: number) => {
      raf = 0
      const dt = frameT ? Math.min(40, t - frameT) : 16.7
      frameT = t
      if (tracking) return
      if (!stopped()) {
        carry += vel * dt
        vel *= Math.pow(DECEL, dt)
        if (!apply()) vel = 0
        raf = requestAnimationFrame(settle)
        return
      }
      // coast onto the nearest row so text never rests half-cut
      vel = 0
      const target = Math.round(carry)
      const diff = target - carry
      if (Math.abs(diff) < 0.02) { carry = target; apply(); gestureRef.current = false; return }
      carry += diff * Math.min(1, dt / 70)
      apply()
      raf = requestAnimationFrame(settle)
    }
    const appFling = (t: number) => {
      raf = 0
      const dt = frameT ? Math.min(40, t - frameT) : 16.7
      frameT = t
      if (tracking) return
      // every app step is a network round trip: end the tail sooner than a
      // local fling (below ~1 row per 100ms it reads as stopped anyway)
      if (Math.abs(vel) * m.cell < 0.15 || appFlingRows > 60) { vel = 0; gestureRef.current = false; return }
      const d = vel * dt
      appFlingRows += Math.abs(d)
      pushApp(d)
      vel *= Math.pow(DECEL, dt)
      raf = requestAnimationFrame(appFling)
    }
    const pinchDist = (): number => {
      const pts = Array.from(pointers.values())
      if (pts.length < 2) return 0
      return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)
    }
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || copyModeRef.current) return // desktop / copy mode keeps native select
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      // Two fingers start a pinch-to-zoom font resize instead of scrolling or clicking.
      if (pointers.size === 2) {
        tracking = false
        activePointer = null
        gestureRef.current = true
        pinchStartDist = pinchDist()
        pinchStartFont = baseFontRef.current
        return
      }
      // Ignore secondary fingers so multi-touch never causes scroll jumps or
      // accidental tapClick events inside mouse-reporting TUIs.
      if (activePointer !== null) return
      if (raf) { cancelAnimationFrame(raf); raf = 0 } // grab a live fling
      measure() // once per gesture: cell size and pan bounds
      activePointer = e.pointerId
      tracking = true
      downAt = e.timeStamp
      gestureRef.current = true
      axis = null
      startX = lastX = e.clientX
      startY = e.clientY
      lastY = e.clientY
      vel = 0
      samples.length = 0
      sample(e.timeStamp, e.clientY)
      try { host.setPointerCapture(e.pointerId) } catch { /* unsupported */ }
    }
    const onMove = (e: PointerEvent) => {
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pointers.size === 2 && pinchStartDist > 20) {
        const ratio = pinchDist() / pinchStartDist
        const next = Math.max(MIN_FONT, Math.min(MAX_FONT, Math.round(pinchStartFont * ratio)))
        if (next !== baseFontRef.current) {
          // persisted per step, not per move event: localStorage writes are synchronous
          baseFontRef.current = persistTermFont(next)
          onFontSizeRef.current?.(next)
          refit()
        }
        return
      }
      if (!tracking || e.pointerId !== activePointer) return
      // high-rate touch screens deliver several positions per event: they all
      // feed the velocity estimate
      const points = e.getCoalescedEvents?.() ?? []
      for (const p of points.length ? points : [e]) sample(p.timeStamp, p.clientY)
      // lock to the dominant axis once the finger has clearly moved; only a
      // mirrored (wider than the phone) screen pans sideways
      if (!axis) {
        const ax = Math.abs(e.clientX - startX)
        const ay = Math.abs(e.clientY - startY)
        if (ax < 6 && ay < 6) return
        axis = mirrorRef.current && ax > ay ? 'x' : 'y'
      }
      if (axis === 'x') {
        panX = Math.max(minPan(), Math.min(0, panX + (e.clientX - lastX)))
        lastX = e.clientX
        paint()
        return
      }
      const dLines = (lastY - e.clientY) / m.cell
      lastY = e.clientY
      if (appMode()) { pushApp(dLines); return }
      carry += dLines
      queue()
    }
    // a tap (no drag) on an app that tracks the mouse clicks the cell under
    // the finger, so TUI buttons and menus work from the phone
    const tapClick = (e: PointerEvent) => {
      if (e.timeStamp - downAt > 600) return
      const tracksMouse = term.modes.mouseTrackingMode !== 'none' || appScrollRef.current === 'mouse'
      const el = m.el ?? screenOf()
      if (!tracksMouse || !el) return
      const r = el.getBoundingClientRect() // includes the pan/lift transform
      if (!r.width || !r.height) return
      const col = Math.floor((e.clientX - r.left) / (r.width / term.cols)) + 1
      const row = Math.floor((e.clientY - r.top) / (r.height / term.rows)) + 1
      if (col < 1 || row < 1 || col > term.cols || row > term.rows) return
      void sendCommand({ kind: 'session_click', id: sessionId, text: JSON.stringify({ col, row }) }).catch(() => {})
    }
    const onUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId)
      if (pointers.size < 2) pinchStartDist = 0
      if (!tracking || e.pointerId !== activePointer) {
        if (pointers.size === 0) gestureRef.current = false
        return
      }
      tracking = false
      activePointer = null
      if (!axis && e.type === 'pointerup') tapClick(e)
      if (axis !== 'y') { gestureRef.current = false; return }
      vel = releaseSpeed(e.timeStamp) / m.cell
      if (raf) cancelAnimationFrame(raf)
      frameT = 0
      if (appMode()) {
        appFlingRows = 0
        if (stopped()) { vel = 0; gestureRef.current = false; return }
        raf = requestAnimationFrame(appFling)
        return
      }
      raf = requestAnimationFrame(settle)
    }
    // belt for older iOS: keep the browser from rubber-banding the page
    const onTouchMove = (e: TouchEvent) => { if (!copyModeRef.current) e.preventDefault() }
    /** live output snapped the view to the bottom: drop any partial offset */
    resetScrollRef.current = () => {
      if (tracking) return
      if (raf) { cancelAnimationFrame(raf); raf = 0 }
      vel = 0
      carry = 0
      pendingFrac = null
      setOffset(0)
    }

    host.addEventListener('pointerdown', onDown)
    host.addEventListener('pointermove', onMove)
    host.addEventListener('pointerup', onUp)
    host.addEventListener('pointercancel', onUp)
    host.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => {
      document.removeEventListener('visibilitychange', onVisWebgl)
      host.removeEventListener('pointerdown', onDown)
      host.removeEventListener('pointermove', onMove)
      host.removeEventListener('pointerup', onUp)
      host.removeEventListener('pointercancel', onUp)
      host.removeEventListener('touchmove', onTouchMove)
      if (raf) cancelAnimationFrame(raf)
      if (appRetry) clearTimeout(appRetry)
      rendered.dispose()
      resetScrollRef.current = () => {}
      ro.disconnect()
      if (focusTimer) clearTimeout(focusTimer)
      void sendCommand({ kind: 'session_blur', id: sessionId }).catch(() => {}) // desktop reclaims
      term.dispose()
      termRef.current = null
      lastRef.current = ''
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // Tear down and reopen /api/term SSE on foregrounding so iOS/Android
  // background-suspended zombie sockets never leave the terminal frozen. A
  // WebSocket subscription is left alone: the app reopens the socket on wake
  // and ws.ts re-subscribes it, so a restart here only replayed the backlog
  // twice (once over SSE while the socket was down).
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState !== 'visible') return
      setLive(true)
      if (!usingWsRef.current) setReconnectSeq(n => n + 1)
    }
    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) wake() }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [])

  // live mode: raw PTY bytes over the unified WebSocket (binary frames, zero
  // base64) when open, or SSE (/api/term) fallback when WebSocket is unavailable.
  // Incoming bursts are coalesced per animation frame so high-speed PTY output
  // writes in one smooth xterm frame.
  useEffect(() => {
    if (!live) return
    let es: EventSource | null = null
    let unsubWs: (() => void) | null = null
    let fresh = true
    let writeRaf = 0
    let queued: Uint8Array[] = []
    let queuedLen = 0
    let pendingReset = false

    const flushWrites = () => {
      writeRaf = 0
      const term = termRef.current
      if (!term || (!pendingReset && queuedLen === 0)) return
      const buf = term.buffer.active
      const wasAtBottom = fresh || pendingReset || (buf.viewportY >= buf.baseY && !gestureRef.current)
      if (fresh || pendingReset) {
        fresh = false
        pendingReset = false
        lastRef.current = ''
        term.write('\x1bc')
      }
      if (queuedLen > 0) {
        let out: Uint8Array
        if (queued.length === 1) {
          out = queued[0]
        } else {
          out = new Uint8Array(queuedLen)
          let off = 0
          for (const c of queued) { out.set(c, off); off += c.byteLength }
        }
        queued = []
        queuedLen = 0
        term.write(out, () => {
          if (wasAtBottom && !gestureRef.current) { term.scrollToBottom(); resetScrollRef.current() }
        })
      }
    }

    const enqueue = (bytes: Uint8Array) => {
      queued.push(bytes)
      queuedLen += bytes.byteLength
      if (!writeRaf) writeRaf = requestAnimationFrame(flushWrites)
    }

    if (wsIsOpen()) {
      usingWsRef.current = true
      unsubWs = wsSubscribeTerm(sessionId, {
        onReset: () => {
          queued = []
          queuedLen = 0
          pendingReset = true
          if (!writeRaf) writeRaf = requestAnimationFrame(flushWrites)
        },
        onData: bytes => enqueue(bytes),
        onClosed: () => setLive(false),
      })
    } else {
      usingWsRef.current = false
      try {
        es = new EventSource(apiUrl('/api/term', { d: deviceToken(), id: sessionId }))
        es.onmessage = e => {
          if (!e.data) return
          let bytes: Uint8Array
          try { bytes = b64Bytes(String(e.data)) } catch { return }
          enqueue(bytes)
        }
        es.onerror = () => { es?.close(); setLive(false) } // fall back to snapshots
      } catch {
        setLive(false)
      }
    }

    return () => {
      if (writeRaf) cancelAnimationFrame(writeRaf)
      unsubWs?.()
      es?.close()
    }
  }, [live, sessionId, reconnectSeq])

  // tell the desktop whether it needs to ship our screen in snapshots
  useEffect(() => { claimRef.current() }, [live])
  useReclaim(() => {
    claimRef.current(Boolean(appScrollRef.current))
    if (!usingWsRef.current && wsIsOpen()) setReconnectSeq(n => n + 1)
  })

  // switching fit/mirror or font size re-lays out here and re-claims
  useEffect(() => { refitRef.current() }, [mirror, fontSize])
  useEffect(() => { if (mirrorRef.current) refitRef.current() }, [cols, rows])

  // a dropped live stream falls back to snapshots but keeps retrying — one
  // transient blip must not lock the view into flicker-prone full repaints
  useEffect(() => {
    if (live) return
    const t = setTimeout(() => setLive(true), 8000)
    return () => clearTimeout(t)
  }, [live])

  // snapshot fallback: replay the serialized buffer whenever it changes
  useEffect(() => {
    const term = termRef.current
    if (!term || live || data === lastRef.current) return
    lastRef.current = data
    // repaint atomically: reset + rewrite in ONE parsed chunk, guarded by DEC
    // 2026 synchronized updates, so the renderer never shows the blank frame
    // that term.reset() + a separate async write used to flash on every push
    const buf = term.buffer.active
    const fromBottom = buf.baseY - buf.viewportY
    term.write('\x1bc\x1b[?2026h' + data + '\x1b[?2026l', () => {
      // keep the reading position when the user has scrolled back
      if (!gestureRef.current) term.scrollToLine(Math.max(0, term.buffer.active.baseY - fromBottom))
    })
  }, [data, live])

  return (
    <div className={`termfill${copyMode ? ' copying' : ''}`}>
      <div ref={hostRef} className="termfill-inner" />
      <button
        className={`termmode${mirror ? ' on' : ''}`}
        onClick={() => setMirror(!mirror)}
        title={mirror ? 'Mirroring the desktop layout (drag sideways to pan). Tap to fit this screen instead.' : 'Fitted to this phone (the desktop pane resizes too). Tap to mirror the desktop layout instead.'}
      >
        {mirror ? 'Mirror' : 'Fit'}
      </button>
    </div>
  )
})
