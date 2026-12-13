import { describe, expect, it } from 'vitest'
import type { Agent } from '../../core/types'
import { backgroundEntries } from './background-entries'
import { applyTask } from './acp-events'

describe('background work', () => {
  it('lists running subagents, reported tasks and commands still running after the turn', () => {
    let tasks = applyTask([], { asyncTaskId: 't1', name: 'bash', taskType: 'local_bash', description: 'npm run dev', canStop: true, outputFilePath: '/tmp/t1.out' })
    tasks = applyTask(tasks, { asyncTaskId: 't1', lastToolName: 'Bash' })
    tasks = applyTask(tasks, { asyncTaskId: 't2', name: 'tests', description: 'vitest', state: 'completed', summary: 'All passed' })
    const agent = {
      acpLive: { busy: false, tasks },
      acpFeed: [
        { id: 'a', kind: 'tool', callId: 'task1', text: 'Explore the checkout code', status: 'in_progress' },
        { id: 'b', kind: 'tool', callId: 'r1', text: 'Read src/cart.ts', status: 'completed', parent: 'task1' },
        { id: 'c', kind: 'tool', callId: 'x', text: 'npm run dev', tool: 'execute', status: 'in_progress', detail: 'ready on http://localhost:5173' },
      ],
    } as unknown as Agent
    const entries = backgroundEntries(agent)
    expect(entries.map(e => [e.kind, e.title, e.live])).toEqual([
      ['subagent', 'Explore the checkout code', true],
      ['local_bash', 'npm run dev', true],
      ['command', 'npm run dev', true],
      ['task', 'vitest', false],
    ])
    expect(entries[0].detail).toBe('Read src/cart.ts')
    expect(entries[1].task).toMatchObject({ canStop: true, outputFile: '/tmp/t1.out', lastTool: 'Bash', state: 'running' })
  })
})
