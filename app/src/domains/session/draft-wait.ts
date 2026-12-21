// Hold an automated message (Master, a watcher, another session) while you
// are typing in the target session, then deliver it. You count as typing for
// a few seconds after a keystroke, or for longer while an unsent draft sits in
// the composer or terminal line. The wait is bounded so nothing stalls forever.
import { lastTypedAt } from '../../core/typing'
import { terminalHasDraft } from '../../core/terminals'
import { useAppStore } from '../../core/store'

const ACTIVE_MS = 4000
const DRAFT_MS = 60_000

function hasDraft(id: string): boolean {
  const agent = useAppStore.getState().agents.find(a => a.id === id)
  if (agent?.acp) return !!agent.acpDraft?.trim()
  return terminalHasDraft(id)
}

/** True while the user is typing into `id`. */
export function isUserTyping(id: string, now = Date.now(), draft = hasDraft(id)): boolean {
  const at = lastTypedAt(id)
  if (at == null) return false
  const age = now - at
  return age < ACTIVE_MS || (draft && age < DRAFT_MS)
}

/** Resolve once the user is not typing into `id` (or after `maxMs`). */
export async function whenNotTyping(id: string, opts: { maxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; draft?: () => boolean } = {}): Promise<void> {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const start = now()
  const max = opts.maxMs ?? 120_000
  while (isUserTyping(id, now(), opts.draft ? opts.draft() : hasDraft(id)) && now() - start < max) await sleep(500)
}
