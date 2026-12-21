// What a step is, from whichever agent sent it. Agents describe the same
// work very differently (Codex parses its commands, agy writes a one-line
// summary, Pi sends a bare tool name and puts the arguments in rawInput), so
// this turns each update into one shape the thread can render: a readable
// title, the files it touched, the lines it changed, the heading of a thought.
import { lineDiff } from '../../components/ProposedChanges'
import type { AcpItem, GuiMeter } from '../../core/types'

type Rec = Record<string, unknown>
const str = (v: unknown): string => typeof v === 'string' ? v : ''
const rec = (v: unknown): Rec => v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {}
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + '…' : s
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** The heading a thought opens or moves on with: Codex summary parts and
 *  Gemini thoughts lead with a **bold** line, agy with a markdown heading.
 *  The newest one is what the agent is doing now. */
export function thoughtTitle(text: string): string | undefined {
  let title: string | undefined
  for (const line of text.split('\n')) {
    const m = /^\s*(?:\*\*(.+?)\*\*|#{1,4}\s+(.+?))\s*:?\s*$/.exec(line)
    if (m) title = (m[1] ?? m[2]).trim()
  }
  if (!title) {
    // "**Subject** rest of the sentence" on the first line
    const lead = /^\s*\*\*(.+?)\*\*/.exec(text)
    if (lead) title = lead[1].trim()
  }
  return title ? clip(title.replace(/[*_`]/g, ''), 120) : undefined
}

/** The command line a step ran, without the shell wrapper. */
function commandOf(input: Rec): string {
  const c = input.command ?? input.cmd ?? input.CommandLine ?? input.commandLine
  return Array.isArray(c) ? c.map(str).join(' ') : str(c)
}

const BARE = /^[a-z_][\w-]{0,31}$/i

/** A readable title. Agents that name the tool ("read", "bash", "run_command")
 *  get one built from its input, the way their terminal shows it. */
export function stepTitle(update: Rec): { title: string; command?: string } {
  const title = str(update.title).trim()
  const input = { ...rec(update.args), ...rec(update.rawInput) }
  const command = commandOf(input)
  // agy writes a summary of each step ("List files and read README").
  const summary = str(input.toolSummary) || (command ? str(input.description) : '')
  if (summary) return { title: clip(summary, 200), ...(command && { command: clip(command, 2000) }) }
  const bare = !title || BARE.test(title) || title === str(update.name)
  if (!bare) return { title, ...(command && command !== title && { command: clip(command, 2000) }) }
  const path = str(input.file_path) || str(input.filepath) || str(input.filePath) || str(input.path) || str(input.absolute_path)
    || str(rec(list(update.locations)[0]).path)
  const pattern = str(input.pattern) || str(input.query) || str(input.regex)
  const url = str(input.url)
  const name = (title || str(update.name) || 'tool').toLowerCase()
  if (command) return { title: clip(command, 200), command: clip(command, 2000) }
  if (pattern) return { title: clip(`Search ${pattern}${path ? ' in ' + path : ''}`, 200) }
  if (url) return { title: clip(`Fetch ${url}`, 200) }
  if (path) {
    const verb = /write|create/.test(name) ? 'Write' : /edit|patch|replace/.test(name) ? 'Edit' : /list|ls|glob/.test(name) ? 'List' : /read|view|cat/.test(name) ? 'Read' : title || 'Use'
    return { title: clip(`${verb[0].toUpperCase()}${verb.slice(1)} ${path}`, 200) }
  }
  return { title: title || str(update.name) }
}

/** Files a step names, so they can open at the line. */
export function stepLocations(update: Rec): NonNullable<AcpItem['locations']> {
  return list(update.locations).slice(0, 16).map(rec).flatMap(l => {
    const path = str(l.path)
    const line = num(l.line)
    return path ? [{ path: clip(path, 1024), ...(line && line > 0 && { line: Math.floor(line) }) }] : []
  })
}

/** What an exploring command did (Codex parses reads, searches and listings). */
export function stepActions(update: Rec): AcpItem['actions'] {
  const actions = list(update.actions).slice(0, 32).map(rec).flatMap(a => {
    const type = str(a.type)
    if (!['read', 'listFiles', 'search'].includes(type)) return []
    return [{ type: type === 'listFiles' ? 'list' : type, ...(str(a.name) && { name: clip(str(a.name), 200) }),
      ...(str(a.path) && { path: clip(str(a.path), 1024) }), ...(str(a.query) && { query: clip(str(a.query), 200) }) }]
  })
  return actions.length ? actions : undefined
}

const DIFF_BUDGET = 24_000

/** Diff content as per-file patches with line counts. A patch arrives as git
 *  text (Claude, Codex); whole before/after text (Pi, omp, Gemini, OpenCode)
 *  is diffed here with a few lines of context, like a hunk. */
export function stepDiffs(update: Rec): { files: NonNullable<AcpItem['files']>; diffs: NonNullable<AcpItem['diffs']> } | undefined {
  const blocks = list(update.content).map(rec).filter(b => b.type === 'diff')
  if (!blocks.length) return
  const files: NonNullable<AcpItem['files']> = []
  const diffs: NonNullable<AcpItem['diffs']> = []
  let left = DIFF_BUDGET
  for (const b of blocks.slice(0, 24)) {
    const path = str(b.path) || list(b.changes).map(c => str(rec(c).path)).find(Boolean) || ''
    const patch = rec(b.patch)
    let text: string
    if (patch.format === 'git_patch' || str(patch.text)) text = str(patch.text)
    else if (typeof b.newText === 'string') text = hunks(str(b.oldText), b.newText)
    else continue
    let add = 0, del = 0, line: number | undefined
    for (const l of text.split('\n')) {
      if (l.startsWith('+++') || l.startsWith('---')) continue
      if (l.startsWith('+')) add++
      else if (l.startsWith('-')) del++
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l)
      if (hunk && line == null) line = Number(hunk[1])
    }
    const kind = str(b.changeKind) || (b.oldText == null && typeof b.newText === 'string' && !patch.text ? 'add' : '')
    files.push({ path: clip(path, 1024), add, del, ...(kind && { kind }), ...(line && { line }) })
    if (left > 0) {
      const kept = text.length > left ? text.slice(0, left) + '\n⋯ diff clipped' : text
      left -= kept.length
      diffs.push({ path: clip(path, 1024), patch: kept })
    }
  }
  return files.length ? { files, diffs } : undefined
}

/** Before/after text as changed lines with 3 lines of context. */
function hunks(before: string, after: string): string {
  const lines = lineDiff(before, after)
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 3), i + 4).some(l => l.op !== ' '))
  const out: string[] = []
  let skipped = 0
  let newLine = 0
  let opened = false
  lines.forEach((l, i) => {
    if (l.op !== '-') newLine++
    if (!near[i]) { skipped++; opened = false; return }
    if (!opened) {
      out.push(`@@ -0 +${l.op === '-' ? newLine + 1 : newLine} @@${skipped ? ` ⋯ ${skipped} unchanged` : ''}`)
      opened = true
      skipped = 0
    }
    out.push(l.op + l.text)
  })
  return out.join('\n')
}

/** Checklist entries from any plan shape: ACP `plan.entries`, v2
 *  `plan_update.plan.entries`, or a to-do tool's input (agy update_steps,
 *  Gemini write_todos, Claude TodoWrite) when no plan update is sent. */
export function planEntries(update: Rec): { status: string; content: string }[] | undefined {
  const plan = rec(update.plan)
  const raw = Array.isArray(update.entries) ? update.entries : Array.isArray(plan.entries) ? plan.entries : undefined
  if (raw) return raw.slice(0, 60).map(rec).map(e => ({ status: str(e.status), content: str(e.content) || str(e.title) || str(e.step) }))
  const input = { ...rec(update.args), ...rec(update.rawInput) }
  const name = (str(update.name) || str(update.title)).toLowerCase()
  if (!/todo|steps|plan|task_list/.test(name)) return
  const items = [input.todos, input.steps, input.items, input.tasks, input.plan].find(Array.isArray) as unknown[] | undefined
  if (!items?.length) return
  return items.slice(0, 60).map(i => typeof i === 'string' ? { status: '', content: i } : rec(i)).map(e => ({
    status: normalStatus(str(e.status) || str(e.state)),
    content: str(e.content) || str(e.description) || str(e.title) || str(e.step) || str(e.name) || str(e.text),
  })).filter(e => e.content)
}

function normalStatus(s: string) {
  const v = s.toLowerCase().replace(/[\s-]/g, '_')
  if (['completed', 'complete', 'done', 'finished', 'cancelled'].includes(v)) return 'completed'
  if (['in_progress', 'inprogress', 'active', 'running', 'doing'].includes(v)) return 'in_progress'
  return 'pending'
}

/** Rate-limit meters from Claude's quota update or Codex's rate limits. */
export function meters(update: Rec): GuiMeter[] {
  return list(update.meters).slice(0, 8).map(rec).flatMap(m => {
    const label = clip(str(m.label) || str(m.meterId), 60)
    if (!label) return []
    const used = num(m.usedPercent)
    const resets = num(m.resetsAtMs) ?? (str(m.resetsAt) ? Date.parse(str(m.resetsAt)) : NaN)
    const status = str(m.status)
    return [{ id: clip(str(m.meterId) || label, 60), label, ...(used != null && { used: Math.max(0, Math.min(100, used)) }),
      ...(Number.isFinite(resets) && { resetsAt: resets }), ...(['ok', 'warning', 'exceeded'].includes(status) && { status: status as GuiMeter['status'] }) }]
  })
}

/** Token counts from a turn result: Claude's idle state, OpenCode's and agy's
 *  prompt result, agy's `_meta.antigravity.turnUsage`. */
export function turnUsage(result: Rec): AcpItem['usage'] {
  const u = { ...rec(rec(rec(result._meta).antigravity).turnUsage), ...rec(result.usage) }
  const input = num(u.inputTokens), output = num(u.outputTokens)
  const cached = num(u.cachedReadTokens) ?? num(u.cachedInputTokens)
  const reasoning = num(u.thoughtTokens) ?? num(u.reasoningOutputTokens)
  const parts = [input, output, cached, num(u.cachedWriteTokens)].filter((n): n is number => n != null)
  const total = num(u.totalTokens) ?? (parts.length ? parts.reduce((a, b) => a + b, 0) : undefined)
  if (input == null && output == null && total == null) return
  return { ...(input != null && { input }), ...(output != null && { output }), ...(cached != null && { cached }),
    ...(reasoning != null && { reasoning }), ...(total != null && { total }) }
}

/** Pi carries shell output in `_meta.terminal_output` and the exit code in
 *  `_meta.terminal_exit` instead of tool content. */
export function piTerminal(update: Rec): { output?: string; exitCode?: number } | undefined {
  const meta = rec(update._meta)
  const output = str(rec(meta.terminal_output).data)
  const exit = num(rec(meta.terminal_exit).exit_code) ?? num(rec(meta.terminal_exit).exitCode)
  if (!output && exit == null) return
  return { ...(output && { output }), ...(exit != null && { exitCode: exit }) }
}
