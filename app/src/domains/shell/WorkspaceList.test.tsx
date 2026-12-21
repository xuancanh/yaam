// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ActionsCtx } from '../../core/context'
import { useAppStore } from '../../core/store'
import type { ConductorActions } from '../../app/actions'
import { TitleBar } from './TitleBar'
import { WorkspaceSidebar } from './WorkspaceList'

afterEach(() => { cleanup(); vi.useRealTimers() })

const seed = (workspaceSidebar = false) => {
  const s = useAppStore.getState()
  useAppStore.setState({
    workspaces: [{ id: 'w1', name: 'Default' }, { id: 'w2', name: 'client-site' }],
    activeWorkspace: 'w1', agents: [], settings: { ...s.settings, workspaceSidebar },
  } as never)
}
const actions = (over: Partial<ConductorActions> = {}) => ({
  switchWorkspace: vi.fn(), createWorkspace: vi.fn(), renameWorkspace: vi.fn(), archiveWorkspace: vi.fn(),
  setWorkspaceColor: vi.fn(), setView: vi.fn(), updateSettings: vi.fn(), ...over,
}) as unknown as ConductorActions

describe('workspace switcher', () => {
  it('opens on hover, closes when the pointer leaves, and stays open once clicked', () => {
    vi.useFakeTimers()
    seed()
    render(<ActionsCtx.Provider value={actions()}><TitleBar /></ActionsCtx.Provider>)
    const trigger = screen.getByRole('button', { expanded: false })
    fireEvent.mouseEnter(trigger.parentElement!)
    act(() => { vi.advanceTimersByTime(200) })
    expect(screen.getByText('client-site')).toBeTruthy()
    fireEvent.mouseLeave(trigger.parentElement!)
    act(() => { vi.advanceTimersByTime(400) })
    expect(screen.queryByText('client-site')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.mouseLeave(trigger.parentElement!)
    act(() => { vi.advanceTimersByTime(400) })
    expect(screen.getByText('client-site')).toBeTruthy()
  })

  it('moves to a sidebar and back', () => {
    seed()
    const updateSettings = vi.fn()
    render(<ActionsCtx.Provider value={actions({ updateSettings })}><TitleBar /></ActionsCtx.Provider>)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    fireEvent.click(screen.getByText('Show as a sidebar'))
    expect(updateSettings).toHaveBeenCalledWith({ workspaceSidebar: true })
    cleanup()
    seed(true)
    const switchWorkspace = vi.fn()
    render(<ActionsCtx.Provider value={actions({ updateSettings, switchWorkspace })}><TitleBar /><WorkspaceSidebar /></ActionsCtx.Provider>)
    // the title bar no longer carries the menu
    expect(screen.queryByRole('button', { expanded: false })).toBeNull()
    fireEvent.click(screen.getByText('client-site'))
    expect(switchWorkspace).toHaveBeenCalledWith('w2')
    fireEvent.click(screen.getByLabelText('Show workspaces as a menu'))
    expect(updateSettings).toHaveBeenCalledWith({ workspaceSidebar: false })
  })
})
