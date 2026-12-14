// Pure snapshot builder for the remote companion: distills AppState into the
// JSON the mobile app renders — sessions (with a terminal tail), the full
// task board (with watcher chats), chat conversations, and every approval
// answerable from the desktop. Sizes are capped so the LAN payload stays
// small even for long-running fleets.
import type { Agent, AppState, BuildResult, BuildUI, Escalation, Message, RouteEntry, SessionRun } from '../../core/types'
import { guiSnapshot, type RemoteGui } from './gui-snapshot'
import { hasCreds } from '../../llm/client'
import type { FlowStep } from '../session/session-flow'

/** One transcript step for the phone's structured session view. */
export type RemoteFlowStep = Pick<FlowStep, 'id' | 'at' | 'type' | 'kind' | 'tool' | 'label' | 'path' | 'status'>

/** One ask in a session and how it ended (the desktop's run ledger, clipped). */
export interface RemoteRun {
  id: string
  ask: string
  status: SessionRun['status']
  startedAt: number
  endedAt?: number
  steps?: number
  errors?: number
  files?: number
  cost?: number
  result?: string
}

export interface RemoteApproval {
  /** routes the command back: 'master' → resolveToolApproval, 'chat' → approveChatTool */
  kind: 'master' | 'chat'
  id: string
  agentId: string
  label: string
  detail: string
}

export interface RemoteMsg {
  id: string
  role: string
  text: string
  at: number
  approval?: string
  /** assistant quick-reply chips — tapping one sends it as the user (chat_reply) */
  suggestions?: string[]
  /** the user's 👍/👎 on this assistant reply (chat_rate) */
  feedback?: string
  /** Master message shape, when this is from the orchestrator conversation. */
  delegationInterrupted?: boolean
  kind?: Message['kind']
  thinking?: string
  routes?: RouteEntry[]
  esc?: Escalation
  escFor?: string
  build?: BuildResult
  buildUI?: BuildUI
}

export interface RemoteSnapshot {
  ts: number
  workspace: string
  /** active workspace id + the full list, so the phone can switch (the
   *  desktop and every paired device share ONE active workspace) */
  workspaceId: string
  /** windowed = open in its own OS window; switching reclaims it into main */
  workspaces: { id: string; name: string; windowed?: boolean }[]
  sessions: {
    id: string
    name: string
    status: string
    task: string
    summary: string
    nextAction: string
    actionNeeded: string
    /** unseen finished/needs-action event — groups with "needs you" in triage */
    attention: boolean
    cost: number
    kind: string
    repo: string
    /** working folder — the mobile files/git browsing root */
    cwd: string
    /** serialized ANSI terminal buffer (xterm serialize addon) — the mobile
     *  app replays it into its own xterm for pixel-faithful rendering */
    term: string
    /** source terminal width, so the replay uses the same column count */
    cols: number
    /** source terminal height; a phone mirroring the desktop layout (instead
     *  of resizing the PTY to itself) needs both dimensions */
    rows?: number
    /** a full-screen TUI or mouse-reporting app: a phone drag must ask the app
     *  to scroll (session_scroll) rather than scroll local scrollback */
    appScroll?: 'mouse' | 'keys'
    /** structured timeline (prompts, tool calls, replies) from the CLI
     *  transcript: only for sessions a phone is viewing, absent otherwise */
    flow?: RemoteFlowStep[]
    gui?: RemoteGui
    /** the newest asks, oldest first: what was asked and how each ended */
    runs?: RemoteRun[]
    /** what a working session is doing right now, in a few words */
    now?: string
  }[]
  tasks: {
    id: string
    title: string
    col: string
    watcherNote: string
    watcherNext: string
    awaitingUser: boolean
    description: string
    criteria: string[]
    chat: RemoteMsg[]
  }[]
  /** durable chat identities (non-archived) — conversations group under them */
  durables: {
    id: string
    name: string
    color: string
    role: string
    builtin: boolean
  }[]
  chats: {
    id: string
    name: string
    model: string
    /** this conversation's own file-tool root */
    cwd: string
    /** owning durable agent (unclaimed/legacy chats fall to the built-in one) */
    durableAgentId: string
    pinned: boolean
    /** a turn is streaming right now */
    busy: boolean
    /** last user/assistant message time, for recency sorting */
    lastAt: number
    msgs: RemoteMsg[]
  }[]
  /** the Master orchestrator conversation for the active workspace — the mobile
   *  app's default view, kept in step with the desktop sidebar */
  master: {
    busy: boolean
    /** an LLM brain is configured (masterEnabled + credentials) */
    brain: boolean
    msgs: RemoteMsg[]
  }
  approvals: RemoteApproval[]
}

