import { describe, expect, it, vi } from 'vitest'
import { coordinateSessionExit } from './exit-handler'
import type { SessionExitPorts } from './exit-handler'
import type { AppState, Agent, BoardTask } from '../../core/types'
import type { LocatedTask } from '../board/task-state'

const agent = (extra: Partial<Agent> = {}): Agent => ({
  id: 'a1', name: 'Worker', repo: 'acme/app', status: 'running', attention: false,
  kind: 'agent', log: [{ t: 'sys', x: 'started' }], cmd: undefined, cwd: '', launchedAt: 0,
  ...extra,
} as unknown as Agent)

const task = (id: string, extra: Partial<BoardTask> = {}): BoardTask =>
  ({ id, title: id, col: 'doing', agentId: 'a1', ...extra } as BoardTask)

// A harness: seeds state, wires spy ports over a mutable state closure, runs the
// fan-out, and exposes the resulting state + spies for assertions.
function harness(seed: Partial<AppState>, opts: { locatedTask?: LocatedTask; userStopped?: boolean } = {}) {
  let state = {
    activeWorkspace: 'ws', agentTypes: [], tasks: [], minimizedIds: [], groups: [], workspaceData: {},
    ...seed,
  } as unknown as AppState
  const stateRef = { current: state }
  const scheduled: Array<() => void> = []
  const ports: SessionExitPorts = {
    stateRef,
    dispatch: fn => { state = fn(state); stateRef.current = state },
    takeUserStopped: vi.fn(() => !!opts.userStopped),
    taskForSession: vi.fn(() => opts.locatedTask),
    pushTaskChat: vi.fn(),
    logEvent: vi.fn(),
    notify: vi.fn(),
    fireAddonHook: vi.fn(),
    runWatcher: vi.fn(),
    monitorEvent: vi.fn(),
    detectCliSession: vi.fn(async () => null),
    scheduleArchive: vi.fn((fn: () => void) => { scheduled.push(fn) }),
    quiesceTerminal: vi.fn(),
  }
  return {
    ports, scheduled,
    run: (code: number | null) => coordinateSessionExit({ id: 'a1', code }, ports),
    state: () => state,
  }
}

