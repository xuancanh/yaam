// Session flow: a compact timeline of what an agent did (prompts, tool calls,
// replies) from its tailed CLI transcript and its lifecycle hooks. Claude Code
// transcripts and Codex rollouts are both understood; hooks fill in for CLIs
// with no transcript tail and arrive first for those with one, so a step seen
// by both is kept once (matched by call id, or by text for prompts and
// replies). Kept per session in a capped ring with subscribers, outside the
// store (it changes on every transcript line).
import type { HookSignal } from './hook-signals'
import { planFromTool, planProgress } from './plan'
import type { PlanProgress } from './plan'

export type FlowKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'agent' | 'plan' | 'mcp' | 'other'

export interface FlowStep {
  id: string
  at: number
  type: 'prompt' | 'tool' | 'say'
  kind?: FlowKind
  /** tool name as the CLI reports it */
  tool?: string
  label: string
  /** file path for read/edit steps (opens in the Files panel) */
  path?: string
  status?: 'running' | 'ok' | 'error'
  callId?: string
  /** a prompt's or reply's text, longer than the one-line label */
  text?: string
  /** a plan tool's list as it stood after this call */
  plan?: PlanProgress
}

const CAP = 400
const rings = new Map<string, FlowStep[]>()
const subs = new Map<string, Set<() => void>>()
/** sessions with a transcript tail: hook tool events without a call id can't
 *  be matched to the tail's copy there, so they are left to the tail */
const tailed = new Set<string>()
let seq = 0
/** a prompt or reply seen again within this window is the same one */
const SAME_TEXT_MS = 180_000

export function flowFor(id: string): readonly FlowStep[] {
  return rings.get(id) ?? []
}
export function onFlow(id: string, cb: () => void): () => void {
  const set = subs.get(id) ?? new Set()
  set.add(cb)
  subs.set(id, set)
  return () => { set.delete(cb) }
}
export function dropFlow(id: string): void {
  rings.delete(id)
  subs.delete(id)
  tailed.delete(id)
}
export function resetFlows(): void {
  rings.clear()
  subs.clear()
  tailed.clear()
}

const sameText = (a: string, b: string) => {
  const norm = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 160)
  return norm(a) === norm(b)
}

/** Add a step unless the ring already has it: a call with the same id is
 *  merged (its settled status wins), a prompt or reply with the same text
 *  close in time is skipped. Returns whether the ring changed. */
function addStep(ring: FlowStep[], s: Omit<FlowStep, 'id'>): boolean {
  if (s.callId) {
    const i = ring.findLastIndex(x => x.callId === s.callId)
    if (i >= 0) {
      const cur = ring[i]
      const status = cur.status === 'running' ? s.status : cur.status
      if (status === cur.status) return false
      ring[i] = { ...cur, status }
      return true
    }
  }
  if (s.type === 'prompt' || s.type === 'say') {
    const text = s.text ?? s.label
    for (let i = ring.length - 1; i >= Math.max(0, ring.length - 40); i--) {
      const x = ring[i]
      if (x.type === s.type && Math.abs(x.at - s.at) < SAME_TEXT_MS && sameText(x.text ?? x.label, text)) return false
    }
  }
  ring.push({ ...s, id: `f${++seq}` })
  return true
}

