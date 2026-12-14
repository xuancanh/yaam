import { describe, expect, it } from 'vitest'
import { guiLink, readGuiLink } from './gui-link'
import { newAlerts, pushCandidates } from './push-events'
import type { RemoteSnapshot } from './snapshot'

type S = RemoteSnapshot['sessions'][number]
const session = (o: Partial<S>): S => ({
  id: 's1', name: 'api', status: 'running', task: '', summary: '', nextAction: '', actionNeeded: '',
  attention: false, cost: 0, kind: 'claude', repo: '', cwd: '', term: '', cols: 80, ...o,
})
const snap = (o: Partial<RemoteSnapshot>): RemoteSnapshot => ({
  ts: 0, workspace: 'w', workspaceId: 'w', workspaces: [], sessions: [], tasks: [], durables: [], chats: [],
  master: { busy: false, brain: true, msgs: [] }, approvals: [], ...o,
})
const msg = (id: string, role: string, text: string) => ({ id, role, text, at: 0 })

describe('push alerts', () => {
  it('alerts once when a session blocks, and again only for a new question', () => {
    const a = pushCandidates(snap({ sessions: [session({ status: 'needs', actionNeeded: 'Approve Bash(npm test)?' })] }))
    const first = newAlerts(new Set(), a)
    expect(first).toEqual([expect.objectContaining({ kind: 'needs', title: 'api needs you', open: 'session:s1', tag: 's-s1' })])
    // same condition on the next publish: silent
    expect(newAlerts(new Set(a.keys()), a)).toEqual([])
    const b = pushCandidates(snap({ sessions: [session({ status: 'needs', actionNeeded: 'Approve Edit(src/a.ts)?' })] }))
    expect(newAlerts(new Set(a.keys()), b)).toHaveLength(1)
  })

  it('tells "finished" apart from "needs you"', () => {
    const c = pushCandidates(snap({ sessions: [session({ status: 'idle', attention: true, summary: 'Tests pass' })] }))
    expect([...c.values()]).toEqual([expect.objectContaining({ kind: 'done', title: 'api finished', body: 'Tests pass' })])
  })

  it('says what a finished run did, once the run has closed', () => {
    const run = { id: 'r', ask: 'Fix login', startedAt: 1, status: 'running' as const }
    expect(pushCandidates(snap({ sessions: [session({ status: 'idle', attention: true, runs: [run] })] })).size).toBe(0)
    const done = pushCandidates(snap({ sessions: [session({ status: 'idle', attention: true, runs: [{ ...run, status: 'done', endedAt: 2, result: '**Fixed** the redirect.\nMore detail' }] })] }))
    expect([...done.values()]).toEqual([expect.objectContaining({ title: 'api finished', body: 'Fixed the redirect.' })])
    const noReply = pushCandidates(snap({ sessions: [session({ status: 'idle', attention: true, runs: [{ ...run, status: 'failed', endedAt: 2 }] })] }))
    expect([...noReply.values()]).toEqual([expect.objectContaining({ title: 'api failed', body: 'Fix login' })])
  })

  it('alerts when a task is ready for review or fails', () => {
    const task = { id: 't1', title: 'Ship it', col: 'review', watcherNote: 'All criteria met', watcherNext: '', awaitingUser: false, description: '', criteria: [], chat: [] }
    expect([...pushCandidates(snap({ tasks: [task] })).values()]).toEqual([expect.objectContaining({ kind: 'done', title: 'Ready for review: Ship it', body: 'All criteria met', open: 'task:t1' })])
    expect([...pushCandidates(snap({ tasks: [{ ...task, col: 'failed' }] })).values()]).toEqual([expect.objectContaining({ kind: 'needs', title: 'Task failed: Ship it' })])
  })

  it('keeps failed GUI turns private on the lock screen', () => {
    const gui = { failed: true, error: 'secret' } as S['gui']
    const alerts = pushCandidates(snap({ sessions: [session({ attention: true, gui, summary: 'private' })] }))
    expect([...alerts.values()]).toEqual([expect.objectContaining({
      title: 'YAAM · Session needs attention', body: 'Open YAAM to review the result.', open: 'gui:["w","s1"]',
    })])
  })

  it('routes decisions to the original workspace and rejects incomplete pairs', () => {
    const gui = { connection: 'c', requestId: 1 } as S['gui']
    const cur = pushCandidates(snap({ workspaceId: 'w:1', sessions: [session({ gui, status: 'needs' })] }))
    expect(cur.size).toBe(1)
    for (const { open } of cur.values()) {
      expect(readGuiLink(open)).toEqual({ kind: 'session', workspace: 'w:1', id: 's1' })
      expect(readGuiLink(open.slice(0, -1))).toBeUndefined()
    }
    expect(guiLink('長'.repeat(100), 'a')).toBe('agents')
    expect(readGuiLink('gui:["ws",null]')).toBeUndefined()
    expect(readGuiLink('gui:["ws","s1","extra"]')).toBeUndefined()
  })

  it('covers tasks waiting on the user and tool approvals', () => {
    const c = pushCandidates(snap({
      tasks: [{ id: 't1', title: 'Ship it', col: 'doing', watcherNote: '', watcherNext: 'Which branch?', awaitingUser: true, description: '', criteria: [], chat: [] }],
      approvals: [{ kind: 'chat', id: 'ap1', agentId: 'c9', label: 'write_file', detail: 'src/x.ts' }],
    }))
    const v = [...c.values()]
    expect(v).toContainEqual(expect.objectContaining({ title: 'Task: Ship it', body: 'Which branch?', open: 'task:t1' }))
    expect(v).toContainEqual(expect.objectContaining({ title: 'Approval needed', body: 'write_file: src/x.ts', open: 'chat:c9' }))
  })

  it('pings for an answer once per question, not per streamed chunk or event note', () => {
    const msgs = [msg('u1', 'user', 'status?'), msg('r1', 'assistant', 'Working')]
    expect(pushCandidates(snap({ master: { busy: true, brain: true, msgs } })).size).toBe(0)
    const done = pushCandidates(snap({ master: { busy: false, brain: true, msgs } }))
    const later = pushCandidates(snap({ master: { busy: false, brain: true, msgs: msgs.concat([msg('e1', 'assistant', 'monitor note')]) } }))
    expect(newAlerts(new Set(done.keys()), later)).toEqual([])
    // Master's own notes with no question from the user never ping
    expect(pushCandidates(snap({ master: { busy: false, brain: true, msgs: [msg('e1', 'assistant', 'note')] } })).size).toBe(0)
  })
})
