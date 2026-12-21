import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { applyAcpEvent, attachAcpEvents, deliverAcpAnswer, promptGui, reviewInterrupted } from './acp-events'
import { useAppStore } from '../../core/store'
import { resetNeedsFlagSources } from './needs-provenance'
import type { Agent, AppState } from '../../core/types'
import * as native from '../../core/native'
import { selectSession } from '../../infrastructure/persistence/schema'
import { guiSnapshot } from '../remote/gui-snapshot'

const agent = (over: Partial<Agent>): Agent =>
  ({ id: 'a1', name: 'A', status: 'running', kind: 'real', acp: true, log: [], memory: [], tools: [], ...over }) as unknown as Agent
const stateRef = { get current() { return useAppStore.getState() } }

beforeEach(() => {
  resetNeedsFlagSources()
  useAppStore.setState({ agents: [agent({})] } as Partial<AppState> as AppState)
})
afterEach(() => vi.restoreAllMocks())

describe('applyAcpEvent', () => {
  it('marks a trimmed conversation after a save', () => {
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    useAppStore.setState({ agents: [agent({ typeId: 'codex-app-server', cmd: 'codex app-server', cwd: '/repo' })] })
    applyAcpEvent(d, { agent: 'a1', kind: 'ready', sessionId: 'original' })
    for (let id = 1; id <= 72; id++) {
      applyAcpEvent(d, { agent: 'a1', kind: 'prompt', text: 'Ask ' + id, id })
      applyAcpEvent(d, { agent: 'a1', kind: 'update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Reply ' + id } } } })
      applyAcpEvent(d, { agent: 'a1', kind: 'response', id, result: { stopReason: 'end_turn', turnId: 'turn' + id } })
    }
    const saved = JSON.parse(JSON.stringify(selectSession(stateRef.current.agents[0]))).agent as Agent
    expect(saved.acpHistoryClipped).toBe(true)
    expect(saved.acpFeed).toHaveLength(200)
    expect(guiSnapshot(saved, true).history).toMatchObject({ clipped: true, desktopClipped: true })
  })

  it('shows the earlier turns of a resumed conversation without starting a turn', () => {
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    const replay = (update: Record<string, unknown>) => applyAcpEvent(d, { agent: 'a1', kind: 'update', replay: true, params: { update } })
    replay({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Fix the ' } })
    replay({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'login bug' } })
    replay({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'Edit src/login.ts', status: 'completed', kind: 'edit' })
    replay({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixed it.' } })
    replay({ sessionUpdate: 'user_message_chunk', content: [{ type: 'text', text: 'Thanks' }] })
    // a live echo of your own message is still ignored
    applyAcpEvent(d, { agent: 'a1', kind: 'update', params: { update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } } } })
    const a = stateRef.current.agents[0]
    expect(a.acpFeed?.map(i => [i.kind, i.text])).toEqual([['user', 'Fix the login bug'], ['tool', 'Edit src/login.ts'], ['assistant', 'Fixed it.'], ['user', 'Thanks']])
    expect(a.responding).toBeFalsy()
    expect(a.acpLive?.delivery).toBeUndefined()
  })

  it('normalizes a sign-in failure, preserves a later draft and pauses queued work', () => {
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), sendQueued: vi.fn(), onFinish: vi.fn() }
    useAppStore.setState({ agents: [agent({ acpLive: { ready: true, queue: ['next'] }, acpDraft: 'newer' })] })
    applyAcpEvent(d, { agent: 'a1', kind: 'prompt', id: 9, text: 'do work', hadContext: true })
    applyAcpEvent(d, { agent: 'a1', kind: 'response', id: 9, error: { code: -32000, message: 'sensitive key' } })
    const current = stateRef.current.agents[0]
    expect(current).toMatchObject({ acpLive: { ready: true, busy: false, queue: ['next'], queuePaused: true }, acpDraft: 'newer' })
    expect(current.acpFeed?.[0].hadContext).toBe(true)
    expect(current.acpFeed?.at(-1)).toMatchObject({ kind: 'error', authRequired: true, retryOf: current.acpFeed?.[0].id })
    expect(JSON.stringify([current, d.onFinish.mock.calls])).not.toContain('sensitive key')
    expect(d.sendQueued).not.toHaveBeenCalled()
  })

  it('never reoffers clipped prompts or the instruction from a prior background turn', () => {
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    for (const kind of ['prompt', 'activity'] as const) {
      applyAcpEvent(d, { agent: 'a1', kind, id: kind === 'prompt' ? 1 : 2, text: 'x'.repeat(34000) })
      applyAcpEvent(d, { agent: 'a1', kind: 'response', result: { stopReason: 'failed' } })
      const last = stateRef.current.agents[0].acpFeed?.at(-1)
      expect(last?.kind).toBe('error')
      expect(last?.retryOf).toBeUndefined()
    }
  })

  it('ready captures the protocol session id for resume', () => {
    applyAcpEvent({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() },
      { agent: 'a1', kind: 'ready', sessionId: 'sess_42' })
    expect(useAppStore.getState().agents[0].cliSessionId).toBe('sess_42')
  })

  it('message chunks mark the session responding; the prompt response ends the turn', () => {
    const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    applyAcpEvent(deps, {
      agent: 'a1', kind: 'update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi\n' } } },
    })
    expect(useAppStore.getState().agents[0].responding).toBe(true)
    applyAcpEvent(deps, { agent: 'a1', kind: 'response', id: 2, result: { stopReason: 'end_turn' } })
    expect(useAppStore.getState().agents[0].responding).toBe(false)
  })

  it('permission requests raise needs-input with the protocol options', () => {
    const setNeedsInput = vi.fn()
    applyAcpEvent({ stateRef, setNeedsInput, clearNeeds: vi.fn() }, {
      agent: 'a1', kind: 'permission', requestId: 9,
      params: {
        toolCall: { toolCallId: 't1', title: 'Run npm test' },
        options: [
          { optionId: 'ok', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })
    expect(setNeedsInput).toHaveBeenCalledWith('a1', 'Permission needed · Run npm test',
      [{ num: 1, label: 'Allow' }, { num: 2, label: 'Reject' }])
  })
})

describe('deliverAcpAnswer', () => {
  const raisePermission = () =>
    applyAcpEvent({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }, {
      agent: 'a1', kind: 'permission', requestId: 9,
      params: {
        toolCall: { toolCallId: 't1', title: 'Edit file' },
        options: [
          { optionId: 'ok', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    })

  it('routes numbered choices, approve, and deny to the protocol response', async () => {
    const respond = vi.spyOn(native, 'acpRespondPermission').mockResolvedValue()
    raisePermission()
    expect(deliverAcpAnswer('a1', 2)).toBe(true)
    expect(respond).toHaveBeenLastCalledWith('a1', 9, 'always')

    applyAcpEvent({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }, { agent: 'a1', kind: 'answered', requestId: 9, optionId: 'always' })
    raisePermission()
    expect(deliverAcpAnswer('a1', 'approve')).toBe(true)
    expect(respond).toHaveBeenLastCalledWith('a1', 9, 'ok')

    applyAcpEvent({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }, { agent: 'a1', kind: 'answered', requestId: 9, optionId: 'ok' })
    raisePermission()
    expect(deliverAcpAnswer('a1', 'deny')).toBe(true)
    expect(respond).toHaveBeenLastCalledWith('a1', 9, 'no')

    // consumed: a second answer has nothing pending (PTY path applies)
    expect(deliverAcpAnswer('a1', 'approve')).toBe(false)
  })
})

describe('GUI protocol lifecycle', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  const request = (requestId: number) => applyAcpEvent(deps, {
    kind: 'permission', agent: 'a1', requestId, params: {
      options: [{ optionId: 'persist', name: 'Allow always', kind: 'allow_always' }],
    },
  })
  it('queues decisions, rejects stale clicks and cancels when no explicit rejection exists', () => {
    const respond = vi.spyOn(native, 'acpRespondPermission').mockResolvedValue()
    request(20)
    request(21)
    expect(deliverAcpAnswer('a1', 'approve')).toBe(false)
    expect(deliverAcpAnswer('a1', 1, 21)).toBe(false)
    expect(deliverAcpAnswer('a1', 'deny', 20)).toBe(true)
    expect(respond).toHaveBeenCalledWith('a1', 20, undefined)
    applyAcpEvent(deps, { agent: 'a1', kind: 'answered', requestId: 20 })
    expect(deliverAcpAnswer('a1', 1, 20)).toBe(false)
    expect(useAppStore.getState().agents[0].acpLive?.pending?.[0].requestId).toBe(21)
    applyAcpEvent(deps, { agent: 'a1', kind: 'response', result: { stopReason: 'cancelled' } })
    expect(deliverAcpAnswer('a1', 1, 21)).toBe(false)
  })

  it('keeps both ends of long answers across split frames and full-message replacements', () => {
    const send = (text: string, full = false) => applyAcpEvent(deps, { agent: 'a1', kind: 'update', params: { update: {
      sessionUpdate: full ? 'agent_message' : 'agent_message_chunk', messageId: 'm',
      content: full ? [{ text }] : { text },
    } } })
    const value = () => useAppStore.getState().agents[0].acpFeed?.at(-1)?.text ?? ''
    send('A' + '🙂'.repeat(20000))
    for (let i = 0; i < 20; i++) send('more'.repeat(500))
    send('final')
    expect(value()).toMatch(/^A🙂.*middle omitted.*final$/s)
    expect(value().length).toBeLessThanOrEqual(32768)
    expect(value().split('middle omitted')).toHaveLength(2)
    expect(value()).not.toMatch(/[\uD800-\uDFFF]/u)
    send('changed' + 'x'.repeat(80000) + 'done', true)
    expect(value()).toMatch(/^changed.*middle omitted.*done$/s)
  })

  it('reconciles streamed messages and tool updates and only saves durable content', async () => {
    const { selectSession } = await import('../../infrastructure/persistence/schema')
    const update = (u: Record<string, unknown>) => applyAcpEvent(deps, { agent: 'a1', kind: 'update', params: { update: u } })
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', text: 'test it' })
    update({ sessionUpdate: 'agent_thought_chunk', content: { text: 'private' } })
    update({ sessionUpdate: 'tool_call', title: 'npm test', toolCallId: 't' })
    update({ sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 't', content: [{ content: { text: 'raw output' } }] })
    for (const text of ['All ', 'passed']) update({ sessionUpdate: 'agent_message_chunk', content: { text } })
    request(50)
    const a = useAppStore.getState().agents[0]
    expect(a.acpFeed?.[2]).toMatchObject({ text: 'npm test', status: 'completed', detail: 'raw output' })
    expect(a.acpFeed?.[3].text).toBe('All passed')
    const saved = selectSession(a).agent
    expect(saved.acpFeed?.map(i => i.kind)).toEqual(['user', 'tool', 'assistant'])
    expect(saved.acpFeed?.[1].detail).toBeUndefined()
    expect(saved).not.toHaveProperty('acpLive')
  })
})

describe('native turn ownership', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  const current = () => stateRef.current.agents[0]

  it('changes the model only when the agent confirms and handles grouped ACP choices', () => {
    const configOptions = [{ id: 'pick', category: 'model', currentValue: 'small', options: [
      { group: 'local', options: [{ name: 'Local', value: 'small' }, { name: 'Large', value: 'big' }] },
    ] }]
    applyAcpEvent(deps, { agent: 'a1', kind: 'ready', sessionId: 'native', canResume: true, params: { configOptions } })
    expect(current().acpCanResume).toBe(true)
    expect(current().acpLive?.model?.options).toHaveLength(2)
    applyAcpEvent(deps, { agent: 'a1', kind: 'config', error: { message: 'rejected' }, text: 'big' })
    expect(current().acpLive?.model?.current).toBe('small')
    applyAcpEvent(deps, { agent: 'a1', kind: 'config', text: 'big' })
    expect(current().acpLive?.model?.current).toBe('big')
  })

  it('dispatches exactly one follow-up after matching completion and never on stale responses', async () => {
    const sendQueued = vi.fn(async () => {})
    const onFinish = vi.fn()
    const d = { ...deps, sendQueued, onFinish }
    useAppStore.setState({ agents: [agent({ acpLive: { ready: true, queue: ['next', 'later'] } })] })
    for (let i = 0; i < 2; i++) applyAcpEvent(d, { agent: 'a1', kind: 'prompt', id: 30, text: 'start' })
    expect(current().acpFeed).toHaveLength(1)
    applyAcpEvent(d, { agent: 'a1', kind: 'written', id: 30 })
    expect(current().acpLive?.delivery).toBe('written')
    const complete = (id: number, stopReason = 'end_turn') => applyAcpEvent(d, { agent: 'a1', kind: 'response', id, result: { stopReason } })
    complete(29)
    expect(sendQueued).not.toHaveBeenCalled()
    complete(30)
    complete(30)
    await Promise.resolve()
    expect(sendQueued).toHaveBeenCalledTimes(1)
    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(current().acpLive?.queue).toEqual(['later'])
    applyAcpEvent(d, { agent: 'a1', kind: 'prompt', id: 31, text: 'next' })
    complete(31, 'cancelled')
    expect(current().acpLive?.queuePaused).toBe(true)
    expect(sendQueued).toHaveBeenCalledTimes(1)
  })

  it('routes child evidence to Master while keeping thoughts, tool output and live diffs private', async () => {
    const { guiTranscript } = await import('./acp-events')
    const { selectSession } = await import('../../infrastructure/persistence/schema')
    useAppStore.setState({ agents: [agent({ typeId: 'codex-app-server', acpDraft: 'unfinished' })] })
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 4, text: 'review' })
    const update = (update: Record<string, unknown>) => applyAcpEvent(deps, { agent: 'a1', kind: 'update', params: { update } })
    update({ sessionUpdate: 'agent_thought_chunk', content: { text: 'private thought' } })
    update({ sessionUpdate: 'tool_call', title: 'run tests', exitCode: 1, children: [{ id: 'child', name: 'Verify', status: 'failed' }],
      content: [{ content: { text: 'private output' } }] })
    expect(guiTranscript(current())).toContain('child Verify failed')
    expect(guiTranscript(current())).toContain('exit 1')
    expect(guiTranscript(current())).not.toContain('private')
    const saved = selectSession(current())
    expect(saved.agent.acpDraft).toEqual('unfinished')
    expect(JSON.stringify(saved)).not.toContain('private')
  })
})

