// Unified multiplexed WebSocket client (/api/ws) for the mobile companion.
// Carries snapshot deltas, binary PTY frames (zero base64), commands, RPC
// responses, and presence over a single persistent socket — eliminating the
// HTTP/1.1 6-connection limit and per-tap HTTP overhead.
//
// Binary frame tags (server -> client):
//   0x01: [0x01][u8 id_len][id utf8][raw PTY bytes...]
//   0x02: [0x02][gzip-compressed JSON text frame]
import type { RemoteSnapshot } from '../domains/remote/snapshot'

const WS_BIN_PTY = 0x01
const WS_BIN_GZIP_JSON = 0x02

export interface WsCallbacks {
  onOpen: () => void
  onSnap: (snap: RemoteSnapshot) => void
  onPatch: (patch: Partial<RemoteSnapshot>) => void
  onHeartbeat: () => void
  onClose: (hadOpened: boolean) => void
}

export interface TermHandlers {
  onReset: () => void
  onData: (bytes: Uint8Array) => void
  onClosed: () => void
}

interface PendingReq<T> {
  resolve: (v: T) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const decoder = new TextDecoder()

async function gunzipText(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  const writePromise = writer.write(bytes).then(() => writer.close())
  const [text] = await Promise.all([new Response(ds.readable).text(), writePromise])
  return text
}

let socket: WebSocket | null = null
let callbacks: WsCallbacks | null = null
let opened = false
let seq = 0

const pendingCmds = new Map<string, PendingReq<void>>()
const pendingRpcs = new Map<string, PendingReq<unknown>>()
let activeTerm: { id: string; handlers: TermHandlers } | null = null

export function supportsWsGzip(): boolean {
  return typeof DecompressionStream !== 'undefined'
}

export function wsIsOpen(): boolean {
  return socket !== null && socket.readyState === WebSocket.OPEN
}

function rejectAllPending(reason: string): void {
  const err = new TypeError(reason)
  for (const [, p] of pendingCmds) { clearTimeout(p.timer); p.reject(err) }
  pendingCmds.clear()
  for (const [, p] of pendingRpcs) { clearTimeout(p.timer); p.reject(err) }
  pendingRpcs.clear()
}

function handleJsonMessage(raw: string): void {
  let msg: Record<string, unknown>
  try { msg = JSON.parse(raw) as Record<string, unknown> } catch { return }
  switch (msg.type) {
    case 'snap':
      if (msg.data && typeof msg.data === 'object') callbacks?.onSnap(msg.data as RemoteSnapshot)
      return
    case 'snap_patch':
      if (msg.patch && typeof msg.patch === 'object') callbacks?.onPatch(msg.patch as Partial<RemoteSnapshot>)
      return
    case 'pong':
      callbacks?.onHeartbeat()
      return
    case 'cmd_ack': {
      const reqId = String(msg.reqId ?? '')
      const p = pendingCmds.get(reqId)
      if (!p) return
      pendingCmds.delete(reqId)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve()
      else p.reject(new Error(`HTTP ${msg.status ?? 400}: ${msg.error ?? 'command failed'}`))
      return
    }
    case 'rpc_res': {
      const id = String(msg.id ?? '')
      const p = pendingRpcs.get(id)
      if (!p) return
      pendingRpcs.delete(id)
      clearTimeout(p.timer)
      const body = msg.json as { error?: string } | undefined
      if (body?.error) p.reject(new Error(body.error))
      else p.resolve(body)
      return
    }
    case 'term_reset':
      if (activeTerm && activeTerm.id === msg.id) activeTerm.handlers.onReset()
      return
    case 'term_closed':
      if (activeTerm && activeTerm.id === msg.id) activeTerm.handlers.onClosed()
      return
  }
}

function sendJson(obj: unknown): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  try {
    socket.send(JSON.stringify(obj))
    return true
  } catch {
    return false
  }
}

export function wsClose(): void {
  const prev = socket
  socket = null
  opened = false
  if (prev) {
    prev.onopen = prev.onmessage = prev.onerror = prev.onclose = null
    try { prev.close() } catch { /* already closed */ }
  }
  rejectAllPending('WebSocket closed')
}

