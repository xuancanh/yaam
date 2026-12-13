import type { Agent } from '../../core/types'

// A stopped peer can no longer vouch for an attachment, and an interrupted
// write might already have reached it. Keep the user's words for review only.
export function interruptedQueue(live: Agent['acpLive']) {
  if (!live?.queue?.length) return live?.interruptedQueue
  return [...(live.interruptedQueue ?? []), ...live.queue.map((value, index) => ({
    text: typeof value === 'string' ? value : value.text,
    hadContext: typeof value !== 'string' && !!value.attachments.length,
    uncertain: index === 0 && !!live.sendingQueued,
  }))]
}
