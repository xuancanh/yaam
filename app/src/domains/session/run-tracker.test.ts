import { describe, expect, it } from 'vitest'
import type { AcpItem, Agent, AppState, HistoryEntry } from '../../core/types'
import { CLOSE_AFTER_MS, HOOK_CLOSE_AFTER_MS, createRunTracker } from './run-tracker'
import type { FlowStep } from './session-flow'
import { filesFromDiff, liveStepOf, summarizeGuiTurn, turnEndOf } from './runs'

function harness(agent: Partial<Agent>) {
  let state = { agents: [{ id: 'a', name: 'A', kind: 'real', status: 'running', cost: 0, log: [], history: [], ...agent }], detachedWorkspaces: [], activeWorkspace: 'w' } as unknown as AppState
  const subs = new Set<(s: AppState) => void>()
  const timers: (() => void)[] = []
  let clock = 1_000_000
  let flow: FlowStep[] = []
  const tracker = createRunTracker({
    get: () => state,
    update: fn => { const next = fn(state); if (next !== state) { state = next; for (const f of [...subs]) f(state) } },
    subscribe: fn => { subs.add(fn); return () => subs.delete(fn) },
    flow: () => flow,
    now: () => clock,
    later: fn => { timers.push(fn); return () => { const i = timers.indexOf(fn); if (i >= 0) timers.splice(i, 1) } },
  })
  tracker.start()
  const set = (patch: Partial<Agent> | ((a: Agent) => Partial<Agent>)) => {
    state = { ...state, agents: state.agents.map(a => ({ ...a, ...(typeof patch === 'function' ? patch(a) : patch) })) }
    for (const f of [...subs]) f(state)
  }
  return {
    tracker, set,
    get agent() { return state.agents[0] },
    tick: (ms: number) => { clock += ms },
    fire: () => { const run = [...timers]; timers.length = 0; run.forEach(f => f()) },
    setFlow: (f: FlowStep[]) => { flow = f },
    now: () => clock,
  }
}

const user = (id: string, text: string): AcpItem => ({ id, kind: 'user', text })
const send = (id: string, detail: string): HistoryEntry => ({ id, at: 0, category: 'action', actor: 'user', kind: 'send', text: 'Submitted terminal input', detail })

