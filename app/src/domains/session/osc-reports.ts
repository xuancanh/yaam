// Status and resume reports a program prints into its terminal (OSC 7501 and
// OSC 7577, the protocols Herdr defined), so agents that already report to
// Herdr light up in YAAM too. 7501 is a plain state: authoritative for the
// session it comes from, like Claude's hooks. 7577 names a command YAAM may run
// later, so Rust checks its signature against the session's OSC7577_TOKEN.
import { dispatch } from '../../core/store'
import { reportProgress } from './session-progress'
import type { Agent } from '../../core/types'
import { reportState } from './worker-contract'
import type { WorkerDeps } from './worker-contract'

export interface StatusReport {
  state: string
  /** a child record (a dialog inside the program); empty for the program itself */
  id: string
  kind?: string
  progress?: number
  app?: string
  title?: string
  msg?: string
}

function b64(text: string): string {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0)))
  } catch {
    return ''
  }
}

/** Parse one OSC 7501 body: `state=working:id=..:kind=..:title=<b64>:msg=<b64>`. */
export function parseStatus(body: string): StatusReport | undefined {
  const fields = new Map<string, string>()
  for (const pair of body.split(':')) {
    const at = pair.indexOf('=')
    if (at > 0) fields.set(pair.slice(0, at), pair.slice(at + 1))
  }
  const state = fields.get('state') ?? ''
  if (!['idle', 'working', 'done', 'blocked', 'error', 'clear'].includes(state)) return
  const progress = Number(fields.get('progress'))
  return {
    state, id: fields.get('id') ?? '',
    ...(fields.get('kind') && { kind: fields.get('kind') }),
    ...(Number.isInteger(progress) && progress >= 0 && progress <= 100 && { progress }),
    ...(fields.get('app') && { app: fields.get('app') }),
    ...(fields.get('title') && { title: b64(fields.get('title')!).slice(0, 200) }),
    ...(fields.get('msg') && { msg: b64(fields.get('msg')!).slice(0, 300) }),
  }
}

const KIND: Record<string, string> = { permission: 'Waiting for your approval', question: 'Waiting for your answer', auth: 'Waiting for you to sign in' }

/** Apply one status report to its session. A child record only counts when it
 *  blocks (a trust dialog before the program reports for itself). */
export function applyStatus(deps: WorkerDeps, agent: Agent, r: StatusReport) {
  if (r.state === 'clear') return
  if (!r.id && r.progress != null) reportProgress(agent.id, r.progress)
  if (r.id && r.state !== 'blocked') return
  const note = r.msg || r.title || (r.state === 'blocked' ? KIND[r.kind ?? ''] : undefined)
  const state = r.state === 'error' ? 'idle' : r.state
  reportState(deps, agent, { state, message: r.state === 'error' ? `Error${note ? ': ' + note : ''}` : note })
}

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** The shell command for a verified resume report, run in the session's folder. */
export function resumeCommand(argv: string[], cwd: string | undefined, sessionCwd: string | undefined): string {
  const cmd = argv.map(quote).join(' ')
  return cwd && cwd !== sessionCwd ? `cd ${quote(cwd)} && ${cmd}` : cmd
}

export interface OscDeps extends WorkerDeps {
  verifyResume: (id: string, body: string) => Promise<{ clear: boolean; argv: string[]; cwd?: string | null } | null>
}

/** Handle one OSC report from a session's terminal. */
export function handleOsc(deps: OscDeps, id: string, code: number, body: string) {
  const agent = deps.stateRef.current.agents.find(a => a.id === id && !a.archived)
  if (!agent || agent.acp) return
  if (code === 7501) {
    const r = parseStatus(body)
    if (r) applyStatus(deps, agent, r)
    return
  }
  if (code === 7577) {
    void deps.verifyResume(id, body).then(r => {
      if (!r) return
      const reportedResume = r.clear ? undefined : resumeCommand(r.argv, r.cwd ?? undefined, agent.cwd)
      dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id ? { ...a, reportedResume } : a) }))
    })
  }
}
