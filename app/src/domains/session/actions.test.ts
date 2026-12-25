import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createSessionActions } from './actions'
import type { SessionActionsCtx } from './actions'
import type { SessionProcessPort, TerminalHandle } from './ports'
import { useAppStore } from '../../core/store'
import type { MutableRefObject } from 'react'
import type { AppState, Agent, AgentType } from '../../core/types'

// drain chained microtasks (spawn paths await sensing flags + wrappers)
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await Promise.resolve() }

const liveStateRef = { get current() { return useAppStore.getState() } } as MutableRefObject<AppState>

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', name: 'Worker', short: 'WO', color: '#fff', repo: 'repo', branch: 'live',
  status: 'running', model: 'mycli', kind: 'real', cmd: 'mycli run', cwd: '/repo', launchedAt: 1,
  log: [{ t: 'sys', x: 'started' }], memory: [], tools: [],
  ...over,
} as unknown as Agent)

function fakePort(over: Partial<SessionProcessPort> = {}): SessionProcessPort {
  return {
    isTauri: false,
    spawnSession: vi.fn(async () => {}),
    killSession: vi.fn(async () => {}),
    removeSession: vi.fn(async () => {}),
    writeSession: vi.fn(async () => {}),
    sendLine: vi.fn(),
    detectCliSession: vi.fn(async () => null), hooksInfo: vi.fn(async () => null), installKiroHooks: vi.fn(async () => {}), watchTranscript: vi.fn(async () => {}), claudeTranscriptExists: vi.fn(async () => true), unwatchTranscript: vi.fn(async () => {}), freePort: vi.fn(async () => null), watchOpencode: vi.fn(async () => {}), unwatchOpencode: vi.fn(async () => {}), acpPrompt: vi.fn(async () => {}), acpStart: vi.fn(async () => {}), acpCancel: vi.fn(async () => {}), acpStop: vi.fn(async () => {}),
    createWorktree: vi.fn(async () => { throw new Error('no worktrees in tests') }),
    sandboxWrapper: vi.fn(async () => "sandbox-exec -f '/fake.sb'"),
    detachedSpawn: vi.fn(async () => 'attach-cmd'),
    detachedKill: vi.fn(async () => {}),
    restoreTerminalModes: vi.fn(),
    quiesceTerminal: vi.fn(),
    repaintTerminal: vi.fn(),
    terminalSize: vi.fn(() => ({ rows: 48, cols: 190 })),
    resetTerminal: vi.fn(),
    isAltScreen: vi.fn(() => false),
    attachTerminal: vi.fn((): TerminalHandle => ({ writeln: vi.fn() })),
    disposeTerminal: vi.fn(),
    ...over,
  }
}

function ctx(port: SessionProcessPort, over: Partial<SessionActionsCtx> = {}): SessionActionsCtx {
  return {
    stateRef: liveStateRef,
    flash: vi.fn(),
    logEvent: vi.fn(),
    markUserStopped: vi.fn(),
    disposeSessionRuntime: vi.fn(),
    launchSession: vi.fn(() => 'new-id'),
    probeCliSession: vi.fn(),
    armResponseWatch: vi.fn(),
    appendTail: vi.fn(),
    clearNeeds: vi.fn(),
    bumpSettle: vi.fn(),
    port,
    ...over,
  }
}

function seed(agents: Agent[], over: Partial<AppState> = {}) {
  useAppStore.setState({
    agents, agentTypes: [], activeWorkspace: 'ws', tasks: [],
    groups: [], activeGroup: null, minimizedIds: [], drawer: null, panel: null,
    ...over,
  } as Partial<AppState> as AppState)
}

const get = (id: string) => useAppStore.getState().agents.find(a => a.id === id)

beforeEach(() => seed([agent()]))

