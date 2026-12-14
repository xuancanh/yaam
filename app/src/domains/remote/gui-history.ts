// Older items of a GUI thread for the phone, a page at a time: first what the
// desktop still holds in memory beyond the snapshot, then the thread's history
// file. Kept apart from gui-snapshot so the phone bundle never imports it.
import type { AppState } from '../../core/types'
import { readThreadHistory } from '../session/thread-history'
import { publicItem, type PublicItem } from './gui-snapshot'

export interface GuiHistoryRequest { workspace: string; id: string; cursor: string }
export interface GuiHistoryPage { items: PublicItem[]; cursor?: string }

const PAGE = 40
const MAX_TEXT = 8_000

/** `cursor` is `id:<oldest item the phone has>` or `file:<offset|end>`. */
export async function guiHistoryPage(s: AppState, req: GuiHistoryRequest): Promise<GuiHistoryPage> {
  const a = s.agents.find(x => x.id === req?.id)
  if (!s.settings.remoteEnabled || !a?.acp || a.archived || s.activeWorkspace !== req.workspace
    || (a.workspaceId ?? s.activeWorkspace) !== req.workspace || s.detachedWorkspaces?.includes(req.workspace) || typeof req.cursor !== 'string') {
    throw new Error('This conversation is not available.')
  }
  const onFile = a.acpHistoryClipped ? 'file:end' : undefined
  let cursor = req.cursor
  if (cursor.startsWith('id:')) {
    const feed = (a.acpFeed ?? []).filter(i => i.kind !== 'thought')
    const at = feed.findIndex(i => i.id === cursor.slice(3))
    if (at < 0) return { items: [] }
    if (at > 0) {
      const slice = feed.slice(Math.max(0, at - PAGE), at)
      return { items: slice.map(i => publicItem(i, MAX_TEXT)), cursor: at > PAGE ? 'id:' + slice[0].id : onFile }
    }
    if (!onFile) return { items: [] }
    cursor = onFile
  }
  const m = /^file:(end|\d+)$/.exec(cursor)
  if (!m) throw new Error('Bad history cursor.')
  const page = await readThreadHistory(a.id, m[1] === 'end' ? undefined : Number(m[1]), PAGE)
  return { items: page.items.filter(i => i.kind !== 'thought').map(i => publicItem(i, MAX_TEXT)), cursor: page.start > 0 ? 'file:' + page.start : undefined }
}
