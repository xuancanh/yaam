// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { ActionsCtx } from '../../core/context'
import { useAppStore } from '../../core/store'
import type { ConductorActions } from '../../app/actions'
import { NewSessionDialog } from './NewSessionDialog'
import { GuiPane } from './GuiPane'
import { GuiDraft } from './GuiDraft'
import { buildLaunch } from './launch'
import { applyAcpEvent } from './acp-events'
import { acpCancel, acpRewind } from '../../core/native'
import { findRanges } from './ThreadFind'

vi.mock('../../core/native', () => ({ isTauri: true, guiInstalled: async () => true, gitStatus: async () => ({ files: [] }), gitDiff: async () => '', githubPr: async () => null, githubPrCreate: async () => '', openExternal: async () => {}, listDir: async () => [], pickFolder: async () => null, acpCancel: vi.fn(async () => {}), acpRespondPermission: vi.fn(async () => {}), acpRewind: vi.fn(async () => {}) }))
const historyRead = vi.hoisted(() => vi.fn())
const historySearch = vi.hoisted(() => vi.fn())
vi.mock('../../infrastructure/native/thread-history', () => ({ threadHistoryRead: historyRead, threadHistorySearch: historySearch, threadHistoryAppend: async () => {}, threadHistoryClear: async () => {}, threadHistoryPrune: async () => 0 }))
afterEach(() => { cleanup(); useAppStore.setState({ agents: [] }) })

