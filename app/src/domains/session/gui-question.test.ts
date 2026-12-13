import { describe, expect, it } from 'vitest'
import { answered, readQuestion } from './gui-question'

describe('agent questions', () => {
  it('reads an ACP form with single, multi and text fields', () => {
    const q = readQuestion(5, 'acp', {
      message: 'A couple of choices', mode: 'form',
      requestedSchema: { type: 'object', required: ['db'], properties: {
        db: { type: 'string', title: 'Database', oneOf: [{ const: 'pg', title: 'Postgres', description: 'Relational' }, { const: 'sqlite', title: 'SQLite' }] },
        envs: { type: 'array', title: 'Environments', items: { anyOf: [{ const: 'dev', title: 'Dev' }, { const: 'prod', title: 'Prod' }] } },
        note: { type: 'string', title: 'Anything else?' },
      } },
    })!
    expect(q.fields.map(f => [f.id, f.kind, f.required, f.options?.map(o => o.label)])).toEqual([
      ['db', 'single', true, ['Postgres', 'SQLite']],
      ['envs', 'multi', false, ['Dev', 'Prod']],
      ['note', 'text', false, undefined],
    ])
    expect(answered(q, {})).toBe(false)
    expect(answered(q, { db: 'pg' })).toBe(true)
  })

  it('reads Codex request_user_input questions', () => {
    const q = readQuestion(9, 'codex', { questions: [{ id: 'q1', header: 'Scope', question: 'Fix only the bug?', isOther: true, isSecret: false, options: [{ label: 'Yes', description: 'Minimal' }, { label: 'No', description: '' }] }] })!
    expect(q.fields[0]).toMatchObject({ id: 'q1', title: 'Fix only the bug?', kind: 'single', other: true, required: true })
    expect(q.fields[0].options!.map(o => o.value)).toEqual(['Yes', 'No'])
  })
})
