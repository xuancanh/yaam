// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { DiffViewer } from './DiffViewer'
import { snapshotSources } from './diff-model'
import { GitWorkbench } from './GitPanel'
import type { SessionFs } from './remote-native'
import { clearComments, commentsFor, reviewDraft, updateReviewDraft } from './review-comments'

vi.mock('../../store', () => ({
  useActions: () => ({}),
  useConductorSelector: (read: (s: unknown) => unknown) => read({ settings: {} }),
}))
vi.mock('../../llm/client', () => ({ hasCreds: () => false }))
vi.mock('./WorktreeMergeBar', () => ({ WorktreeMergeBar: () => null }))
vi.mock('./lazy-editor', () => ({
  CodeEditor: ({ initial, onDocChange }: { initial: string; onDocChange: (text: string) => void }) =>
    <textarea aria-label="Inline editor" defaultValue={initial} onChange={e => onDocChange(e.target.value)} />,
}))

const key = JSON.stringify(['agent', '/r', undefined])
const flush = () => act(async () => { await Promise.resolve() })
afterEach(() => {
  cleanup()
  clearComments(key)
  updateReviewDraft(key)
})

function repository(count = 2) {
  const entries = Array.from({ length: count }, (_, i) => ({
    path: `src/file${String(i).padStart(4, '0')}.ts`, status: 'M', index: ' ', work: 'M',
  }))
  return {
    detectRepos: async () => ['/r'],
    gitStatus: vi.fn(async () => ({ root: '/r', branch: 'main', files: entries })),
    gitFileDiffSide: vi.fn(async (_root: string, path: string) => `@@ -1 +1 @@\n-old\n+${path} changed`),
    gitStage: vi.fn(async () => {}),
  } as unknown as SessionFs
}

it('renders bounded windows in either mode, retaining code starting with ++ and --', () => {
  const lines = Array.from({ length: 6000 }, (_, i) => '+const n = ' + i)
  const diff = ['diff --git a/test.ts b/test.ts', '--- a/test.ts', '+++ b/test.ts', '@@ -10 +10,6001 @@', '---x', '+++x', ...lines].join('\n')
  const files = [{ key: 'test', path: 'test.ts', diff }]
  const r = render(<DiffViewer files={files} />)
  const viewport = r.getByRole('region', { name: 'File differences' })
  expect(r.getByText('++x')).toBeTruthy()
  expect(r.getByText('+6001')).toBeTruthy()
  expect(viewport.querySelectorAll('.diff-code').length).toBeLessThan(160)
  expect(viewport.textContent).not.toContain('const n = 5999')
  r.rerender(<DiffViewer files={files} split />)
  expect(r.getByText('--x')).toBeTruthy()
  expect(r.getByText('++x')).toBeTruthy()
  expect(viewport.querySelectorAll('.diff-code').length).toBeLessThan(320)
  fireEvent.scroll(viewport, { target: { scrollTop: 119500 } })
  expect(viewport.textContent).toContain('const n = 5999')
  expect(viewport.textContent).not.toContain('++x')
})

it('keeps staged and working versions distinct and drops late results on selection change', async () => {
  const fs = repository()
  const done = new Map<boolean, (value: string) => void>()
  vi.mocked(fs.gitStatus).mockResolvedValue({
    root: '/r', branch: 'main', files: [{ path: 'both.ts', status: 'MM', index: 'M', work: 'M' }],
  })
  vi.mocked(fs.gitFileDiffSide).mockImplementation((_root, _path, staged) => new Promise(resolve => done.set(staged, resolve)))
  const r = render(<GitWorkbench cwd="/r" fs={fs} />)
  await flush()
  expect(r.getByText('Loading diff…')).toBeTruthy()
  fireEvent.click(r.getAllByTitle('both.ts')[1])
  await flush()
  await act(async () => done.get(false)!('@@ -1 +1 @@\n+working'))
  await act(async () => done.get(true)!('@@ -1 +1 @@\n+obsolete'))
  expect(r.getByText('working')).toBeTruthy()
  expect(r.queryByText('obsolete')).toBeNull()
  fireEvent.click(r.getAllByTitle('both.ts')[0])
  expect(r.queryByText('working')).toBeNull()
  expect(r.getByText('Loading diff…')).toBeTruthy()
})

it('filters large change sets and scopes bulk staging to the matching paths', async () => {
  const fs = repository(2500)
  const r = render(<GitWorkbench cwd="/r" fs={fs} />)
  await flush()
  expect(r.getAllByTitle('Stage file').length).toBeLessThan(70)
  const filter = r.getByLabelText('Filter changed files')
  fireEvent.change(filter, { target: { value: 'FILE2499' } })
  fireEvent.keyDown(filter, { key: 'Enter' })
  await flush()
  expect(r.getByText('src/file2499.ts changed')).toBeTruthy()
  fireEvent.click(r.getByText('stage shown'))
  await flush()
  expect(fs.gitStage).toHaveBeenCalledWith('/r', ['src/file2499.ts'])
})

