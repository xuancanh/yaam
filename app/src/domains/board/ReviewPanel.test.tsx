// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { BoardTask } from '../../core/types'
import { ReviewPanel } from './ReviewPanel'
import { worktreeCheck, worktreeDiff } from '../../core/native'
import { multiRepoDiff } from '../../shared/git-repos'

const actions = vi.hoisted(() => ({ approveTaskReview: vi.fn(), rejectTaskReview: vi.fn() }))
vi.mock('../../store', () => ({
  useActions: () => actions,
  useConductorSelector: (read: (s: unknown) => unknown) => read({ agents: [{ id: 'agent', worktree: { root: '/mirror' } }] }),
}))
vi.mock('../../core/native', () => ({ worktreeDiff: vi.fn(), worktreeCheck: vi.fn() }))
vi.mock('../../shared/git-repos', () => ({ multiRepoDiff: vi.fn() }))

const task = { id: 'task', title: 'Refactor', cwd: '/repo' } as BoardTask
const flush = () => act(async () => { await Promise.resolve() })
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('shows a large task diff without a show-more cutoff and retains feedback across view changes', async () => {
  const diff = 'diff --git a/report b/report\n@@ -0,0 +1,5000 @@\n' +
    Array.from({ length: 5000 }, (_, i) => '+row ' + i).join('\n')
  vi.mocked(multiRepoDiff).mockResolvedValue([{ name: '', diff }])
  const close = vi.fn()
  const r = render(<ReviewPanel task={task} onClose={close} />)
  await flush()
  const viewport = r.getByRole('region', { name: 'File differences' })
  expect(viewport.querySelectorAll('.diff-code').length).toBeLessThan(160)
  fireEvent.change(r.getByRole('textbox'), { target: { value: 'Please revisit the final row' } })
  fireEvent.click(r.getByTitle(/^Unified diff/))
  fireEvent.scroll(viewport, { target: { scrollTop: 99500 } })
  expect(r.getByText('row 4999')).toBeTruthy()
  expect(multiRepoDiff).toHaveBeenCalledTimes(1)
  fireEvent.click(r.getByText('Request changes'))
  expect(actions.rejectTaskReview).toHaveBeenCalledWith('task', 'Please revisit the final row')
  expect(close).toHaveBeenCalledOnce()
})

it('keeps repo errors visible, checks worktree conflicts and leaves a failed approval open', async () => {
  vi.mocked(worktreeDiff).mockResolvedValue([
    { name: 'ui', diff: 'diff --git a/view.ts b/view.ts\n@@ -1 +1 @@\n-old\n+new', error: null },
    { name: 'db', diff: '', error: 'Missing checkout' },
  ])
  vi.mocked(worktreeCheck).mockResolvedValue(['No conflicts'])
  actions.approveTaskReview.mockResolvedValueOnce('Cannot merge').mockResolvedValueOnce(null)
  const close = vi.fn()
  const r = render(<ReviewPanel task={{ ...task, agentIds: ['agent'] }} onClose={close} />)
  await flush()
  expect(r.getByText('ui/view.ts')).toBeTruthy()
  expect(r.getByText('Missing checkout')).toBeTruthy()
  fireEvent.click(r.getByText('Check for conflicts'))
  await flush()
  expect(worktreeCheck).toHaveBeenCalledWith('/mirror')
  expect(r.getByText(/No conflicts/)).toBeTruthy()
  fireEvent.click(r.getByText('Approve & merge'))
  await flush()
  expect(actions.approveTaskReview).toHaveBeenCalledWith('task')
  expect(r.getByText('Cannot merge')).toBeTruthy()
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(r.getByText('Approve & merge'))
  await flush()
  expect(close).toHaveBeenCalledOnce()
})
