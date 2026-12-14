// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ActionsCtx } from '../../core/context'
import type { ConductorActions } from '../../app/actions'
import { useAppStore } from '../../core/store'
import { selectSession } from '../../infrastructure/persistence/schema'
import * as native from '../../core/native'
import { GuiPane } from './GuiPane'
import { applyAcpEvent } from './acp-events'
import { checkAttachments, excerptAttachment, fileAttachment, prepareGuiPrompt, projectAttachment } from './gui-context'
import { buildLaunch } from './launch'

afterEach(() => { cleanup(); vi.restoreAllMocks(); useAppStore.setState({ agents: [] }) })
const current = () => useAppStore.getState().agents[0]
function fixture(codex = false) {
  const agent = buildLaunch({ cwd: '/repo', command: codex ? 'codex app-server' : 'opencode acp', typeId: codex ? 'codex-app-server' : 'opencode-acp' }, [], 'ws')!.agent
  agent.acpLive = { connection: 'p', ready: true }
  agent.acpDraft = 'Check this'
  useAppStore.setState({ agents: [agent] })
  const sendPrompt = vi.fn(async () => true)
  const view = () => render(<ActionsCtx.Provider value={{ sendPrompt } as unknown as ConductorActions}>
    <GuiPane agent={agent} changesOpen={false} toggleChanges={vi.fn()} active />
  </ActionsCtx.Provider>)
  const deps = { stateRef: { get current() { return useAppStore.getState() } }, setNeedsInput: vi.fn(), clearNeeds: vi.fn(), sendQueued: vi.fn(async () => {}) }
  return { agent, sendPrompt, view, deps }
}

it('reviews a range, blocks changed lines, then sends only the refreshed excerpt in a separate payload', async () => {
  const { agent, sendPrompt, view } = fixture()
  const lines = ['before', 'private()', 'after']
  vi.spyOn(native, 'pickFiles').mockResolvedValue(['/repo/foo.ts'])
  vi.spyOn(native, 'readTextRange').mockImplementation(async (_, start, count, root) => {
    expect(root).toBe('/repo')
    return { lines: lines.slice(start - 1, start - 1 + count), start, total: 3 }
  })
  const v = view()
  fireEvent.click(v.getByLabelText('Attach'))
  fireEvent.click(v.getByText('Files…'))
  await v.findByText('foo.ts')
  fireEvent.change(v.getByLabelText('First line'), { target: { value: '2' } })
  fireEvent.change(v.getByLabelText('Last line'), { target: { value: '2' } })
  fireEvent.click(v.getByText('Apply'))
  await v.findByText('foo.ts#2–2')
  expect(JSON.stringify(selectSession(current()))).not.toContain('private()')
  lines[1] = 'newCode()'
  fireEvent.click(v.getByRole('button', { name: 'Send' }))
  await v.findByRole('alert')
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(current().acpDraft).toBe('Check this')
  fireEvent.click(v.getByText('Apply'))
  await v.findByText('newCode()')
  fireEvent.click(v.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(sendPrompt).toHaveBeenCalledWith(agent.id, 'Check this\n\nAttached · foo.ts#2–2', undefined,
    { draftLength: 10, excerpts: ['\n\nReference material · foo.ts#2–2\nnewCode()'], images: [] }))
  expect(current().acpLive?.context).toBeUndefined()
})

it('checks queued attachments at dispatch and pauses on a stale selection', async () => {
  const { agent, deps } = fixture()
  const read = vi.spyOn(native, 'readTextRange').mockResolvedValue({ start: 1, total: 1, lines: ['a'] })
  await expect(fileAttachment('/repo', '/repo-sibling/foo.ts')).rejects.toThrow('inside')
  const file = await fileAttachment('/repo', '/repo/a')
  read.mockResolvedValue({ start: 1, total: 1, lines: ['b'] })
  agent.acpLive = { ...agent.acpLive, turnId: 7, busy: true, queue: [{ text: 'Review', attachments: [file] }] }
  applyAcpEvent(deps, { kind: 'response', agent: agent.id, id: 7, result: { stopReason: 'end_turn' } })
  await waitFor(() => expect(current().acpLive?.queuePaused).toBe(true))
  expect(deps.sendQueued).not.toHaveBeenCalled()
  expect(current().acpLive?.queue).toHaveLength(1)
})

it('starts a large file preview on a whole-line boundary and sends only those lines', async () => {
  const { agent } = fixture()
  const lines = ['first', 'x'.repeat(32000), 'last']
  vi.spyOn(native, 'readTextRange').mockImplementation(async (_, start, count) => ({
    start, lines: lines.slice(start - 1, start - 1 + count), total: lines.length,
  }))
  const attachment = await fileAttachment('/repo', '/repo/large.ts')
  expect(attachment).toMatchObject({ label: 'large.ts#1–1', text: 'first', whole: false })
  const { context } = await prepareGuiPrompt(agent, { text: 'inspect', attachments: [attachment] }, useAppStore.getState)
  expect(context.excerpts[0]).toMatch(/\nfirst$/)
})