const MSG_CAP = 30
const TASK_CAP = 60
const TEXT_CAP = 4000

const clip = (s: string) => (s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}…` : s)

/** Flatten one Master message to plain text the mobile chat can render. Master
 *  messages carry structured route/escalation/build payloads; distill each to a
 *  readable line, falling back to the message's own text. */
export function masterMsgText(m: Message): string {
  if (m.text?.trim()) return m.text
  if (m.kind === 'escalate' && m.esc) {
    return `⚠ ${m.esc.name} needs input: ${m.esc.reason}` + (m.esc.resolved ? ` — ${m.esc.decision ?? 'resolved'}` : '')
  }
  if (m.kind === 'route' && m.routes?.length) {
    return `Routed: ${m.routes.map(r => `${r.name} · ${r.action}`).join(', ')}`
  }
  if (m.kind === 'build' && m.build) return `${m.build.title} — ${m.build.detail}`
  if (m.kind === 'buildui') return 'Built a view'
  return ''
}

const FLOW_CAP = 150
const RUNS_CAP = 8
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const remoteRuns = (runs: readonly SessionRun[]): RemoteRun[] => runs.slice(-RUNS_CAP).map(r => ({
  id: r.id, ask: cut(r.ask, 300), status: r.status, startedAt: r.startedAt,
  ...(r.endedAt && { endedAt: r.endedAt }), ...(r.steps && { steps: r.steps }), ...(r.errors && { errors: r.errors }),
  ...(r.files?.length && { files: r.files.length }), ...(r.cost && { cost: r.cost }),
  ...(r.result && { result: cut(r.result, 600) }),
}))

// The snapshot is rebuilt on every throttled store change while a phone is
// connected (and for the push-alert check). Most transcripts are unchanged
// between builds, so their projected rows are cached by array identity, and
// only a tail is ever walked: filtering whole chat logs, and mapping every
// Master message before slicing, scaled with history length.
const chatRows = new WeakMap<readonly unknown[], unknown>()
function cachedRows<T, R>(src: readonly T[], build: (src: readonly T[]) => R): R {
  const hit = chatRows.get(src)
  if (hit !== undefined) return hit as R
  const out = build(src)
  chatRows.set(src, out)
  return out
}

/** The last `n` items matching `keep`, in order, walking from the end. */
function lastMatching<T>(src: readonly T[], n: number, keep: (x: T) => boolean): T[] {
  const out: T[] = []
  for (let i = src.length - 1; i >= 0 && out.length < n; i--) if (keep(src[i])) out.push(src[i])
  return out.reverse()
}

export function buildRemoteSnapshot(
  s: AppState,
  readTerm: (id: string) => { data: string; cols: number; rows?: number; appScroll?: 'mouse' | 'keys' } = () => ({ data: '', cols: 80 }),
  readFlow: (id: string) => readonly FlowStep[] | null = () => null,
  watchingGui: (id: string) => boolean = () => false,
  liveStep: (a: Agent) => string = () => '',
): RemoteSnapshot {
  // scope to the ACTIVE workspace — tasks already are (workspaceData holds the
  // rest), and showing a different world than the desktop reads as "not synced"
  const live = s.agents.filter(a => !a.archived && (a.workspaceId ?? s.activeWorkspace) === s.activeWorkspace)
  const approvals: RemoteApproval[] = s.pendingToolApprovals.map(pa => ({
    kind: 'master' as const,
    id: pa.id,
    agentId: '',
    label: `Master wants "${pa.toolId}"`,
    detail: 'Ask-first tool call from the Master agent.',
  }))
  for (const a of live) {
    for (const m of a.chatLog ?? []) {
      if (m.approval === 'pending') {
        approvals.push({
          kind: 'chat',
          id: m.id,
          agentId: a.id,
          label: `${a.name} wants to run a tool`,
          detail: clip(m.text).slice(0, 400),
        })
      }
    }
  }
  // conversations hang off durable agents; unclaimed ones (legacy chats,
  // archived agents' conversations) fall to the built-in generic agent —
  // the same grouping rule the desktop chat sidebar uses
  const durables = (s.durableAgents ?? []).filter(d => !d.archived)
  const fallbackDurable = durables.find(d => d.builtin)?.id ?? 'agent-default'
  const durableOf = (a: (typeof live)[number]) =>
    (durables.some(d => d.id === a.durableAgentId) ? a.durableAgentId! : fallbackDurable)
  const lastChatAt = (a: (typeof live)[number]) =>
    lastMatching(a.chatLog ?? [], 1, m => m.role === 'user' || m.role === 'assistant')[0]?.at ?? 0
  return {
    ts: Date.now(),
    workspace: s.workspaces.find(w => w.id === s.activeWorkspace)?.name ?? 'yaam',
    workspaceId: s.activeWorkspace,
    // a detached workspace lives in its own OS window; switching to it from
    // the phone RECLAIMS it (the satellite closes and hands its state back),
    // so it stays selectable — flagged so the phone can hint at that
    workspaces: s.workspaces.map(w => ({
      id: w.id, name: w.name,
      ...((s.detachedWorkspaces ?? []).includes(w.id) ? { windowed: true } : {}),
    })),
    sessions: live
      .filter(a => a.kind !== 'chat')
      .map(a => ({
        id: a.id,
        name: a.name,
        status: a.status,
        task: a.task ?? '',
        summary: a.summary ?? '',
        nextAction: a.nextAction ?? '',
        actionNeeded: a.acp ? a.acpLive?.pending?.[0]?.question.slice(0, 240) ?? '' : a.actionNeeded ?? '',
        attention: Boolean(a.attention),
        cost: a.cost,
        kind: a.kind ?? 'real',
        repo: a.repo,
        cwd: a.worktree?.workdir ?? a.cwd ?? '',
        ...(a.runs?.length ? { runs: cachedRows(a.runs, remoteRuns) } : {}),
        ...(() => { const now = a.runs?.at(-1)?.status === 'running' ? liveStep(a) : ''; return now ? { now: cut(now, 160) } : {} })(),
        ...(() => {
          if (a.acp) return { term: '', cols: 80, gui: guiSnapshot(a, watchingGui(a.id)) }
          const t = readTerm(a.id)
          return { term: t.data, cols: t.cols, ...(t.rows ? { rows: t.rows } : {}), ...(t.appScroll ? { appScroll: t.appScroll } : {}) }
        })(),
        ...(() => {
          if (a.acp) return {}
          const f = readFlow(a.id)
          if (!f) return {}
          return {
            flow: f.slice(-FLOW_CAP).map(x => ({
              id: x.id, at: x.at, type: x.type, kind: x.kind, tool: x.tool, label: x.label, path: x.path, status: x.status,
            })),
          }
        })(),
      })),
    tasks: s.tasks
      .filter(t => !t.archived)
      .slice(-TASK_CAP)
      .map(t => ({
        id: t.id,
        title: t.title,
        col: t.col,
        watcherNote: t.watcherNote ?? '',
        watcherNext: t.watcherNext ?? '',
        awaitingUser: Boolean(t.awaitingUser),
        description: clip(t.description ?? ''),
        criteria: t.criteria ?? [],
        chat: cachedRows(t.chat ?? [], c => c.slice(-MSG_CAP).map(m => ({ id: m.id, role: m.role, text: clip(m.text), at: m.at }))),
      })),
    durables: durables.map(d => ({
      id: d.id,
      name: d.name,
      color: d.color,
      role: d.role ?? '',
      builtin: Boolean(d.builtin),
    })),
    chats: live
      .filter(a => a.kind === 'chat')
      .map(a => ({
        id: a.id,
        name: a.name,
        model: a.chatModel ?? a.model,
        cwd: a.cwd ?? '',
        durableAgentId: durableOf(a),
        pinned: Boolean(a.chatPinned),
        busy: a.status === 'running',
        lastAt: lastChatAt(a),
        msgs: cachedRows(a.chatLog ?? [], log => lastMatching(log, MSG_CAP, m => m.role !== 'thinking')
          .map(m => ({ id: m.id, role: m.role, text: clip(m.text), at: m.at, approval: m.approval, suggestions: m.suggestions, feedback: m.feedback }))),
      })),
    master: {
      busy: Boolean(s.masterBusy),
      brain: Boolean(s.settings.masterEnabled && hasCreds(s.settings)),
      msgs: cachedRows(s.messages, all => lastMatching(all, MSG_CAP, m => !!m.text || m.kind !== 'text')
        .map(m => ({
          id: m.id,
          role: m.role === 'you' ? 'user' : 'assistant',
          text: clip(m.text ?? ''),
          at: 0,
          kind: m.kind,
          delegationInterrupted: m.guiDelegation?.state === 'interrupted' || undefined,
          thinking: m.thinking ? clip(m.thinking) : undefined,
          routes: m.routes,
          esc: m.esc,
          escFor: m.escFor,
          build: m.build,
          buildUI: m.buildUI,
        }))
        // clip() can't empty a non-empty text, so the pre-filter matches
        .filter(m => m.text || m.kind !== 'text')),
    },
    approvals,
  }
}