describe('createSessionActions', () => {
  it('protects a live fork inside the parent worktree during merge and discard', async () => {
    seed([agent({ status: 'idle', cwd: '/wt/repo', worktree: { root: '/wt', base: '/repo', workdir: '/wt/repo' } }),
      agent({ id: 'child', name: 'Branch', acp: true, cwd: '/wt/repo' })])
    const actions = createSessionActions(ctx(fakePort()))
    expect(await actions.mergeSessionWorktree('a1')).toContain('Branch')
    expect(await actions.discardSessionWorktree('a1')).toContain('Branch')
  })

  it('archiveSession kills a running session, disposes its runtime, and archives it', () => {
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).archiveSession('a1')
    expect(c.markUserStopped).toHaveBeenCalledWith('a1')
    expect(port.killSession).toHaveBeenCalledWith('a1')
    expect(c.disposeSessionRuntime).toHaveBeenCalledWith('a1')
    expect(get('a1')).toMatchObject({ archived: true, status: 'idle' })
  })

  it('archiveSession does not kill an already-idle session', () => {
    seed([agent({ status: 'idle' })])
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).archiveSession('a1')
    expect(port.killSession).not.toHaveBeenCalled()
    expect(c.disposeSessionRuntime).toHaveBeenCalledWith('a1') // still frees the runtime
    expect(get('a1')?.archived).toBe(true)
  })

  it('deleteSession kills, disposes the runtime, removes the file, and drops it from state', () => {
    seed([agent()], { tasks: [{ id: 't1', title: 't', col: 'progress', agentId: 'a1' }] as unknown as AppState['tasks'] })
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).deleteSession('a1')
    expect(port.killSession).toHaveBeenCalledWith('a1')
    expect(c.disposeSessionRuntime).toHaveBeenCalledWith('a1')
    expect(port.removeSession).toHaveBeenCalledWith('a1')
    expect(get('a1')).toBeUndefined()
    expect(useAppStore.getState().tasks[0].agentId).toBeNull() // task unbound from the deleted session
  })

  it('stopSession kills the PTY and marks the session idle+stopped', () => {
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).stopSession('a1')
    expect(c.markUserStopped).toHaveBeenCalledWith('a1')
    expect(port.killSession).toHaveBeenCalledWith('a1')
    const a = get('a1')
    expect(a?.status).toBe('idle')
    expect(a?.log.at(-1)?.x).toContain('stopped by you')
  })

  it('resume respawns via the CLI resume command and marks the session running', () => {
    const type = { id: 'cli', name: 'CLI', model: 'mycli', resumeCmd: 'mycli --resume {id}' } as unknown as AgentType
    seed([agent({ status: 'idle', cliSessionId: 'sid-9', typeId: 'cli' })], { agentTypes: [type] })
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).resume('a1')
    expect(port.spawnSession).toHaveBeenCalledWith('a1', expect.stringContaining('mycli --resume sid-9'), '/repo', 48, 190, undefined, 'zsh')
    expect(c.probeCliSession).toHaveBeenCalledWith('a1', 'mycli --resume sid-9', '/repo', true)
    expect(get('a1')?.status).toBe('running')
  })

  it('claude resume re-wires hooks, tails the transcript, and never re-probes a minted id', async () => {
    const type = { id: 'claude', name: 'Claude Code', model: 'claude', probe: 'claude', resumeCmd: 'claude --resume {id}' } as unknown as AgentType
    seed([agent({ status: 'idle', cmd: 'claude', cliSessionId: 'sid-1', typeId: 'claude' })], { agentTypes: [type] })
    const port = fakePort({ hooksInfo: vi.fn(async () => ({ port: 4321, token: 'tok' })) })
    const c = ctx(port)
    createSessionActions(c).resume('a1')
    await flush()
    const spawned = (port.spawnSession as ReturnType<typeof vi.fn>).mock.calls[0][1] as string
    expect(spawned).toMatch(/^claude --resume sid-1 --settings /)
    expect(spawned).toContain('agent=a1')
    expect(port.watchTranscript).toHaveBeenCalledWith('a1', 'claude', '/repo', 'sid-1', false, true)
    // a file probe could grab a sibling session born in the same folder
    expect(c.probeCliSession).not.toHaveBeenCalled()
  })

  it('claude resume of a conversation Claude has deleted starts a fresh, tracked one', async () => {
    const type = { id: 'claude', name: 'Claude Code', model: 'claude', probe: 'claude', resumeCmd: 'claude --resume {id}' } as unknown as AgentType
    seed([agent({ status: 'idle', cmd: 'claude', cliSessionId: 'gone-1', typeId: 'claude' })], { agentTypes: [type] })
    const port = fakePort({ hooksInfo: vi.fn(async () => ({ port: 4321, token: 'tok' })), claudeTranscriptExists: vi.fn(async () => false) })
    const c = ctx(port)
    createSessionActions(c).resume('a1')
    await flush()
    const fresh = get('a1')?.cliSessionId
    expect(fresh).toBeTruthy()
    expect(fresh).not.toBe('gone-1')
    const spawned = (port.spawnSession as ReturnType<typeof vi.fn>).mock.calls[0][1] as string
    expect(spawned).toMatch(new RegExp(`^claude --session-id ${fresh}`))
    expect(spawned).not.toContain('--resume')
    expect(port.watchTranscript).toHaveBeenCalledWith('a1', 'claude', '/repo', fresh, true)
  })

  it('resume ensures the detached host and spawns the returned attach command', async () => {
    const type = { id: 'cli', name: 'CLI', model: 'mycli', env: 'TOKEN=secret', resumeCmd: 'mycli --resume {id}' } as unknown as AgentType
    seed([agent({ status: 'idle', detached: true, cmd: 'mycli run', cliSessionId: 'sid-9', typeId: 'cli' })], { agentTypes: [type] })
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).resume('a1')
    await flush()
    // a live host ignores the command and reattaches; a DEAD host relaunches
    // it, so it must be the CLI's resume-by-id command (relaunching the bare
    // launch command started a fresh conversation and lost the old one)
    expect(port.detachedSpawn).toHaveBeenCalledWith('a1', "TOKEN='secret' mycli --resume sid-9", '/repo', 'zsh', 48, 190)
    expect(port.spawnSession).toHaveBeenCalledWith('a1', 'attach-cmd', '/repo', 48, 190, undefined, undefined)
    expect(c.probeCliSession).not.toHaveBeenCalled()
    expect(get('a1')?.log.at(-1)?.x).toContain('reattaching detached session')
  })

  it('resume of a legacy detached agent (attach wrapper as cmd) reuses the stored host spec', async () => {
    const attach = '"/Applications/YAAM.app/Contents/MacOS/YAAM" --yaam-attach "/tmp/a1.sock"'
    seed([agent({ status: 'idle', detached: true, cmd: attach })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1')
    await flush()
    // '' tells the backend to relaunch from the host's on-disk spec, which
    // still holds the real command the legacy agent never persisted
    expect(port.detachedSpawn).toHaveBeenCalledWith('a1', '', '/repo', 'zsh', 48, 190)
    expect(port.spawnSession).toHaveBeenCalledWith('a1', 'attach-cmd', '/repo', 48, 190, undefined, undefined)
  })

  it('resume surfaces a detached relaunch failure as a session error', async () => {
    seed([agent({ status: 'idle', detached: true, cmd: 'mycli run' })])
    const port = fakePort({ detachedSpawn: vi.fn(async () => { throw new Error('detached session ended and its command was not recorded') }) })
    createSessionActions(ctx(port)).resume('a1')
    await flush()
    expect(port.spawnSession).not.toHaveBeenCalled()
    expect(get('a1')?.status).toBe('error')
    expect(get('a1')?.log.at(-1)?.x).toContain('not recorded')
  })

  it('resume re-wraps a sandboxed session in a fresh backend wrapper', async () => {
    const type = { id: 'cli', name: 'CLI', model: 'mycli', resumeCmd: 'mycli --resume {id}' } as unknown as AgentType
    seed([agent({ status: 'idle', cliSessionId: 'sid-9', typeId: 'cli', sandbox: { denyNetwork: true, extraPaths: ['/data'] } })], { agentTypes: [type] })
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1')
    await flush()
    expect(port.sandboxWrapper).toHaveBeenCalledWith('a1', '/repo', ['/data'], true)
    expect(port.spawnSession).toHaveBeenCalledWith('a1', expect.stringMatching(/^sandbox-exec -f '\/fake\.sb' \/bin\/sh -c 'mycli --resume sid-9'/), '/repo', 48, 190, undefined, 'zsh')
  })

  it('resume fails closed when a sandboxed session cannot rebuild its wrapper', async () => {
    seed([agent({ status: 'idle', sandbox: {} })])
    const port = fakePort({ sandboxWrapper: vi.fn(async () => { throw new Error('sandbox: bwrap is not installed') }) })
    createSessionActions(ctx(port)).resume('a1')
    await flush()
    expect(port.spawnSession).not.toHaveBeenCalled()
    expect(get('a1')?.status).toBe('error')
    expect(get('a1')?.log.at(-1)?.x).toContain('bwrap')
  })

  it('resume of a sandboxed machine session re-enters the remote bwrap wrap', async () => {
    const machine = { id: 'm1', label: 'Box', host: 'box.test', user: 'u' } as unknown as Agent['machine']
    seed([agent({ status: 'idle', machineId: 'm1', machine, sandbox: {}, cwd: '/home/u/proj' })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1')
    expect(port.sandboxWrapper).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(port.spawnSession).toHaveBeenCalled())
    const cmd = (port.spawnSession as ReturnType<typeof vi.fn>).mock.calls[0][1] as string
    const b64 = /printf %s (\S+) \| base64 -d/.exec(cmd)?.[1]
    expect(b64).toBeTruthy()
    expect(atob(b64!)).toContain('set -- bwrap --ro-bind / /')
    expect(atob(b64!)).toContain('exec "$@" sh -c')
  })

  it('surfaces an invalid remote sandbox policy instead of throwing or spawning', async () => {
    const machine = { id: 'm1', label: 'Box', host: 'box.test', user: 'u' } as unknown as Agent['machine']
    seed([agent({ status: 'idle', machineId: 'm1', machine, sandbox: {}, cwd: 'relative/path' })])
    const port = fakePort()
    expect(() => createSessionActions(ctx(port)).resume('a1')).not.toThrow()
    await flush()
    expect(port.spawnSession).not.toHaveBeenCalled()
    expect(get('a1')?.status).toBe('error')
    expect(get('a1')?.log.at(-1)?.x).toContain('absolute path')
  })

  it('surfaces a remote sandbox spawn failure on the session', async () => {
    const machine = { id: 'm1', label: 'Box', host: 'box.test', user: 'u' } as unknown as Agent['machine']
    seed([agent({ status: 'idle', machineId: 'm1', machine, sandbox: {}, cwd: '/repo' })])
    const port = fakePort({ spawnSession: vi.fn(async () => { throw new Error('ssh unavailable') }) })
    createSessionActions(ctx(port)).resume('a1')
    await vi.waitFor(() => expect(get('a1')?.status).toBe('error'))
    expect(get('a1')?.log.at(-1)?.x).toContain('ssh unavailable')
  })

  // resume NEVER wipes the scrollback automatically — the regression was an
  // unconditional reset clearing healthy history. Modes are re-normalized and
  // a corrupted (alt-screen) death only WARNS, pointing at Clear terminal.
  it('resume restores modes and preserves the scrollback', () => {
    seed([agent({ status: 'idle' })])
    const port = fakePort() // isAltScreen defaults to false
    createSessionActions(ctx(port)).resume('a1')
    expect(port.resetTerminal).not.toHaveBeenCalled()
    expect(port.restoreTerminalModes).toHaveBeenCalledWith('a1')
    expect(port.spawnSession).toHaveBeenCalled()
    expect(get('a1')?.log.at(-1)?.x).not.toContain('Clear terminal')
  })

  it('resume after a mid-render TUI death keeps the buffer but warns about Clear terminal', () => {
    seed([agent({ status: 'error' })])
    const port = fakePort({ isAltScreen: vi.fn(() => true) })
    createSessionActions(ctx(port)).resume('a1')
    expect(port.resetTerminal).not.toHaveBeenCalled()
    expect(port.restoreTerminalModes).toHaveBeenCalledWith('a1')
    expect(get('a1')?.log.at(-1)?.x).toContain('Clear terminal')
  })

  it('resume syncs the PTY size and nudges a repaint once the respawn settles', async () => {
    vi.useFakeTimers()
    seed([agent({ status: 'idle' })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1')
    await flush() // let the spawn promise settle
    expect(port.repaintTerminal).not.toHaveBeenCalled() // waits for the CLI to boot
    await vi.advanceTimersByTimeAsync(500)
    expect(port.repaintTerminal).toHaveBeenCalledWith('a1')
    vi.useRealTimers()
  })

  it('refreshTerminal is the explicit user reset: restore modes, then wipe', () => {
    const port = fakePort()
    const order: string[] = []
    vi.mocked(port.restoreTerminalModes).mockImplementation(() => { order.push('restore') })
    vi.mocked(port.resetTerminal).mockImplementation(() => { order.push('reset') })
    createSessionActions(ctx(port)).refreshTerminal('a1')
    expect(order).toEqual(['restore', 'reset'])
  })

  it('resume is a no-op for a chat agent (no process)', () => {
    seed([agent({ kind: 'chat', status: 'idle' })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1')
    expect(port.spawnSession).not.toHaveBeenCalled()
  })

  it('sendInput echoes the line, arms the watcher, and writes to the PTY', () => {
    const port = fakePort()
    const c = ctx(port)
    createSessionActions(c).sendInput('a1', 'hello')
    expect(c.armResponseWatch).toHaveBeenCalledWith('a1')
    expect(port.sendLine).toHaveBeenCalledWith('a1', 'hello')
    expect(get('a1')?.log.at(-1)).toMatchObject({ t: 'you', x: 'hello' })
    expect(get('a1')?.history?.[0]).toMatchObject({ actor: 'user', kind: 'send', detail: 'hello' })
  })

  it('unarchiveSession rebuilds the terminal and replays the retained log', () => {
    seed([agent({ archived: true, status: 'idle', log: [{ t: 'sys', x: 'line one' }] })])
    const writeln = vi.fn()
    const port = fakePort({ attachTerminal: vi.fn(() => ({ writeln })) })
    createSessionActions(ctx(port)).unarchiveSession('a1')
    expect(port.disposeTerminal).toHaveBeenCalledWith('a1')
    expect(port.attachTerminal).toHaveBeenCalledOnce()
    expect(writeln).toHaveBeenCalledWith(expect.stringContaining('line one'))
    expect(get('a1')?.archived).toBeFalsy()
    const submit = vi.mocked(port.attachTerminal).mock.calls[0][4]
    submit('typed directly')
    expect(get('a1')?.history?.[0]).toMatchObject({ actor: 'user', text: 'Submitted terminal input' })
    expect(get('a1')?.history?.[0]?.detail).toBe('typed directly')
  })

  it('adoptExternalSession creates an idle tracked session and tails its transcript', () => {
    seed([], { agentTypes: [{ id: 'claude', name: 'Claude Code', model: 'claude', enabled: true, probe: 'claude' } as unknown as AppState['agentTypes'][number]] })
    const port = fakePort()
    const actions = createSessionActions(ctx(port))
    actions.adoptExternalSession('claude', 'ext-uuid-1', '/repo/x')
    const adopted = useAppStore.getState().agents.find(a => a.cliSessionId === 'ext-uuid-1')
    expect(adopted).toMatchObject({ status: 'idle', cmd: 'claude', typeId: 'claude', cwd: '/repo/x', name: 'x · adopted' })
    expect(port.watchTranscript).toHaveBeenCalledWith(adopted!.id, 'claude', '/repo/x', 'ext-uuid-1', false, true)
    // adopting the same id twice is a no-op
    actions.adoptExternalSession('claude', 'ext-uuid-1', '/repo/x')
    expect(useAppStore.getState().agents.filter(a => a.cliSessionId === 'ext-uuid-1')).toHaveLength(1)
  })
})

describe('GUI session lifecycle', () => {
  it('rebuilds the sandbox on restart and clears stale requests', async () => {
    seed([agent({ acp: true, cmd: 'codex-acp', status: 'idle', sandbox: {}, acpLive: { ready: true, busy: true } })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1')
    await flush()
    expect(port.acpStart).toHaveBeenCalledWith('a1', "sandbox-exec -f '/fake.sb' /bin/sh -c 'codex-acp'", '/repo', 'zsh', { connection: expect.any(String) })
    expect(get('a1')?.acpLive?.ready).toBeFalsy()
    expect(port.spawnSession).not.toHaveBeenCalled()
  })

  it('retains a failed draft and reports the send failure without logging success', async () => {
    seed([agent({ acp: true, acpLive: { ready: true }, acpDraft: 'keep me' })])
    const port = fakePort({ acpPrompt: vi.fn(async () => { throw new Error('busy') }) })
    expect(await createSessionActions(ctx(port)).sendPrompt('a1', 'keep me')).toBe(false)
    expect(get('a1')).toMatchObject({ acpDraft: 'keep me', acpLive: { error: 'Error: busy' } })
    expect(get('a1')?.log).toHaveLength(1)
  })
})

describe('GUI recovery', () => {
  it.each([false, true])('preserves the provider id until ready, fresh = %s', async fresh => {
    seed([agent({ acp: true, status: 'idle', cmd: 'codex app-server', typeId: 'codex-app-server', cliSessionId: 'thread', acpCanResume: true })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1', fresh)
    await flush()
    expect(port.acpStart).toHaveBeenCalledWith('a1', 'codex app-server', '/repo', 'zsh', { connection: get('a1')?.acpLive?.connection, codex: true, ...(!fresh && { resume: 'thread', history: true }) })
    expect(get('a1')?.cliSessionId).toBe('thread')
    expect(port.attachTerminal).not.toHaveBeenCalled()
  })

  it('asks for the earlier turns only when the thread has nothing to show', async () => {
    seed([agent({ acp: true, status: 'idle', cmd: 'codex app-server', typeId: 'codex-app-server', cliSessionId: 'thread', acpCanResume: true,
      acpFeed: [{ id: 'u', kind: 'user', text: 'hi' }] })])
    const port = fakePort()
    createSessionActions(ctx(port)).resume('a1', false)
    await flush()
    expect(vi.mocked(port.acpStart).mock.calls[0][4]).not.toHaveProperty('history')
  })
})

it('replaces a failed GUI command without handing the old thread to a new program', async () => {
  seed([agent({ acp: true, cmd: 'missing', status: 'error', acpDraft: 'keep this', sandbox: {}, acpCanResume: true,
    cliSessionId: 'old-thread', acpLive: { connection: 'old', error: 'missing' } })])
  const port = fakePort()
  const actions = createSessionActions(ctx(port))
  actions.resume('a1', false, undefined, 'other')
  actions.resume('a1', true, undefined, ' ')
  expect(port.acpStart).not.toHaveBeenCalled()
  actions.resume('a1', true, undefined, ' corrected acp ')
  await flush()
  const current = get('a1')!
  expect(current).toMatchObject({ cmd: 'corrected acp', acpCanResume: false, acpDraft: 'keep this', status: 'running' })
  expect(current.cliSessionId).toBeUndefined()
  expect(current.acpLive?.connection).not.toBe('old')
  expect(port.acpStart).toHaveBeenCalledWith('a1', "sandbox-exec -f '/fake.sb' /bin/sh -c 'corrected acp'", '/repo', 'zsh',
    { connection: current.acpLive?.connection })
  expect(port.acpPrompt).not.toHaveBeenCalled()
})

it('carries interrupted text through restart without queuing it for the new agent', async () => {
  const interruptedQueue = [{ text: 'unsent', hadContext: false, uncertain: false }]
  seed([agent({ acp: true, cmd: 'codex-acp', status: 'idle', acpLive: { interruptedQueue } })])
  const port = fakePort()
  createSessionActions(ctx(port)).resume('a1')
  await flush()
  expect(get('a1')?.acpLive?.interruptedQueue).toEqual(interruptedQueue)
  expect(get('a1')?.acpLive?.queue).toBeUndefined()
  expect(port.acpPrompt).not.toHaveBeenCalled()
})

describe('draft threads', () => {
  const settings = { shell: 'zsh', recentCwds: [{ path: '/work/shop', at: 1 }], agentTypeUsage: { 'claude-acp': { n: 3, at: 2 } } }
  const types = [{ id: 'claude', name: 'Claude Code', model: 'claude', color: '#d97757', enabled: true, tools: 0 }] as AgentType[]
  const seedThreads = (agents: Agent[] = []) => seed(agents, { agentTypes: types, settings, notifications: [], mcpServers: [] } as unknown as Partial<AppState>)

  it('opens a blank thread with the most used agent in the most recent folder, without spawning', () => {
    seedThreads()
    const port = fakePort()
    const id = createSessionActions(ctx(port)).newThread()!
    const draft = get(id)!
    expect(draft).toMatchObject({ typeId: 'claude-acp', cmd: 'claude-agent-acp', cwd: '/work/shop', status: 'idle', guiDraft: {} })
    expect(draft.acpLive).toBeUndefined()
    expect(useAppStore.getState().groups[0].slots).toEqual([id])
    expect(port.acpStart).not.toHaveBeenCalled()
  })

  it('starts the agent on the first message, which becomes its opening prompt', async () => {
    seedThreads()
    const port = fakePort()
    const actions = createSessionActions(ctx(port))
    const id = actions.newThread()!
    expect(actions.startThread(id, '  Fix checkout  ')).toBe(true)
    await flush()
    expect(get(id)).toMatchObject({ status: 'running', guiDraft: undefined, acpLive: { boot: 'Fix checkout' } })
    expect(port.acpStart).toHaveBeenCalledWith(id, 'claude-agent-acp', '/work/shop', 'zsh', expect.objectContaining({ connection: get(id)!.acpLive!.connection }))
    expect(useAppStore.getState().settings.agentTypeUsage?.['claude-acp']?.n).toBe(4)
  })

  it('goes back to a draft with the message intact when the agent cannot start', async () => {
    seedThreads()
    const port = fakePort({ acpStart: vi.fn(async () => { throw new Error('claude-agent-acp: command not found') }) })
    const actions = createSessionActions(ctx(port))
    const id = actions.newThread()!
    actions.startThread(id, 'Fix checkout')
    await flush()
    expect(get(id)).toMatchObject({ status: 'idle', guiDraft: {}, acpDraft: 'Fix checkout', acpLive: undefined })
    expect(get(id)!.log.at(-1)).toEqual({ t: 'err', x: 'claude-agent-acp: command not found' })
  })

  it('refuses to start without an absolute folder', () => {
    seedThreads()
    const flash = vi.fn()
    const actions = createSessionActions(ctx(fakePort(), { flash }))
    const id = actions.newThread()!
    useAppStore.setState(s => ({ agents: s.agents.map(a => a.id === id ? { ...a, cwd: 'relative' } : a) }))
    expect(actions.startThread(id, 'Go')).toBe(false)
    expect(flash).toHaveBeenCalledWith('Choose a folder')
    expect(get(id)!.guiDraft).toEqual({})
  })
})

describe('side threads', () => {
  it('opens beside the main thread with its recap, same agent and folder', () => {
    seed([], { agentTypes: [], settings: { shell: 'zsh' }, notifications: [], mcpServers: [] } as unknown as Partial<AppState>)
    const actions = createSessionActions(ctx(fakePort()))
    const main = actions.newThread('/work/shop', 'claude-acp')!
    useAppStore.setState(s => ({ agents: s.agents.map(a => a.id === main ? { ...a, guiDraft: undefined, status: 'running' as const, acpFeed: [{ id: 'u', kind: 'user' as const, text: 'Fix checkout' }] } : a) }))
    const side = actions.sideThread(main)!
    const { groups } = useAppStore.getState()
    expect(groups).toHaveLength(1)
    expect(groups[0].slots).toEqual([main, side])
    expect(groups[0].activePane).toBe(1)
    expect(get(side)).toMatchObject({ cwd: '/work/shop', typeId: 'claude-acp', guiDraft: {} })
    expect(get(side)!.name).toBe('Side · ' + get(main)!.name)
    expect(get(side)!.acpDraft).toContain('Fix checkout')
    expect(get(side)!.acpDraft!.endsWith('Question: ')).toBe(true)
  })
})

describe('past conversations', () => {
  it('switches a stopped thread to a past conversation and resumes it', async () => {
    const types = [{ id: 'agy', name: 'Antigravity', model: 'agy', color: '#4285F4', enabled: true, tools: 0 }] as AgentType[]
    seed([agent({ id: 'g', acp: true, typeId: 'agy-acp', cmd: 'agy acp', status: 'idle', cliSessionId: 'old', acpFeed: [{ id: 'x', kind: 'user', text: 'old' }] })],
      { agentTypes: types, settings: { shell: 'zsh' }, mcpServers: [] } as unknown as Partial<AppState>)
    const port = fakePort()
    await createSessionActions(ctx(port)).resumeConversation('g', 'past-1')
    await flush()
    expect(get('g')).toMatchObject({ cliSessionId: 'past-1', acpCanResume: true, acpFeed: [] })
    expect(port.acpStart).toHaveBeenCalledWith('g', 'agy acp', '/repo', 'zsh', expect.objectContaining({ resume: 'past-1' }))
  })
})

describe('remote threads', () => {
  it('starts a draft on a saved machine over ssh, sandboxed there and without local-only extras', async () => {
    const box = { id: 'box', label: 'Box', host: 'box.lan', user: 'dev', remoteDir: '~/proj' }
    seed([], { agentTypes: [], settings: { shell: 'zsh', machines: [box] }, notifications: [], mcpServers: [{ id: 'm1', name: 'local', enabled: true, transport: 'stdio', command: 'x' }] } as unknown as Partial<AppState>)
    const port = fakePort()
    const actions = createSessionActions(ctx(port))
    const id = actions.newThread('/work/shop', 'claude-acp')!
    useAppStore.setState(s => ({ agents: s.agents.map(a => a.id === id ? { ...a, machine: box as never, machineId: 'box', cwd: '~/proj', guiDraft: { isolate: true, sandbox: true, mcp: ['m1'] } } : a) }))
    expect(actions.startThread(id, 'Fix it')).toBe(true)
    await flush()
    expect(port.createWorktree).not.toHaveBeenCalled()
    expect(port.sandboxWrapper).not.toHaveBeenCalled()
    const [, command, cwd, , opts] = vi.mocked(port.acpStart).mock.calls[0]
    expect(command).toMatch(/^ssh .*'dev@box\.lan'/)
    expect(cwd).toBe('~/proj')
    expect(opts).toMatchObject({ remote: true })
    expect(opts).not.toHaveProperty('mcpServers')
    // the sandbox is kept and applied on the machine with bwrap, never dropped
    expect(get(id)!.sandbox).toEqual({})
    const inner = atob(/printf %s (\S+) \| base64 -d/.exec(command)![1])
    expect(inner).toMatch(/^cd "\$HOME"\/'proj' && \{ command -v bwrap/)
  })
})
