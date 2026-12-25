import { beforeEach, describe, expect, it } from 'vitest'
import { describeTool, flowFor, flowStats, ingestFlow, ingestHookSignal, onFlow, resetFlows } from './session-flow'

beforeEach(() => resetFlows())

describe('describeTool', () => {
  it('categorizes Claude and Codex tools', () => {
    expect(describeTool('Edit', { file_path: '/r/src/a.ts' })).toEqual({ kind: 'edit', label: 'a.ts', path: '/r/src/a.ts' })
    expect(describeTool('Bash', { command: 'npm test' }).label).toBe('npm test')
    expect(describeTool('shell', { command: ['bash', '-lc', 'cargo test'] }).label).toBe('cargo test')
    expect(describeTool('apply_patch', { input: '*** Begin Patch\n*** Update File: src/x.rs\n' })).toMatchObject({ kind: 'edit', label: 'x.rs' })
    expect(describeTool('mcp__github__create_pr', {})).toEqual({ kind: 'mcp', label: 'github · create_pr' })
  })
})

describe('ingestFlow', () => {
  it('builds a Claude timeline and settles tool results by id', () => {
    let pings = 0
    onFlow('s', () => pings++)
    ingestFlow('s', [
      { type: 'user', timestamp: '2026-11-11T10:00:00Z', message: { content: 'fix the login bug' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a/login.ts' } }, { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }, { type: 'tool_result', tool_use_id: 't2', is_error: true }] } },
    ])
    const f = flowFor('s')
    expect(f.map(s => s.type)).toEqual(['prompt', 'say', 'tool', 'tool'])
    expect(f[2].status).toBe('ok')
    expect(f[3].status).toBe('error')
    expect(flowStats(f)).toMatchObject({ tools: 2, errors: 1 })
    expect(pings).toBe(1)
  })

  it('reads Codex rollouts', () => {
    ingestFlow('c', [
      { type: 'event_msg', payload: { type: 'user_message', message: 'add a flag' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }) } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: '{"output":"x","metadata":{"exit_code":2}}' } },
    ])
    const f = flowFor('c')
    expect(f[1]).toMatchObject({ kind: 'run', label: 'ls', status: 'error' })
  })

  it('skips meta and slash-command user entries', () => {
    ingestFlow('m', [
      { type: 'user', isMeta: true, message: { content: 'caveat' } },
      { type: 'user', message: { content: '<command-name>/compact</command-name>' } },
    ])
    expect(flowFor('m')).toEqual([])
  })
})

describe('hook signals in the flow', () => {
  it('records prompt, tool calls and reply from hooks when there is no transcript', () => {
    resetFlows()
    ingestHookSignal('h', { kind: 'turn-start', prompt: 'fix the login bug' }, 1000)
    ingestHookSignal('h', { kind: 'activity', tool: 'Edit', phase: 'pre', callId: 't1', input: { file_path: '/w/src/login.ts' } }, 1100)
    ingestHookSignal('h', { kind: 'activity', tool: 'Bash', phase: 'pre', input: { command: 'npm test' } }, 1200)
    ingestHookSignal('h', { kind: 'activity', tool: 'Edit', phase: 'post', callId: 't1' }, 1300)
    ingestHookSignal('h', { kind: 'activity', tool: 'Bash', phase: 'post', error: true }, 1400)
    ingestHookSignal('h', { kind: 'turn-end', message: 'Fixed the redirect.' }, 1500)
    expect(flowFor('h').map(s => [s.type, s.kind, s.label, s.status])).toEqual([
      ['prompt', undefined, 'fix the login bug', undefined],
      ['tool', 'edit', 'login.ts', 'ok'],
      ['tool', 'run', 'npm test', 'error'],
      ['say', undefined, 'Fixed the redirect.', undefined],
    ])
  })

  it('keeps one copy of a step both the hook and the transcript report', () => {
    resetFlows()
    const at = Date.parse('2026-12-25T10:00:00Z')
    ingestHookSignal('d', { kind: 'turn-start', prompt: 'refactor the parser' }, at)
    ingestHookSignal('d', { kind: 'activity', tool: 'Read', phase: 'pre', callId: 'toolu_1', input: { file_path: '/w/p.ts' } }, at + 50)
    ingestFlow('d', [
      { type: 'user', timestamp: new Date(at).toISOString(), message: { content: 'refactor the parser' } },
      { type: 'assistant', timestamp: new Date(at + 40).toISOString(), message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/w/p.ts' } }] } },
      { type: 'user', timestamp: new Date(at + 90).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] } },
      { type: 'assistant', timestamp: new Date(at + 200).toISOString(), message: { content: [{ type: 'text', text: 'Split it into two modules.' }] } },
    ])
    ingestHookSignal('d', { kind: 'turn-end', message: 'Split it into two modules.' }, at + 300)
    // a tailed session's hook calls without an id are left to the transcript
    ingestHookSignal('d', { kind: 'activity', tool: 'Bash', phase: 'pre', input: { command: 'ls' } }, at + 400)
    expect(flowFor('d').map(s => [s.type, s.label, s.status])).toEqual([
      ['prompt', 'refactor the parser', undefined],
      ['tool', 'p.ts', 'ok'],
      ['say', 'Split it into two modules.', undefined],
    ])
  })
})
