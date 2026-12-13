// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { InstallAdapter } from './InstallAdapter'
import { adapterPackage } from './gui-agents'
import { guiInstall } from '../../core/native'

vi.mock('../../core/native', () => ({ guiInstall: vi.fn(async () => {}) }))
afterEach(() => { cleanup(); vi.mocked(guiInstall).mockReset() })

describe('adapter install', () => {
  it('knows only the npm adapter packages', () => {
    expect(adapterPackage('claude-agent-acp')).toBe('@agentclientprotocol/claude-agent-acp')
    expect(adapterPackage('codex-acp')).toBe('@agentclientprotocol/codex-acp')
    expect(adapterPackage('gemini')).toBeUndefined()
  })

  it('renders nothing for an executable it cannot install', () => {
    const view = render(<InstallAdapter executable="gemini" shell="zsh" onInstalled={() => {}} />)
    expect(view.container.textContent).toBe('')
  })

  it('installs on click and reports success', async () => {
    const onInstalled = vi.fn()
    vi.mocked(guiInstall).mockResolvedValue(undefined)
    const view = render(<InstallAdapter executable="claude-agent-acp" shell="zsh" onInstalled={onInstalled} />)
    expect(view.getByText('npm install -g @agentclientprotocol/claude-agent-acp')).toBeTruthy()
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Install claude-agent-acp' })) })
    expect(guiInstall).toHaveBeenCalledWith('claude-agent-acp', 'zsh')
    expect(onInstalled).toHaveBeenCalled()
  })

  it('shows the npm error and allows a retry', async () => {
    vi.mocked(guiInstall).mockRejectedValue(new Error('npm isn’t available in the login shell.'))
    const view = render(<InstallAdapter executable="codex-acp" shell="zsh" onInstalled={() => {}} />)
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Install codex-acp' })) })
    expect(view.getByRole('alert').textContent).toBe('npm isn’t available in the login shell.')
    expect((view.getByRole('button', { name: 'Install codex-acp' }) as HTMLButtonElement).disabled).toBe(false)
  })
})
