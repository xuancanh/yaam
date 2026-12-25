// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ActionsCtx } from '../../core/context'
import { useAppStore } from '../../core/store'
import type { ConductorActions } from '../../app/actions'
import type { Agent } from '../../core/types'

vi.mock('./TerminalPane', () => ({ TerminalPane: () => <div data-testid="main">terminal</div> }))
vi.mock('./FilesPane', () => ({ FilesPane: () => <div data-testid="files">files</div> }))
vi.mock('./GitPanel', () => ({ GitWorkbench: () => <div data-testid="git">git</div>, GitPopup: () => null }))
vi.mock('./QuickShell', () => ({
  QuickShell: () => <div data-testid="shell">shell</div>,
  disposeQuickShell: () => {},
  onQuickShellToggle: () => () => {},
}))
vi.mock('./GuiTools', () => ({ ChangedButton: () => null, useRepoStatus: () => null }))
vi.mock('./SuggestionChips', () => ({ SuggestionChips: () => null }))
vi.mock('./RunList', () => ({ RunTicker: () => null, jumpToFeedItem: () => {} }))

import { Pane } from './Pane'

afterEach(cleanup)

let n = 0
function mount(paneViews?: 'rail') {
  const id = `p${++n}`
  const agent = { id, name: 'alpha', short: 'al', status: 'running', kind: 'real', cwd: '/repo', repo: 'repo', branch: 'main', workspaceId: 'w1', color: '#7FD1FF', type: 'shell' } as unknown as Agent
  const s = useAppStore.getState()
  useAppStore.setState({ agents: [agent], tasks: [], addons: [], settings: { ...s.settings, paneViews } } as never)
  const actions = { updateSettings: vi.fn(), setActivePane: vi.fn() }
  render(
    <ActionsCtx.Provider value={actions as unknown as ConductorActions}>
      <Pane agent={agent} index={0} active showRing={false} maximized={false} />
    </ActionsCtx.Provider>,
  )
  return actions
}

describe('session pane views', () => {
  it('docks panels beside the session by default, with no rail', () => {
    mount()
    expect(screen.queryByRole('tablist', { name: 'Session views' })).toBeNull()
    fireEvent.click(screen.getByTitle(/^Files/))
    expect(screen.getByTestId('files')).toBeTruthy()
    expect(screen.getByTestId('main')).toBeTruthy()
  })

  it('in rail mode, picking a panel replaces the session and the session entry brings it back', () => {
    mount('rail')
    const rail = screen.getByRole('tablist', { name: 'Session views' })
    expect(rail).toBeTruthy()
    // the header leaves Files / Changes / Terminal to the rail
    expect(screen.queryByTitle(/^Files —/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }))
    expect(screen.getByTestId('files')).toBeTruthy()
    expect(screen.queryByTestId('main')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Changes' }))
    expect(screen.getByTestId('git')).toBeTruthy()
    expect(screen.queryByTestId('files')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Session: alpha' }))
    expect(screen.getByTestId('main')).toBeTruthy()
    expect(screen.queryByTestId('git')).toBeNull()
  })

  it('lists search, preview and activity in the rail, each replacing the session', () => {
    mount('rail')
    for (const name of ['Search in files (⌘⇧F)', 'Preview', 'Activity']) expect(screen.getByRole('tab', { name })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Activity' }))
    expect(screen.getByText(/Nothing asked yet/)).toBeTruthy()
    expect(screen.queryByTestId('main')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByRole('textbox', { name: 'Preview address' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Close the preview/ }))
    expect(screen.getByTestId('main')).toBeTruthy()
  })

  it('sends a docked panel to the rail from its dock strip', () => {
    mount()
    fireEvent.click(screen.getByTitle(/^Terminal/))
    expect(screen.getByTestId('main')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show in the side rail' }))
    expect(screen.getByRole('tab', { name: 'Terminal (⌘J)' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByTestId('main')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Close the terminal/ }))
    expect(screen.getByTestId('main')).toBeTruthy()
    expect(screen.queryByRole('tablist', { name: 'Session views' })).toBeNull()
  })
})
