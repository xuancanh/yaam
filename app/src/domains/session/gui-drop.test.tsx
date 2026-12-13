// @vitest-environment jsdom
import { createRef } from 'react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '../../core/store'
import { setWebviewZoom } from '../../infrastructure/native/windows'
import { readTextRange } from '../../core/native'
import { GuiInput } from './GuiInput'
import { buildLaunch } from './launch'

type Drop = { payload: { type: 'drop'; paths: string[]; position: { x: number; y: number } } }
const setZoom = vi.fn(async (_factor: number) => {})
const handlers = new Set<(event: Drop) => void>()
vi.mock('../../infrastructure/native/base', () => ({ isTauri: true }))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    setZoom,
    onDragDropEvent: async (cb: (event: Drop) => void) => {
      handlers.add(cb)
      return () => handlers.delete(cb)
    },
  }),
}))
vi.mock('../../core/native', () => ({ isTauri: true, readTextRange: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  handlers.clear()
  useAppStore.setState({ agents: [] })
})

it.each([
  ['MacIntel', 1, 200, 180],
  ['MacIntel', 1.25, 160, 144],
  ['Linux x86_64', 1.25, 160, 144],
  ['Win32', 1.25, 100, 90],
] as const)('targets one composer on a 2x %s display at zoom %s', async (platform, zoom, left, top) => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
  vi.mocked(readTextRange).mockClear()
  expect(await setWebviewZoom(zoom)).toBe(true)
  setZoom.mockRejectedValueOnce(new Error('unsupported'))
  expect(await setWebviewZoom(0.9)).toBe(false)
  const agents = ['first', 'second'].map(name => {
    const { agent } = buildLaunch({ cwd: '/project', typeId: 'opencode-acp', command: 'opencode acp' }, [], 'ws')!
    return { ...agent, name, acpLive: { ready: true, connection: name } }
  })
  useAppStore.setState({ agents })
  const fields = agents.map(() => createRef<HTMLTextAreaElement>())
  const submit = vi.fn()
  const view = render(<>{agents.map((agent, i) =>
    <GuiInput key={agent.id} agent={agent} field={fields[i]} sending={false} loading={false}
      onReading={vi.fn()} onSubmit={submit} />)}</>)
  vi.stubGlobal('devicePixelRatio', 2)
  const target = vi.fn(() => fields[1].current)
  Object.defineProperty(document, 'elementFromPoint', { value: target, configurable: true })
  try {
    vi.mocked(readTextRange).mockResolvedValue({ start: 1, total: 1, lines: ['test'] })
    expect(handlers.size).toBe(2)
    await act(async () => {
      handlers.forEach(cb => cb({ payload: {
        type: 'drop', position: { x: 200, y: 180 }, paths: ['/project/a.ts', '/project/a.ts'],
      } }))
    })
    expect(target).toHaveBeenCalledWith(left, top)
    expect(readTextRange).toHaveBeenCalledTimes(1)
    expect(readTextRange).toHaveBeenCalledWith('/project/a.ts', 1, 400, '/project')
    const [first, second] = useAppStore.getState().agents
    expect(first.acpLive?.context).toBeUndefined()
    expect(second.acpLive?.context?.[0].label).toBe('a.ts')
    expect(submit).not.toHaveBeenCalled()
    view.unmount()
    await waitFor(() => expect(handlers.size).toBe(0))
  } finally {
    Reflect.deleteProperty(document, 'elementFromPoint')
  }
})
