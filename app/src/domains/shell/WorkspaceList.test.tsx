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
    expect(screen.queryAllByRole('button', { expanded: false }).filter(b => !b.classList.contains('ws-dot'))).toEqual([])
    fireEvent.click(screen.getByText('client-site'))
    expect(switchWorkspace).toHaveBeenCalledWith('w2')
    fireEvent.click(screen.getByLabelText('Show workspaces as a menu'))
    expect(updateSettings).toHaveBeenCalledWith({ workspaceSidebar: false })
  })
  it('opens a workspace color picker from its dot, without switching to it', () => {
    seed(true)
    const setWorkspaceColor = vi.fn(), switchWorkspace = vi.fn()
    render(<ActionsCtx.Provider value={actions({ setWorkspaceColor, switchWorkspace })}><WorkspaceSidebar /></ActionsCtx.Provider>)
    expect(screen.queryByLabelText('Custom color')).toBeNull()
    fireEvent.click(screen.getByLabelText('Color of client-site'))
    expect(switchWorkspace).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByLabelText(/^Color #/)[1])
    expect(setWorkspaceColor).toHaveBeenCalledWith('w2', expect.stringMatching(/^#/))
    fireEvent.click(screen.getByLabelText('Color of client-site'))
    expect(screen.queryByLabelText('Custom color')).toBeNull()
  })

  it('resizes from the keyboard within bounds', () => {
    seed(true)
    useAppStore.setState(s => ({ settings: { ...s.settings, workspaceSidebarWidth: 412 } }) as never)
    const updateSettings = vi.fn()
    render(<ActionsCtx.Provider value={actions({ updateSettings })}><WorkspaceSidebar /></ActionsCtx.Provider>)
    const handle = screen.getByRole('separator')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(updateSettings).toHaveBeenLastCalledWith({ workspaceSidebarWidth: 420 })
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(updateSettings).toHaveBeenLastCalledWith({ workspaceSidebarWidth: 396 })
  })
})
