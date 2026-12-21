// Questions an agent asks mid-turn (Claude's AskUserQuestion through ACP form
// elicitation, Codex's request_user_input), read into one shape the pane can
// render as pickers, and turned back into the answer each protocol expects.
import type { GuiQuestion, QuestionField, QuestionOption } from '../../core/types'
export type { GuiQuestion, QuestionField, QuestionOption }
export type QuestionAnswer = Record<string, string | string[] | boolean | number>

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown) => (typeof v === 'string' ? v : '')

function acpOptions(schema: Record<string, unknown>): QuestionOption[] | undefined {
  const titled = arr(schema.oneOf).map(rec).filter(o => str(o.const))
  if (titled.length) return titled.map(o => ({ value: str(o.const), label: str(o.title) || str(o.const), ...(str(o.description) && { description: str(o.description) }) }))
  const plain = arr(schema.enum).map(str).filter(Boolean)
  return plain.length ? plain.map(v => ({ value: v, label: v })) : undefined
}

export function readQuestion(requestId: number, source: string, params: Record<string, unknown>): GuiQuestion | undefined {
  // who asks, when it is not the thread's own agent: a subagent, or an MCP server
  const who = {
    ...(str(rec(params._child).name) && { from: str(rec(params._child).name).slice(0, 120) }),
    ...(str(params.serverName) && { server: str(params.serverName).slice(0, 120) }),
  }
  if (source === 'url') {
    // An MCP server asks you to open a page (sign-in, consent) and say when done.
    const url = str(params.url)
    if (!/^https?:\/\//i.test(url)) return undefined
    return { requestId, source: 'url', message: str(params.message).slice(0, 2000), fields: [], url: url.slice(0, 4096), ...who }
  }
  if (source === 'codex') {
    const fields = arr(params.questions).map(rec).filter(q => str(q.id)).slice(0, 8).map((q): QuestionField => {
      const options = arr(q.options).map(rec).map(o => ({ value: str(o.label), label: str(o.label), ...(str(o.description) && { description: str(o.description) }) })).filter(o => o.value)
      return { id: str(q.id), title: str(q.question) || str(q.header), description: str(q.header) && str(q.question) ? str(q.header) : undefined,
        kind: options.length ? 'single' : 'text', ...(options.length && { options }), required: true, other: !!q.isOther, secret: !!q.isSecret }
    })
    return fields.length ? { requestId, source: 'codex', message: fields.length === 1 ? '' : 'The agent has a few questions.', fields, ...who } : undefined
  }
  const schema = rec(params.requestedSchema)
  const required = new Set(arr(schema.required).map(str))
  const fields = Object.entries(rec(schema.properties)).slice(0, 12).map(([id, raw]): QuestionField => {
    const p = rec(raw)
    const base = { id, title: str(p.title) || id, ...(str(p.description) && { description: str(p.description) }), required: required.has(id) }
    if (p.type === 'array') return { ...base, kind: 'multi', options: acpOptions(rec(p.items)) ?? acpOptions(rec({ oneOf: rec(p.items).anyOf })) }
    if (p.type === 'boolean') return { ...base, kind: 'boolean' }
    if (p.type === 'number' || p.type === 'integer') return { ...base, kind: 'number' }
    const options = acpOptions(p)
    return options ? { ...base, kind: 'single', options } : { ...base, kind: 'text' }
  })
  return { requestId, source: 'acp', message: str(params.message), fields, ...who }
}

/** Whether the answer fills every required field. */
export function answered(q: GuiQuestion, a: QuestionAnswer) {
  if (q.source === 'url') return true
  return q.fields.every(f => !f.required || (Array.isArray(a[f.id]) ? (a[f.id] as string[]).length > 0 : a[f.id] !== undefined && a[f.id] !== ''))
}
