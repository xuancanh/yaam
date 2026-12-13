// Watched pull requests: every two minutes, read the PR of each watching GUI
// session and wake its agent once per new reason (a different set of failed
// checks, or a request for changes). Stops when the PR merges or closes.
import type { AppState } from '../../core/types'
import { dispatch, useAppStore } from '../../core/store'
import { githubPr, isTauri } from '../../core/native'
import { prWakeReason } from './pr-state'

const EVERY = 120_000
const lastWake = new Map<string, string>()

function watching(s: AppState) {
  return s.agents.filter(a => a.prWatch && a.acp && !a.archived && a.cwd && (a.status === 'running' || a.status === 'needs'))
}

async function check(id: string, send: (id: string, text: string) => Promise<void>) {
  const s = useAppStore.getState()
  const a = s.agents.find(x => x.id === id)
  if (!a?.prWatch || !a.cwd) return
  const pr = await githubPr(a.cwd, s.settings.shell || 'zsh').catch(() => undefined)
  if (!pr) return
  if (pr.state !== 'OPEN') {
    dispatch(st => ({ ...st, agents: st.agents.map(x => x.id === id ? { ...x, prWatch: undefined } : x) }))
    return
  }
  const wake = prWakeReason(pr)
  if (!wake || lastWake.get(id) === wake.key) return
  const now = useAppStore.getState().agents.find(x => x.id === id)
  // An agent mid-turn hears about it on the next check instead.
  if (!now?.acpLive?.ready || now.acpLive.busy || now.guiDraft) return
  lastWake.set(id, wake.key)
  await send(id, wake.prompt).catch(() => lastWake.delete(id))
}

/** Keep one poller per watching session; returns a stop function. */
export function startPrWatch(send: (id: string, text: string) => Promise<void>): () => void {
  if (!isTauri) return () => {}
  const timers = new Map<string, ReturnType<typeof setInterval>>()
  const sync = (s: AppState) => {
    const ids = new Set(watching(s).map(a => a.id))
    for (const [id, t] of timers) if (!ids.has(id)) { clearInterval(t); timers.delete(id) }
    for (const id of ids) if (!timers.has(id)) {
      void check(id, send)
      timers.set(id, setInterval(() => void check(id, send), EVERY))
    }
  }
  sync(useAppStore.getState())
  const off = useAppStore.subscribe((s, prev) => { if (s.agents !== prev.agents) sync(s) })
  return () => { off(); for (const t of timers.values()) clearInterval(t); timers.clear() }
}
