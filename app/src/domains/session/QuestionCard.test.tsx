// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { QuestionCard } from './QuestionCard'
import { acpAnswerQuestion } from '../../core/native'

vi.mock('../../core/native', () => ({ acpAnswerQuestion: vi.fn(async () => {}) }))
afterEach(() => { cleanup(); vi.mocked(acpAnswerQuestion).mockClear() })

describe('question card', () => {
  it('answers a single choice on click or number key', async () => {
    const q = { requestId: 3, source: 'acp' as const, message: '', fields: [{ id: 'db', title: 'Which database?', kind: 'single' as const, required: true,
      options: [{ value: 'pg', label: 'Postgres' }, { value: 'lite', label: 'SQLite' }] }] }
    const view = render(<QuestionCard agentId="a" question={q} onDone={() => {}} />)
    await act(async () => { fireEvent.keyDown(view.getByRole('group', { name: 'Question from the agent' }), { key: '2' }) })
    expect(acpAnswerQuestion).toHaveBeenCalledWith('a', 3, { db: 'lite' })
  })

  it('collects several fields before answering, and can skip', async () => {
    const q = { requestId: 4, source: 'codex' as const, message: 'A few questions', fields: [
      { id: 'envs', title: 'Where?', kind: 'multi' as const, required: true, options: [{ value: 'dev', label: 'Dev' }, { value: 'prod', label: 'Prod' }] },
      { id: 'why', title: 'Why?', kind: 'text' as const, required: false },
    ] }
    const view = render(<QuestionCard agentId="a" question={q} onDone={() => {}} />)
    const submit = view.getByRole('button', { name: 'Answer' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.click(view.getByRole('checkbox', { name: /Dev/ }))
    fireEvent.click(view.getByRole('checkbox', { name: /Prod/ }))
    fireEvent.change(view.getByLabelText('Why?'), { target: { value: 'release' } })
    await act(async () => { fireEvent.click(submit) })
    expect(acpAnswerQuestion).toHaveBeenCalledWith('a', 4, { envs: ['dev', 'prod'], why: 'release' })
    cleanup()
    const again = render(<QuestionCard agentId="a" question={q} onDone={() => {}} />)
    await act(async () => { fireEvent.click(again.getByRole('button', { name: 'Skip' })) })
    expect(acpAnswerQuestion).toHaveBeenLastCalledWith('a', 4, null)
  })
})