it('rejects private, unavailable, cross-workspace and unsupported context', async () => {
  const { agent } = fixture()
  expect(() => excerptAttachment(agent, { kind: 'thought', id: 'p', text: 'secret' })).toThrow()
  expect(() => checkAttachments([{ kind: 'image', mime: 'image/png', data: 'x', label: 'shot', id: 'i' }], false)).toThrow('image input')
  const entry = { kind: 'tool' as const, id: 'o', text: 'test', detail: 'failed', exitCode: 1 }
  const other = { ...agent, id: 'other', workspaceId: 'other', acpFeed: [entry] }
  useAppStore.setState({ agents: [agent, other] })
  const draft = { text: 'Inspect', attachments: [excerptAttachment(other, entry)] }
  await expect(prepareGuiPrompt(agent, draft, useAppStore.getState)).rejects.toThrow('unavailable')
  other.workspaceId = 'ws'
  expect((await prepareGuiPrompt(agent, draft, useAppStore.getState)).context.excerpts[0]).toContain('failed')
})

it('sends a message into the running turn and preserves it on rejection', async () => {
  const { agent, view, deps, sendPrompt } = fixture(true)
  agent.acpLive = { ...agent.acpLive, turnId: 7, busy: true, steering: true }
  const steer = vi.spyOn(native, 'acpSteer').mockRejectedValueOnce(new Error('Request expired')).mockResolvedValue()
  const v = view()
  await act(async () => { fireEvent.click(v.getByText('Send')) })
  expect(steer).toHaveBeenCalledWith(agent.id, 7, 'Check this', undefined)
  expect(current().acpDraft).toBe('Check this')
  expect(sendPrompt).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(v.getByText('Send')) })
  expect(current().acpDraft).toBe('')
  act(() => applyAcpEvent(deps, { kind: 'steered', id: 6, agent: agent.id, text: 'late' }))
  expect(current().acpFeed ?? []).toHaveLength(0)
  act(() => applyAcpEvent(deps, { kind: 'steered', id: 7, agent: agent.id, text: 'Check this' }))
  expect(current().acpFeed?.[0].kind).toBe('correction')
  expect(current().acpFeed?.[0].text).toBe('Check this')
  expect(current().acpLive?.busy).toBe(true)
})

it('starts a new turn when the running one ended as the message went out', async () => {
  const { agent, view, sendPrompt } = fixture(true)
  agent.acpLive = { ...agent.acpLive, turnId: 7, busy: true, steering: true }
  vi.spyOn(native, 'acpSteer').mockRejectedValueOnce('turn-ended')
  const v = view()
  await act(async () => { fireEvent.click(v.getByText('Send')) })
  expect(sendPrompt).toHaveBeenCalledWith(agent.id, 'Check this')
  expect(current().acpDraft).toBe('')
})

it('interrupts the turn and sends the message once it stops', async () => {
  const { agent, view, deps } = fixture(true)
  agent.acpLive = { ...agent.acpLive, turnId: 7, busy: true, queue: ['later'] }
  const cancel = vi.spyOn(native, 'acpCancel').mockResolvedValue()
  const v = view()
  expect(v.getByText('Queue')).toBeTruthy()
  await act(async () => { fireEvent.click(v.getByText('Interrupt')) })
  expect(cancel).toHaveBeenCalledWith(agent.id, 7)
  expect(current().acpLive?.queue).toEqual(['Check this', 'later'])
  expect(current().acpLive?.interruptSend).toBe(true)
  expect(current().acpDraft).toBe('')
  act(() => applyAcpEvent(deps, { kind: 'response', id: 7, agent: agent.id, result: { stopReason: 'cancelled' } }))
  expect(current().acpLive?.sendingQueued).toBe(true)
  expect(current().acpLive?.interruptSend).toBeUndefined()
})

it('keeps settings independent when a provider declines a mode change', () => {
  const { agent, deps } = fixture()
  const event = (e: Omit<native.AcpEvent, 'agent'>) => applyAcpEvent(deps, { ...e, agent: agent.id })
  event({ kind: 'ready', images: true, params: { configOptions: [
    { id: 'model', currentValue: 'm', options: [{ value: 'm' }] },
    { id: 'mode', name: 'Permission mode', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'plan' }] },
  ] } })
  event({ kind: 'config', option: 'mode', text: 'plan', error: { message: 'denied' } })
  expect(current().acpLive?.controls?.[0].current).toBe('ask')
  event({ kind: 'config', option: 'mode', text: 'plan' })
  expect(current().acpLive?.controls?.[0].current).toBe('plan')
  expect(current().acpLive?.model?.current).toBe('m')
  expect(current().acpLive?.images).toBe(true)
})

