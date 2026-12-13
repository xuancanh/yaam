// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { RemoteSnapshot } from '../domains/remote/snapshot'
import { MobileApp } from './MobileApp'
import { fetchState, pairingStatus, resetDevice, sendCommand } from './api'
import { getMobileState, setMobileOnline, setMobileSnap } from './store'
import { wsOpen } from './ws'

vi.mock('./ws', () => ({ wsOpen: vi.fn(() => true), wsClose: vi.fn(), wsIsOpen: () => true }))
vi.mock('./api', () => ({
  pingStatus: async () => 'ok', deviceToken: () => 'temporary', ensureUrlToken: () => '',
  fetchState: vi.fn(), pairingStatus: vi.fn(), resetDevice: vi.fn(), wsUrl: () => 'ws://localhost',
  sendCommand: vi.fn(), flushOutbox: vi.fn(), reportPresence: vi.fn(), resyncPush: async () => {}, onOutbox: vi.fn(),
}))

const snap = (ts: number): RemoteSnapshot => ({
  ts, workspace: 'Work', workspaceId: 'w', workspaces: [], sessions: [], chats: [], tasks: [],
  approvals: [], durables: [], master: { busy: false, brain: false, msgs: [] },
})
const stream = () => vi.mocked(wsOpen).mock.calls.at(-1)![1]
const wake = () => window.dispatchEvent(new Event('online'))

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  setMobileOnline(false)
})
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/')
  setMobileSnap(null)
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('accepts the latest notification tap during pairing and waits for the workspace list', async () => {
  const serviceWorker = new EventTarget()
  const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker })
  try {
    history.replaceState(null, '', '/?open=' + encodeURIComponent('gui:["old","a"]'))
    const view = render(<MobileApp />)
    const tap = (open: string) => serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'yaam-open', open } }))
    act(() => { tap('gui:["first","b"]'); tap('gui:["latest","c"]') })
    await waitFor(() => expect(wsOpen).toHaveBeenCalledOnce())
    act(() => stream().onSnap({ ...snap(1), workspaces: [{ id: 'latest', name: 'Latest' }, { id: 'first', name: 'First' }] }))
    await view.findByText('Open session in Latest?')
    expect(location.search).toBe('')
    act(() => { tap('gui:["first","b"]') })
    await view.findByText('Open session in First?')
    expect(sendCommand).not.toHaveBeenCalled()
    fireEvent.click(view.getByText('Back to agents'))
    expect(view.queryByText('Switch workspace and open')).toBeNull()
  } finally {
    cleanup()
    if (original) Object.defineProperty(navigator, 'serviceWorker', original)
    else Reflect.deleteProperty(navigator, 'serviceWorker')
  }
})

it('requires confirmation for a linked workspace, even with a matching terminal ID in the current one', async () => {
  history.replaceState(null, '', '/?open=' + encodeURIComponent('gui:["other","s"]'))
  const view = render(<MobileApp />)
  await waitFor(() => expect(wsOpen).toHaveBeenCalledOnce())
  const target = { id: 'other', name: 'Project', windowed: true }
  const here = { ...snap(1), sessions: [{ id: 's', name: 'Wrong session', status: 'running' }], workspaces: [target] } as RemoteSnapshot
  act(() => stream().onSnap(here))
  const button = await view.findByRole('button', { name: 'Switch workspace and open' })
  expect(view.getByText(/separate window will close/)).toBeTruthy()
  expect(view.queryByText('Wrong session')).toBeNull()
  expect(sendCommand).not.toHaveBeenCalled()
  act(() => setMobileOnline(false))
  fireEvent.click(button)
  expect(sendCommand).not.toHaveBeenCalled()
  act(() => setMobileOnline(true))
  vi.mocked(sendCommand).mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(button)
  await view.findByText(/Could not confirm/)
  fireEvent.click(button)
  expect(sendCommand).toHaveBeenLastCalledWith({ kind: 'workspace_switch', id: 'other', agent_id: 's', text: 'w', ok: true })
  expect(view.getByText('Waiting for desktop…')).toBeTruthy()
  act(() => stream().onSnap({ ...here, ts: 2, workspaceId: 'other' }))
  await view.findByText(/no longer available/)
  expect(view.queryByText('Wrong session')).toBeNull()
})

it('waits for state before enabling a new connection and ignores pre-wake polls', async () => {
  render(<MobileApp />)
  await waitFor(() => expect(wsOpen).toHaveBeenCalledOnce())
  act(() => {
    stream().onOpen()
    stream().onHeartbeat()
    stream().onPatch({ ts: 1 })
  })
  expect(getMobileState().online).toBe(false)
  act(() => stream().onSnap(snap(2)))
  expect(getMobileState().online).toBe(true)
  act(() => stream().onClose(true))
  expect(getMobileState().online).toBe(false)

  let late!: (s: RemoteSnapshot) => void
  vi.mocked(fetchState).mockReturnValueOnce(new Promise(resolve => { late = resolve })).mockResolvedValueOnce(snap(4))
  await act(async () => { wake(); wake() })
  expect(getMobileState().snap?.ts).toBe(4)
  act(() => stream().onSnap(snap(5)))
  await act(async () => late(snap(3)))
  expect(getMobileState().snap?.ts).toBe(5)
})

it('ignores a stale pairing failure after the device has reconnected', async () => {
  render(<MobileApp />)
  await waitFor(() => expect(wsOpen).toHaveBeenCalledOnce())
  let lost!: (state: 'lost') => void
  vi.mocked(fetchState).mockRejectedValueOnce(new Error('403')).mockResolvedValueOnce(snap(2))
  vi.mocked(pairingStatus).mockReturnValueOnce(new Promise(resolve => { lost = resolve }))
  await act(async () => { wake() })
  expect(pairingStatus).toHaveBeenCalledOnce()
  await act(async () => { wake() })
  await act(async () => lost('lost'))
  expect(resetDevice).not.toHaveBeenCalled()
  expect(getMobileState().snap?.ts).toBe(2)
  expect(getMobileState().online).toBe(true)
})
