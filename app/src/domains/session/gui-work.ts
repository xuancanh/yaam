import type { AcpItem } from '../../core/types'

export const failedItem = (i: AcpItem) => i.status === 'failed' || !!i.exitCode
const plural = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many)

/** The ACP tool kind, or a guess from the title for history recorded before kinds were kept. */
function toolKind(item: AcpItem) {
  if (item.tool) return item.tool
  const title = item.text.toLowerCase()
  if (/^(edit|write|apply|patch|create)/.test(title)) return 'edit'
  if (/^(read|view|open)/.test(title)) return 'read'
  if (/^(search|grep|find|glob|list)/.test(title)) return 'search'
  return 'other'
}

/** "Ran 3 commands · 2 edits · Read 4 files", the way a person would recap the turn. */
export function workSummary(items: AcpItem[]) {
  const count = new Map<string, number>()
  for (const item of items) if (item.kind === 'tool') {
    const kind = toolKind(item)
    const key = ['edit', 'delete', 'move'].includes(kind) ? 'edit' : kind
    count.set(key, (count.get(key) ?? 0) + 1)
  }
  const n = (key: string) => count.get(key) ?? 0
  const parts = [
    n('execute') && 'Ran ' + plural(n('execute'), 'command'),
    n('edit') && plural(n('edit'), 'edit'),
    n('read') && 'Read ' + plural(n('read'), 'file'),
    n('search') && plural(n('search'), 'search', 'searches'),
    n('fetch') && plural(n('fetch'), 'web lookup'),
    n('think') + n('other') + n('switch_mode') && plural(n('think') + n('other') + n('switch_mode'), 'tool call'),
  ].filter(Boolean) as string[]
  return parts.length ? parts.join(' · ') : 'Thought'
}
