import { guiSandboxStatus } from '../session/sandbox'
import type { AcpItem, Agent } from '../../core/types'
import { childRunning, childStep, childTree } from '../session/child-sessions'
import { threadChildren } from '../session/child-view'

export type PublicItem = Pick<AcpItem, 'id' | 'kind' | 'text' | 'status' | 'exitCode' | 'draftLength' | 'hadContext' | 'retryOf' | 'authRequired' | 'tool' | 'at' | 'phase' | 'severity' | 'files' | 'ms' | 'usage'>
  & { children?: { name: string; status: string; tools?: { name: string; status: string }[]; report?: string }[] }

/** What the phone sees of one thread item: no thinking, bounded fields. */
export function publicItem(item: AcpItem, maxText: number): PublicItem {
  const { id, kind, text, status, exitCode, children, draftLength, hadContext, retryOf, authRequired, tool, at, phase, severity, files, ms, usage } = item
  return { id, kind, draftLength, hadContext, retryOf, authRequired, text: text.slice(-maxText), status: status?.slice(0, 80), exitCode,
    ...(tool && { tool: tool.slice(0, 24) }), ...(at && { at }), ...(phase && { phase }), ...(severity && { severity }),
    ...(files?.length && { files: files.slice(0, 8).map(f => ({ path: f.path.slice(-300), add: f.add, del: f.del })) }),
    ...(ms != null && { ms }), ...(usage?.total && { usage: { total: usage.total } }),
    children: children?.slice(0, 6).map(c => ({ name: c.name.slice(0, 190), status: c.status.slice(0, 40), tools: c.tools?.slice(-4).map(t => ({ name: t.name.slice(0, 90), status: t.status.slice(0, 40) })),
      ...(c.report && { report: c.report.slice(-2000) }) })) }
}

function recentItems(feed: AcpItem[], desktopClipped = false) {
  const items: PublicItem[] = []
  let remaining = 24_000
  let clipped = false
  for (let i = feed.length - 1; i >= 0; i--) {
    const { id, kind, text } = feed[i]
    // a subagent's own steps show under it, in the subagent list
    if (kind === 'thought' || feed[i].parent) continue
    if (items.length >= 40 || remaining <= 0) { clipped = true; break }
    if (text.length > remaining) clipped = true
    if (kind === 'user' && text.length > remaining) {
      for (const entry of items) if (entry.retryOf === id) delete entry.retryOf
    }
    items.push(publicItem(feed[i], remaining))
    remaining -= text.length
  }
  return { items: items.reverse(), clipped, desktopClipped }
}

/** The thread's subagents for the phone: what each is and does, and its last steps. */
function subagents(a: Agent) {
  const tree = childTree(threadChildren(a)).slice(0, 16)
  if (!tree.length) return undefined
  return tree.map(({ child: c, depth }) => ({
    id: c.id.slice(0, 200), name: c.name.slice(0, 190), status: c.status.slice(0, 40), depth, running: childRunning(c),
    ...((c.role || c.model) && { meta: [c.role, c.model].filter(Boolean).join(' · ').slice(0, 160) }),
    ...(childStep(c) && { step: childStep(c)!.slice(0, 200) }),
    ...(c.startedAt && { startedAt: c.startedAt }), ...(c.endedAt && { endedAt: c.endedAt }),
    recent: c.feed.filter(i => i.kind !== 'thought').slice(-8).map(i => publicItem(i, 600)),
    ...(c.report && { report: c.report.slice(-2000) }),
  }))
}

export function guiSnapshot(a: Agent, watching: boolean) {
  const sandbox = guiSandboxStatus(a)
  const live = a.acpLive
  const running = a.status === 'running' || a.status === 'needs'
  const settings = watching ? [live?.model, ...live?.controls?.filter(c => c.reasoning) ?? []].flatMap(o => {
    if (!o || o.options.length < 2 || o.options.length > 150 || o.id.length > 120 || o.current.length > 240 ||
      o.options.some(v => v.value.length > 240 || !v.value)) return []
    return [{ id: o.id, label: o.reasoning ? 'Reasoning' : 'Model', current: o.current,
      options: o.options.map(v => ({ name: v.name.slice(0, 120), value: v.value })) }]
  }).slice(0, 2) : []
  const pending = live?.pending ?? []
  const head = pending[0]
  // A clipped permission prompt could change the meaning of a command.
  // Never allow granting a request the phone cannot show in full.
  const decision = head && head.proposal !== null && head.question.length <= 2048 && (head.detail?.length ?? 0) <= 4096
    && head.options.length <= 12 && head.options.every(o => o.label.length <= 160)
    ? {
        question: head.question, detail: head.detail, ...(head.from && { from: head.from.slice(0, 120) }),
        hasProposal: !!head.proposal,
        // Small edits travel with the request so the phone can review them inline.
        proposal: head.proposal && JSON.stringify(head.proposal).length <= 16_000 ? head.proposal : undefined,
        options: head.options.filter(o => o.kind === 'allow_once' || o.kind === 'reject_once')
          .map(({ num, label, kind }) => ({ num, label, kind })),
      }
    : undefined
  return {
    connection: live?.connection,
    canSteer: !!(running && (a.typeId === 'codex-app-server' || live?.steering) && live?.busy && live.turnId != null && !pending.length && !live.cancelling),
    commands: watching ? live?.commands?.slice(0, 100).map(c => ({ name: c.name, description: c.description.slice(0, 120) })) : undefined,
    usage: watching ? live?.usage : undefined,
    settings: settings.length ? settings : undefined,
    changingModel: !!live?.changingModel,
    controls: live?.controls?.map(o => [o.label || o.id, o.options.find(v => v.value === o.current)?.name ?? o.current].join(' · ')),
    turnId: live?.turnId,
    images: !!live?.images,
    failed: !live?.busy && a.acpFeed?.at(-1)?.kind === 'error',
    ready: running && !!live?.ready && !!live.connection,
    busy: !!live?.busy,
    cancelling: !!live?.cancelling,
    queued: live?.queue?.length ?? 0,
    interrupted: live?.interruptedQueue?.length ?? 0,
    paused: !!live?.queuePaused,
    canResume: !running && !!(a.acpCanResume && a.cliSessionId && a.cmd),
    model: live?.model?.current?.slice(0, 120),
    sandbox: sandbox.active,
    sandboxLabel: sandbox.label,
    error: watching ? live?.error?.slice(0, 512) ?? (a.status === 'error' ? 'Check the agent setup and sign-in on desktop.' : undefined) : undefined,
    pending: pending.length,
    requestId: typeof head?.requestId === 'number' ? head.requestId : undefined,
    sending: !!head?.sending,
    decision: watching ? decision : undefined,
    canSend: !!live?.ready && !live.busy && !pending.length && !live.changingModel
      && !live.cancelling && !live.sendingQueued && !live.queue?.length,
    history: watching ? recentItems(a.acpFeed ?? [], a.acpHistoryClipped) : undefined,
    subagents: watching ? subagents(a) : undefined,
  }
}

export type RemoteGui = ReturnType<typeof guiSnapshot>
export type GuiAction =
  | { action: 'configure'; option: string; value: string; previous: string; model?: string }
  | { action: 'review'; path: string; root: string; staged: boolean; side: 'new' | 'old'; line: number; code: string; text: string }
  | { action: 'send' | 'steer'; text: string; photos?: string[] } | { action: 'interrupt'; text: string } | { action: 'cancel' | 'resume' }
  | { action: 'answer'; requestId: number; choice: number | 'deny' }
export type GuiCommand = GuiAction & {
  workspace: string
  id: string
  connection?: string
  turnId?: number
}