it('reads all-files patches near the viewport, including files past the former 60-file cutoff', async () => {
  const fs = repository(120)
  const r = render(<GitWorkbench cwd="/r" fs={fs} />)
  await flush()
  fireEvent.click(r.getByTitle(/^Single-file view/))
  await flush()
  expect(vi.mocked(fs.gitFileDiffSide).mock.calls.length).toBeLessThan(12)
  const viewport = r.getByRole('region', { name: 'File differences' })
  const height = Number.parseFloat((viewport.firstElementChild as HTMLElement).style.height)
  fireEvent.scroll(viewport, { target: { scrollTop: height - 600 } })
  await flush()
  expect(fs.gitFileDiffSide).toHaveBeenCalledWith('/r', 'src/file0119.ts', false)
  expect(vi.mocked(fs.gitFileDiffSide).mock.calls.length).toBeLessThan(20)
})

it('retains a review draft outside the viewport and avoids refetches while typing', async () => {
  const fs = repository(1)
  vi.mocked(fs.gitFileDiffSide).mockResolvedValue('@@ -0,0 +1,2000 @@\n' + Array.from({ length: 2000 }, (_, i) => '+line ' + i).join('\n'))
  const r = render(<GitWorkbench agentId="agent" cwd="/r" fs={fs} />)
  await flush()
  fireEvent.click(r.getByTitle('Comment on line 2'))
  const input = r.getByPlaceholderText(/Comment for the agent/)
  fireEvent.change(input, { target: { value: 'Please revise' } })
  const viewport = r.getByRole('region', { name: 'File differences' })
  fireEvent.scroll(viewport, { target: { scrollTop: 31000 } })
  expect(input.isConnected).toBe(true)
  expect(reviewDraft(key)).toMatchObject({ line: 2, code: 'line 1', text: 'Please revise', baseline: 'working' })
  fireEvent.change(r.getByPlaceholderText('Commit message…'), { target: { value: 'Update' } })
  fireEvent.click(r.getByText('Add comment'))
  expect(commentsFor(key)).toHaveLength(1)
  expect(fs.gitFileDiffSide).toHaveBeenCalledTimes(1)
})

it('shows failures clearly even in side-by-side view', async () => {
  const r = render(<DiffViewer files={[{ key: 'a', path: 'a', load: async () => { throw new Error('unavailable') } }]} split />)
  await flush()
  expect(r.getByText('unavailable')).toBeTruthy()
})

it('uses the discovery status once and gets fresh status on explicit refresh', async () => {
  const fs = repository(1)
  fs.detectRepos = async (dir, onStatus) => {
    onStatus?.(await fs.gitStatus(dir))
    return [dir]
  }
  const r = render(<GitWorkbench cwd="/r" fs={fs} />)
  await flush()
  expect(fs.gitStatus).toHaveBeenCalledTimes(1)
  expect(r.getByText('src/file0000.ts changed')).toBeTruthy()
  fireEvent.click(r.getByTitle('Refresh status'))
  await flush()
  expect(fs.gitStatus).toHaveBeenCalledTimes(2)
  expect(fs.gitFileDiffSide).toHaveBeenCalledTimes(2)
})

it('keeps a selection spanning multiple blocks available after scrolling until it is cleared', () => {
  const diff = '@@ -0,0 +1,200 @@\n' + Array.from({ length: 200 }, (_, i) => '+line ' + i).join('\n')
  const r = render(<DiffViewer files={[{ key: 'a', path: 'a', diff }]} />)
  const viewport = r.getByRole('region', { name: 'File differences' })
  const range = document.createRange()
  range.setStart(r.getByText('line 0').firstChild!, 0)
  range.setEnd(r.getByText('line 39').firstChild!, 7)
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  expect(selection.isCollapsed).toBe(false)
  fireEvent(document, new Event('selectionchange'))
  fireEvent.scroll(viewport, { target: { scrollTop: 3300 } })
  expect(r.getByText('line 0')).toBeTruthy()
  expect(r.getByText('line 22')).toBeTruthy()
  expect(r.getByText('line 39')).toBeTruthy()
  selection.removeAllRanges()
  fireEvent(document, new Event('selectionchange'))
  expect(r.queryByText('line 0')).toBeNull()
})

it('preserves the previous document during refresh and replaces it with the new patch', async () => {
  const fs = repository(1)
  const r = render(<GitWorkbench cwd="/r" fs={fs} />)
  await flush()
  let finish!: (value: string) => void
  vi.mocked(fs.gitFileDiffSide).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(r.getByTitle('Refresh status'))
  await flush()
  expect(r.getByText('Refreshing…')).toBeTruthy()
  expect(r.getByText('src/file0000.ts changed')).toBeTruthy()
  await act(async () => finish('@@ -1 +1 @@\n+fresh'))
  expect(r.queryByText('Refreshing…')).toBeNull()
  expect(r.getByText('fresh')).toBeTruthy()
})

