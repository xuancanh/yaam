import { expect, it, vi } from 'vitest'
import { seedState } from '../../core/data'
import type { Agent, AppState } from '../../core/types'
import { emptyScoped } from '../../domains/workspace/state'
import { captureWorkspace, createWindowHandoff, receiveWorkspace } from './window-handoff'

const agent = (id: string, workspaceId = 'p') => ({
  id, workspaceId, acp: true, status: 'running', acpDraft: 'unsaved',
  acpLive: { connection: 'real', busy: true, pending: [{ requestId: 7 }] },
}) as unknown as Agent
function mainState(): AppState {
  const s = seedState()
  return { ...s, workspaces: [...s.workspaces, { id: 'p', name: 'Project' }],
    workspaceData: { p: emptyScoped('P') }, detachedWorkspaces: ['p'],
    agents: [agent('a'), agent('other', s.activeWorkspace)] }
}

it('hands off a new workspace including the live approval even before the first disk write', () => {
  const s = mainState()
  expect(captureWorkspace(s, s.activeWorkspace)).toBeUndefined()
  const snapshot = captureWorkspace(s, 'p')!
  expect(snapshot.agents.map(a => a.id)).toEqual(['a'])
  const disk = seedState()
  disk.agents = [{ ...agent('a', disk.activeWorkspace), status: 'idle', acpLive: undefined }]
  const satellite = receiveWorkspace(disk, snapshot)
  expect(satellite.activeWorkspace).toBe('p')
  expect(satellite.agents).toEqual([agent('a')])
  expect(satellite.messages).toBe(snapshot.data.messages)
})

it('assigns each streamed event to one owner across both boundaries, including a newly started session', () => {
  const s = mainState()
  let t = seedState()
  const main = createWindowHandoff({ kind: 'main' }, () => s)
  const sat = createWindowHandoff({ kind: 'workspace', workspaceId: 'p' }, () => t)
  const order: string[] = []
  const delta = (label: string, id = 'a') => {
    main.route(id, () => order.push('main ' + label))
    sat.route(id, () => order.push('sat ' + label))
  }
  delta('before')
  main.boundary('p', false)
  sat.boundary('p', false)
  delta('opening')
  delta('unrelated', 'other')
  t = receiveWorkspace(t, captureWorkspace(s, 'p')!)
  sat.receive('p')
  delta('running')
  t.agents.push(agent('b'))
  main.boundary('p', true)
  sat.boundary('p', true)
  delta('closing')
  delta('new', 'b')
  s.agents.push(agent('b'))
  s.detachedWorkspaces = []
  main.receive('p')
  delta('back')
  expect(order).toEqual(['main before', 'main unrelated', 'sat opening', 'sat running', 'main closing', 'main new', 'main back'])
})

it('ignores a marker for an unrelated workspace', () => {
  const s = mainState()
  const main = createWindowHandoff({ kind: 'main' }, () => s)
  main.outgoing = vi.fn()
  main.boundary(s.activeWorkspace, false)
  expect(main.outgoing).not.toHaveBeenCalled()
})

it('preserves terminal-to-tool binding and a split UTF-8 character through both handoffs', () => {
  const state = mainState()
  const main = createWindowHandoff({ kind: 'main' }, () => state)
  const sat = createWindowHandoff({ kind: 'workspace', workspaceId: 'p' }, () => state)
  const target = [state.agents[0]]
  const bytes = new TextEncoder().encode('done ✅')
  const chunk = (part: Uint8Array) => ({ sessionUpdate: 'terminal_output_chunk', terminalId: 'node', data: btoa(String.fromCharCode(...part)) })
  main.terminals('other', chunk(bytes))
  main.terminals('real', { toolCallId: 'test', content: [{ type: 'terminal', terminalId: 'node' }] })
  main.terminals('real', chunk(bytes.slice(0, -1)))
  const snapshot = main.terminals.snapshot(target)
  expect(snapshot).toHaveLength(1)
  sat.terminals.restore(target, JSON.parse(JSON.stringify(snapshot)))
  sat.terminals('real', chunk(bytes.slice(-1)))
  main.terminals.restore(target, sat.terminals.snapshot(target))
  expect(main.terminals('real', { sessionUpdate: 'terminal_update', terminalId: 'node', exitStatus: { exitCode: 0 } }))
    .toMatchObject({ toolCallId: 'test', exitCode: 0, content: [{ content: { text: 'done ✅' } }] })
})
