import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, AppState } from '../../core/types'
import { useAppStore } from '../../core/store'
import { remoteAttachment, acpModel, gitStatus, listDir, gitFileDiffSide, acpCancel, acpRespondPermission, acpSteer } from '../../core/native'
import { submitAcpAnswer } from '../session/acp-events'
import { applyGuiCommand } from './gui-command'
import { buildRemoteSnapshot } from './snapshot'
import { remoteCommandAllowed } from './authorization'
import { pushCandidates } from './push-events'

vi.mock('../../core/native', () => ({ remoteAttachment: vi.fn(), acpModel: vi.fn(), gitStatus: vi.fn(), listDir: vi.fn(), gitFileDiffSide: vi.fn(), acpSteer: vi.fn(async () => {}), acpRespondPermission: vi.fn(async () => {}), acpCancel: vi.fn(async () => {}) }))

const context = { id: 'agent', workspace: 'ws', connection: 'process', turnId: 1 }
const decision = {
  requestId: 10, question: 'Run tests?', detail: 'npm test',
  options: [
    { num: 1, kind: 'allow_always', optionId: 'persist', label: 'Always' },
    { num: 2, kind: 'allow_once', optionId: 'private-token', label: 'Yes' },
  ],
}
const live = { ready: true, connection: context.connection, turnId: 1, busy: true, pending: [decision] }
const state = () => useAppStore.getState()
const actions = { sendPrompt: vi.fn(async () => true), resume: vi.fn() }
function setup(over: Partial<Agent> = {}) {
  useAppStore.setState({
    activeWorkspace: 'ws', agents: [{
      id: 'agent', status: 'needs', acp: true, acpLive: live, cwd: '/project', workspaceId: 'ws',
      acpDraft: 'private-draft', cliSessionId: 'private-id', cmd: 'private-command',
      acpFeed: [
        { id: '1', kind: 'user', text: 'Run tests' },
        { id: '2', kind: 'thought', text: 'private-thought' },
        { id: '3', kind: 'tool', text: 'Shell', detail: 'private-output', exitCode: 1 },
      ], ...over,
    } as Agent],
  } as Partial<AppState>)
}
const answer = { ...context, action: 'answer' as const, requestId: 10, choice: 2 }
beforeEach(() => setup())
afterEach(() => { vi.clearAllMocks(); useAppStore.setState({ agents: [] }) })

