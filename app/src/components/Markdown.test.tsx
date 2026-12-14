// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Markdown, MarkdownLinks, linkTarget } from './Markdown'
import { openExternal, openPath } from '../infrastructure/native/open'

vi.mock('../infrastructure/native/open', () => ({ openExternal: vi.fn(async () => {}), openPath: vi.fn(async () => {}) }))
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('Markdown', () => {
  it('renders GitHub-flavored blocks', () => {
    const view = render(<Markdown text={'# Title\n\n| a | b |\n|:-|-:|\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n  - nested\n\n3. third\n4. fourth\n\n~~gone~~ and **bold**\n\n> quoted\n\n```ts\nconst x = 1\n```'} />)
    expect(view.getByRole('heading', { level: 1 }).textContent).toBe('Title')
    expect(view.container.querySelector('td:last-child')!.getAttribute('style')).toContain('text-align: right')
    const boxes = view.getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.map(b => b.checked)).toEqual([true, false])
    expect(view.getByText('nested')).toBeTruthy()
    expect(view.getByText('3.')).toBeTruthy()
    expect(view.container.querySelector('s')!.textContent).toBe('gone')
    expect(view.container.querySelector('pre')!.innerHTML).toContain('<span')
  })

  it('shows raw HTML as text and never renders it', () => {
    const view = render(<Markdown text={'<img src=x onerror="alert(1)">\n\nhi <b>there</b>'} />)
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('b')).toBeNull()
    expect(view.container.textContent).toContain('<img src=x')
  })

  it('opens web links in the browser, never in the app webview', () => {
    const view = render(<Markdown text={'See [docs](https://example.com/a) or www.example.org'} />)
    const click = fireEvent.click(view.getByText('docs'))
    expect(click).toBe(false) // default navigation prevented
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a')
    fireEvent.click(view.getByText('www.example.org'))
    expect(openExternal).toHaveBeenLastCalledWith('http://www.example.org')
  })

  it('opens file links in the session, with code spans that name files', () => {
    const file = vi.fn()
    const view = render(<MarkdownLinks.Provider value={{ file }}>
      <Markdown text={'Edited [login](src/login.ts#L12) and `app/main.rs:40`, not `npm test`.'} />
    </MarkdownLinks.Provider>)
    fireEvent.click(view.getByText('login'))
    expect(file).toHaveBeenLastCalledWith('src/login.ts', 12)
    fireEvent.click(view.getByText('app/main.rs:40'))
    expect(file).toHaveBeenLastCalledWith('app/main.rs', 40)
    expect(view.getByText('npm test').closest('a')).toBeNull()
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('reveals absolute paths without a session, and drops unsafe schemes', () => {
    const view = render(<Markdown text={'[log](/tmp/run.log) [x](javascript:alert(1)) [m](mailto:a@b.c)'} />)
    fireEvent.click(view.getByText('log'))
    expect(openPath).toHaveBeenCalledWith('/tmp/run.log', 'reveal')
    expect(view.getByText('x').closest('a')).toBeNull()
    expect(view.getByText('m').closest('a')).toBeNull()
  })

  it('classifies link targets', () => {
    expect(linkTarget('file:///Users/me/a%20b.ts')).toEqual({ kind: 'file', path: '/Users/me/a b.ts' })
    expect(linkTarget('~/notes.md:3:7')).toEqual({ kind: 'file', path: '~/notes.md', line: 3 })
    expect(linkTarget('#section')).toBeNull()
    expect(linkTarget('vscode://file/x')).toBeNull()
  })
})
