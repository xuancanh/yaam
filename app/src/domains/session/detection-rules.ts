// How YAAM reads a terminal agent's state from its screen, as data: named
// rules instead of regexes buried in code, so they can update from the
// registry when a CLI changes its wording (without an app release) and so the
// session details can say which rule decided a session's state.
//
// Structured sources (hooks, the OpenCode bus, ACP, agent reports) always win;
// these rules only judge sessions that report nothing. They stay strict on
// purpose: a session is only "blocked" on a known prompt shape, because a
// wrong "idle" lets automation type into what is really an approval.

export type RuleKind =
  /** a full-screen TUI is generating: the turn is not over */
  | 'busy'
  /** a full-screen TUI shows an approval or menu */
  | 'tui-prompt'
  /** the last line of a plain stream asks for input */
  | 'plain-prompt'
  /** the line that carries the question, for the needs-you card */
  | 'question-line'

export interface DetectionRule {
  id: string
  kind: RuleKind
  pattern: string
  flags?: string
  note?: string
}

export interface RuleSet {
  version: number
  rules: DetectionRule[]
}

export const BUILTIN_RULES: RuleSet = {
  version: 1,
  rules: [
    { id: 'tui.busy.interrupt', kind: 'busy', pattern: 'esc to interrupt|ctrl\\+c to interrupt', flags: 'i', note: 'Claude Code and Codex show this while generating' },
    { id: 'claude.do-you-want', kind: 'tui-prompt', pattern: 'do you want to (proceed|make this edit|run|allow)', flags: 'i', note: 'Claude Code approval dialog' },
    { id: 'generic.requires-approval', kind: 'tui-prompt', pattern: 'requires approval', flags: 'i' },
    { id: 'generic.dont-ask-again', kind: 'tui-prompt', pattern: "don'?t ask again", flags: 'i', note: 'the "always allow" option of an approval' },
    { id: 'claude.yes-and', kind: 'tui-prompt', pattern: 'yes, and', flags: 'i' },
    { id: 'generic.grant-access', kind: 'tui-prompt', pattern: 'grant (access|permission)', flags: 'i' },
    { id: 'generic.allow-this', kind: 'tui-prompt', pattern: 'allow this (command|tool|action)', flags: 'i' },
    { id: 'generic.yes-no', kind: 'tui-prompt', pattern: '\\[y\\/n\\]|\\(y\\/n\\)', flags: 'i' },
    { id: 'generic.password', kind: 'tui-prompt', pattern: 'password:', flags: 'i' },
    { id: 'tui.enter-to-select', kind: 'tui-prompt', pattern: 'enter to select', flags: 'i', note: 'a selection menu' },
    { id: 'tui.arrows-to-navigate', kind: 'tui-prompt', pattern: '[↑↓]\\/[↑↓] to navigate', flags: 'i', note: 'a selection menu' },
    { id: 'tui.numbered-cursor', kind: 'tui-prompt', pattern: '❯\\s*\\d+\\.', flags: 'i', note: 'a numbered menu with a cursor' },
    { id: 'plain.yes-no', kind: 'plain-prompt', pattern: '(\\[y\\/n\\]|\\(y\\/n\\)|\\(yes\\/no\\)|yes\\/no)', flags: 'i' },
    { id: 'plain.password', kind: 'plain-prompt', pattern: 'password:', flags: 'i' },
    { id: 'plain.press-enter', kind: 'plain-prompt', pattern: 'press enter to', flags: 'i' },
    { id: 'plain.esc-to-cancel', kind: 'plain-prompt', pattern: '\\(esc to cancel\\)', flags: 'i' },
    { id: 'plain.question-mark', kind: 'plain-prompt', pattern: '\\?\\s*$', note: 'the last line ends in a question mark' },
    { id: 'question.approval', kind: 'question-line', pattern: '(do you want[^?]*\\??|requires approval|allow [^?]*\\??|permission|\\[y\\/n\\]|\\(y\\/n\\))', flags: 'i' },
    { id: 'question.mark', kind: 'question-line', pattern: '^[^│┌└─]*\\S[^?]*\\?\\s*$' },
  ],
}

interface Compiled { rule: DetectionRule; re: RegExp }
const KINDS: RuleKind[] = ['busy', 'tui-prompt', 'plain-prompt', 'question-line']

/** Compile a rule set; anything malformed makes the whole set invalid. */
export function compileRules(raw: unknown): { version: number; rules: Compiled[] } | undefined {
  const set = raw as RuleSet
  if (!set || typeof set.version !== 'number' || !Array.isArray(set.rules) || set.rules.length > 300) return
  const out: Compiled[] = []
  const ids = new Set<string>()
  for (const r of set.rules) {
    if (!r || typeof r.id !== 'string' || !r.id || ids.has(r.id) || !KINDS.includes(r.kind)) return
    if (typeof r.pattern !== 'string' || !r.pattern || r.pattern.length > 400) return
    if (r.flags != null && !/^[imsu]{0,4}$/.test(r.flags)) return
    try {
      out.push({ rule: { id: r.id, kind: r.kind, pattern: r.pattern, ...(r.flags && { flags: r.flags }), ...(typeof r.note === 'string' && { note: r.note.slice(0, 200) }) }, re: new RegExp(r.pattern, r.flags) })
    } catch {
      return
    }
    ids.add(r.id)
  }
  // a set must still be able to tell busy from blocked
  if (!out.some(c => c.rule.kind === 'busy') || !out.some(c => c.rule.kind === 'tui-prompt')) return
  return { version: set.version, rules: out }
}

let active = compileRules(BUILTIN_RULES)!
let source: 'built-in' | 'registry' = 'built-in'

/** Use a downloaded rule set when it is valid and newer than what is in use. */
export function adoptRules(raw: unknown): boolean {
  const compiled = compileRules(raw)
  if (!compiled || compiled.version <= active.version) return false
  active = compiled
  source = 'registry'
  return true
}

export const rulesInfo = () => ({ version: active.version, source, count: active.rules.length })

/** The first rule of `kind` that matches `text`. */
export function matchRule(kind: RuleKind, text: string): DetectionRule | undefined {
  return active.rules.find(c => c.rule.kind === kind && c.re.test(text))?.rule
}

/** The line that carries the question on a settled screen. */
export function questionLine(lines: string[]): string | undefined {
  for (const c of active.rules) {
    if (c.rule.kind !== 'question-line') continue
    const hit = lines.find(l => c.re.test(c.rule.id === 'question.mark' ? l.trim() : l))
    if (hit) return hit
  }
}

/** Tests only. */
export function resetRules() {
  active = compileRules(BUILTIN_RULES)!
  source = 'built-in'
}
