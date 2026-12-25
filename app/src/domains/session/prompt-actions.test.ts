// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createSessionPromptActions } from './prompt-actions'
import type { PromptActionsCtx } from './prompt-actions'
import type { SessionProcessPort } from './ports'
import { useAppStore } from '../../core/store'
import type { MutableRefObject } from 'react'
import type { AppState, Agent } from '../../core/types'

const liveStateRef = { get current() { return useAppStore.getState() } } as MutableRefObject<AppState>

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1', name: 'Worker', kind: 'real', status: 'needs', log: [{ t: 'sys', x: 'x' }],
  ...over,
} as unknown as Agent)

function fakePort(over: Partial<SessionProcessPort> = {}): SessionProcessPort {
  return {
    isTauri: false,
    spawnSession: vi.fn(async () => {}), killSession: vi.fn(async () => {}), removeSession: vi.fn(async () => {}),
    writeSession: vi.fn(async () => {}), sendLine: vi.fn(), detectCliSession: vi.fn(async () => null), hooksInfo: vi.fn(async () => null), installKiroHooks: vi.fn(async () => {}), watchTranscript: vi.fn(async () => {}), claudeTranscriptExists: vi.fn(async () => true), unwatchTranscript: vi.fn(async () => {}), freePort: vi.fn(async () => null), watchOpencode: vi.fn(async () => {}), unwatchOpencode: vi.fn(async () => {}), acpPrompt: vi.fn(async () => {}), acpStart: vi.fn(async () => {}), acpCancel: vi.fn(async () => {}), acpStop: vi.fn(async () => {}),
    createWorktree: vi.fn(async () => { throw new Error('no worktrees in tests') }),
    sandboxWrapper: vi.fn(async () => "sandbox-exec -f '/fake.sb'"),
    detachedSpawn: vi.fn(async () => 'attach-cmd'),
    detachedKill: vi.fn(async () => {}),
    restoreTerminalModes: vi.fn(),
    quiesceTerminal: vi.fn(),
    repaintTerminal: vi.fn(),
    terminalSize: vi.fn(() => ({ rows: 48, cols: 190 })),
    resetTerminal: vi.fn(),
    attachTerminal: vi.fn(() => ({ writeln: vi.fn() })), disposeTerminal: vi.fn(), isAltScreen: vi.fn(() => false),
    ...over,
  }
}

function ctx(port: SessionProcessPort): PromptActionsCtx {
  return { stateRef: liveStateRef, flash: vi.fn(), logEvent: vi.fn(), armResponseWatch: vi.fn(), clearFlagged: vi.fn(), port }
}

const get = (id: string) => useAppStore.getState().agents.find(a => a.id === id)

beforeEach(() => {
  useAppStore.setState({
    agents: [agent()],
    messages: [{
      id: 'm1', kind: 'escalate', escFor: 'a1',
      esc: { resolved: false, cursorNum: 1, options: [{ num: 1, label: 'Yes' }, { num: 2, label: 'No' }] },
    }] as unknown as AppState['messages'],
  } as Partial<AppState> as AppState)
})

describe('createSessionPromptActions', () => {
  it('answerPrompt navigates to the chosen option, submits, and resolves the card', () => {
    const port = fakePort()
    const c = ctx(port)
    createSessionPromptActions(c).answerPrompt('a1', 2)
    // one line down from cursorNum 1 to option 2, then Enter (deferred)
    expect(port.writeSession).toHaveBeenCalledWith('a1', '\x1b[B')
    expect(c.clearFlagged).toHaveBeenCalledWith('a1')
    expect(c.armResponseWatch).toHaveBeenCalledWith('a1')
    expect(get('a1')?.status).toBe('running')
    const esc = (useAppStore.getState().messages[0] as { esc?: { resolved: boolean; choice?: string } }).esc
    expect(esc).toMatchObject({ resolved: true, choice: '2. No' })
  })

  it('approve sends Enter to a real session and resolves as approved', () => {
    const port = fakePort()
    createSessionPromptActions(ctx(port)).approve('a1')
    expect(port.writeSession).toHaveBeenCalledWith('a1', '\r')
    expect(get('a1')?.status).toBe('running')
    const esc = (useAppStore.getState().messages[0] as { esc?: { decision?: string } }).esc
    expect(esc?.decision).toBe('approved')
  })

  it('deny sends Escape and resolves as denied', () => {
    const port = fakePort()
    createSessionPromptActions(ctx(port)).deny('a1')
    expect(port.writeSession).toHaveBeenCalledWith('a1', '\x1b')
    const esc = (useAppStore.getState().messages[0] as { esc?: { decision?: string } }).esc
    expect(esc?.decision).toBe('denied')
  })

  it('approve does not write to a chat agent (no PTY)', () => {
    useAppStore.setState({ agents: [agent({ kind: 'chat' })] } as Partial<AppState> as AppState)
    const port = fakePort()
    createSessionPromptActions(ctx(port)).approve('a1')
    expect(port.writeSession).not.toHaveBeenCalled()
  })

  it('dismissNeeds clears the flag and its card without touching the terminal', () => {
    useAppStore.setState({ notifications: [{ id: 'n1', agentId: 'a1', read: false }] } as unknown as Partial<AppState>)
    const port = fakePort()
    const c = { ...ctx(port), dismissFlagged: vi.fn() }
    createSessionPromptActions(c).dismissNeeds('a1')
    expect(port.writeSession).not.toHaveBeenCalled()
    expect(c.dismissFlagged).toHaveBeenCalledWith('a1')
    expect(get('a1')?.status).toBe('running')
    expect(get('a1')?.attention).toBe(false)
    const m = useAppStore.getState().messages[0] as unknown as { esc: { resolved: boolean; choice?: string } }
    expect(m.esc).toMatchObject({ resolved: true, choice: 'dismissed' })
    expect(useAppStore.getState().notifications[0].read).toBe(true)
  })

  it('setIgnoreNeeds dismisses a raised flag and remembers the choice', () => {
    const c = { ...ctx(fakePort()), dismissFlagged: vi.fn() }
    const actions = createSessionPromptActions(c)
    actions.setIgnoreNeeds('a1', true)
    expect(c.dismissFlagged).toHaveBeenCalledWith('a1')
    expect(get('a1')).toMatchObject({ status: 'running', ignoreNeeds: true })
    actions.setIgnoreNeeds('a1', false)
    expect(get('a1')?.ignoreNeeds).toBeUndefined()
  })

  it('dismissNeeds on an attention-only session keeps its status', () => {
    useAppStore.setState({ agents: [agent({ status: 'idle', attention: true })], notifications: [] } as unknown as Partial<AppState>)
    createSessionPromptActions(ctx(fakePort())).dismissNeeds('a1')
    expect(get('a1')).toMatchObject({ status: 'idle', attention: false })
  })
})
