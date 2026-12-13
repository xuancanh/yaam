// Frames are handled in arrival order even while a gzipped frame is still
// being decompressed: a terminal backlog must never land before the
// `term_reset` that clears for it, nor a patch before the snapshot it patches.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { wsClose, wsOpen, wsSubscribeTerm } from './ws'

class FakeSocket {
  static OPEN = 1
  static last: FakeSocket | null = null
  readyState = 1
  binaryType = ''
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor() { FakeSocket.last = this }
  send(s: string) { this.sent.push(s) }
  close() {}
  emit(data: unknown) { this.onmessage?.({ data }) }
}

const gzFrame = async (obj: unknown) => {
  const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('gzip'))
  const gz = new Uint8Array(await new Response(stream).arrayBuffer())
  const out = new Uint8Array(1 + gz.length)
  out[0] = 0x02
  out.set(gz, 1)
  return out.buffer
}
const ptyFrame = (id: string, text: string) => {
  const idB = new TextEncoder().encode(id)
  const body = new TextEncoder().encode(text)
  const out = new Uint8Array(2 + idB.length + body.length)
  out[0] = 0x01
  out[1] = idB.length
  out.set(idB, 2)
  out.set(body, 2 + idB.length)
  return out.buffer
}

afterEach(() => { wsClose(); vi.unstubAllGlobals() })

describe('mobile WebSocket client', () => {
  it('keeps PTY bytes and control frames behind a pending gunzip', async () => {
    vi.stubGlobal('WebSocket', FakeSocket)
    const log: string[] = []
    wsOpen('ws://x/api/ws', {
      onOpen: () => {},
      onSnap: s => log.push(`snap:${(s as unknown as { n: number }).n}`),
      onPatch: p => log.push(`patch:${(p as unknown as { n: number }).n}`),
      onHeartbeat: () => {},
      onClose: () => {},
    })
    const unsub = wsSubscribeTerm('s1', {
      onReset: () => log.push('reset'),
      onData: b => log.push(`data:${new TextDecoder().decode(b)}`),
      onClosed: () => log.push('closed'),
    })
    const ws = FakeSocket.last!
    ws.onopen?.()
    expect(ws.sent).toContain(JSON.stringify({ type: 'term_sub', id: 's1' }))

    ws.emit(await gzFrame({ type: 'snap', data: { n: 1 } }))
    ws.emit(JSON.stringify({ type: 'term_reset', id: 's1' }))
    ws.emit(ptyFrame('s1', 'backlog'))
    ws.emit(JSON.stringify({ type: 'snap_patch', patch: { n: 2 } }))
    expect(log).toEqual([])
    await vi.waitFor(() => expect(log).toEqual(['snap:1', 'reset', 'data:backlog', 'patch:2']))

    // with nothing pending, frames are handled synchronously
    ws.emit(ptyFrame('s1', 'live'))
    expect(log.at(-1)).toBe('data:live')
    ws.emit(ptyFrame('other', 'ignored'))
    expect(log.at(-1)).toBe('data:live')
    unsub()
  })
})