describe('phone coding sessions', () => {
  it('only reports an active sandbox for a connected running peer', () => {
    const snapshot = () => buildRemoteSnapshot(state(), vi.fn(), vi.fn()).sessions[0].gui
    setup({ sandbox: {}, acpLive: { connection: 'new' } })
    expect(snapshot()).toMatchObject({ sandbox: false, sandboxLabel: 'Sandbox starting' })
    setup({ sandbox: {}, acpLive: { ready: true } })
    expect(snapshot()?.sandbox).toBe(false)
    setup({ sandbox: {}, acpLive: live })
    expect(snapshot()).toMatchObject({ sandbox: true, sandboxLabel: 'Sandboxed' })
    setup({ sandbox: {}, status: 'idle', acpLive: live })
    expect(snapshot()).toMatchObject({ sandbox: false, sandboxLabel: 'Sandbox inactive' })
  })

  it('projects only watched history, no xterm, raw output, approval option IDs or private drafts', () => {
    setup({ name: 'Confidential project' })
    const read = vi.fn()
    const list = buildRemoteSnapshot(state(), read, read).sessions[0]
    expect(list.gui?.history).toBeUndefined()
    expect(list.actionNeeded).toBe('Run tests?')
    const snap = buildRemoteSnapshot(state(), read, read, () => true)
    expect(read).not.toHaveBeenCalled()
    expect(snap.sessions[0].gui?.history?.items.map(x => x.text)).toEqual(['Run tests', 'Shell'])
    expect(snap.sessions[0].gui?.decision?.options.map(o => o.num)).toEqual([2])
    expect(JSON.stringify(snap)).not.toContain('private-')
    const alerts = pushCandidates(snap)
    expect([...alerts.values()][0].body).not.toContain('Run tests')
    expect([...alerts.values()][0].title).not.toContain('Confidential project')
    setup({ acpLive: { ...live, pending: [{ ...decision, requestId: 11 }] } })
    expect([...pushCandidates(buildRemoteSnapshot(state())).keys()]).not.toEqual([...alerts.keys()])
  })

  it('limits phone settings to the offered model and reasoning and rejects changes racing another device', async () => {
    const model = { id: 'model', current: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] }
    const controls = [{ ...model, id: 'mode' }, { ...model, id: 'effort', reasoning: true }]
    setup({ status: 'running', acpLive: { ...live, busy: false, pending: [], model, controls } })
    const offered = buildRemoteSnapshot(state(), undefined, undefined, () => true).sessions[0].gui?.settings
    expect(offered?.map(o => o.id)).toEqual(['model','effort'])
    expect(buildRemoteSnapshot(state()).sessions[0].gui?.settings).toBeUndefined()
    const change = { ...context, action: 'configure' as const, option: 'effort', previous: 'small', model: 'small', value: 'large' }
    for (const patch of [{ option: 'mode' }, { previous: 'other' }, { model: 'other' }, { value: 'unavailable' }]) {
      await expect(applyGuiCommand(state(), { ...change, ...patch }, actions)).rejects.toThrow()
    }
    expect(acpModel).not.toHaveBeenCalled()
    const first = applyGuiCommand(state(), change, actions)
    await expect(applyGuiCommand(state(), change, actions)).rejects.toThrow()
    await first
    expect(acpModel).toHaveBeenCalledWith('agent', 'effort', 'large')
  })

  it('rechecks the repository, diff side, exact line and process before delivering a phone review', async () => {
    const settings = state().settings
    useAppStore.setState({ settings: { ...settings, remoteEnabled: true } })
    try {
      setup({ status: 'running', acpLive: { ...live, busy: false, pending: [] } })
      const review = { ...context, action: 'review' as const, path: 'lib.ts', root: '/project', staged: false,
        side: 'new' as const, line: 8, code: 'return value', text: 'Check for null first' }
      vi.mocked(gitStatus).mockResolvedValue({ root: '/project', branch: 'main', files: [{ path: 'lib.ts', status: 'M', index: ' ', work: 'M' }] })
      vi.mocked(gitFileDiffSide).mockResolvedValue('@@ -8 +8 @@\n-return 0\n+return value')
      for (const patch of [{ root: '/' }, { staged: true }, { line: 5 }, { side: 'old' as const }, { path: '../wrong' }, { code: 'old' }]) {
        await expect(applyGuiCommand(state(), { ...review, ...patch }, actions)).rejects.toThrow()
      }
      expect(actions.sendPrompt).not.toHaveBeenCalled()
      await applyGuiCommand(state(), review, actions)
      expect(actions.sendPrompt).toHaveBeenCalledWith('agent', expect.stringContaining('line 8'), expect.any(String))
      const pending = applyGuiCommand(state(), review, actions)
      setup({ acpLive: { ...live, connection: 'replacement' } })
      await expect(pending).rejects.toThrow()
      expect(actions.sendPrompt).toHaveBeenCalledTimes(1)
    } finally { useAppStore.setState({ settings }) }
  })

  it('routes a staged comment to the selected repository inside a multi-project session', async () => {
    const settings = state().settings
    useAppStore.setState({ settings: { ...settings, remoteEnabled: true } })
    try {
      setup({ status: 'running', acpLive: { ...live, busy: false, pending: [] } })
      const review = { ...context, action: 'review' as const, path: 'lib.ts', root: '/project/b', staged: true,
        side: 'new' as const, line: 8, code: 'return value', text: 'Check for null first' }
      vi.mocked(listDir).mockImplementation(async dir => dir === '/project'
        ? ['a', 'b'].map(name => ({ name, path: dir + '/' + name, isDir: true }))
        : [{ name: '.git', path: dir + '/.git', isDir: false }])
      vi.mocked(gitStatus).mockImplementation(async root => {
        if (root === '/project') throw Error('not a git repository')
        return { root, branch: 'main', files: [{ path: 'lib.ts', status: 'M', index: 'M', work: ' ' }] }
      })
      vi.mocked(gitFileDiffSide).mockResolvedValue('@@ -8 +8 @@\n-return 0\n+return value')
      await expect(applyGuiCommand(state(), { ...review, root: '/project/../outside' }, actions)).rejects.toThrow()
      expect(gitFileDiffSide).not.toHaveBeenCalled()
      await applyGuiCommand(state(), review, actions)
      expect(gitFileDiffSide).toHaveBeenCalledWith('/project/b', 'lib.ts', true)
      expect(actions.sendPrompt).toHaveBeenCalledWith('agent', expect.stringMatching(/Staged changes.*b\/lib.ts/s), expect.any(String))
      expect(vi.mocked(listDir).mock.calls.every(([,scope]) => scope === '/project')).toBe(true)
    } finally { useAppStore.setState({ settings }) }
  })

  it('protects CLI-only controls and rejects stale, cross-workspace and detached commands', async () => {
    const allowed = (kind: string) => remoteCommandAllowed(state(), { kind, id: 'agent', text: '', ok: false, agent_id: '' })
    expect(allowed('session_watch')).toBe(true)
    for (const kind of ['session_input', 'session_key', 'session_stop', 'session_resume', 'prompt_approve', 'prompt_answer', 'prompt_deny']) {
      expect(allowed(kind)).toBe(false)
    }
    for (const patch of [{ workspace: 'other' }, { connection: 'old' }, { turnId: 9 }, { requestId: 11 }, { choice: 1 }]) {
      await expect(applyGuiCommand(state(), { ...answer, ...patch }, actions)).rejects.toThrow()
    }
    await expect(applyGuiCommand({ ...state(), detachedWorkspaces: ['ws'] }, answer, actions)).rejects.toThrow()
    for (const patch of [{ archived: true }, { acp: false }, { workspaceId: 'other' }]) {
      setup(patch)
      await expect(applyGuiCommand(state(), answer, actions)).rejects.toThrow()
    }
    expect(acpRespondPermission).not.toHaveBeenCalled()
  })

  it('only steers a live Codex turn without pending decisions', async () => {
    const steer = { ...context, action: 'steer' as const, text: 'stop editing' }
    setup({ typeId: 'codex-app-server' })
    await expect(applyGuiCommand(state(), steer, actions)).rejects.toThrow()
    setup({ acpLive: { ...live, pending: [] } })
    await expect(applyGuiCommand(state(), steer, actions)).rejects.toThrow()
    setup({ typeId: 'codex-app-server', acpLive: { ...live, pending: [] } })
    await applyGuiCommand(state(), steer, actions)
    expect(acpSteer).toHaveBeenCalledWith('agent', 1, 'stop editing')
  })

  it.each(['desktop', 'phone'])('honors only the first decision when %s replies while stdin is blocked', async first => {
    let flush!: () => void
    vi.mocked(acpRespondPermission).mockImplementationOnce(() => new Promise<void>(resolve => { flush = resolve }))
    const desktop = () => submitAcpAnswer('agent', 'deny', decision.requestId)
    const phone = () => applyGuiCommand(state(), answer, actions)
    const delivery = first === 'desktop' ? desktop() : phone()
    if (first === 'desktop') await expect(phone()).rejects.toThrow('session changed')
    else expect(desktop()).toBe(false)
    expect(acpRespondPermission).toHaveBeenCalledTimes(1)
    expect(acpRespondPermission).toHaveBeenCalledWith('agent', 10, first === 'desktop' ? undefined : 'private-token')
    flush()
    await delivery
  })

  it('answers only once and permits retry after native failure', async () => {
    vi.mocked(acpRespondPermission).mockRejectedValueOnce(new Error('write failed'))
    await expect(applyGuiCommand(state(), answer, actions)).rejects.toThrow('write failed')
    await applyGuiCommand(state(), answer, actions)
    expect(acpRespondPermission).toHaveBeenCalledWith('agent', 10, 'private-token')
    await expect(applyGuiCommand(state(), answer, actions)).rejects.toThrow()
    expect(acpRespondPermission).toHaveBeenCalledTimes(2)
  })

  it('bounds history and refuses to grant a clipped request', async () => {
    setup({ acpFeed: [{ id: 'a', kind: 'assistant', text: 'x'.repeat(25000) }],
      acpLive: { ...live, pending: [{ ...decision, detail: 'x'.repeat(4097) }] } })
    const gui = buildRemoteSnapshot(state(), undefined, undefined, () => true).sessions[0].gui!
    expect(gui.history?.items[0].text).toHaveLength(24000)
    expect(gui.history?.clipped).toBe(true)
    expect(gui.decision).toBeUndefined()
    await expect(applyGuiCommand(state(), answer, actions)).rejects.toThrow()
    await applyGuiCommand(state(), { ...answer, choice: 'deny' }, actions)
    expect(acpRespondPermission).toHaveBeenCalledWith('agent', 10, undefined)
  })

  it('uses the native turn token to cancel, waits for idle to send and resumes only supported stopped sessions', async () => {
    await applyGuiCommand(state(), { ...context, action: 'cancel' }, actions)
    expect(acpCancel).toHaveBeenCalledWith('agent', 1)
    const send = { ...context, action: 'send' as const, text: 'a\nb' }
    await expect(applyGuiCommand(state(), send, actions)).rejects.toThrow()
    setup({ status: 'running', acpLive: { ...live, busy: false, pending: [] } })
    actions.sendPrompt.mockResolvedValueOnce(false)
    await expect(applyGuiCommand(state(), send, actions)).rejects.toThrow('delivery')
    await applyGuiCommand(state(), send, actions)
    expect(actions.sendPrompt).toHaveBeenCalledWith('agent', 'a\nb', expect.any(String))
    const resume = { id: 'agent', workspace: 'ws', action: 'resume' as const }
    setup({ status: 'idle', acpLive: undefined })
    await expect(applyGuiCommand(state(), resume, actions)).rejects.toThrow()
    setup({ status: 'idle', acpLive: undefined, acpCanResume: true })
    await applyGuiCommand(state(), resume, actions)
    expect(actions.resume).toHaveBeenCalledWith('agent')
  })
})

