import { expect, it } from 'vitest'
import { guiFlow } from './gui-flow'

it('builds a GUI thread timeline from its history', () => {
  const steps = guiFlow([
    { id: 'u', kind: 'user', text: 'Fix it', at: 1000 },
    { id: 't', kind: 'tool', callId: 'task', text: 'Explore', status: 'completed' },
    { id: 'r', kind: 'tool', callId: 'r1', text: 'Read src/a.ts', tool: 'read', status: 'completed', parent: 'task' },
    { id: 'e', kind: 'tool', callId: 'e1', text: 'npm test', tool: 'execute', status: 'failed', exitCode: 1 },
    { id: 'a', kind: 'assistant', text: 'Done' },
  ])
  expect(steps.map(s => [s.type, s.kind, s.label, s.path, s.status, s.at])).toEqual([
    ['prompt', undefined, 'Fix it', undefined, undefined, 1000],
    ['tool', 'agent', 'Explore', undefined, 'ok', 1000],
    ['tool', 'read', 'Read src/a.ts', 'src/a.ts', 'ok', 1000],
    ['tool', 'run', 'npm test', undefined, 'error', 1000],
    ['say', undefined, 'Done', undefined, undefined, 1000],
  ])
})
