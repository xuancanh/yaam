import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../core/store'
import type { Agent, AppState } from '../../core/types'
import { canHibernate, createGuiHibernation, wakeGui } from './gui-hibernate'
import { applyAcpEvent, promptGui, setGuiWaker } from './acp-events'

const thread = (over: Partial<Agent> = {}): Agent => ({
  id: 'g', name: 'G', status: 'running', kind: 'real', acp: true, log: [], acpCanResume: true, cliSessionId: 'conv',
  acpLive: { ready: true, connection: 'c1' }, ...over,
}) as unknown as Agent
const state = (agents: Agent[], minutes?: number) =>
  ({ agents, settings: { ...(minutes != null && { guiHibernateMinutes: minutes }) }, activeWorkspace: 'w', workspaces: [{ id: 'w' }] }) as unknown as AppState

afterEach(() => setGuiWaker(() => {}))

describe('sleeping GUI threads', () => {
  it('sleeps only idle threads that can resume and have nothing in flight', () => {
    const t = 31 * 60_000
    expect(canHibernate(state([thread()]), thread(), 0, t)).toBe(true)
    expect(canHibernate(state([thread()]), thread(), 0, 29 * 60_000)).toBe(false)
    expect(canHibernate(state([thread()], 0), thread(), 0, t)).toBe(false)
    for (const over of [{ acpCanResume: false }, { acpLive: { ready: true, busy: true } }, { acpLive: { ready: true, pending: [{}] } },
      { acpLive: { ready: true, queue: ['x'] } }, { acpLive: { ready: true, tasks: [{ state: 'running' }] } }, { ephemeral: true }] as Partial<Agent>[]) {
      expect(canHibernate(state([thread(over)]), thread(over), 0, t)).toBe(false)
    }
  })

  it('stops the agent quietly and marks the thread asleep', () => {
    useAppStore.setState(state([thread()], 15))
    let clock = 0
    const stop = vi.fn(async () => {})
    const stopped = new Set<string>()
    const h = createGuiHibernation({ stateRef: { get current() { return useAppStore.getState() } }, subscribe: fn => useAppStore.subscribe(fn),
      stop, markUserStopped: id => stopped.add(id), now: () => clock, every: 1e9 })
    h.start()
    clock = 10 * 60_000
    h.sweep()
    expect(stop).not.toHaveBeenCalled()
    clock = 16 * 60_000
    h.sweep()
    expect(stop).toHaveBeenCalledWith('g', 'c1')
    expect(stopped.has('g')).toBe(true)
    expect(useAppStore.getState().agents[0].acpHibernated).toEqual({ at: clock })
    h.dispose()
  })

  it('wakes on a message, from you or another sender, and delivers it after resuming', async () => {
    useAppStore.setState(state([thread({ status: 'idle', acpHibernated: { at: 1 }, acpLive: {} })]))
    const resume = vi.fn((id: string) => useAppStore.setState(s => ({ agents: s.agents.map(a => a.id === id ? { ...a, status: 'running', acpLive: { connection: 'c2' } } : a) })))
    setGuiWaker((id, text) => wakeGui(id, resume, text))
    await promptGui('g', 'run the tests', vi.fn())
    expect(resume).toHaveBeenCalledWith('g')
    const a = useAppStore.getState().agents[0]
    expect(a.acpHibernated).toBeUndefined()
    expect(a.acpLive?.wake).toBe('run the tests')
    // the resumed connection sends it once it is ready
    const sendQueued = vi.fn(async () => {})
    applyAcpEvent({ stateRef: { get current() { return useAppStore.getState() } }, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), sendQueued },
      { agent: 'g', kind: 'ready', connection: 'c2', sessionId: 'conv', resumed: true })
    await vi.waitFor(() => expect(sendQueued).toHaveBeenCalledWith('g', 'run the tests'))
  })
})
