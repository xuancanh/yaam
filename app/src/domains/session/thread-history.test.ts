import { describe, expect, it, vi } from 'vitest'
import type { AcpItem, AppState } from '../../core/types'
import { clearThreadHistory, createThreadHistory, droppedFront, readThreadHistory, type ThreadHistoryPort } from './thread-history'

const item = (id: string, kind: AcpItem['kind'] = 'assistant', extra: Partial<AcpItem> = {}): AcpItem => ({ id, kind, text: id, ...extra })

function harness(feed: AcpItem[]) {
  let state = { bootStatus: 'loading', agents: [{ id: 'a', acp: true, acpFeed: feed }], archivedWorkspaces: [] } as unknown as AppState
  const subs = new Set<(s: AppState) => void>()
  const port: ThreadHistoryPort = { append: vi.fn(async () => {}), clear: vi.fn(async () => {}), prune: vi.fn(async () => 0), read: vi.fn(async () => ({ items: [], start: 0 })) }
  const history = createThreadHistory({ get: () => state, subscribe: fn => { subs.add(fn); return () => subs.delete(fn) }, port })
  history.start()
  const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
    state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    for (const f of [...subs]) f(state)
  }
  const setFeed = (acpFeed: AcpItem[]) => set(s => ({ agents: s.agents.map(a => ({ ...a, acpFeed })) }))
  return { port, set, setFeed }
}

describe('thread history', () => {
  it('finds items trimmed off the front, not replaced feeds', () => {
    const prev = [item('1'), item('2'), item('3')]
    expect(droppedFront(prev, [item('3'), item('4')]).map(i => i.id)).toEqual(['1', '2'])
    expect(droppedFront(prev, [item('1')])).toEqual([])
    expect(droppedFront(prev, [item('x')])).toEqual([])
    expect(droppedFront(prev, [])).toEqual([])
  })

  it('archives what leaves the window, scrubbed like session files', async () => {
    const h = harness([item('t', 'thought'), item('c', 'tool', { detail: 'secret output' }), item('r')])
    h.setFeed([item('r'), item('n')])
    await clearThreadHistory('a', h.port) // waits for the chain
    expect(h.port.append).toHaveBeenCalledWith('a', [JSON.stringify({ id: 'c', kind: 'tool', text: 'c' })])
  })

  it('ignores hydration and conversation switches, and prunes once after boot', async () => {
    const h = harness([])
    h.setFeed([item('1'), item('2')])
    h.setFeed([])
    expect(h.port.append).not.toHaveBeenCalled()
    h.set({ bootStatus: 'ready' })
    h.set({ bootStatus: 'ready' })
    expect(h.port.prune).toHaveBeenCalledTimes(1)
    expect(h.port.prune).toHaveBeenCalledWith(['a'])
  })

  it('reads pages and skips torn lines', async () => {
    const port = { read: vi.fn(async () => ({ items: ['{"id":"1","kind":"user","text":"hi"}', '{"id":"2","ki'], start: 0 })) } as unknown as ThreadHistoryPort
    expect(await readThreadHistory('a', undefined, 10, port)).toEqual({ items: [{ id: '1', kind: 'user', text: 'hi' }], start: 0 })
  })
})