describe('run tracker: GUI threads', () => {
  it('records one run per turn with its ask, reply, steps and cost', () => {
    const h = harness({ acp: true, acpFeed: [], acpLive: { busy: false } })
    h.set({ acpFeed: [user('u1', 'Fix the login bug')], acpLive: { busy: true } })
    expect(h.agent.runs).toMatchObject([{ ask: 'Fix the login bug', status: 'running', item: 'u1' }])
    h.tick(5000)
    h.set(a => ({
      cost: 0.42,
      acpFeed: [...(a.acpFeed ?? []),
        { id: 't1', kind: 'tool', text: 'Edit src/login.ts', tool: 'edit', status: 'completed' },
        { id: 't2', kind: 'tool', text: 'npm test', tool: 'execute', status: 'failed' },
        { id: 'r1', kind: 'assistant', text: 'Fixed the redirect loop.' },
        { id: 'n1', kind: 'notice', text: 'Turn finished' }],
      acpLive: { busy: false },
    }))
    expect(h.agent.runs).toMatchObject([{ status: 'done', steps: 2, errors: 1, result: 'Fixed the redirect loop.', files: [{ path: 'src/login.ts' }], cost: 0.42 }])
    expect(h.agent.runs![0].endedAt! - h.agent.runs![0].startedAt).toBe(5000)
  })

  it('marks failed and cancelled turns', () => {
    const feed = [user('u', 'x'), { id: 'e', kind: 'error', text: 'Agent request failed' } as AcpItem]
    expect(summarizeGuiTurn(feed, 0).status).toBe('failed')
    expect(summarizeGuiTurn([user('u', 'x'), { id: 'n', kind: 'notice', text: 'cancelled' }], 0).status).toBe('stopped')
  })

  it('takes changed files from the turn snapshot', () => {
    const h = harness({ acp: true, acpFeed: [], acpLive: { busy: false } })
    h.set({ acpFeed: [user('u1', 'go')], acpLive: { busy: true } })
    h.set({ acpLive: { busy: false } })
    h.set({ acpTurnDiff: { at: h.now(), files: 1, diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-x\n+y\n+z' } })
    expect(h.agent.runs![0].files).toEqual([{ path: 'a.ts', add: 2, del: 1 }])
  })

  it('settles a run left running by a quit', () => {
    const h = harness({ acp: true, acpLive: { busy: false }, runs: [{ id: 'r', ask: 'x', startedAt: 1, status: 'running' }] })
    expect(h.agent.runs![0].status).toBe('stopped')
  })
})

describe('run tracker: terminal sessions', () => {
  it('names a run by the typed line and closes it after quiet output', () => {
    const h = harness({})
    h.set({ history: [send('h1', 'add a dark mode toggle')] })
    h.set({ responding: true })
    expect(h.agent.runs).toMatchObject([{ ask: 'add a dark mode toggle', status: 'running' }])
    h.setFlow([{ id: 'f1', at: h.now(), type: 'tool', kind: 'edit', path: 'src/theme.ts', label: 'theme.ts', status: 'ok' },
      { id: 'f2', at: h.now(), type: 'say', label: 'Added it.', text: 'Added it.\nToggle lives in Settings.' }])
    h.tick(3000)
    h.set({ responding: false })
    expect(h.agent.runs![0].status).toBe('running')
    h.tick(CLOSE_AFTER_MS)
    h.fire()
    expect(h.agent.runs).toMatchObject([{ status: 'done', steps: 1, files: [{ path: 'src/theme.ts' }], result: 'Added it.\nToggle lives in Settings.' }])
  })

  it('keeps one run across a short pause', () => {
    const h = harness({})
    h.set({ responding: true })
    h.set({ responding: false })
    h.set({ responding: true })
    h.fire()
    expect(h.agent.runs).toHaveLength(1)
    expect(h.agent.runs![0].status).toBe('running')
  })

  it('ignores menu answers as asks and prefers the transcript prompt', () => {
    const h = harness({})
    h.set({ history: [send('h1', '1')] })
    h.set({ responding: true })
    expect(h.agent.runs![0].ask).toBe('')
    h.tracker.onTranscript('a', [{ type: 'user', message: { content: 'refactor the parser' }, timestamp: new Date(h.now()).toISOString() }])
    expect(h.agent.runs![0].ask).toBe('refactor the parser')
  })

  it('ends on a Codex turn marker and on exit', () => {
    const h = harness({})
    h.set({ responding: true })
    h.tracker.onTranscript('a', [{ type: 'event_msg', payload: { type: 'turn_aborted' } }])
    expect(h.agent.runs![0].status).toBe('stopped')
    h.set({ responding: false })
    h.tick(120_000)
    h.set({ responding: true })
    h.set({ status: 'error', responding: false })
    expect(h.agent.runs!.map(r => r.status)).toEqual(['stopped', 'failed'])
  })

  it('skips plain shells', () => {
    const h = harness({ terminalShell: '/bin/zsh' })
    h.set({ responding: true })
    expect(h.agent.runs).toBeUndefined()
  })
})

describe('run tracker: hooked terminal sessions', () => {
  it('names each run by the hook prompt and ends it on Stop with the last reply', () => {
    const h = harness({})
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'add a dark mode toggle' })
    h.set({ responding: true })
    expect(h.agent.runs).toMatchObject([{ ask: 'add a dark mode toggle', status: 'running' }])
    h.tick(4000)
    h.tracker.onHook('a', { kind: 'turn-end', message: 'Added the toggle in Settings.' })
    h.set({ responding: false })
    expect(h.agent.runs).toMatchObject([{ status: 'done', result: 'Added the toggle in Settings.' }])
    expect(h.agent.runs![0].endedAt! - h.agent.runs![0].startedAt).toBe(4000)
  })

  it('keeps a quick follow-up as its own run instead of merging it into the last', () => {
    const h = harness({})
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'first' })
    h.set({ responding: true })
    h.tick(5000)
    h.tracker.onHook('a', { kind: 'turn-end' })
    h.set({ responding: false })
    h.tick(2000)
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'second' })
    h.set({ responding: true })
    expect(h.agent.runs!.map(r => [r.ask, r.status])).toEqual([['first', 'done'], ['second', 'running']])
  })

  it('marks an interrupted turn stopped, from the transcript or the next prompt', () => {
    const h = harness({})
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'long job' })
    h.set({ responding: true })
    h.tick(5000)
    h.tracker.onTranscript('a', [{ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }])
    expect(h.agent.runs![0].status).toBe('stopped')
    h.tick(5000)
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'other job' })
    h.tick(5000)
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'third' })
    expect(h.agent.runs!.map(r => [r.ask, r.status])).toEqual([['long job', 'stopped'], ['other job', 'stopped'], ['third', 'running']])
  })

  it('does not reopen a finished run when late output arrives', () => {
    const h = harness({})
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'go' })
    h.set({ responding: true })
    h.tracker.onHook('a', { kind: 'turn-end' })
    h.set({ responding: false })
    h.set({ responding: true })
    h.set({ responding: false })
    expect(h.agent.runs!.map(r => r.status)).toEqual(['done'])
  })

  it('closes a run whose Stop never came after a long quiet spell', () => {
    const h = harness({})
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'go' })
    h.set({ responding: true })
    h.set({ responding: false })
    h.tick(HOOK_CLOSE_AFTER_MS)
    h.fire()
    expect(h.agent.runs![0].status).toBe('done')
  })

  it('names a run the screen started a moment before the hook', () => {
    const h = harness({})
    h.set({ responding: true })
    h.tracker.onHook('a', { kind: 'turn-start', prompt: 'fix the tests' })
    expect(h.agent.runs).toMatchObject([{ ask: 'fix the tests', status: 'running' }])
  })
})