export function wsOpen(url: string, cb: WsCallbacks): boolean {
  if (typeof WebSocket === 'undefined') return false
  wsClose()
  callbacks = cb
  let ws: WebSocket
  try {
    ws = new WebSocket(url)
  } catch {
    return false
  }
  ws.binaryType = 'arraybuffer'
  socket = ws
  opened = false

  ws.onopen = () => {
    if (socket !== ws) return
    opened = true
    cb.onOpen()
    if (activeTerm) sendJson({ type: 'term_sub', id: activeTerm.id })
  }

  // Frames are handled strictly in arrival order. Gunzipping is async, so
  // while one is in progress every later frame (text, gzip AND PTY bytes)
  // queues behind it: a `snap_patch` must not land before the gzipped `snap`
  // it patches, nor a backlog before the `term_reset` that clears for it.
  // With nothing pending, frames are handled synchronously.
  let queue: Promise<void> = Promise.resolve()
  let queued = 0
  const inOrder = (work: () => void | Promise<void>) => {
    if (!queued) {
      const r = work()
      if (!r) return
      queue = r
    } else {
      queue = queue.then(() => { if (socket === ws) return work() })
    }
    queued++
    queue = queue.catch(() => {}).finally(() => { queued-- })
  }
  const handlePty = (buf: Uint8Array) => {
    const idLen = buf[1]
    if (buf.byteLength < 2 + idLen) return
    const id = decoder.decode(buf.subarray(2, 2 + idLen))
    if (activeTerm && activeTerm.id === id) activeTerm.handlers.onData(buf.subarray(2 + idLen))
  }

  ws.onmessage = e => {
    if (socket !== ws) return
    if (typeof e.data === 'string') {
      const raw = e.data
      inOrder(() => handleJsonMessage(raw))
      return
    }
    if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 2) return
    const buf = new Uint8Array(e.data)
    if (buf[0] === WS_BIN_PTY) {
      inOrder(() => handlePty(buf))
    } else if (buf[0] === WS_BIN_GZIP_JSON) {
      inOrder(() => gunzipText(buf.subarray(1)).then(txt => { if (socket === ws) handleJsonMessage(txt) }))
    }
  }

  const fail = () => {
    if (socket !== ws) return
    const wasOpen = opened
    socket = null
    opened = false
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    try { ws.close() } catch { /* ignore */ }
    rejectAllPending('WebSocket disconnected')
    cb.onClose(wasOpen)
  }

  ws.onerror = fail
  ws.onclose = fail
  return true
}

export function wsSendCommand(cmd: Record<string, unknown>, timeoutMs = 10_000): Promise<void> {
  if (!wsIsOpen()) return Promise.reject(new TypeError('WebSocket not open'))
  const reqId = `c${++seq}`
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCmds.delete(reqId)
      reject(new TypeError('WebSocket command timeout'))
    }, timeoutMs)
    pendingCmds.set(reqId, { resolve, reject, timer })
    if (!sendJson({ type: 'cmd', reqId, cmd })) {
      pendingCmds.delete(reqId)
      clearTimeout(timer)
      reject(new TypeError('WebSocket send failed'))
    }
  })
}

export function wsRpc<T>(cmd: Record<string, unknown>, id: string, timeoutMs = 15_000): Promise<T> {
  if (!wsIsOpen()) return Promise.reject(new TypeError('WebSocket not open'))
  const reqId = `r${++seq}`
  return new Promise<T>((resolve, reject) => {
    const rpcTimer = setTimeout(() => {
      pendingRpcs.delete(id)
      reject(new Error('the desktop did not answer in time'))
    }, timeoutMs)
    const ackTimer = setTimeout(() => {
      pendingCmds.delete(reqId)
    }, timeoutMs)
    pendingRpcs.set(id, { resolve: resolve as (v: unknown) => void, reject, timer: rpcTimer })
    // Also watch cmd_ack so immediate server errors (400/429) fail fast
    pendingCmds.set(reqId, {
      resolve: () => {},
      reject: err => {
        pendingRpcs.delete(id)
        clearTimeout(rpcTimer)
        reject(err)
      },
      timer: ackTimer,
    })
    if (!sendJson({ type: 'cmd', reqId, cmd })) {
      pendingRpcs.delete(id)
      pendingCmds.delete(reqId)
      clearTimeout(rpcTimer)
      clearTimeout(ackTimer)
      reject(new TypeError('WebSocket send failed'))
    }
  })
}

export function wsPresence(visible: boolean): boolean {
  return sendJson({ type: 'presence', v: visible ? 1 : 0 })
}

export function wsSubscribeTerm(id: string, handlers: TermHandlers): () => void {
  activeTerm = { id, handlers }
  if (wsIsOpen()) sendJson({ type: 'term_sub', id })
  return () => {
    if (activeTerm && activeTerm.id === id && activeTerm.handlers === handlers) {
      activeTerm = null
      sendJson({ type: 'term_unsub' })
    }
  }
}