describe('phone photo handoff', () => {
  const image = { mime: 'image/png', data: 'iVBORw0KGgo=' }
  const photo = { ...context, action: 'send' as const, text: 'Check this', photos: ['/server/upload.jpg'] }
  const ready = { ...live, busy: false, images: true, pending: [] }
  beforeEach(() => {
    setup({ acpLive: ready, acpDraft: '' })
    useAppStore.setState({ settings: { ...state().settings, remoteEnabled: true } })
    vi.mocked(remoteAttachment).mockResolvedValue(image)
  })
  it('passes photos as image blocks separately from the prompt', async () => {
    await applyGuiCommand(state(), photo, actions)
    expect(actions.sendPrompt).toHaveBeenCalledWith('agent', 'Check this', expect.any(String), { images: [image], excerpts: [] })
    expect(JSON.stringify(buildRemoteSnapshot(state(), vi.fn(), vi.fn()))).not.toContain(image.data)
  })
  it('rejects a changed destination and a disabled companion after a slow read', async () => {
    vi.mocked(remoteAttachment).mockImplementationOnce(async () => {
      setup({ acpLive: { ...ready, connection: 'new' } })
      return image
    })
    await expect(applyGuiCommand(state(), photo, actions)).rejects.toThrow('changed')
    setup({ acpLive: ready })
    vi.mocked(remoteAttachment).mockImplementationOnce(async () => {
      useAppStore.setState({ settings: { ...state().settings, remoteEnabled: false } })
      return image
    })
    await expect(applyGuiCommand(state(), photo, actions)).rejects.toThrow('changed')
    expect(actions.sendPrompt).not.toHaveBeenCalled()
  })
})