describe('run tracker: GUI turns back to back', () => {
  it('starts a new run when a queued message goes out as the turn ends', () => {
    const h = harness({ acp: true, acpFeed: [], acpLive: { busy: false } })
    h.set({ acpFeed: [user('u1', 'one')], acpLive: { busy: true } })
    h.set(a => ({ acpFeed: [...(a.acpFeed ?? []), { id: 'r1', kind: 'assistant', text: 'did one' }, user('u2', 'two')] }))
    expect(h.agent.runs!.map(r => [r.ask, r.status, r.result])).toEqual([['one', 'done', 'did one'], ['two', 'running', undefined]])
  })
})

describe('runs helpers', () => {
  it('reads codex turn markers', () => {
    expect(turnEndOf({ type: 'event_msg', payload: { type: 'task_complete' } })).toBe('done')
    expect(turnEndOf({ type: 'response_item', payload: {} })).toBeUndefined()
  })

  it('counts diff lines per file', () => {
    expect(filesFromDiff('diff --git a/x b/y\n--- a/x\n+++ b/y\n+a\n-b\n-c')).toEqual([{ path: 'y', add: 1, del: 2 }])
  })

  it('describes the live step', () => {
    const at = 100
    const flow: FlowStep[] = [{ id: '1', at, type: 'tool', kind: 'run', label: 'npm test', status: 'running' }]
    expect(liveStepOf({ responding: true, status: 'running' }, flow, at)).toBe('Running npm test')
    expect(liveStepOf({ responding: false, status: 'needs' }, flow, at)).toBe('Waiting for you')
    expect(liveStepOf({ acp: true, status: 'running', acpLive: { busy: true }, acpFeed: [user('u', 'x'), { id: 't', kind: 'tool', text: 'Read a.ts', status: 'in_progress' }] }, [], 0)).toBe('Read a.ts')
  })
})