it('expires pending decisions immediately and pauses queued sends even if cancellation races a normal finish', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), sendQueued: vi.fn(async () => {}) }
  useAppStore.setState({ agents: [agent({ acpLive: { ready: true, queue: ['follow up'] } })] })
  applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 8, text: 'go' })
  applyAcpEvent(deps, { agent: 'a1', kind: 'permission', requestId: 50, params: { options: [{ optionId: 'ok', kind: 'allow_once' }] } })
  applyAcpEvent(deps, { agent: 'a1', kind: 'cancelling', id: 8 })
  expect(deliverAcpAnswer('a1', 'approve', 50)).toBe(false)
  applyAcpEvent(deps, { agent: 'a1', kind: 'response', id: 8, result: { stopReason: 'end_turn' } })
  expect(deps.sendQueued).not.toHaveBeenCalled()
  expect(stateRef.current.agents[0].acpLive).toMatchObject({ cancelling: false, busy: false, queuePaused: true })
})

it('separates interleaved ACP v2 message IDs, applies replacements and tracks resumed work', async () => {
  type Event = import('../../core/native').AcpEvent
  let emit!: (e: Event) => void
  const dispose = attachAcpEvents({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(),
    subscribe: handler => { emit = handler; return () => {} } })
  const update = (messageId: string, text: string, full = false) => emit({ agent: 'a1', kind: 'update', params: { update: {
    sessionUpdate: full ? 'agent_message' : 'agent_message_chunk', messageId, content: full ? [{ type: 'text', text }] : { type: 'text', text },
  } } })
  emit({ agent: 'a1', kind: 'ready', protocol: 'ACP v2', sessionId: 'session', resumed: true })
  emit({ agent: 'a1', kind: 'activity', id: 4 })
  expect(stateRef.current.agents[0].acpLive).toMatchObject({ busy: true, turnId: 4, protocol: 'ACP v2' })
  update('first', 'hello')
  update('second', 'ok')
  update('first', ' world')
  update('second', 'done', true)
  emit({ agent: 'a1', kind: 'response', id: 4, result: { stopReason: 'end_turn' } })
  const a = stateRef.current.agents[0]
  expect(a.acpLive?.busy).toBe(false)
  expect(a.acpFeed?.filter(i => i.kind === 'assistant').map(i => i.text)).toEqual(['hello world','done'])
  expect(a.acpFeed?.some(i => i.kind === 'user')).toBe(false)
  dispose()
})

