import { expect, it } from 'vitest'
import type { AppState } from '../../core/types'
import { threadsToRestore } from './gui-restore'

it('reopens only threads that were connected at quit, never stopped, drafts or archived ones', () => {
  const s = {
    settings: {}, detachedWorkspaces: ['away'],
    agents: [
      { id: 'open', acp: true, acpWasOpen: true, status: 'idle' },
      { id: 'stopped', acp: true, status: 'idle' },
      { id: 'draft', acp: true, acpWasOpen: true, guiDraft: {}, status: 'idle' },
      { id: 'archived', acp: true, acpWasOpen: true, archived: true, status: 'idle' },
      { id: 'terminal', acpWasOpen: true, status: 'idle' },
      { id: 'elsewhere', acp: true, acpWasOpen: true, workspaceId: 'away', status: 'idle' },
    ],
  } as unknown as AppState
  expect(threadsToRestore(s)).toEqual(['open'])
  expect(threadsToRestore({ ...s, settings: { guiRestore: false } } as AppState)).toEqual([])
})
