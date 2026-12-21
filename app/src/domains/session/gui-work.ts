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
    // Codex parses one command into several reads and searches.
    if (item.actions?.length) {
      for (const a of item.actions) {
        const key = a.type === 'read' ? 'read' : 'search'
        count.set(key, (count.get(key) ?? 0) + 1)
      }
      continue
    }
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

/** "12s", "1m 12s", "1h 3m". */
export function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return s + 's'
  if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's'
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm'
}

/** The line that closes a turn: how long it worked, or why it stopped. */
export function turnEndLabel(text: string, started?: number, ended?: number) {
  const took = started != null && ended != null && ended >= started ? duration(ended - started) : undefined
  if (text === 'Turn finished') return took ? 'Worked for ' + took : 'Done'
  return took ? text[0].toUpperCase() + text.slice(1) + ' after ' + took : text
}
