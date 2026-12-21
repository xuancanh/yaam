// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ActionsCtx } from '../../core/context'
import { useAppStore } from '../../core/store'
import type { ConductorActions } from '../../app/actions'
import { IconRail } from './IconRail'

afterEach(cleanup)

const seed = (railHidden: boolean, sidebarHidden: boolean) => {
  const s = useAppStore.getState()
  useAppStore.setState({ view: 'workspace', addons: [], masterBusy: false, settings: { ...s.settings, railHidden, sidebarHidden } } as never)
}
const mount = (updateSettings = vi.fn()) => {
  render(<ActionsCtx.Provider value={{ setView: vi.fn(), openAddon: vi.fn(), updateSettings } as unknown as ConductorActions}><IconRail /></ActionsCtx.Provider>)
  return updateSettings
}

describe('navigation rail and Master', () => {
  it('collapses into one bar with a hidden Master', () => {
    seed(true, true)
    const update = mount()
    expect(screen.getByText('MASTER')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Show Master chat (⌘B)'))
    expect(update).toHaveBeenCalledWith({ sidebarHidden: false })
    fireEvent.click(screen.getByLabelText('Show navigation'))
    expect(update).toHaveBeenCalledWith({ railHidden: false })
    expect(screen.queryByText('Board')).toBeNull()
  })

  it('toggles Master from the expanded rail', () => {
    seed(false, false)
    const update = mount()
    expect(screen.getByText('Board')).toBeTruthy()
    expect(screen.queryByText('MASTER')).toBeNull()
    fireEvent.click(screen.getByLabelText('Hide Master chat (⌘B)'))
    expect(update).toHaveBeenCalledWith({ sidebarHidden: true })
  })
})