it('joins Claude v2 terminal snapshots and chunks to the referenced tool and shows Git patches', async () => {
  let emit!: (e: native.AcpEvent) => void
  const dispose = attachAcpEvents({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(),
    subscribe: handler => { emit = handler; return () => {} } })
  emit({ agent: 'a1', kind: 'ready', protocol: 'ACP v2', sessionId: 'session' })
  const send = (update: unknown) => emit({ agent: 'a1', kind: 'update', params: { update } })
  const terminal = { sessionUpdate: 'terminal_update', terminalId: 'node' }
  const feed = () => stateRef.current.agents[0].acpFeed!
  send({ ...terminal, command: 'node --test', output: { data: btoa('Tests 1 failed (1)') } })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 't', content: [{ type: 'terminal', terminalId: 'node' }] })
  expect(feed()[0].detail).toContain('Tests 1 failed')
  send({ ...terminal, output: { data: btoa('new output') } })
  const output = new TextEncoder().encode('\nℹ tests 1\r\nℹ suites 0\r\nℹ pass 1\r\nℹ fail 0\r\nℹ cancelled 0\r\nℹ skipped 0\r\nℹ todo 0\r\n')
  for (const bytes of [output.slice(0, 2), output.slice(2)]) {
    send({ ...terminal, sessionUpdate: 'terminal_output_chunk', data: btoa(String.fromCharCode(...bytes)) })
  }
  send({ ...terminal, exitStatus: { exitCode: 0 } })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' })
  expect(feed()).toHaveLength(1)
  expect(feed()[0]).toMatchObject({ text: 'node --test', exitCode: 0 })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'write', content: [{ type: 'diff', patch: { format: 'git_patch', text: '+module.exports = 42' } }] })
  expect(feed()[1].diffs).toEqual([{ path: '', patch: '+module.exports = 42' }])
  expect(feed()[1].files).toEqual([{ path: '', add: 1, del: 0 }])
  dispose()
})

