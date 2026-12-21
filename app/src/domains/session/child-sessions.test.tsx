// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { applyAcpEvent, applyChildHistory } from './acp-events'
import { childStep, childTree, MAX_CHILDREN } from './child-sessions'
import { feedChildren } from './child-view'
import { useAppStore } from '../../core/store'
import { resetNeedsFlagSources } from './needs-provenance'
import type { Agent, AppState } from '../../core/types'
import { guiSnapshot } from '../remote/gui-snapshot'
import { readQuestion } from './gui-question'
import { QuestionCard } from './QuestionCard'
import { GuiInput } from './GuiInput'
import * as native from '../../core/native'

const agent = (over: Partial<Agent>): Agent =>
  ({ id: 'a1', name: 'A', status: 'running', kind: 'real', acp: true, log: [], memory: [], tools: [], acpLive: { ready: true, connection: 'c' }, ...over }) as unknown as Agent
const stateRef = { get current() { return useAppStore.getState() } }
const deps = () => ({ stateRef, setNeedsInput: vi.fn(), clearNeeds: vi.fn() })
const update = (d: ReturnType<typeof deps>, u: Record<string, unknown>) => applyAcpEvent(d, { agent: 'a1', kind: 'update', params: { update: u } })
const live = () => stateRef.current.agents[0].acpLive!

