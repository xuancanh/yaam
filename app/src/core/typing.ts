// When you last typed into each session (terminal keystrokes, the GUI
// composer). Automated senders read it to hold a message while you are mid
// sentence instead of typing over you. Pure and in memory.
const last = new Map<string, number>()

export function noteTyping(id: string, now = Date.now()) {
  last.set(id, now)
}

export const lastTypedAt = (id: string): number | undefined => last.get(id)

export function forgetTyping(id?: string) {
  if (id) last.delete(id)
  else last.clear()
}
