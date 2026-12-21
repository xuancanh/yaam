// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { FolderExplorer } from './FilesPane'
import type { SessionFs } from './remote-native'

vi.mock('./lazy-editor', () => ({
  CodeEditor: ({ initial, onDocChange }: { initial: string; onDocChange: (text: string, dirty: boolean) => void }) =>
    <textarea aria-label="File editor" defaultValue={initial} onChange={e => onDocChange(e.target.value, true)} />,
}))

afterEach(cleanup)
const flush = () => act(async () => { await Promise.resolve() })

it('windows a large folder, navigates beyond the viewport, and keeps inline input mounted', async () => {
  const entries = Array.from({ length: 5000 }, (_, i) => ({ name: `file${i}.md`, path: `/big/file${i}.md`, isDir: false }))
  const fs = {
    listDir: vi.fn(async () => entries),
    writeTextFile: vi.fn(),
    readTextFile: vi.fn(async () => '# Hello'),
  } as unknown as SessionFs
  const r = render(<FolderExplorer root="/big" fs={fs} />)
  await flush()
  const tree = r.getByRole('tree')
  expect(tree.querySelectorAll('[data-tree-path]').length).toBeLessThan(70)
  expect(r.queryByText('file4999.md')).toBeNull()
  fireEvent.keyDown(tree, { key: 'End' })
  fireEvent.keyDown(tree, { key: 'Enter' })
  await flush()
  expect(fs.readTextFile).toHaveBeenCalledWith('/big/file4999.md')
  fireEvent.click(r.getByTitle(/^New File/))
  const input = r.getByLabelText('New file name')
  fireEvent.change(input, { target: { value: 'draft.ts' } })
  fireEvent.scroll(tree, { target: { scrollTop: 5000 * 24 - 550 } })
  expect(tree.querySelector('[data-tree-path="/big/file4999.md"]')).toBeTruthy()
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: 'Escape' })
  await flush()
  expect(fs.writeTextFile).not.toHaveBeenCalled()
  expect(fs.listDir).toHaveBeenCalledTimes(1)
})

it('lists a folder opened after a refresh only once, navigates to its children and collapses it', async () => {
  const fs = {
    listDir: vi.fn(async (path: string) => path === '/nested'
      ? [{ name: 'src', path: '/nested/src', isDir: true }]
      : [{ name: 'index.md', path: '/nested/src/index.md', isDir: false }]),
    readTextFile: vi.fn(async () => '# Index'),
  } as unknown as SessionFs
  const r = render(<FolderExplorer root="/nested" fs={fs} />)
  await flush()
  fireEvent.click(r.getByTitle('Refresh tree'))
  await flush()
  const tree = r.getByRole('tree')
  const key = (key: string) => fireEvent.keyDown(tree, { key })
  key('ArrowRight')
  await flush()
  expect(r.getByText('index.md')).toBeTruthy()
  key('ArrowRight')
  key('Enter')
  await flush()
  expect(fs.readTextFile).toHaveBeenCalledWith('/nested/src/index.md')
  key('ArrowLeft')
  key('ArrowLeft')
  expect(tree.querySelector('[data-tree-path="/nested/src/index.md"]')).toBeNull()
  expect(vi.mocked(fs.listDir).mock.calls.flat()).toEqual(['/nested', '/nested', '/nested/src'])
})