it('preserves an edit across review modes and supports cancelling a switch to another file', async () => {
  const fs = repository()
  fs.readTextFile = async () => 'baseline'
  const r = render(<GitWorkbench cwd="/r" fs={fs} />)
  await flush()
  fireEvent.click(r.getByTitle(/^Edit this file in place/))
  await flush()
  fireEvent.change(r.getByLabelText('Inline editor'), { target: { value: 'unsaved text' } })
  fireEvent.click(r.getByTitle(/^Single-file view/))
  await flush()
  fireEvent.click(r.getByTitle(/^All-files view/))
  expect(r.getByDisplayValue('unsaved text')).toBeTruthy()
  fireEvent.click(r.getByTitle('src/file0001.ts'))
  fireEvent.click(r.getByText('Cancel'))
  await flush()
  expect(r.getByDisplayValue('unsaved text')).toBeTruthy()
  fireEvent.click(r.getByTitle('src/file0001.ts'))
  fireEvent.click(r.getByText('Discard & open diff'))
  await flush()
  expect(r.getByText('src/file0001.ts changed')).toBeTruthy()
})

it('keeps a truncated snapshot visible and only offers review on identified files', () => {
  const partial = '… (output truncated)\n+tail\n@@ -10 +10 @@\n+partial'
  expect(snapshotSources(partial)).toHaveLength(1)
  const files = snapshotSources(partial + '\ndiff --git a/b.ts b/b.ts\n@@ -1 +1 @@\n+ok', 'repo/', true)
  expect(files.map(f => f.path)).toEqual(['repo/Partial diff', 'repo/b.ts'])
  const r = render(<DiffViewer files={files} commentKey={key} />)
  expect(r.getByText(/output truncated/)).toBeTruthy()
  expect(r.getByText('partial')).toBeTruthy()
  expect(r.queryByTitle('Comment on line 10')).toBeNull()
  expect(r.getByTitle('Comment on line 1')).toBeTruthy()
})

it('copies the original patch including metadata and lines outside the rendered range', async () => {
  const diff = 'diff --git a/a b/a\nindex abc..def\n--- a/a\n+++ b/a\n@@ -0,0 +1,1200 @@\n' +
    Array.from({ length: 1200 }, (_, i) => '+line ' + i).join('\n')
  const writeText = vi.fn(async () => {})
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    const r = render(<DiffViewer split files={[{ key: 'a', path: 'a', diff }]} />)
    expect(r.queryByText('line 1199')).toBeNull()
    fireEvent.click(r.getByTitle('Copy file diff with headers'))
    await flush()
    expect(writeText).toHaveBeenCalledWith(diff)
    expect(r.getByTitle('Diff copied')).toBeTruthy()
  } finally {
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})

it('allows recovery of a review draft when its file moves to the other side', async () => {
  const fs = repository(1)
  const r = render(<GitWorkbench cwd="/r" fs={fs} agentId="agent" />)
  await flush()
  fireEvent.click(r.getByLabelText('Comment on new line 1'))
  fireEvent.change(r.getByPlaceholderText(/Comment for the agent/), { target: { value: 'Keep this feedback' } })
  vi.mocked(fs.gitStatus).mockResolvedValue({
    root: '/r', branch: 'main', files: [{ path: 'src/file0000.ts', status: 'M', index: 'M', work: ' ' }],
  })
  fireEvent.click(r.getByTitle('Stage file'))
  await flush()
  expect(r.getByDisplayValue('Keep this feedback')).toBeTruthy()
  expect(r.getByText('staged')).toBeTruthy()
  fireEvent.click(r.getByText('Discard draft'))
  expect(reviewDraft(key)).toBeUndefined()
})

it('opens the highlighted match on Enter and keeps filter and commit text when the list is hidden', async () => {
  const r = render(<GitWorkbench cwd="/r" fs={repository(3)} />)
  await flush()
  const input = r.getByLabelText('Filter changed files')
  fireEvent.change(input, { target: { value: 'file0' } })
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'Enter' })
  await flush()
  expect(r.getByText('src/file0001.ts changed')).toBeTruthy()
  fireEvent.change(r.getByPlaceholderText('Commit message…'), { target: { value: 'My commit' } })
  fireEvent.click(r.getByTitle('Hide changed files'))
  fireEvent.click(r.getByTitle('Show changed files'))
  expect(r.getByDisplayValue('file0')).toBeTruthy()
  expect(r.getByDisplayValue('My commit')).toBeTruthy()
})