describe('coordinateSessionExit', () => {
  it('identifies an unsuccessful sandbox check during startup and retains the draft', () => {
    const h = harness({ agents: [agent({ acp: true, sandbox: {}, acpDraft: 'keep me' })] })
    h.run(94)
    expect(h.state().agents[0]).toMatchObject({
      status: 'error', acpDraft: 'keep me', acpLive: { error: expect.stringContaining('verify the write sandbox') },
    })
    const plain = harness({ agents: [agent({ acp: true })] })
    plain.run(94)
    expect(plain.state().agents[0].acpLive?.error).toContain('sign-in')
  })

  it('every exit restores the terminal modes the dead process left behind', () => {
    // Ctrl+C exit — the TUI never restored the alt screen/mouse modes itself
    const h = harness({ agents: [agent()] })
    h.run(130)
    expect(h.ports.quiesceTerminal).toHaveBeenCalledWith('a1')
  })

  it('a user stop stays idle+quiet: no notify, no monitor, logs the stop', () => {
    const h = harness({ agents: [agent({ ephemeral: true })] }, { userStopped: true })
    const cls = h.run(137)
    expect(cls.outcome).toBe('stopped')
    const a = h.state().agents[0]
    expect(a.status).toBe('idle')       // a stop is never an error
    expect(a.attention).toBe(false)     // no attention flag on a user stop
    expect(h.ports.notify).not.toHaveBeenCalled()
    expect(h.ports.monitorEvent).not.toHaveBeenCalled()
    expect(h.ports.logEvent).toHaveBeenCalledWith('edit', 'a1', expect.stringContaining('stopped by you'))
  })

  it('a clean one-shot exit completes: idle, notifies done, reports to the monitor', () => {
    const h = harness({ agents: [agent({ ephemeral: true })] })
    const cls = h.run(0)
    expect(cls.outcome).toBe('completed')
    expect(h.state().agents[0].status).toBe('idle')
    expect(h.state().agents[0].history?.[0]).toMatchObject({ actor: 'session', kind: 'complete' })
    expect(h.ports.notify).toHaveBeenCalledWith('done', expect.stringContaining('completed'), expect.any(String), 'a1')
    expect(h.ports.monitorEvent).toHaveBeenCalledOnce()
    expect(h.ports.fireAddonHook).toHaveBeenCalledWith('onSessionExit', expect.objectContaining({ sessionId: 'a1', code: 0 }))
  })

  it('a one-shot GUI session closed after its turn completes instead of reading as a user stop', () => {
    const live = (finished: 'ok' | 'failed') => ({ ready: true, connection: 'c1', finished })
    const ok = harness({ agents: [agent({ acp: true, ephemeral: true, acpLive: live('ok') })] }, { userStopped: true })
    expect(ok.run(null).outcome).toBe('completed')
    const failed = harness({ agents: [agent({ acp: true, ephemeral: true, acpLive: live('failed') })] }, { userStopped: true })
    expect(failed.run(null).outcome).toBe('failed')
    expect(failed.ports.takeUserStopped).toHaveBeenCalled()
  })

  it('a failed one-shot exit errors and never auto-archives', () => {
    const h = harness({ agents: [agent({ ephemeral: true, autoArchive: true })] })
    const cls = h.run(1)
    expect(cls).toMatchObject({ outcome: 'failed', failed: true, autoArchive: false })
    expect(h.state().agents[0].status).toBe('error')
    expect(h.ports.notify).toHaveBeenCalledWith('escalate', expect.any(String), expect.any(String), 'a1')
    expect(h.ports.scheduleArchive).not.toHaveBeenCalled()
  })

  it('a clean one-shot with auto-archive schedules the tidy-up, which archives on fire', () => {
    const h = harness({ agents: [agent({ ephemeral: true, autoArchive: true })], minimizedIds: ['a1'] })
    h.run(0)
    expect(h.ports.scheduleArchive).toHaveBeenCalledOnce()
    expect(h.state().agents[0].archived).toBeFalsy() // not archived until the timer fires
    h.scheduled[0]()                                   // simulate the delay elapsing
    const a = h.state().agents[0]
    expect(a.archived).toBe(true)
    expect(a.attention).toBe(false)
    expect(h.state().minimizedIds).not.toContain('a1')
  })

  it('a clean interactive (non-ephemeral) exit finishes and reports to the monitor', () => {
    const h = harness({ agents: [agent({ ephemeral: false })] })
    const cls = h.run(0)
    expect(cls.outcome).toBe('exited')
    expect(h.state().agents[0].status).toBe('idle')
    expect(h.ports.notify).toHaveBeenCalledWith('done', expect.stringContaining('finished'), expect.any(String), 'a1')
    expect(h.ports.monitorEvent).toHaveBeenCalledOnce()
    expect(h.ports.scheduleArchive).not.toHaveBeenCalled()
  })

  it('a task session routes through the watcher, moves the task to review, and skips the monitor', () => {
    const located: LocatedTask = { task: task('t1'), workspaceId: 'ws' }
    const h = harness({
      agents: [agent({ ephemeral: true })], tasks: [task('t1')],
      settings: { masterEnabled: true, apiKey: 'k', provider: 'anthropic', credCmd: '' },
    } as Partial<AppState>, { locatedTask: located })
    h.run(0)
    expect(h.ports.monitorEvent).not.toHaveBeenCalled() // task work reports via its watcher
    expect(h.ports.runWatcher).toHaveBeenCalledWith('t1', expect.any(String))
    expect(h.ports.pushTaskChat).toHaveBeenCalledWith('t1', 'system', expect.stringContaining('cleanly'))
    expect(h.state().tasks.find(t => t.id === 't1')?.col).toBe('review')
    expect(h.state().tasks.find(t => t.id === 't1')?.history?.[0]).toMatchObject({
      kind: 'complete', sessionId: 'a1', taskId: 't1',
    })
  })

  it('with the brain off, a task session reaches a final state deterministically and guides the user', () => {
    const located: LocatedTask = { task: task('t1'), workspaceId: 'ws' }
    // no settings → no Master Brain
    const h = harness({ agents: [agent({ ephemeral: true })], tasks: [task('t1')] }, { locatedTask: located })
    h.run(0)
    expect(h.ports.runWatcher).not.toHaveBeenCalled() // no brain: no watcher to assess
    expect(h.state().tasks.find(t => t.id === 't1')?.col).toBe('review')
    expect(h.state().tasks.find(t => t.id === 't1')?.watcherNote).toContain('review')
    expect(h.ports.pushTaskChat).toHaveBeenCalledWith('t1', 'system', expect.stringContaining('Review'))
  })

  it('with the brain off, a clean exit clears a stale deterministic error flag', () => {
    // a plain (non-task) session that earlier flagged a possible error, now
    // exiting cleanly with error-free output — the flag must not linger
    const h = harness({
      agents: [agent({ ephemeral: false, actionNeeded: 'Possible error — boom', log: [{ t: 'out', x: 'All tests passed' }] })],
    })
    h.run(0)
    expect(h.state().agents[0].actionNeeded).toBeUndefined()
  })

  it('a failed task session moves the task to failed', () => {
    const located: LocatedTask = { task: task('t1'), workspaceId: 'ws' }
    const h = harness({ agents: [agent({ ephemeral: true })], tasks: [task('t1')] }, { locatedTask: located })
    h.run(2)
    expect(h.state().tasks.find(t => t.id === 't1')?.col).toBe('failed')
  })

  it('probes a resume id for a CLI session that has none, then stores it', async () => {
    const detect = vi.fn(async () => 'resume-xyz')
    const h = harness({
      agents: [agent({ cmd: 'claude --print', launchedAt: 1000, cliSessionId: undefined })],
      agentTypes: [{ id: 'claude', model: 'claude', probe: 'claude --resume-probe' }] as unknown as AppState['agentTypes'],
    })
    h.ports.detectCliSession = detect
    h.run(0)
    expect(detect).toHaveBeenCalledWith('claude --resume-probe', undefined, 1000)
    await Promise.resolve() // let the detect promise settle
    expect(h.state().agents[0].cliSessionId).toBe('resume-xyz')
  })
})

