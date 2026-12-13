// One reading of "what is this session doing, and does it need me?", shared by
// tabs, pane headers and the run list so they never disagree.
import type { Agent } from './types'
import { RESPONDING_COLOR, STATUS_META } from './data'

export type SessionStateKey = 'draft' | 'starting' | 'working' | 'needs' | 'done' | 'ready' | 'running' | 'stopped' | 'failed'
export interface SessionState { key: SessionStateKey; label: string; color: string; pulse: boolean }

const DONE_COLOR = '#3DDC97'
const QUIET = '#8B93A1'

export function sessionState(a: Pick<Agent, 'status' | 'attention' | 'responding' | 'acp' | 'acpLive' | 'guiDraft' | 'kind'>): SessionState {
  if (a.guiDraft) return { key: 'draft', label: 'Draft', color: QUIET, pulse: false }
  if (a.status === 'error') return { key: 'failed', label: 'Failed', color: STATUS_META.error.color, pulse: false }
  if (a.status === 'needs') return { key: 'needs', label: 'Needs you', color: STATUS_META.needs.color, pulse: true }
  const live = a.status === 'running'
  if (live && (a.responding || a.acpLive?.busy)) return { key: 'working', label: 'Working', color: RESPONDING_COLOR, pulse: true }
  if (a.attention) return { key: 'done', label: 'Done', color: DONE_COLOR, pulse: true }
  if (live && a.acp && !a.acpLive?.ready) return { key: 'starting', label: 'Starting', color: QUIET, pulse: false }
  if (live && a.acp) return { key: 'ready', label: 'Ready', color: DONE_COLOR, pulse: false }
  if (live) return { key: 'running', label: 'Running', color: STATUS_META.running.color, pulse: false }
  return { key: 'stopped', label: a.acp ? 'Ended' : 'Paused', color: STATUS_META.idle.color, pulse: false }
}