it('uses the live command list, keeps selection separate from sending and ignores malformed commands', async () => {
  const { agent, view, deps, sendPrompt } = fixture()
  const update = (update: Record<string, unknown>) => act(() =>
    applyAcpEvent(deps, { agent: agent.id, kind: 'update', params: { update } }))
  const menu = (availableCommands: unknown[]) => update({ sessionUpdate: 'available_commands_update', availableCommands })
  const v = view()
  const field = v.getByLabelText('Message OpenCode') as HTMLTextAreaElement
  menu([{ name: 'plan', description: 'Make a plan', input: { hint: 'task' } },
    { name: 'plan' }, { name: 'bad\ncommand' }, { name: 'plugin:fix' }])
  update({ sessionUpdate: 'usage_update', used: 250, size: 1000 })
  update({ sessionUpdate: 'usage_update', used: -1, size: 0 })
  expect(v.getByText(/25% context/)).toBeTruthy()
  fireEvent.change(field, { target: { value: '/p' } })
  expect(v.getAllByRole('option')).toHaveLength(2)
  expect(v.getByText('Make a plan · task')).toBeTruthy()
  fireEvent.keyDown(field, { key: 'ArrowDown' })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(field.value).toBe('/plugin:fix ')
  expect(sendPrompt).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: '/pl' } })
  menu([{ name: 'replace' }])
  expect(v.queryByText('/plan')).toBeNull()
  menu([])
  expect(current().acpLive?.commands).toEqual([])
  expect(current().acpFeed ?? []).toHaveLength(0)
  expect(JSON.stringify(selectSession(current()))).not.toContain('Make a plan')
})

it('selects a project file with @, ignores email addresses and leaves the draft editable', async () => {
  const { view, sendPrompt } = fixture()
  const index = vi.spyOn(native, 'listFilesRecursive').mockResolvedValue(['src/checkout.ts', 'src/other.ts'])
  vi.spyOn(native, 'readTextRange').mockResolvedValue({ start: 1, total: 1, lines: ['rule()'] })
  const v = view()
  const field = v.getByLabelText('Message OpenCode') as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: 'me@checkout' } })
  expect(index).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: 'Check @chkt' } })
  await v.findByText('src/checkout.ts')
  expect(index).toHaveBeenCalledWith('/repo', '/repo')
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(v.queryByRole('listbox')).toBeNull()
  fireEvent.change(field, { target: { value: 'Check @checkout' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  await v.findByText('rule()')
  expect(field.value).toBe('Check ')
  expect(sendPrompt).not.toHaveBeenCalled()
  expect(current().acpLive?.context?.[0]).toMatchObject({ kind: 'file', path: '/repo/src/checkout.ts' })
})

it('attaches the selected YAAM skill privately and stops delivery after an edit', async () => {
  const { view, sendPrompt } = fixture()
  const old = useAppStore.getState().skills
  const skill = { id: 'k', name: 'review', description: 'Review a change', body: 'Private review steps' }
  useAppStore.setState({ skills: [skill] })
  try {
    const v = view()
    const field = v.getByLabelText('Message OpenCode') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: '/rev' } })
    fireEvent.click(v.getByText('/review'))
    expect(v.getByText(skill.body)).toBeTruthy()
    expect(JSON.stringify(selectSession(current()))).not.toContain(skill.body)
    expect((await prepareGuiPrompt(current(), { text: field.value, attachments: current().acpLive!.context! }, useAppStore.getState))
      .context.excerpts[0]).toContain(skill.body)
    act(() => useAppStore.setState({ skills: [{ ...skill, body: 'Changed' }] }))
    fireEvent.click(v.getByRole('button', { name: 'Send' }))
    expect((await v.findByRole('alert')).textContent).toContain('changed')
    expect(sendPrompt).not.toHaveBeenCalled()
  } finally { act(() => useAppStore.setState({ skills: old })) }
})

it('checks image support and project scope before reading a dropped image', async () => {
  const read = vi.spyOn(native, 'readFileB64').mockResolvedValue('pixels')
  await expect(projectAttachment('/repo', '/repo-other/file.png', true)).rejects.toThrow('folder')
  await expect(projectAttachment('/repo', '/repo/../file.jpg', true)).rejects.toThrow('folder')
  await expect(projectAttachment('/repo', '/repo/file.jpg', false)).rejects.toThrow('image input')
  expect(read).not.toHaveBeenCalled()
  expect(await projectAttachment('/repo', '/repo/file.jpg', true)).toMatchObject({ kind: 'image', mime: 'image/jpeg', data: 'pixels' })
  expect(read).toHaveBeenCalledWith('/repo/file.jpg', '/repo', 4194304)
})

it('opens the next incoming screenshot after a collapsed phone photo was removed', () => {
  const { agent, view } = fixture()
  const image = { id: 'phone', kind: 'image' as const, label: 'Phone photo 1', mime: 'image/jpeg', data: 'YWJj' }
  agent.acpLive = { ...agent.acpLive, images: true, context: [image] }
  const v = view()
  expect(v.getByAltText(image.label)).toBeTruthy()
  fireEvent.click(v.getByText(image.label))
  expect(v.queryByAltText(image.label)).toBeNull()
  fireEvent.click(v.getByLabelText('Remove ' + image.label))
  act(() => useAppStore.setState({ agents: [{ ...current(), acpLive: { ...current().acpLive,
    context: [{ ...image, id: 'next', label: 'Preview' }] } }] }))
  expect(v.getByAltText('Preview')).toBeTruthy()
})
