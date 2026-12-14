// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { Agent } from '../core/types'
import { guiSnapshot } from '../domains/remote/gui-snapshot'
import type { RemoteSnapshot } from '../domains/remote/snapshot'
import { GitReview } from './FilesGit'
import { SessionDetail } from './MobileApp'
import { rpc, sendCommand, uploadImage } from './api'
import { RECLAIM_EVENT } from './reclaim'
import { setMobileOnline } from './store'

vi.mock('./api', () => ({ rpc: vi.fn(), uploadImage: vi.fn(), sendCommand: vi.fn(async () => {}) }))

function snapshot(live: Agent['acpLive'] = {}, extra: Partial<Agent> = {}) {
  const agent = {
    id: 's', status: 'running', acp: true, cwd: '/project',
    acpLive: { ready: true, connection: 'process', turnId: 41, ...live },
    acpFeed: [{ kind: 'assistant', id: 'a', text: 'Ready for review' }], ...extra,
  } as Agent
  return { workspaceId: 'w', sessions: [{ ...agent, gui: guiSnapshot(agent, true) }] } as unknown as RemoteSnapshot
}

beforeEach(() => {
  const drafts = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => drafts.get(key) ?? null,
    setItem: (key: string, value: string) => drafts.set(key, value),
    removeItem: (key: string) => drafts.delete(key),
  })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  setMobileOnline(true)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('phone GUI conversation', () => {
  it('pages earlier messages of a long thread in from the desktop', async () => {
    const snap = snapshot({}, { acpHistoryClipped: true })
    vi.mocked(rpc).mockResolvedValueOnce({ items: [{ id: 'o1', kind: 'user', text: 'The first ask' }], cursor: 'file:120' })
    const view = render(<SessionDetail snap={snap} id="s" />)
    fireEvent.click(view.getByText('Show earlier messages'))
    await waitFor(() => expect(view.getByText('The first ask')).toBeTruthy())
    const [kind, payload] = vi.mocked(rpc).mock.calls[0]
    expect(kind).toBe('rpc_gui_history')
    expect(JSON.parse(payload)).toEqual({ workspace: 'w', id: 's', cursor: 'id:a' })
    vi.mocked(rpc).mockResolvedValueOnce({ items: [], cursor: undefined })
    fireEvent.click(view.getByText('Show earlier messages'))
    await waitFor(() => expect(view.queryByText('Show earlier messages')).toBeNull())
    expect(JSON.parse(vi.mocked(rpc).mock.calls[1][1]).cursor).toBe('file:120')
  })

  it('keeps a stable composer name and lets the IME consume Enter before sending', async () => {
    const view = render(<SessionDetail snap={snapshot({}, { name: 'Parser' })} id="s" />)
    expect(view.getByRole('status').textContent).toBe('Ready')
    const draft = view.getByRole('textbox', { name: 'Message Parser' })
    fireEvent.compositionStart(draft)
    fireEvent.change(draft, { target: { value: '確認' } })
    fireEvent.keyDown(draft, { key: 'Enter' })
    fireEvent.compositionEnd(draft)
    fireEvent.keyDown(draft, { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(draft, { key: 'Enter', isComposing: true })
    expect(rpc).not.toHaveBeenCalled()
    view.rerender(<SessionDetail snap={snapshot({ busy: true }, { name: 'Parser' })} id="s" />)
    expect(view.getByRole('textbox', { name: 'Message Parser' })).toBe(draft)
    expect(view.getByRole('status').textContent).toBe('Working')
    view.rerender(<SessionDetail snap={snapshot({}, { name: 'Parser' })} id="s" />)
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.keyDown(draft, { key: 'Enter' })
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    expect(JSON.parse(vi.mocked(rpc).mock.calls[0][1])).toMatchObject({ action: 'send', text: '確認' })
  })

  it('keeps a photo across an approval and a failed transfer, then sends a separate image reference', async () => {
    const release = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:phone', revokeObjectURL: release })
    vi.mocked(uploadImage).mockResolvedValueOnce('/uploads/shot.jpg')
    const snap = snapshot({ images: true })
    const view = render(<SessionDetail snap={snap} id="s" />)
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Check layout' } })
    fireEvent.change(view.container.querySelector('input[type=file]')!, {
      target: { files: [new File(['image'], 'shot.jpg', { type: 'image/jpeg' })] },
    })
    await waitFor(() => expect((view.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false))
    const blocked = snapshot({ images: true, pending: [{ requestId: 4, question: 'Continue?', options: [] }] })
    view.rerender(<SessionDetail snap={blocked} id="s" />)
    expect(view.getByRole('alert').textContent).toContain('Continue?')
    expect(view.queryByRole('textbox')).toBeNull()
    view.rerender(<SessionDetail snap={snap} id="s" />)
    vi.mocked(rpc).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await view.findByText(/offline/)
    expect(view.getByLabelText('Remove photo')).toBeTruthy()
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2))
    expect(JSON.parse(vi.mocked(rpc).mock.calls[1][1])).toMatchObject({ action: 'send', photos: ['/uploads/shot.jpg'], text: 'Check layout' })
    await waitFor(() => expect(view.queryByLabelText('Remove photo')).toBeNull())
    expect(release).toHaveBeenCalledWith('blob:phone')
  })

  it('offers model choices bound to the current process and model', async () => {
    const snap = snapshot({ model: { id: 'pick', current: 'a', options: [{ name: 'First', value: 'a' }, { name: 'Next', value: 'b' }] } })
    const view = render(<SessionDetail snap={snap} id="s" />)
    fireEvent.click(view.getByText('Agent settings'))
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.change(view.getByRole('combobox', { name: 'Model' }), { target: { value: 'b' } })
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    expect(JSON.parse(vi.mocked(rpc).mock.calls[0][1])).toMatchObject({
      action: 'configure', option: 'pick', previous: 'a', value: 'b', model: 'a', connection: 'process',
    })
  })

  it('offers an editable failed instruction without sending it or overwriting a newer draft', async () => {
    const failed = (text: string) => snapshot({}, { acpFeed: [
      { id: 'q', kind: 'user', text, hadContext: true },
      { id: 'e', kind: 'error', authRequired: true, text: 'Sign in on desktop', retryOf: 'q' },
    ] })
    const view = render(<SessionDetail snap={failed('x'.repeat(25000))} id="s" />)
    expect(view.queryByText('Edit failed prompt')).toBeNull()
    view.rerender(<SessionDetail snap={failed('Verify the last change')} id="s" />)
    expect(view.getByText(/Reattach any files/)).toBeTruthy()
    fireEvent.click(view.getByText('Edit failed prompt'))
    const draft = view.getByRole('textbox') as HTMLTextAreaElement
    expect(draft.value).toBe('Verify the last change')
    fireEvent.change(draft, { target: { value: 'newer draft' } })
    view.rerender(<SessionDetail snap={failed('older request')} id="s" />)
    expect(view.queryByText('Edit failed prompt')).toBeNull()
    expect(draft.value).toBe('newer draft')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps attachment labels out of the retried draft and skips attachment-only retries', () => {
    const failed = (draft: string) => snapshot({}, { acpFeed: [
      { id: 'q', kind: 'user', text: draft + '\n\nAttached · image.png', hadContext: true, draftLength: draft.length },
      { id: 'e', kind: 'error', text: 'Failed', retryOf: 'q' },
    ] })
    const view = render(<SessionDetail snap={failed('')} id="s" />)
    expect(view.queryByText('Edit failed prompt')).toBeNull()
    view.rerender(<SessionDetail snap={failed('Check changes')} id="s" />)
    fireEvent.click(view.getByText('Edit failed prompt'))
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Check changes')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps the selected repository and staged side when filenames match', async () => {
    const files = [{ path: 'lib.ts', status: 'M', index: 'M', work: ' ' }]
    const repositories = ['/project/a', '/project/b']
    vi.mocked(rpc).mockResolvedValueOnce({ root: repositories[0], branch: 'main', repositories, files })
      .mockResolvedValueOnce({ root: repositories[1], branch: 'feature', files })
      .mockResolvedValueOnce({ diff: '@@ -7 +7 @@\n-return 0\n+return item' })
    const view = render(<GitReview root="/project" />)
    fireEvent.change(await view.findByLabelText('Review repository'), { target: { value: repositories[1] } })
    await view.findByText(/feature/)
    fireEvent.click(view.getByText('lib.ts'))
    expect(JSON.parse(vi.mocked(rpc).mock.calls[2][1])).toMatchObject({ root: '/project/b', path: 'lib.ts', staged: true })
  })

  it('sends the numbered line with its original side and contents', async () => {
    vi.mocked(rpc).mockResolvedValueOnce({ root: '/project', branch: 'main', files: [{ path: 'lib.ts', status: 'M', index: ' ', work: 'M' }] })
      .mockResolvedValueOnce({ diff: '@@ -7 +7 @@\n-return 0\n+return item' }).mockResolvedValueOnce({ ok: true })
    const target = { id: 's', workspace: 'w', turnId: 2, connection: 'c', ready: true }
    const view = render(<GitReview root="/project" target={target} />)
    fireEvent.click(await view.findByText('lib.ts'))
    fireEvent.click(await view.findByLabelText('Comment on new line 7'))
    fireEvent.change(view.getByLabelText('Review comment'), { target: { value: 'Guard this' } })
    fireEvent.click(view.getByText('Send comment to agent'))
    await view.findByText(/Sent to agent/)
    expect(JSON.parse(vi.mocked(rpc).mock.calls[2][1])).toMatchObject({
      action: 'review', line: 7, side: 'new', path: 'lib.ts', code: 'return item', staged: false, text: 'Guard this', turnId: 2,
    })
  })


  it('reclaims a conversation after sleep and sends the exact offered decision without PTY input', async () => {
    const snap = snapshot({ busy: true, pending: [{
      requestId: 14, question: 'Edit files?', detail: 'src/main.ts', options: [
        { num: 1, optionId: 'persist', label: 'Always allow', kind: 'allow_always' },
        { num: 2, optionId: 'yes', label: 'Edit', kind: 'allow_once' },
      ],
    }] })
    const view = render(<SessionDetail snap={snap} id="s" />)
    expect(view.getByText('Ready for review')).toBeTruthy()
    expect(view.getByText('Changes')).toBeTruthy()
    expect(view.getByText('Files')).toBeTruthy()
    expect(view.queryByText('Terminal')).toBeNull()
    expect(view.queryByText('Always allow')).toBeNull()
    window.dispatchEvent(new Event(RECLAIM_EVENT))
    expect(sendCommand).toHaveBeenCalledTimes(2)
    expect(sendCommand).toHaveBeenLastCalledWith({ kind: 'session_watch', id: 's' })
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.click(view.getByText('Edit · Allow once'))
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    const [kind, payload] = vi.mocked(rpc).mock.calls[0]
    expect(kind).toBe('rpc_gui')
    expect(JSON.parse(payload)).toEqual({ id: 's', workspace: 'w', connection: 'process', turnId: 41, action: 'answer', requestId: 14, choice: 2 })
    view.unmount()
    expect(sendCommand).toHaveBeenLastCalledWith({ kind: 'session_unwatch', id: 's' })
  })


  it('sends into a running Codex turn, with interrupt as the other choice', async () => {
    const snap = snapshot({ busy: true }, { typeId: 'codex-app-server' })
    const view = render(<SessionDetail snap={snap} id="s" />)
    const field = view.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: 'Keep the migration' } })
    expect(view.getByText('Interrupt and send')).toBeTruthy()
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(field.value).toBe(''))
    expect(JSON.parse(vi.mocked(rpc).mock.calls[0][1])).toEqual({
      workspace: 'w', id: 's', turnId: 41, connection: 'process', action: 'steer', text: 'Keep the migration',
    })
  })

  it('fills a command locally, shows the context count and waits for Send', async () => {
    const snap = snapshot({ commands: [{ name: 'plan', description: 'Make a plan' }],
      usage: { used: 25, size: 100, lastRequest: false } })
    const view = render(<SessionDetail snap={snap} id="s" />)
    expect(view.getByText(/25% context/)).toBeTruthy()
    const field = view.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: '/pl' } })
    fireEvent.click(view.getByText('/plan'))
    expect(field.value).toBe('/plan ')
    expect(rpc).not.toHaveBeenCalled()
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(field.value).toBe(''))
    expect(JSON.parse(vi.mocked(rpc).mock.calls[0][1])).toMatchObject({ action: 'send', text: '/plan' })
  })


  it('preserves failed and offline drafts, waits for acknowledgement and clears confirmed text', async () => {
    const snap = snapshot()
    const view = render(<SessionDetail snap={snap} id="s" />)
    const field = () => view.getByRole('textbox') as HTMLTextAreaElement
    const send = () => view.getByRole('button', { name: 'Send' }) as HTMLButtonElement
    fireEvent.change(field(), { target: { value: 'run tests' } })
    vi.mocked(rpc).mockRejectedValueOnce(new Error('connection lost'))
    fireEvent.click(send())
    await view.findByRole('alert')
    expect(field().value).toBe('run tests')
    view.unmount()
    setMobileOnline(false)
    const offline = render(<SessionDetail snap={snap} id="s" />)
    expect(field().value).toBe('run tests')
    expect(send().disabled).toBe(true)
    offline.unmount()
    setMobileOnline(true)
    render(<SessionDetail snap={snap} id="s" />)
    vi.mocked(rpc).mockResolvedValueOnce({ ok: true })
    fireEvent.click(send())
    await waitFor(() => expect(field().value).toBe(''))
    expect(rpc).toHaveBeenCalledTimes(2)
  })
})