it('isolates delayed handshakes, approvals and coalesced chunks from a replaced process', () => {
  const current = agent({ acpLive: { connection: 'new' }, acpDraft: 'keep this' })
  useAppStore.setState({ agents: [current] })
  const setNeedsInput = vi.fn()
  let receive!: (event: native.AcpEvent) => void
  const flush = attachAcpEvents({ stateRef, setNeedsInput, clearNeeds: vi.fn(), subscribe(cb) { receive = cb; return () => {} } })
  const old = { agent: 'a1', connection: 'old' }
  receive({ ...old, kind: 'ready', sessionId: 'wrong' })
  receive({ ...old, kind: 'permission', requestId: 42, params: { toolCall: { title: 'Stale request' }, options: [] } })
  receive({ ...old, kind: 'error', error: { message: 'old process failed' } })
  expect(stateRef.current.agents[0]).toBe(current)
  receive({ agent: 'a1', connection: 'new', kind: 'ready', sessionId: 'right' })
  const chunk = (connection: string, text: string) => receive({ agent: 'a1', connection, kind: 'update',
    params: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } } })
  chunk('old', 'wrong')
  chunk('new', 'right')
  flush()
  expect(stateRef.current.agents[0]).toMatchObject({ acpLive: { ready: true, connection: 'new' },
    acpDraft: 'keep this', cliSessionId: 'right', acpFeed: [{ kind: 'assistant', text: 'right' }] })
  expect(setNeedsInput).not.toHaveBeenCalled()
})

