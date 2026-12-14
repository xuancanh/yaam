import { describe, expect, it, vi } from 'vitest'
import type { AcpItem, AppState } from '../../core/types'
import { guiHistoryPage } from './gui-history'

const read = vi.hoisted(() => vi.fn())
vi.mock('../session/thread-history', () => ({ readThreadHistory: read }))

const feed: AcpItem[] = Array.from({ length: 90 }, (_, i) => ({ id: 'i' + i, kind: i % 9 === 0 ? 'thought' : 'assistant', text: 'item ' + i }))
const state = (over: Record<string, unknown> = {}) => ({
  settings: { remoteEnabled: true }, activeWorkspace: 'w', detachedWorkspaces: [],
  agents: [{ id: 's', acp: true, workspaceId: 'w', acpFeed: feed, acpHistoryClipped: true, ...over }],
}) as unknown as AppState

describe('phone GUI history pages', () => {
  it('pages the desktop window, then the history file', async () => {
    const first = await guiHistoryPage(state(), { workspace: 'w', id: 's', cursor: 'id:i80' })
    expect(first.items).toHaveLength(40)
    expect(first.items.some(i => i.kind === 'thought')).toBe(false)
    expect(first.items.at(-1)!.id).toBe('i79')
    expect(first.cursor).toBe('id:' + first.items[0].id)
    const second = await guiHistoryPage(state(), { workspace: 'w', id: 's', cursor: first.cursor! })
    expect(second.items[0].id).toBe('i1')
    expect(second.cursor).toBe('file:end')
    read.mockResolvedValueOnce({ items: [{ id: 'old', kind: 'user', text: 'x'.repeat(9000) }], start: 0 })
    const file = await guiHistoryPage(state(), { workspace: 'w', id: 's', cursor: 'file:end' })
    expect(read).toHaveBeenCalledWith('s', undefined, 40)
    expect(file).toEqual({ items: [expect.objectContaining({ id: 'old' })], cursor: undefined })
    expect(file.items[0].text).toHaveLength(8000)
  })

  it('stops at the window start when nothing was archived, and refuses other workspaces', async () => {
    expect(await guiHistoryPage(state({ acpHistoryClipped: undefined }), { workspace: 'w', id: 's', cursor: 'id:i0' })).toEqual({ items: [] })
    await expect(guiHistoryPage(state({ workspaceId: 'other' }), { workspace: 'w', id: 's', cursor: 'id:i5' })).rejects.toThrow()
    await expect(guiHistoryPage(state(), { workspace: 'w', id: 's', cursor: 'file:../x' })).rejects.toThrow()
  })
})