it('reuses quick open until refresh and reveals a nested dotfile after its parent loads', async () => {
  const fs = {
    listDir: vi.fn(async (path: string) => path === '/open'
      ? [{ name: '.config', path: '/open/.config', isDir: true }]
      : [{ name: 'readme.md', path: '/open/.config/readme.md', isDir: false }]),
    listFilesRecursive: vi.fn(async () => ['.config/readme.md']),
    readTextFile: vi.fn(async () => '# Settings'),
  } as unknown as SessionFs
  const r = render(<FolderExplorer root="/open" fs={fs} />)
  await flush()
  const tree = r.getByRole('tree')
  const search = async () => {
    fireEvent.keyDown(tree, { ctrlKey: true, key: 'p' })
    await flush()
    return r.getByRole('combobox')
  }
  fireEvent.click(r.getByTitle(/^Showing dotfiles/))
  fireEvent.keyDown(await search(), { key: 'Escape' })
  const input = await search()
  fireEvent.change(input, { target: { value: 'readme' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await flush()
  expect(fs.listFilesRecursive).toHaveBeenCalledTimes(1)
  expect(fs.readTextFile).toHaveBeenCalledWith('/open/.config/readme.md')
  expect(tree.querySelector('[aria-selected="true"]')).toBeNull()
  fireEvent.click(r.getByTitle('Reveal open file in explorer'))
  await flush()
  expect(tree.querySelector('[aria-selected="true"]')?.textContent).toContain('readme.md')
  fireEvent.click(r.getByTitle('Refresh tree'))
  await search()
  expect(fs.listFilesRecursive).toHaveBeenCalledTimes(2)
})

it('renames once on Enter and updates both the listing and quick-open index', async () => {
  let name = 'before.md'
  const fs = {
    listDir: vi.fn(async () => [{ name, path: '/rename/' + name, isDir: false }]),
    movePath: vi.fn(async () => { name = 'after.md' }),
    listFilesRecursive: vi.fn(async () => [name]),
  } as unknown as SessionFs
  const r = render(<FolderExplorer root="/rename" fs={fs} />)
  await flush()
  fireEvent.click(r.getByTitle(/^Go to file/))
  await flush()
  fireEvent.keyDown(r.getByRole('combobox'), { key: 'Escape' })
  const tree = r.getByRole('tree')
  fireEvent.keyDown(tree, { key: 'F2' })
  const input = r.getByLabelText('Rename before.md')
  fireEvent.change(input, { target: { value: 'after.md' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await flush()
  expect(fs.movePath).toHaveBeenCalledTimes(1)
  expect(fs.movePath).toHaveBeenCalledWith('/rename/before.md', '/rename/after.md')
  expect(tree.textContent).toContain('after.md')
  fireEvent.click(r.getByTitle(/^Go to file/))
  await flush()
  expect(r.getByRole('option').textContent).toBe('after.md')
  expect(fs.listFilesRecursive).toHaveBeenCalledTimes(2)
})

it('retains unsaved edits on rename and confirms switching files in the single-editor host', async () => {
  const names = ['a.ts', 'b.ts']
  const fs = {
    listDir: async () => names.map(name => ({ name, path: '/edit/' + name, isDir: false })),
    readTextFile: vi.fn(async () => 'on disk'),
    movePath: async () => { names[0] = 'renamed.ts' },
  } as unknown as SessionFs
  const r = render(<FolderExplorer root="/edit" fs={fs} />)
  await flush()
  fireEvent.click(r.getByText('a.ts'))
  await flush()
  fireEvent.change(r.getByLabelText('File editor'), { target: { value: 'draft' } })
  fireEvent.keyDown(r.getByRole('tree'), { key: 'F2' })
  const name = r.getByLabelText('Rename a.ts')
  fireEvent.change(name, { target: { value: 'renamed.ts' } })
  fireEvent.keyDown(name, { key: 'Enter' })
  await flush()
  expect(fs.readTextFile).toHaveBeenLastCalledWith('/edit/renamed.ts')
  expect(r.getByDisplayValue('draft')).toBeTruthy()
  fireEvent.click(r.getByText('b.ts'))
  fireEvent.click(r.getByText('Cancel'))
  await flush()
  expect(r.getByDisplayValue('draft')).toBeTruthy()
  fireEvent.click(r.getByText('b.ts'))
  fireEvent.click(r.getByText('Discard changes'))
  await flush()
  expect(fs.readTextFile).toHaveBeenLastCalledWith('/edit/b.ts')
  expect(r.getByDisplayValue('on disk')).toBeTruthy()
})

it('shows the path as breadcrumbs and holds View until edits are saved or reverted', async () => {
  const fs = {
    listDir: vi.fn(async (dir: string) => dir === '/repo'
      ? [{ name: 'src', path: '/repo/src', isDir: true }]
      : [{ name: 'main.ts', path: '/repo/src/main.ts', isDir: false }]),
    writeTextFile: vi.fn(),
    readTextFile: vi.fn(async () => 'export {}\n'),
  } as unknown as SessionFs
  const r = render(<FolderExplorer root="/repo" fs={fs} />)
  await flush()
  fireEvent.click(r.getByText('src'))
  await flush()
  // an open folder turns its chevron, and its children carry a level guide
  expect(r.container.querySelector('[data-tree-path="/repo/src"]')!.querySelector('.tree-chevron[data-open]')).toBeTruthy()
  expect(r.container.querySelector('[data-tree-path="/repo/src/main.ts"]')!.querySelector('.tree-guide')).toBeTruthy()
  fireEvent.click(r.getByText('main.ts'))
  await flush()
  await flush()
  const crumbs = r.container.querySelector('.crumbs')!
  expect([...crumbs.querySelectorAll('.crumb')].map(c => c.textContent)).toEqual(['src', 'main.ts'])
  const view = r.getByRole('button', { name: 'View' })
  expect(r.getByRole('button', { name: 'Edit' }).getAttribute('aria-pressed')).toBe('true')
  expect(view.hasAttribute('disabled')).toBe(false)
  fireEvent.change(r.getByLabelText('File editor'), { target: { value: 'export const x = 1\n' } })
  expect(view.hasAttribute('disabled')).toBe(true)
})