it('applies the complete ACP v2 configuration on setup, notification and response', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  const configOptions = [
    { configId: 'pick', type: 'select', category: 'model', currentValue: 'one',
      options: [{ groupId: 'group', options: [{ value: 'one', name: 'First' }, { value: 'two', name: 'Second' }] }] },
    { configId: 'effort', type: 'select', category: 'thought_level', currentValue: 'low',
      options: [{ value: 'low' }, { value: 'high' }] },
    { configId: 'fast', name: 'Fast mode', type: 'boolean', currentValue: false },
  ]
  const live = () => stateRef.current.agents[0].acpLive
  applyAcpEvent(deps, { agent: 'a1', kind: 'ready', protocol: 'ACP v2', params: { configOptions } })
  expect(live()?.model).toMatchObject({ id: 'pick', current: 'one', options: [{ value: 'one' }, { value: 'two' }] })
  expect(live()?.controls).toMatchObject([{ id: 'effort', reasoning: true }, { id: 'fast', boolean: true, current: 'false' }])
  applyAcpEvent(deps, { agent: 'a1', kind: 'update', params: { update: { sessionUpdate: 'config_option_update',
    configOptions: [{ ...configOptions[2], currentValue: true }] } } })
  expect(live()?.model).toBeUndefined()
  expect(live()?.controls).toMatchObject([{ id: 'fast', current: 'true' }])
  applyAcpEvent(deps, { agent: 'a1', kind: 'config', params: { configOptions }, option: 'pick', text: 'two' })
  expect(live()?.model?.current).toBe('one')
  applyAcpEvent(deps, { agent: 'a1', kind: 'config', params: { configOptions: [] }, option: 'pick', text: 'two' })
  expect(live()?.model).toBeUndefined()
  expect(live()?.controls).toEqual([])
})

it('retains the tail of streamed tool output', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  const send = (sessionUpdate: string, content: unknown) => applyAcpEvent(deps, {
    agent: 'a1', kind: 'update', params: { update: { sessionUpdate, toolCallId: 'same', content } },
  })
  const items = () => stateRef.current.agents[0].acpFeed!
  send('tool_call_content_chunk', { text: 'Log '.repeat(3000) })
  send('tool_call_content_chunk', { text: '\nTests 2 passed (2)' })
  expect(items()[0].detail?.length).toBeLessThanOrEqual(4096)
  expect(items()[0].detail?.endsWith('Tests 2 passed (2)')).toBe(true)
  applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 44, text: 'New prompt' })
  send('tool_call_content_chunk', { text: 'another command' })
  expect(items().at(-1)?.detail).toBe('another command')
})

it('shows requested access on the desktop and phone only while that permission is pending', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  applyAcpEvent(deps, { agent: 'a1', kind: 'permission', requestId: 12, params: {
    toolCall: { title: 'write', toolCallId: 'call', rawInput: {
      file_path: '/repo/value.cjs', sandbox_permissions: 'workspace-write', justification: 'Create a fixture', content: 'private-marker',
    } },
    options: [{ optionId: 'allow', kind: 'allow_once' }],
  } })
  const pending = stateRef.current.agents[0]
  const detail = pending.acpLive?.pending?.[0].detail
  expect(detail).toBe('/repo/value.cjs\nRequested access · workspace-write\nCreate a fixture')
  expect(guiSnapshot(pending, true).decision?.detail).toBe(detail)
  expect(JSON.stringify(guiSnapshot(pending, false))).not.toContain('Create a fixture')
  expect(JSON.stringify(selectSession(pending))).not.toContain('Create a fixture')
  applyAcpEvent(deps, { agent: 'a1', kind: 'answered', requestId: 12, optionId: 'allow' })
  expect(JSON.stringify(guiSnapshot(stateRef.current.agents[0], true))).not.toContain('Create a fixture')
})

it('keeps proposals out of saved state, sends small ones to the phone and flags cropped edits', () => {
  const deps = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
  for (const [id, text] of ['new code', 'x'.repeat(65537)].entries()) {
    applyAcpEvent(deps, { agent: 'a1', kind: 'permission', requestId: id, params: {
      toolCall: { title: 'write', content: [{ type: 'diff', path: 'index.js', oldText: 'old code', newText: text }] },
      options: [{ optionId: 'allow', kind: 'allow_once' }],
    } })
    const current = stateRef.current.agents[0]
    expect(current.acpLive?.pending?.[0].proposal).toEqual(id === 0 ? [{ path: 'index.js', before: 'old code', after: text }] : null)
    const phone = guiSnapshot(current, true)
    expect(phone.decision?.hasProposal).toBe(id === 0 ? true : undefined)
    expect(phone.decision?.proposal).toEqual(id === 0 ? [{ path: 'index.js', before: 'old code', after: text }] : undefined)
    expect(JSON.stringify(selectSession(current))).not.toContain('old code')
    applyAcpEvent(deps, { agent: 'a1', kind: 'answered', requestId: id, optionId: 'allow' })
  }
})