function commit(id: string, ring: FlowStep[], changed: boolean) {
  if (ring.length > CAP) ring.splice(0, ring.length - CAP)
  rings.set(id, ring)
  if (changed) for (const cb of subs.get(id) ?? []) cb()
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p
const oneLine = (s: string, n = 120) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** Category + one-line label for a tool call. */
export function describeTool(name: string, input: Record<string, unknown>): { kind: FlowKind; label: string; path?: string; plan?: PlanProgress } {
  const n = name.toLowerCase()
  const path = str(input.file_path) || str(input.path) || str(input.notebook_path)
  if (n.startsWith('mcp__')) {
    const [, server, tool] = name.split('__')
    return { kind: 'mcp', label: `${server} · ${tool ?? ''}` }
  }
  if (['read', 'view', 'ls', 'notebookread'].includes(n)) return { kind: 'read', label: path ? base(path) : name, path: path || undefined }
  if (['edit', 'multiedit', 'write', 'notebookedit', 'str_replace_editor', 'create'].includes(n)) return { kind: 'edit', label: path ? base(path) : name, path: path || undefined }
  if (n === 'apply_patch') {
    const patch = str(input.input) || str(input.patch) || str(input.raw)
    const files = [...patch.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map(m => m[1].trim())
    return { kind: 'edit', label: files.length ? files.map(base).join(', ') : 'apply patch', path: files[0] }
  }
  if (['bash', 'shell', 'local_shell', 'exec_command', 'container.exec'].includes(n)) {
    const cmd = Array.isArray(input.command) ? (input.command as unknown[]).map(String).join(' ') : str(input.command) || str(input.cmd)
    // codex wraps commands as ["bash","-lc","<script>"]
    return { kind: 'run', label: oneLine(cmd.replace(/^(ba|z)?sh -l?c\s+/, '')) || name }
  }
  if (['grep', 'glob', 'search', 'find'].includes(n)) return { kind: 'search', label: oneLine(str(input.pattern) || str(input.query) || name) }
  if (['webfetch', 'websearch', 'web_search', 'fetch'].includes(n)) return { kind: 'web', label: oneLine(str(input.url) || str(input.query) || name) }
  if (['task', 'agent', 'subagent'].includes(n)) return { kind: 'agent', label: oneLine(str(input.description) || str(input.prompt) || 'subagent') }
  if (['todowrite', 'update_plan', 'exitplanmode'].includes(n)) {
    const plan = planProgress(planFromTool(name, input))
    const label = n === 'todowrite' ? 'updated the todo list' : 'updated the plan'
    return { kind: 'plan', label: plan ? `${label} · ${plan.done}/${plan.total}` : label, ...(plan && { plan }) }
  }
  return { kind: 'other', label: name }
}

/** Steps contained in one transcript record, plus results that settle
 *  earlier tool steps (by call id). */
export function stepsFromRecord(rec: Record<string, unknown>): { steps: Omit<FlowStep, 'id'>[]; results: { callId: string; error: boolean }[] } {
  const at = Date.parse(str(rec.timestamp)) || Date.now()
  const steps: Omit<FlowStep, 'id'>[] = []
  const results: { callId: string; error: boolean }[] = []
  // ---- Claude Code ----
  if (rec.type === 'assistant' || rec.type === 'user') {
    const msg = rec.message as { content?: unknown } | undefined
    const content = msg?.content
    if (rec.type === 'user' && typeof content === 'string') {
      if (!rec.isMeta && !/^<(command|local-command|system)/.test(content.trim())) steps.push({ at, type: 'prompt', label: oneLine(content, 160), text: content.trim().slice(0, 2000) })
      return { steps, results }
    }
    for (const b of Array.isArray(content) ? content as Record<string, unknown>[] : []) {
      if (b.type === 'tool_use') {
        const d = describeTool(str(b.name), (b.input ?? {}) as Record<string, unknown>)
        steps.push({ at, type: 'tool', tool: str(b.name), status: 'running', callId: str(b.id), ...d })
      } else if (b.type === 'tool_result') {
        results.push({ callId: str(b.tool_use_id), error: b.is_error === true })
      } else if (b.type === 'text' && rec.type === 'assistant' && str(b.text).trim()) {
        steps.push({ at, type: 'say', label: oneLine(str(b.text), 160), text: str(b.text).trim().slice(0, 2000) })
      } else if (b.type === 'text' && rec.type === 'user' && !rec.isMeta && str(b.text).trim() && !/^<|^\[Request interrupted/.test(str(b.text).trim())) {
        steps.push({ at, type: 'prompt', label: oneLine(str(b.text), 160), text: str(b.text).trim().slice(0, 2000) })
      }
    }
    return { steps, results }
  }
  // ---- Codex rollouts ----
  const p = rec.payload as Record<string, unknown> | undefined
  if (!p) return { steps, results }
  if (rec.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call')) {
    let input: Record<string, unknown> = {}
    const raw = p.arguments ?? p.input ?? p.action
    if (typeof raw === 'string') { try { input = JSON.parse(raw) } catch { input = { input: raw } } } else if (raw && typeof raw === 'object') input = raw as Record<string, unknown>
    const name = str(p.name) || (p.type === 'local_shell_call' ? 'local_shell' : 'tool')
    steps.push({ at, type: 'tool', tool: name, status: 'running', callId: str(p.call_id) || str(p.id), ...describeTool(name, input) })
  } else if (rec.type === 'response_item' && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')) {
    const out = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '')
    results.push({ callId: str(p.call_id), error: /"exit_code":\s*[1-9]|"success":\s*false|^error/i.test(out) })
  } else if (rec.type === 'event_msg' && p.type === 'user_message' && str(p.message).trim()) {
    steps.push({ at, type: 'prompt', label: oneLine(str(p.message), 160), text: str(p.message).trim().slice(0, 2000) })
  } else if (rec.type === 'event_msg' && p.type === 'agent_message' && str(p.message).trim()) {
    steps.push({ at, type: 'say', label: oneLine(str(p.message), 160), text: str(p.message).trim().slice(0, 2000) })
  }
  return { steps, results }
}

/** Fold parsed transcript records into a session's flow ring. */
export function ingestFlow(id: string, records: Record<string, unknown>[]): void {
  if (!records.length) return
  tailed.add(id)
  const ring = rings.get(id) ?? []
  let changed = false
  for (const rec of records) {
    const { steps, results } = stepsFromRecord(rec)
    for (const s of steps) if (addStep(ring, s)) changed = true
    for (const r of results) {
      for (let i = ring.length - 1; i >= 0; i--) {
        if (ring[i].callId === r.callId) { ring[i] = { ...ring[i], status: r.error ? 'error' : 'ok' }; changed = true; break }
      }
    }
  }
  commit(id, ring, changed)
}

/** Fold one lifecycle-hook signal into a session's flow ring: the prompt it
 *  carries, the tool call it announces or settles, and the final reply. */
export function ingestHookSignal(id: string, sig: HookSignal, at = Date.now()): void {
  const ring = rings.get(id) ?? []
  let changed = false
  if (sig.kind === 'turn-start' && sig.prompt) {
    changed = addStep(ring, { at, type: 'prompt', label: oneLine(sig.prompt, 160), text: sig.prompt.trim().slice(0, 2000) })
  } else if (sig.kind === 'turn-end' && sig.message) {
    changed = addStep(ring, { at, type: 'say', label: oneLine(sig.message, 160), text: sig.message.trim().slice(0, 2000) })
  } else if (sig.kind === 'activity' && sig.tool) {
    if (!sig.callId && tailed.has(id)) return
    const call = { at, type: 'tool' as const, tool: sig.tool, callId: sig.callId, ...describeTool(sig.tool, sig.input ?? {}) }
    if (sig.phase === 'post') {
      // settle the call the pre event announced; record it whole if that was missed
      const i = sig.callId
        ? ring.findLastIndex(s => s.callId === sig.callId)
        : ring.findLastIndex(s => s.type === 'tool' && s.tool === sig.tool && s.status === 'running')
      if (i >= 0) {
        const status = sig.error ? 'error' : 'ok'
        if (ring[i].status !== status) { ring[i] = { ...ring[i], status }; changed = true }
      } else changed = addStep(ring, { ...call, status: sig.error ? 'error' : 'ok' })
    } else changed = addStep(ring, { ...call, status: 'running' })
  }
  commit(id, ring, changed)
}

/** Headline numbers for the flow header. */
export function flowStats(steps: readonly FlowStep[]): { tools: number; errors: number; files: number; byKind: Partial<Record<FlowKind, number>> } {
  const byKind: Partial<Record<FlowKind, number>> = {}
  const files = new Set<string>()
  let tools = 0, errors = 0
  for (const s of steps) {
    if (s.type !== 'tool') continue
    tools++
    if (s.status === 'error') errors++
    if (s.kind) byKind[s.kind] = (byKind[s.kind] ?? 0) + 1
    if (s.kind === 'edit' && s.path) files.add(s.path)
  }
  return { tools, errors, files: files.size, byKind }
}