describe('GUI process interruption', () => {
  it('ties GUI stop intent to the process even after a restart or window transfer', () => {
    const agents = [agent({ acp: true, acpLive: { ready: true, busy: true } })]
    const fresh = harness({ agents }, { userStopped: true })
    const event = { id: 'a1', code: null, connection: 'fresh', userStopped: false }
    expect(coordinateSessionExit(event, fresh.ports).outcome).toBe('failed')
    const transferred = harness({ agents })
    expect(coordinateSessionExit({ ...event, userStopped: true }, transferred.ports).outcome).toBe('stopped')
  })

  it('reports the watchdog timeout as a failed launch with an unsent draft', () => {
    const h = harness({ agents: [agent({ acp: true, acpDraft: 'unchanged', acpLive: { error: 'No GUI session after 60s.' } })] })
    expect(h.run(null).outcome).toBe('failed')
    expect(h.state().agents[0]).toMatchObject({ status: 'error', acpDraft: 'unchanged', acpLive: { error: 'No GUI session after 60s.' } })
    expect(h.ports.notify).toHaveBeenCalledWith('escalate', expect.anything(), expect.stringContaining('exited before connecting'), expect.anything())
  })

  it('treats a peer that exits successfully during a turn as interrupted unless stopped by the user', () => {
    const running = agent({ acp: true, acpLive: { ready: true, busy: true } })
    const h = harness({ agents: [running] })
    expect(h.run(0).failed).toBe(true)
    expect(h.state().agents[0].acpLive?.error).toContain('disconnected')
    const stopped = harness({ agents: [running] }, { userStopped: true })
    expect(stopped.run(null).outcome).toBe('stopped')
    expect(stopped.state().agents[0].acpLive?.error).toBeUndefined()
  })
})

it('retains interrupted queue text without live context, approval or sharing state', () => {
  const h = harness({ agents: [agent({ acp: true, acpDraft: 'other draft', acpLive: {
    ready: true, busy: true, sendingQueued: true,
    queue: ['delivery unknown', { text: 'review changes', attachments: [{ kind: 'image', id: 'photo', label: 'private', data: 'private image', mime: 'image/png' }] }],
  } })] }, { userStopped: true })
  h.run(null)
  const stopped = h.state().agents[0]
  expect(stopped.acpLive).toEqual({ interruptedQueue: [
    { text: 'delivery unknown', uncertain: true, hadContext: false },
    { text: 'review changes', uncertain: false, hadContext: true },
  ] })
  expect(stopped.acpDraft).toBe('other draft')
})