it('keeps interrupted queue text out of phone history, saved data and automatic delivery', () => {
  const interruptedQueue = [{ text: 'private queue', uncertain: false, hadContext: true }]
  useAppStore.setState({ agents: [agent({ acpLive: { interruptedQueue } })] })
  const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), sendQueued: vi.fn() }
  applyAcpEvent(d, { agent: 'a1', kind: 'ready', sessionId: 'resumed' })
  applyAcpEvent(d, { agent: 'a1', kind: 'prompt', text: 'new request', id: 10 })
  applyAcpEvent(d, { agent: 'a1', kind: 'response', id: 10, result: { stopReason: 'end_turn' } })
  const a = stateRef.current.agents[0]
  expect(a.acpLive?.interruptedQueue).toEqual(interruptedQueue)
  expect(d.sendQueued).not.toHaveBeenCalled()
  const phone = guiSnapshot(a, true)
  expect(phone.interrupted).toBe(1)
  expect(JSON.stringify([phone, selectSession(a)])).not.toContain('private queue')
})

it('restores one interrupted entry atomically and ignores stale edits and discards', () => {
  const a = agent({ acpLive: {
    interruptedQueue: ['first', 'second'].map(text => ({ text, uncertain: false, hadContext: false })),
  } })
  useAppStore.setState({ agents: [a] })
  const latest = () => stateRef.current.agents[0]
  reviewInterrupted(a, 0, true)
  expect(latest().acpDraft).toBe('first')
  reviewInterrupted(a, 0, false)
  reviewInterrupted(latest(), 0, true)
  expect(latest().acpDraft).toBe('first')
  expect(latest().acpLive?.interruptedQueue?.[0].text).toBe('second')
  reviewInterrupted(latest(), 0, false)
  expect(latest().acpLive?.interruptedQueue).toEqual([])
  expect(latest().acpDraft).toBe('first')
})

describe('template and external prompts', () => {
  it('sends a launch prompt once ready and closes a one-shot session after its turn', async () => {
    const sendQueued = vi.fn(async () => {})
    const stop = vi.fn(async () => {})
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), sendQueued, stop }
    useAppStore.setState({ agents: [agent({ ephemeral: true, acpLive: { connection: 'c1', boot: 'fix the build' } })] })
    applyAcpEvent(d, { agent: 'a1', kind: 'ready', sessionId: 's', connection: 'c1' })
    expect(sendQueued).toHaveBeenCalledWith('a1', 'fix the build')
    expect(stateRef.current.agents[0].acpLive?.boot).toBeUndefined()
    applyAcpEvent(d, { agent: 'a1', kind: 'prompt', id: 1, text: 'fix the build' })
    applyAcpEvent(d, { agent: 'a1', kind: 'response', id: 1, result: { stopReason: 'end_turn' } })
    expect(stateRef.current.agents[0].acpLive?.finished).toBe('ok')
    // after a moment, so a reply's trailing chunks can land
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith('a1', 'c1'))
  })

  it('keeps a one-shot session open when the user cancels its turn', () => {
    const stop = vi.fn(async () => {})
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), stop }
    useAppStore.setState({ agents: [agent({ ephemeral: true, acpLive: { ready: true } })] })
    applyAcpEvent(d, { agent: 'a1', kind: 'prompt', id: 1, text: 'go' })
    applyAcpEvent(d, { agent: 'a1', kind: 'response', id: 1, result: { stopReason: 'cancelled' } })
    expect(stop).not.toHaveBeenCalled()
  })

  it('queues a prompt sent from outside the composer while a turn runs', async () => {
    const send = vi.fn(async () => {})
    useAppStore.setState({ agents: [agent({ acpLive: { ready: true, busy: true, queue: ['a', 'b', 'c', 'd'] } })] })
    await promptGui('a1', 'e', send)
    expect(send).not.toHaveBeenCalled()
    expect(stateRef.current.agents[0].acpLive?.queue).toEqual(['a', 'b', 'c', 'd', 'e'])
    await expect(promptGui('a1', 'f', send)).rejects.toThrow('queue is full')
    useAppStore.setState({ agents: [agent({ acpLive: { ready: true } })] })
    await promptGui('a1', 'now', send)
    expect(send).toHaveBeenCalledWith('a1', 'now')
  })
})

