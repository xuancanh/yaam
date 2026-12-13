// ACP v2 terminal output lives on a separate stream. Bind only explicit
// references in a tool card, even when the agent reuses a terminal ID.
import type { Agent } from '../../core/types'

type Row = {
  connection: string
  terminalId: string
  lastBytes: number[]
  call?: string
  decoder: TextDecoder
  tail: string
  command?: string
  exitCode?: number
  failed?: boolean
  partial?: boolean
}
export type TerminalHandoff = Omit<Row, 'decoder'>[]
type Update = Record<string, unknown>
const field = (data: unknown, key: string) => data && typeof data === 'object' ? (data as Update)[key] : undefined

export function terminalUpdates() {
  const rows = new Map<string, Row>()
  const retain = (row: Row) => {
    const key = JSON.stringify([row.connection, row.terminalId])
    rows.delete(key)
    if (rows.size >= 64) rows.delete(rows.keys().next().value!)
    rows.set(key, row)
  }
  const apply = (connection: string, update: Update): Update | undefined => {
    const chunk = update.sessionUpdate === 'terminal_output_chunk'
    const terminal = chunk || update.sessionUpdate === 'terminal_update'
    const ref = Array.isArray(update.content) && update.content.find(c => c?.type === 'terminal')
    const id = terminal ? update.terminalId : ref?.terminalId
    if (typeof id !== 'string' || !id || id.length > 512) return
    const key = JSON.stringify([connection, id])
    const row: Row = rows.get(key) ?? { connection, terminalId: id, lastBytes: [], decoder: new TextDecoder(), tail: '' }
    retain(row)
    if (!terminal) {
      if (typeof update.toolCallId !== 'string') return
      row.call = update.toolCallId
    } else {
      if (typeof update.command === 'string') row.command = update.command.slice(0, 512)
      const data = chunk ? update.data : field(update.output, 'data')
      if (typeof data === 'string') {
        if (!chunk) {
          row.tail = ''
          row.decoder = new TextDecoder()
          row.lastBytes = []
          row.partial = field(update.output, 'truncated') === true
        }
        if (data.length > 65536) row.partial = true
        try {
          const bytes = Uint8Array.from(atob(data.slice(-65536)), c => c.charCodeAt(0))
          // UTF-8 may have up to three bytes waiting for a final chunk.
          row.lastBytes = [...row.lastBytes, ...bytes.slice(-3)].slice(-3)
          const tail = row.tail + row.decoder.decode(bytes, { stream: true })
          if (tail.length > 16384) row.partial = true
          row.tail = tail.slice(-16384)
        } catch { row.tail = 'Unreadable terminal output' }
      }
      if (update.exitStatus && typeof update.exitStatus === 'object') {
        row.tail += row.decoder.decode()
        row.lastBytes = []
        const code = field(update.exitStatus, 'exitCode')
        if (typeof code === 'number' && Number.isSafeInteger(code)) row.exitCode = code
        row.failed = !!field(update.exitStatus, 'signal') || !!row.exitCode
      }
    }
    if (!row.call) return
    return {
      sessionUpdate: 'tool_call_update', toolCallId: row.call,
      title: terminal ? row.command : update.title || row.command,
      status: row.failed ? 'failed' : update.status, exitCode: row.exitCode,
      partialOutput: row.partial || row.tail.length > 4096,
      content: [{ type: 'content', content: { text: row.tail.slice(-4096) } }],
    }
  }
  const connections = (agents: Agent[]) => new Set(agents.map(a => a.acpLive?.connection).filter(Boolean))
  return Object.assign(apply, {
    snapshot(agents: Agent[]): TerminalHandoff {
      const active = connections(agents)
      return [...rows.values()].filter(row => active.has(row.connection))
        .map(({ decoder: _decoder, ...row }) => row)
    },
    restore(agents: Agent[], snapshot: TerminalHandoff) {
      const active = connections(agents)
      for (const [key, row] of rows) if (active.has(row.connection)) rows.delete(key)
      for (const row of snapshot) {
        if (!active.has(row.connection)) continue
        const decoder = new TextDecoder()
        decoder.decode(new Uint8Array(row.lastBytes), { stream: true })
        retain({ ...row, decoder })
      }
    },
  })
}
