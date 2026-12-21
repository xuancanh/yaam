// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ActionsCtx } from '../../core/context'
import { useAppStore } from '../../core/store'
import type { ConductorActions } from '../../app/actions'

vi.mock('../session/Pane', () => ({ Pane: ({ agent }: { agent: { name: string } }) => <div data-testid="pane">{agent.name}</div> }))
vi.mock('../session/SessionHoverPreview', () => ({ SessionHoverPreview: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('../session/diff-stats', () => ({ useDiffStats: () => ({}) }))
vi.mock('../../core/native', async orig => ({ ...(await orig()), discoverSessions: async () => [] }))

import { RunControl } from './RunControl'

afterEach(cleanup)

const agent = (id: string, name: string) => ({ id, name, short: name.slice(0, 2), status: 'running', cwd: '/repo', repo: 'repo', workspaceId: 'w1', color: '#7FD1FF', type: 'shell' })

function seed(active: string) {
  const s = useAppStore.getState()
  useAppStore.setState({
    activeWorkspace: 'w1', tasks: [], messages: [],
    agents: [agent('a1', 'alpha'), agent('a2', 'beta')],
    groups: [{ id: 'g1', slots: ['a1'], activePane: 0 }, { id: 'g2', slots: ['a2'], activePane: 0 }],
    activeGroup: active === 'a1' ? 'g1' : 'g2',
    settings: { ...s.settings, workMode: 'runs' },
  } as never)
}

const mount = (over: Partial<ConductorActions> = {}) => {
  const actions = { updateSettings: vi.fn(), unarchiveSession: vi.fn(), openNewSession: vi.fn(), adoptExternalSession: vi.fn(), focusTab: vi.fn(), newThread: vi.fn(), startTask: vi.fn(), answerPrompt: vi.fn(), approve: vi.fn(), deny: vi.fn(), ...over }
  render(<ActionsCtx.Provider value={actions as unknown as ConductorActions}><RunControl /></ActionsCtx.Provider>)
  return actions
}

describe('Sidebar layout', () => {
  it('opens on the active tab and makes a picked run the active tab', () => {
    seed('a2')
    const actions = mount()
    expect(screen.getByTestId('pane').textContent).toBe('beta')
    fireEvent.click(screen.getByText('alpha'))
    expect(actions.focusTab).toHaveBeenCalledWith('a1')
    expect(screen.getByTestId('pane').textContent).toBe('alpha')
  })

  it('keeps its controls to one header and one filter row', () => {
    seed('a1')
    const actions = mount()
    expect(screen.getByRole('group', { name: 'Work layout' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New thread' })).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), { target: { value: 'task' } })
    expect(screen.getByText('No runs match this filter.')).toBeTruthy()
    fireEvent.click(screen.getByTitle(/^Group by folder/))
    expect(actions.updateSettings).toHaveBeenCalledWith({ runGroupMode: 'folder' })
  })

  it('jumps runs with ⌘ and a number', () => {
    seed('a1')
    const actions = mount()
    fireEvent.keyDown(window, { key: '2', metaKey: true })
    expect(actions.focusTab).toHaveBeenCalledWith('a2')
  })
})