describe('codex goals, cost and questions', () => {
  it('tracks a goal, a turn Codex starts itself, and real usage', () => {
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    useAppStore.setState({ agents: [agent({ typeId: 'codex-app-server', acpLive: { ready: true, connection: 'c' } })] })
    const goal = { objective: 'Ship the fix', status: 'active', tokensUsed: 1200, tokenBudget: 30000, timeUsedSeconds: 65 }
    applyAcpEvent(d, { agent: 'a1', kind: 'update', params: { update: { sessionUpdate: 'goal_update', goal } } })
    expect(stateRef.current.agents[0].acpLive?.goal).toEqual(goal)
    applyAcpEvent(d, { agent: 'a1', kind: 'activity', id: 77, text: 'Working toward the goal' })
    expect(stateRef.current.agents[0].acpLive).toMatchObject({ busy: true, turnId: 77 })
    expect(stateRef.current.agents[0].acpFeed?.at(-1)?.text).toBe('Working toward the goal')
    applyAcpEvent(d, { agent: 'a1', kind: 'update', params: { update: { sessionUpdate: 'usage_update', used: 10, size: 100, total: 5400, cost: { amount: 0.42, currency: 'USD' } } } })
    expect(stateRef.current.agents[0]).toMatchObject({ used: 5400, cost: 0.42 })
    applyAcpEvent(d, { agent: 'a1', kind: 'update', params: { update: { sessionUpdate: 'goal_update', goal: null } } })
    expect(stateRef.current.agents[0].acpLive?.goal).toBeUndefined()
  })

  it('shows a question as needing you and clears it once answered', () => {
    const d = { stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() }
    useAppStore.setState({ agents: [agent({ acpLive: { ready: true, busy: true } })] })
    applyAcpEvent(d, { agent: 'a1', kind: 'question', requestId: 12, source: 'codex', params: { questions: [{ id: 'q', header: 'Scope', question: 'Minimal fix?', isOther: false, isSecret: false, options: [{ label: 'Yes', description: '' }] }] } })
    expect(stateRef.current.agents[0].acpLive?.questions?.[0]).toMatchObject({ requestId: 12, source: 'codex' })
    expect(d.setNeedsInput).toHaveBeenCalledWith('a1', 'Minimal fix?')
    applyAcpEvent(d, { agent: 'a1', kind: 'answered', requestId: 12 })
    expect(stateRef.current.agents[0].acpLive?.questions).toBeUndefined()
    expect(d.clearNeeds).toHaveBeenCalledWith('a1', 'Answered')
  })
})

