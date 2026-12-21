import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../core/store'
import type { Agent, AppState, BoardTask } from '../../core/types'
import { forgetReportedState, reportState, taskAsk, taskDone } from './worker-contract'
import type { WorkerDeps } from './worker-contract'
import { applyPeerCall } from './mcp-peer'
import type { PeerDeps } from './mcp-peer'
import { eventsSince, resetSessionEvents, waitForEvents } from './session-events'
import { structuredSourceOf } from './signal-sources'

const agent = (over: Partial<Agent>): Agent =>
  ({ id: 'w', name: 'Worker', status: 'running', kind: 'real', log: [], memory: [], tools: [], workspaceId: 'ws', cwd: '/p', ...over }) as unknown as Agent
const task = { id: 't1', title: 'Fix login', col: 'progress', agentId: 'w', criteria: ['tests pass'] } as unknown as BoardTask
const body = (r: Record<string, unknown>) => (r.content as { text: string }[])[0].text

function setup(agents: Agent[], bound = true) {
  useAppStore.setState({ agents, activeWorkspace: 'ws', workspaces: [{ id: 'ws' }], tasks: [task], settings: { peerTools: true } } as unknown as AppState)
  const stateRef = { get current() { return useAppStore.getState() } }
  const deps: WorkerDeps = {
    stateRef, applyAgentStatus: vi.fn(), setNeedsInput: vi.fn(), clearNeeds: vi.fn(), wakeWatcher: vi.fn(), masterEvent: vi.fn(),
    taskForSession: id => (bound && id === 'w' ? { task } : undefined),
  }
  return deps
}
const live = (id = 'w') => useAppStore.getState().agents.find(a => a.id === id)!

afterEach(() => { resetSessionEvents(); forgetReportedState() })

describe('the worker contract', () => {
  it('takes task_done once per task and wakes the watcher with the result', () => {
    const deps = setup([agent({})])
    const r = taskDone(deps, live(), { summary: 'fixed the redirect', artifacts: ['src/auth.ts'] })
    expect(body(r)).toContain('verify')
    expect(live().workerDone).toMatchObject({ taskId: 't1', result: 'ok', summary: 'fixed the redirect', artifacts: ['src/auth.ts'] })
    expect(deps.wakeWatcher).toHaveBeenCalledWith('t1', expect.stringContaining('reported the task done: fixed the redirect'))
    expect(eventsSince('ws', 0)).toMatchObject([{ type: 'done', session: 'w', task: 't1' }])
    const again = taskDone(deps, live(), { summary: 'again' })
    expect(again.isError).toBe(true)
    expect(deps.wakeWatcher).toHaveBeenCalledTimes(1)
  })

  it('tells Master when a session with no task finishes', () => {
    const deps = setup([agent({})], false)
    taskDone(deps, live(), { result: 'failed', summary: 'no access' })
    expect(deps.masterEvent).toHaveBeenCalledWith(expect.stringContaining('failed: no access'), 'w')
    expect(deps.wakeWatcher).not.toHaveBeenCalled()
  })

  it('routes a question to the user and the watcher', () => {
    const deps = setup([agent({})])
    expect(body(taskAsk(deps, live(), { question: 'Which database?' }))).toContain('end your turn')
    expect(deps.setNeedsInput).toHaveBeenCalledWith('w', 'Which database?')
    expect(deps.wakeWatcher).toHaveBeenCalledWith('t1', 'Worker asks the user: Which database?')
    expect(taskAsk(deps, live(), {}).isError).toBe(true)
  })

  it('applies reported states in order and keeps the resume command', () => {
    const deps = setup([agent({})])
    reportState(deps, live(), { state: 'working', seq: 2, resume: 'claude --resume abc' })
    expect(live()).toMatchObject({ responding: true, reportedResume: 'claude --resume abc' })
    expect(structuredSourceOf('w')).toBe('reported')
    // a late report never overrides a newer one
    expect(body(reportState(deps, live(), { state: 'idle', seq: 1 }))).toContain('ignored')
    expect(live().responding).toBe(true)
    reportState(deps, live(), { state: 'blocked', seq: 3, message: 'approve the push?' })
    expect(deps.setNeedsInput).toHaveBeenCalledWith('w', 'approve the push?')
    expect(reportState(deps, live(), { state: 'sleeping' }).isError).toBe(true)
  })
})

describe('coordination over the board and events', () => {
  function peer(agents: Agent[]) {
    setup(agents)
    const stateRef = { get current() { return useAppStore.getState() } }
    const deps: PeerDeps = {
      stateRef, sessionScreenTail: () => '', sendLine: vi.fn(), launchSession: vi.fn(() => 'new1'),
      promptGui: vi.fn(async () => {}), execCommand: vi.fn(async () => 't2'), sleep: async () => {}, now: () => 0,
    }
    return deps
  }

  it('lists, adds and moves tasks through the command registry', async () => {
    const deps = peer([agent({ id: 'me', name: 'Me' })])
    const me = live('me')
    expect(JSON.parse(body(await applyPeerCall(deps, me, 'list_tasks', {}))).tasks).toEqual([{ id: 't1', title: 'Fix login', column: 'progress', sessions: ['w'], criteria: ['tests pass'] }])
    expect(body(await applyPeerCall(deps, me, 'add_task', { title: 'Write docs', criteria: ['README'] }))).toBe('added task id=t2')
    expect(deps.execCommand).toHaveBeenCalledWith('add_task', expect.objectContaining({ title: 'Write docs', criteria: ['README'] }), 'me')
    expect((await applyPeerCall(deps, me, 'move_task', { task_id: 't1', column: 'doing' })).isError).toBe(true)
    await applyPeerCall(deps, me, 'move_task', { task_id: 't1', column: 'review' })
    expect(deps.execCommand).toHaveBeenCalledWith('move_task', { id: 't1', col: 'review' }, 'me')
  })

  it('prompts a GUI thread as a message, not keystrokes', async () => {
    const deps = peer([agent({ id: 'me' }), agent({ id: 'g', name: 'Thread', acp: true, acpLive: { ready: true } })])
    await applyPeerCall(deps, live('me'), 'prompt_session', { session_id: 'g', text: 'run the tests' })
    expect(deps.promptGui).toHaveBeenCalledWith('g', 'run the tests')
    expect(deps.sendLine).not.toHaveBeenCalled()
  })

  it('waits for events after a seq', async () => {
    const deps = peer([agent({ id: 'me' }), agent({})])
    const waiting = applyPeerCall(deps, live('me'), 'events', { since: 0, timeout_sec: 5 })
    taskDone({ ...setup([agent({ id: 'me' }), agent({})]), stateRef: { get current() { return useAppStore.getState() } } }, live(), { summary: 'ok' })
    const got = JSON.parse(body(await waiting))
    expect(got.events).toMatchObject([{ type: 'done', session: 'w' }])
    expect(got.next).toBe(1)
    expect(await waitForEvents('ws', 1, 10)).toEqual([])
  })
})
