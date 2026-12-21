import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../core/store'
import type { Agent, AppState } from '../../core/types'
import { handleOsc, parseStatus, resumeCommand } from './osc-reports'
import type { OscDeps } from './osc-reports'
import { forgetReportedState } from './worker-contract'

const b64 = (s: string) => btoa(s)
afterEach(() => forgetReportedState())

function setup(verify: OscDeps['verifyResume'] = async () => null) {
  useAppStore.setState({ agents: [{ id: 's', name: 'S', status: 'running', kind: 'real', log: [], cwd: '/repo', workspaceId: 'ws' }],
    activeWorkspace: 'ws', workspaces: [{ id: 'ws' }] } as unknown as AppState)
  const deps: OscDeps = { stateRef: { get current() { return useAppStore.getState() } }, applyAgentStatus: vi.fn(), taskForSession: () => undefined,
    setNeedsInput: vi.fn(), clearNeeds: vi.fn(), verifyResume: vi.fn(verify) }
  return deps
}
const agent = () => useAppStore.getState().agents[0] as Agent

describe('OSC 7501 status reports', () => {
  it('parses the fields Herdr defines', () => {
    expect(parseStatus(`state=blocked:kind=permission:progress=40:app=claude:title=${b64('Edit')}:msg=${b64('Allow edit?')}`))
      .toEqual({ state: 'blocked', id: '', kind: 'permission', progress: 40, app: 'claude', title: 'Edit', msg: 'Allow edit?' })
    expect(parseStatus('state=asleep')).toBeUndefined()
  })

  it('drives the session state, ignoring child records unless they block', () => {
    const deps = setup()
    handleOsc(deps, 's', 7501, 'state=working')
    expect(agent().responding).toBe(true)
    handleOsc(deps, 's', 7501, 'state=idle:id=child')
    expect(agent().responding).toBe(true)
    handleOsc(deps, 's', 7501, 'state=blocked:kind=permission')
    expect(deps.setNeedsInput).toHaveBeenCalledWith('s', 'Waiting for your approval')
    handleOsc(deps, 's', 7501, 'state=done')
    expect(agent().responding).toBe(false)
  })
})

describe('OSC 7577 resume reports', () => {
  it('keeps a verified resume command, quoted, and drops it on clear', async () => {
    const deps = setup(async () => ({ clear: false, argv: ['claude', '--resume', 'a b'], cwd: '/repo' }))
    handleOsc(deps, 's', 7577, 'pid=1:time=2:argv=x:mac=y')
    await vi.waitFor(() => expect(agent().reportedResume).toBe(`claude --resume 'a b'`))
    expect(deps.verifyResume).toHaveBeenCalledWith('s', 'pid=1:time=2:argv=x:mac=y')
    deps.verifyResume = vi.fn(async () => ({ clear: true, argv: [] }))
    handleOsc(deps, 's', 7577, 'clear')
    await vi.waitFor(() => expect(agent().reportedResume).toBeUndefined())
  })

  it('ignores a report that fails verification and moves to another folder when asked', async () => {
    const deps = setup(async () => null)
    handleOsc(deps, 's', 7577, 'forged')
    await new Promise(r => setTimeout(r, 0))
    expect(agent().reportedResume).toBeUndefined()
    expect(resumeCommand(['nvim', '-S', 'x.vim'], '/other dir', '/repo')).toBe(`cd '/other dir' && nvim -S x.vim`)
  })
})