describe('what the terminals show, in the thread', () => {
  const d = () => ({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() })
  const up = (deps: ReturnType<typeof d>, update: Record<string, unknown>) => applyAcpEvent(deps, { agent: 'a1', kind: 'update', params: { update } })
  const feed = () => stateRef.current.agents[0].acpFeed ?? []
  const live = () => stateRef.current.agents[0].acpLive

  it('keeps thought headings, nested plans, events and statuses', () => {
    const deps = d()
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 1, text: 'go' })
    up(deps, { sessionUpdate: 'agent_thought_chunk', messageId: 'r#0', content: { text: '**Reading the config**\n\nfirst' } })
    expect(feed().at(-1)).toMatchObject({ kind: 'thought', title: 'Reading the config' })
    // Claude on ACP v2 nests the checklist
    up(deps, { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'p', entries: [{ content: 'Read', status: 'completed' }, { content: 'Fix', status: 'in_progress' }] } })
    expect(feed().at(-1)).toMatchObject({ kind: 'plan', text: '✓ Read\n→ Fix' })
    up(deps, { sessionUpdate: 'plan_removed', planId: 'p' })
    expect(feed().some(i => i.kind === 'plan')).toBe(false)
    up(deps, { sessionUpdate: 'status_update', status: 'Reconnecting…', detail: 'stream closed' })
    expect(live()?.status).toEqual({ text: 'Reconnecting…', detail: 'stream closed' })
    up(deps, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'in_progress' })
    expect(live()?.status?.text).toBe('Compacting context')
    up(deps, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c', content: { text: 'We fixed the loader.' } })
    up(deps, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'completed' })
    expect(feed().at(-1)).toMatchObject({ kind: 'event', text: 'Context compacted', detail: 'We fixed the loader.' })
    expect(live()?.status).toBeUndefined()
    up(deps, { sessionUpdate: 'notice', severity: 'warning', title: 'Hook blocked the edit', description: 'lint failed' })
    expect(feed().at(-1)).toMatchObject({ kind: 'event', severity: 'warning', text: 'Hook blocked the edit' })
    // events do not end the turn: a later tool update still merges into its call
    up(deps, { sessionUpdate: 'tool_call', toolCallId: 't', title: 'npm test', kind: 'execute', status: 'in_progress' })
    up(deps, { sessionUpdate: 'notice', title: 'Retrying' })
    up(deps, { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', durationMs: 2100 })
    expect(feed().filter(i => i.callId === 't')).toHaveLength(1)
    expect(feed().find(i => i.callId === 't')).toMatchObject({ status: 'completed', ms: 2100 })
  })

  it('names a default-named thread after the agent title, never a renamed one', () => {
    useAppStore.setState({ agents: [agent({ name: 'Codex', nameIsDefault: true })] })
    up(d(), { sessionUpdate: 'session_info_update', title: 'Fix login bug' })
    expect(stateRef.current.agents[0]).toMatchObject({ name: 'Fix login bug', acpLive: { title: 'Fix login bug' } })
    useAppStore.setState({ agents: [agent({ name: 'Mine' })] })
    up(d(), { sessionUpdate: 'session_info_update', title: 'Other' })
    expect(stateRef.current.agents[0].name).toBe('Mine')
  })

  it('merges limits, lists background work and reads turn usage', () => {
    const deps = d()
    up(deps, { sessionUpdate: 'quota_update', meters: [{ meterId: 'primary', label: '5-hour limit', usedPercent: 40 }] })
    up(deps, { sessionUpdate: 'quota_update', meters: [{ meterId: 'secondary', label: 'Weekly limit', usedPercent: 7 }, { meterId: 'primary', label: '5-hour limit', usedPercent: 41 }] })
    expect(live()?.limits?.map(m => [m.id, m.used])).toEqual([['secondary', 7], ['primary', 41]])
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 2, text: 'serve' })
    up(deps, { sessionUpdate: 'tool_call_update', toolCallId: 'srv', title: 'npm run dev', status: 'in_progress', kind: 'execute' })
    up(deps, { sessionUpdate: 'background_update', background: [{ type: 'terminal', terminalId: '42', toolCallId: 'srv' }] })
    expect(live()?.tasks).toMatchObject([{ id: 'srv', name: 'npm run dev', state: 'running' }])
    up(deps, { sessionUpdate: 'agent_message_chunk', content: { text: 'Started.' } })
    applyAcpEvent(deps, { agent: 'a1', kind: 'response', id: 2, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } } })
    expect(feed().at(-1)).toMatchObject({ kind: 'notice', usage: { total: 12, output: 7 } })
  })

  it('keeps a reply tail that arrives after the turn ended, and flags a silent turn', () => {
    const deps = d()
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 3, text: 'hi' })
    up(deps, { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { text: 'Hello ' } })
    applyAcpEvent(deps, { agent: 'a1', kind: 'response', id: 3, result: { stopReason: 'end_turn' } })
    up(deps, { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { text: 'there.' } })
    expect(feed().map(i => [i.kind, i.text])).toEqual([['user', 'hi'], ['assistant', 'Hello there.'], ['notice', 'Turn finished']])
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 4, text: 'again' })
    applyAcpEvent(deps, { agent: 'a1', kind: 'response', id: 4, result: { stopReason: 'end_turn' } })
    expect(feed().at(-2)).toMatchObject({ kind: 'event', severity: 'warning', text: 'The agent ended the turn without a reply' })
  })

  it('shows Pi shell output, Pi notices and commentary apart from the answer', () => {
    const deps = d()
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 5, text: 'run' })
    up(deps, { sessionUpdate: 'tool_call', toolCallId: 'b', title: 'bash', kind: 'execute', rawInput: { command: 'ls' }, status: 'in_progress', content: [{ type: 'terminal', terminalId: 'b' }] })
    up(deps, { sessionUpdate: 'tool_call_update', toolCallId: 'b', _meta: { terminal_output: { data: 'a.txt\n' } } })
    up(deps, { sessionUpdate: 'tool_call_update', toolCallId: 'b', _meta: { terminal_output: { data: 'b.txt\n' }, terminal_exit: { exit_code: 1 } }, status: 'failed' })
    expect(feed().at(-1)).toMatchObject({ text: 'ls', detail: 'a.txt\nb.txt\n', exitCode: 1, status: 'failed' })
    up(deps, { sessionUpdate: 'agent_message_chunk', content: { text: 'Retrying in 2s' }, _meta: { piAcp: { notify: { level: 'warning' } } } })
    expect(feed().at(-1)).toMatchObject({ kind: 'event', severity: 'warning', text: 'Retrying in 2s' })
    up(deps, { sessionUpdate: 'agent_message_chunk', messageId: 'c1', phase: 'commentary', content: { text: 'Checking first.' } })
    up(deps, { sessionUpdate: 'agent_message_chunk', messageId: 'c2', content: { text: 'Done.' } })
    expect(feed().slice(-2).map(i => [i.text, i.phase])).toEqual([['Checking first.', 'commentary'], ['Done.', undefined]])
  })

  it('tells you what an approval is for when the agent sends only the call id', () => {
    const deps = d()
    applyAcpEvent(deps, { agent: 'a1', kind: 'prompt', id: 6, text: 'x' })
    up(deps, { sessionUpdate: 'tool_call', toolCallId: 'k', title: 'bash', kind: 'execute', rawInput: { command: 'rm -rf build' }, status: 'pending' })
    applyAcpEvent(deps, { agent: 'a1', kind: 'permission', requestId: 1, params: { toolCall: { toolCallId: 'k' }, options: [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }] } })
    expect(live()?.pending?.[0].question).toBe('Permission needed · rm -rf build')
  })
})