describe('Work session interface', () => {
  it('keeps the dialog for terminals and opens a GUI thread from the YAAM GUI choice', () => {
    const newThread = vi.fn()
    const onClose = vi.fn()
    const view = render(<ActionsCtx.Provider value={{ newThread } as unknown as ConductorActions}>
      <NewSessionDialog onClose={onClose} initialCwd="/repo" />
    </ActionsCtx.Provider>)
    const button = (name: string) => view.getByRole('button', { name })
    expect(button('Native CLI').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button('Codex'))
    expect((view.getByLabelText('Command') as HTMLInputElement).value).toBe('codex')
    fireEvent.click(button('YAAM GUI'))
    expect(newThread).toHaveBeenCalledWith('/repo', 'codex-app-server')
    expect(onClose).toHaveBeenCalled()
  })

  it('blocks submission before ready, retains failed drafts, and renders streamed work and decisions', async () => {
    const sendPrompt = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const { agent } = buildLaunch({ command: 'opencode acp', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
    useAppStore.setState({ agents: [agent] })
    const view = render(<ActionsCtx.Provider value={{ sendPrompt } as unknown as ConductorActions}>
      <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
    </ActionsCtx.Provider>)
    const deps = { stateRef: { get current() { return useAppStore.getState() } }, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    const field = view.getByLabelText('Message OpenCode') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: 'Check this' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(sendPrompt).not.toHaveBeenCalled()
    act(() => applyAcpEvent(deps, { agent: agent.id, kind: 'ready', sessionId: 'n1' }))
    fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
    expect(sendPrompt).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }) })
    expect(field.value).toBe('Check this')
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Send' })) })
    expect(sendPrompt).toHaveBeenCalledWith(agent.id, 'Check this')
    expect(field.value).toBe('')
    act(() => {
      applyAcpEvent(deps, { agent: agent.id, kind: 'prompt', text: 'Check this' })
      applyAcpEvent(deps, { agent: agent.id, kind: 'update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: '**Checking**' } } } })
      applyAcpEvent(deps, { agent: agent.id, kind: 'permission', requestId: 8, params: { toolCall: { title: 'Run tests' }, options: [] } })
    })
    expect(view.getByText('Checking')).toBeTruthy()
    expect(view.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(view.getByText('Deny')).toBeTruthy()
    fireEvent.click(view.getByText('Review request ↑'))
    const group = view.getByRole('group', { name: 'Permission request' })
    expect(document.activeElement).toBe(group)
    fireEvent.keyDown(group, { key: 'Escape' })
    expect(document.activeElement).toBe(field)
    view.getByText('Deny').focus()
    act(() => applyAcpEvent(deps, { agent: agent.id, kind: 'answered', requestId: 8 }))
    expect(document.activeElement).toBe(field)
  })
})

it('restores just the typed instruction and focuses the composer after a failed turn', () => {
  const { agent } = buildLaunch({ command: 'opencode acp', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  const draft = 'Review 🧪\n\nAttached · literal text'
  agent.acpLive = { connection: 'live', ready: true }
  agent.acpFeed = [
    { id: 'p', kind: 'user', text: draft + '\n\nAttached · test.ts', hadContext: true, draftLength: draft.length },
    { id: 'r', kind: 'error', text: 'Sign in again', authRequired: true, retryOf: 'p' },
  ]
  useAppStore.setState({ agents: [agent] })
  const openShell = vi.fn()
  const sendPrompt = vi.fn()
  const view = render(<ActionsCtx.Provider value={{ sendPrompt } as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} openShell={openShell} />
  </ActionsCtx.Provider>)
  const field = view.getByLabelText('Message OpenCode') as HTMLTextAreaElement
  fireEvent.click(view.getByText('Open terminal'))
  expect(openShell).toHaveBeenCalledOnce()
  const edit = view.getByText('Edit and retry') as HTMLButtonElement
  edit.focus()
  fireEvent.click(edit)
  expect(document.activeElement).toBe(field)
  expect(field.value).toBe(draft)
  expect(edit.disabled).toBe(true)
  expect(sendPrompt).not.toHaveBeenCalled()
})

it('offers resume or a new conversation once the agent stops', () => {
  const resume = vi.fn()
  const { agent } = buildLaunch({ command: 'demo', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  const stopped = { ...agent, status: 'error' as const, acpCanResume: true, cliSessionId: 'provider-id' }
  useAppStore.setState({ agents: [stopped] })
  const view = render(<ActionsCtx.Provider value={{ resume } as unknown as ConductorActions}>
    <GuiPane agent={stopped} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  fireEvent.click(view.getByText('Resume'))
  fireEvent.click(view.getByText('New conversation'))
  expect(resume.mock.calls).toEqual([[agent.id, false, undefined], [agent.id, true, undefined]])
})

it('offers a cancellable command correction after a failed launch', () => {
  const resume = vi.fn()
  const { agent } = buildLaunch({ command: 'bad', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  const failed = { ...agent, status: 'error' as const, acpDraft: 'Keep this draft' }
  useAppStore.setState({ agents: [failed] })
  const view = render(<ActionsCtx.Provider value={{ resume } as unknown as ConductorActions}>
    <GuiPane agent={failed} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  fireEvent.click(view.getByText('Edit command'))
  const field = () => view.getByLabelText('Launch command') as HTMLInputElement
  expect(document.activeElement).toBe(field())
  fireEvent.change(field(), { target: { value: ' ' } })
  expect((view.getByText('Run') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.keyDown(field(), { key: 'Escape' })
  expect(view.queryByLabelText('Launch command')).toBeNull()
  expect(resume).not.toHaveBeenCalled()
  fireEvent.click(view.getByText('Edit command'))
  expect(field().value).toBe('bad')
  fireEvent.change(field(), { target: { value: 'opencode acp' } })
  fireEvent.click(view.getByText('Run'))
  expect(resume).toHaveBeenCalledWith(failed.id, true, undefined, 'opencode acp')
})


it('recalls the last message with up arrow and stops a running turn with Esc', () => {
  const { agent } = buildLaunch({ command: 'opencode acp', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  useAppStore.setState({ agents: [agent] })
  const deps = { stateRef: { get current() { return useAppStore.getState() } }, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  act(() => {
    applyAcpEvent(deps, { agent: agent.id, kind: 'ready', sessionId: 'n1' })
    applyAcpEvent(deps, { agent: agent.id, kind: 'prompt', id: 4, text: 'Run the tests' })
  })
  const view = render(<ActionsCtx.Provider value={{} as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  const field = view.getByLabelText('Message OpenCode') as HTMLTextAreaElement
  expect(view.getAllByRole('status').map(el => el.textContent)).toContain('Sending · 0s · Esc to stop')
  fireEvent.keyDown(field, { key: 'ArrowUp' })
  expect(field.value).toBe('Run the tests')
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(acpCancel).toHaveBeenCalledWith(agent.id, 4)
})

it('folds a turn of work into a recap and answers approvals with number keys', () => {
  const { agent } = buildLaunch({ command: 'opencode acp', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  agent.acpLive = { connection: 'live', ready: true }
  agent.acpFeed = [
    { id: 'u', kind: 'user', text: 'Fix it' },
    { id: 't', kind: 'thought', text: 'Looking' },
    { id: 'a', kind: 'tool', text: 'npm test', tool: 'execute', status: 'failed', exitCode: 1 },
    { id: 'b', kind: 'tool', text: 'Edit src/a.ts', tool: 'edit', status: 'completed' },
    { id: 'r', kind: 'assistant', text: 'Fixed the test.' },
  ]
  useAppStore.setState({ agents: [agent] })
  const view = render(<ActionsCtx.Provider value={{} as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  expect(view.container.querySelector('.gui-work > summary')?.textContent).toBe('Ran 1 command · 1 edit · 1 failed')
  expect(view.getByText('Fixed the test.')).toBeTruthy()
  const deps = { stateRef: { get current() { return useAppStore.getState() } }, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  act(() => applyAcpEvent(deps, { agent: agent.id, kind: 'permission', requestId: 3, params: {
    toolCall: { title: 'Run tests' },
    options: [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }, { optionId: 'n', name: 'Reject', kind: 'reject_once' }],
  } }))
  const group = view.getByRole('group', { name: 'Permission request' })
  fireEvent.keyDown(group, { key: '2', metaKey: true })
  expect(useAppStore.getState().agents[0].acpLive?.pending?.[0]?.sending).toBeFalsy()
  fireEvent.keyDown(group, { key: '2' })
  expect(useAppStore.getState().agents[0].acpLive?.pending?.[0]?.sending).toBe(true)
})

it('starts a draft thread from its composer and switches agents in place', () => {
  const startThread = vi.fn(() => true)
  const { agent } = buildLaunch({ command: 'claude-agent-acp', typeId: 'claude-acp', cwd: '/repo/shop' }, [], 'ws')!
  const draft = { ...agent, status: 'idle' as const, acpLive: undefined, guiDraft: {} }
  useAppStore.setState({ agents: [draft], agentTypes: [], settings: { shell: 'zsh' } } as never)
  const view = render(<ActionsCtx.Provider value={{ startThread } as unknown as ConductorActions}>
    <GuiDraft agent={draft} />
  </ActionsCtx.Provider>)
  expect(view.getByText('shop', { selector: 'span.mono' })).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Claude Code' }))
  fireEvent.click(view.getByRole('menuitem', { name: 'OpenCode' }))
  expect(useAppStore.getState().agents[0]).toMatchObject({ typeId: 'opencode-acp', cmd: 'opencode acp', name: 'OpenCode' })
  fireEvent.click(view.getByRole('button', { name: 'Worktree' }))
  expect(useAppStore.getState().agents[0].guiDraft).toEqual({ isolate: true })
  const field = view.getByLabelText('Describe a task')
  fireEvent.change(field, { target: { value: 'Fix checkout' } })
  fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
  expect(startThread).not.toHaveBeenCalled()
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(startThread).toHaveBeenCalledWith(draft.id, 'Fix checkout')
  expect((field as HTMLTextAreaElement).value).toBe('')
})

it('offers YAAM actions in the slash menu and runs them at once', () => {
  const newThread = vi.fn()
  const { agent } = buildLaunch({ command: 'opencode acp', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  agent.acpLive = { connection: 'live', ready: true, commands: [{ name: 'review', description: 'Review' }] }
  useAppStore.setState({ agents: [agent], skills: [] } as never)
  const view = render(<ActionsCtx.Provider value={{ newThread } as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  const field = view.getByLabelText('Message OpenCode') as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: '/', selectionStart: 1 } })
  field.setSelectionRange(1, 1)
  fireEvent.click(field)
  const options = view.getAllByRole('option').map(o => o.textContent)
  expect(options[0]).toContain('/review')
  expect(options.some(o => o?.includes('/new'))).toBe(true)
  fireEvent.change(field, { target: { value: '/ne' } })
  field.setSelectionRange(3, 3)
  fireEvent.click(field)
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(newThread).toHaveBeenCalledWith('/repo', 'opencode-acp')
  expect(field.value).toBe('')
})

it('nests a subagent’s calls under its task with the live step', () => {
  const { agent } = buildLaunch({ command: 'claude-agent-acp', typeId: 'claude-acp', cwd: '/repo' }, [], 'ws')!
  agent.acpLive = { connection: 'live', ready: true, busy: true }
  agent.status = 'running'
  agent.acpFeed = [
    { id: 'u', kind: 'user', text: 'Audit checkout' },
    { id: 't', kind: 'tool', callId: 'task1', text: 'Explore checkout', status: 'in_progress' },
    { id: 'c1', kind: 'tool', callId: 'r1', text: 'Read src/cart.ts', status: 'completed', parent: 'task1' },
    { id: 'c2', kind: 'tool', callId: 'r2', text: 'Grep coupon', status: 'in_progress', parent: 'task1' },
  ]
  useAppStore.setState({ agents: [agent] })
  const view = render(<ActionsCtx.Provider value={{} as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  const summary = view.container.querySelector('.gui-subagent > summary')!
  expect(summary.textContent).toBe('Explore checkout · 2 steps · Grep couponOpen')
  expect(view.container.querySelectorAll('.gui-subagent .gui-subagent').length).toBe(0)
  // the subagent opens over the thread, with its own steps
  fireEvent.click(within(summary as HTMLElement).getByText('Open'))
  const dialog = view.getByRole('dialog', { name: 'Subagent Explore checkout' })
  expect(within(dialog).getAllByText('Grep coupon').length).toBeGreaterThan(0)
  fireEvent.keyDown(dialog, { key: 'Escape' })
  expect(view.queryByRole('dialog', { name: 'Subagent Explore checkout' })).toBeNull()
})

it('shows a delegated "think" call (Gemini) as a subagent that reports when it finishes', () => {
  const { agent } = buildLaunch({ command: 'gemini --experimental-acp', typeId: 'gemini-acp', cwd: '/repo' }, [], 'ws')!
  agent.acpLive = { connection: 'live', ready: true, busy: true }
  agent.status = 'running'
  agent.acpFeed = [
    { id: 'u', kind: 'user', text: 'Map the auth flow' },
    { id: 't', kind: 'tool', callId: 'g1', text: 'codebase_investigator', tool: 'think', status: 'in_progress' },
  ]
  useAppStore.setState({ agents: [agent] })
  const view = render(<ActionsCtx.Provider value={{} as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  expect(view.container.querySelector('.gui-subagent > summary')?.textContent).toContain('Subagent · codebase_investigator · reports when it finishes')
})

it('edits an earlier message: rewinds the agent, drops the rest, then sends', async () => {
  const sendPrompt = vi.fn(async () => true)
  const { agent } = buildLaunch({ command: 'codex app-server', typeId: 'codex-app-server', cwd: '/repo' }, [], 'ws')!
  agent.acpLive = { connection: 'live', ready: true }
  agent.status = 'running'
  agent.acpFeed = [
    { id: 'u1', kind: 'user', text: 'Fix checkout', rewind: 'turn-1' },
    { id: 'a1', kind: 'assistant', text: 'Done.' },
    { id: 'u2', kind: 'user', text: 'Now add tests', rewind: 'turn-2' },
    { id: 'a2', kind: 'assistant', text: 'Added.' },
  ]
  useAppStore.setState({ agents: [agent] })
  const view = render(<ActionsCtx.Provider value={{ sendPrompt } as unknown as ConductorActions}>
    <GuiPane agent={agent} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  fireEvent.click(view.getAllByRole('button', { name: 'Edit' })[1])
  const field = view.getByLabelText('Message Codex') as HTMLTextAreaElement
  expect(field.value).toBe('Now add tests')
  expect(view.getByText(/Editing an earlier message/)).toBeTruthy()
  fireEvent.change(field, { target: { value: 'Now add e2e tests' } })
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Send' })) })
  expect(acpRewind).toHaveBeenCalledWith(agent.id, 'turn-2')
  expect(useAppStore.getState().agents[0].acpFeed!.map(i => i.id)).toEqual(['u1', 'a1'])
  expect(sendPrompt).toHaveBeenCalledWith(agent.id, 'Now add e2e tests')
})

it('finds text across the thread, including folded work', () => {
  document.body.innerHTML = '<div id="r"><p>alpha beta</p><details><summary>x</summary><span>beta gamma</span></details></div>'
  const ranges = findRanges(document.getElementById('r')!, 'BETA')
  expect(ranges.map(r => r.toString())).toEqual(['beta', 'beta'])
})

it('pages older messages of a long thread back in from its history', async () => {
  historyRead.mockReset()
  historyRead.mockResolvedValueOnce({ items: [JSON.stringify({ id: 'o2', kind: 'user', text: 'Second old ask' })], start: 40 })
    .mockResolvedValueOnce({ items: [JSON.stringify({ id: 'o1', kind: 'user', text: 'First old ask' })], start: 0 })
  const { agent } = buildLaunch({ command: 'demo', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  const long = { ...agent, status: 'idle' as const, acpHistoryClipped: true, acpFeed: [{ id: 'n1', kind: 'assistant' as const, text: 'Latest reply' }] }
  useAppStore.setState({ agents: [long] })
  const view = render(<ActionsCtx.Provider value={{} as unknown as ConductorActions}>
    <GuiPane agent={long} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  await act(async () => { fireEvent.click(view.getByText('Show earlier messages')) })
  expect(view.getByText('Second old ask')).toBeTruthy()
  await act(async () => { fireEvent.click(view.getByText('Show earlier messages')) })
  expect(view.getByText('First old ask')).toBeTruthy()
  expect(view.queryByText('Show earlier messages')).toBeNull()
  expect(historyRead.mock.calls.map(c => c[1])).toEqual([undefined, 40])
})

it('finds matches in history that is not loaded and reveals them', async () => {
  Element.prototype.scrollIntoView = vi.fn()
  historyRead.mockReset()
  historySearch.mockReset()
  historySearch.mockResolvedValue({ matches: 1, newest: 30 })
  historyRead.mockResolvedValueOnce({ items: [JSON.stringify({ id: 'o2', kind: 'assistant', text: 'nothing here' })], start: 60 })
    .mockResolvedValueOnce({ items: [JSON.stringify({ id: 'o1', kind: 'assistant', text: 'the flaky migration' })], start: 30 })
  const { agent } = buildLaunch({ command: 'demo', typeId: 'opencode-acp', cwd: '/repo' }, [], 'ws')!
  const long = { ...agent, status: 'idle' as const, acpHistoryClipped: true, acpFeed: [{ id: 'n1', kind: 'assistant' as const, text: 'Latest reply' }] }
  useAppStore.setState({ agents: [long] })
  const view = render(<ActionsCtx.Provider value={{} as unknown as ConductorActions}>
    <GuiPane agent={long} active changesOpen={false} toggleChanges={() => {}} />
  </ActionsCtx.Provider>)
  fireEvent.keyDown(view.getByRole('region'), { key: 'f', metaKey: true })
  fireEvent.change(view.getByLabelText('Find in thread'), { target: { value: 'migration' } })
  const more = await view.findByText('+1 earlier', {}, { timeout: 2000 })
  expect(historySearch).toHaveBeenCalledWith(expect.any(String), 'migration', undefined)
  await act(async () => { fireEvent.click(more) })
  expect(view.getByText('the flaky migration')).toBeTruthy()
  expect(historyRead.mock.calls.map(c => c[1])).toEqual([undefined, 60])
})