beforeEach(() => {
  resetNeedsFlagSources()
  useAppStore.setState({ agents: [agent({})] } as Partial<AppState> as AppState)
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('subagents as child sessions', () => {
  it('patches a child and builds its own feed from its updates', () => {
    const d = deps()
    vi.useFakeTimers({ now: 1000 })
    update(d, { sessionUpdate: 'child_session', childId: 'k1', parentId: null, name: 'Explore', role: 'explorer', model: 'haiku', status: 'running', canStop: true, source: 'acp', prompt: 'Find the loader' })
    update(d, { sessionUpdate: 'child_session', childId: 'k1', update: { sessionUpdate: 'agent_thought_chunk', messageId: 't', content: { text: '**Reading the config**' } } })
    update(d, { sessionUpdate: 'child_session', childId: 'k1', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read src/load.ts', kind: 'read', status: 'in_progress' } })
    update(d, { sessionUpdate: 'child_session', childId: 'k1', update: { sessionUpdate: 'usage_update', used: 1200, total: 5400 } })
    let k1 = live().children!.k1
    expect(k1).toMatchObject({ name: 'Explore', role: 'explorer', model: 'haiku', status: 'running', canStop: true, prompt: 'Find the loader', usage: { used: 1200, total: 5400 }, startedAt: 1000 })
    expect(childStep(k1)).toBe('Read src/load.ts')
    // nothing went into the thread's own feed
    expect(stateRef.current.agents[0].acpFeed ?? []).toHaveLength(0)
    // a patch without a field keeps it
    vi.setSystemTime(61_000)
    update(d, { sessionUpdate: 'child_session', childId: 'k1', status: 'completed', report: 'The loader is in src/load.ts' })
    update(d, { sessionUpdate: 'child_session', childId: 'k1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed' } })
    k1 = live().children!.k1
    expect(k1).toMatchObject({ name: 'Explore', model: 'haiku', status: 'completed', endedAt: 61_000, report: 'The loader is in src/load.ts' })
    expect(k1.feed.map(i => [i.kind, i.text, i.status])).toEqual([['thought', '**Reading the config**', undefined], ['tool', 'Read src/load.ts', 'completed']])
    expect(childStep(k1)).toBeUndefined()
  })

  it('nests children under their parent, running first, and bounds the list and feeds', () => {
    const d = deps()
    update(d, { sessionUpdate: 'child_session', childId: 'a', name: 'A', status: 'completed', source: 'codex' })
    update(d, { sessionUpdate: 'child_session', childId: 'b', name: 'B', status: 'running', source: 'codex' })
    update(d, { sessionUpdate: 'child_session', childId: 'b1', parentId: 'b', name: 'B1', status: 'running', source: 'codex' })
    expect(childTree(live().children).map(t => [t.child.id, t.depth])).toEqual([['b', 0], ['b1', 1], ['a', 0]])
    for (let i = 0; i < 260; i++) update(d, { sessionUpdate: 'child_session', childId: 'b', update: { sessionUpdate: 'tool_call', toolCallId: 'x' + i, title: 'step ' + i, status: 'completed' } })
    expect(live().children!.b.feed.length).toBeLessThanOrEqual(400)
    expect(live().children!.b.feed.at(-1)?.text).toBe('step 259')
    for (let i = 0; i < MAX_CHILDREN + 5; i++) update(d, { sessionUpdate: 'child_session', childId: 'n' + i, status: 'completed' })
    expect(Object.keys(live().children!).length).toBeLessThanOrEqual(MAX_CHILDREN)
    expect(live().children!.b).toBeTruthy()
  })

  it('loads a Codex child thread from its history, seeded from the step that named it', () => {
    applyChildHistory('a1', 'th1', [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Audit the tests' } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'c1', title: 'npm test', status: 'completed', kind: 'execute' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All green.' } },
    ], { name: 'Hopper', status: 'completed', source: 'codex' })
    const th1 = live().children!.th1
    expect(th1).toMatchObject({ name: 'Hopper', source: 'codex', status: 'completed' })
    expect(th1.feed.map(i => [i.kind, i.text])).toEqual([['user', 'Audit the tests'], ['tool', 'npm test'], ['assistant', 'All green.']])
  })

  it('shows the phone each subagent and keeps its steps out of the main history', () => {
    const d = deps()
    update(d, { sessionUpdate: 'child_session', childId: 'k1', name: 'Explore', status: 'running', source: 'acp', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read a.ts', status: 'in_progress' } })
    const snap = guiSnapshot(stateRef.current.agents[0], true)
    expect(snap.subagents).toMatchObject([{ id: 'k1', name: 'Explore', running: true, step: 'Read a.ts', recent: [{ text: 'Read a.ts' }] }])
  })
})

describe('Claude ACP v1 subagents', () => {
  it('nests a subagent’s words under its task call instead of the main reply', () => {
    const d = deps()
    update(d, { sessionUpdate: 'tool_call', toolCallId: 'task1', title: 'Explore checkout', status: 'in_progress' })
    update(d, { sessionUpdate: 'agent_message_chunk', content: { text: 'Looking at cart.ts' }, _meta: { claudeCode: { parentToolUseId: 'task1' } } })
    update(d, { sessionUpdate: 'agent_message_chunk', content: { text: 'Done.' } })
    const feed = stateRef.current.agents[0].acpFeed!
    expect(feed.map(i => [i.kind, i.text, i.parent])).toEqual([['tool', 'Explore checkout', undefined], ['assistant', 'Looking at cart.ts', 'task1'], ['assistant', 'Done.', undefined]])
    expect(feedChildren(feed)).toMatchObject([{ id: 'task1', name: 'Explore checkout', status: 'running', feed: [{ text: 'Looking at cart.ts' }] }])
  })
})

describe('requests the agent settles, links and asking subagents', () => {
  it('settles an approval the agent resolved itself', () => {
    const d = deps()
    applyAcpEvent(d, { agent: 'a1', kind: 'permission', requestId: 7, params: { toolCall: { title: 'Hopper · npm install' }, _child: { id: 'th1', name: 'Hopper' }, options: [{ optionId: 'accept', name: 'Allow once', kind: 'allow_once' }] } })
    expect(live().pending?.[0]).toMatchObject({ from: 'Hopper', question: 'Permission needed · Hopper · npm install' })
    applyAcpEvent(d, { agent: 'a1', kind: 'answered', requestId: 7, resolved: true })
    expect(live().pending).toEqual([])
    expect(stateRef.current.agents[0].acpFeed?.at(-1)?.text).toBe('Permission needed · Hopper · npm install · Settled by the agent')
    expect(d.clearNeeds).toHaveBeenCalledWith('a1', 'Settled by the agent')
  })

  it('asks to open an MCP server’s page and answers Done or Decline', async () => {
    const d = deps()
    applyAcpEvent(d, { agent: 'a1', kind: 'question', requestId: 3, source: 'url', params: { message: 'Sign in to Linear', url: 'https://linear.app/oauth', serverName: 'linear' } })
    const q = live().questions![0]
    expect(q).toMatchObject({ source: 'url', url: 'https://linear.app/oauth', server: 'linear', fields: [] })
    expect(d.setNeedsInput).toHaveBeenCalledWith('a1', 'linear asks · Sign in to Linear')
    expect(readQuestion(4, 'url', { url: 'javascript:alert(1)' })).toBeUndefined()
    const answer = vi.spyOn(native, 'acpAnswerQuestion').mockResolvedValue()
    const open = vi.spyOn(native, 'openExternal').mockResolvedValue()
    render(<QuestionCard agentId="a1" question={q} onDone={() => {}} />)
    fireEvent.click(screen.getByText('Open link'))
    expect(open).toHaveBeenCalledWith('https://linear.app/oauth')
    fireEvent.click(screen.getByText('Done'))
    expect(answer).toHaveBeenCalledWith('a1', 3, {})
  })

  it('labels a subagent’s question', () => {
    const d = deps()
    applyAcpEvent(d, { agent: 'a1', kind: 'question', requestId: 5, source: 'codex', params: { _child: { id: 'th1', name: 'Hopper' }, questions: [{ id: 'q', question: 'Which branch?' }] } })
    expect(live().questions![0].from).toBe('Hopper')
    expect(d.setNeedsInput).toHaveBeenCalledWith('a1', 'Hopper asks · Which branch?')
  })

  it('makes listed background work stoppable when the agent allows it', () => {
    const d = deps()
    update(d, { sessionUpdate: 'background_update', background: [{ type: 'terminal', terminalId: 'term1', title: 'npm run dev', cancel: true }, { type: 'tool_call', toolCallId: 'x' }] })
    expect(live().tasks).toMatchObject([{ id: 'term1', canStop: true, stop: { terminalId: 'term1' } }, { id: 'x', canStop: false }])
  })
})

describe('prompt suggestions', () => {
  it('offers the predicted message in an empty composer and takes it on Tab', () => {
    const d = deps()
    update(d, { sessionUpdate: 'prompt_suggestions_update', suggestions: [{ prompt: [{ type: 'text', text: 'Run the tests' }] }] })
    expect(live().suggestion).toBe('Run the tests')
    const field = { current: null }
    render(<GuiInput agent={stateRef.current.agents[0]} field={field} sending={false} loading={false} onReading={() => {}} onSubmit={() => {}} actions={[]} />)
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(box.placeholder).toContain('Run the tests')
    fireEvent.keyDown(box, { key: 'Tab' })
    const a = stateRef.current.agents[0]
    expect(a.acpDraft).toBe('Run the tests')
    expect(a.acpLive?.suggestion).toBeUndefined()
    // an empty list withdraws it; a new turn clears it
    update(d, { sessionUpdate: 'prompt_suggestions_update', suggestions: [{ prompt: [{ type: 'text', text: 'Commit' }] }] })
    update(d, { sessionUpdate: 'prompt_suggestions_update', suggestions: [] })
    expect(live().suggestion).toBeUndefined()
  })
})

describe('recommended model', () => {
  it('tags the value the agent recommends', () => {
    const d = deps()
    applyAcpEvent(d, { agent: 'a1', kind: 'ready', sessionId: 's', connection: 'c', params: { configOptions: [{ configId: 'model', category: 'model', type: 'select', currentValue: 'opus',
      _meta: { jetbrains: { air: { recommendedValue: 'sonnet' } } }, options: [{ value: 'opus', name: 'Opus' }, { value: 'sonnet', name: 'Sonnet' }] }] } })
    expect(live().model?.options).toEqual([{ value: 'opus', name: 'Opus' }, { value: 'sonnet', name: 'Sonnet', recommended: true }])
  })
})
