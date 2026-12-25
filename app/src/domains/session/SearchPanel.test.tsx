// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Agent } from '../../core/types'
import type { SearchResult } from '../../core/native'
import { parseGrep } from './remote-native'

const searchText = vi.fn<(root: string, query: string, opts?: object) => Promise<SearchResult>>()
const requestOpenFile = vi.fn()
const sessionFs = vi.fn((..._a: unknown[]) => ({ searchText }))
vi.mock('./remote-native', async orig => ({
  ...(await orig()),
  sessionFs: (...a: unknown[]) => sessionFs(...a),
}))
vi.mock('./open-file-bus', () => ({ requestOpenFile: (...a: unknown[]) => requestOpenFile(...a) }))
vi.mock('../../components/FileIcon', () => ({ FileIcon: () => null }))

import { SearchPanel } from './SearchPanel'

afterEach(() => { cleanup(); searchText.mockReset(); requestOpenFile.mockReset() })

let n = 0
const agent = () => ({ id: `s${++n}`, name: 'alpha', cwd: '/repo', kind: 'real' }) as unknown as Agent

const RESULT: SearchResult = {
  matches: [
    { path: 'src/a.ts', line: 3, col: 7, text: 'const needle = 1' },
    { path: 'src/a.ts', line: 9, col: 1, text: 'needle()' },
    { path: 'README.md', line: 1, col: 5, text: 'the needle here' },
  ],
  filesScanned: 12,
  truncated: false,
}

async function search(query: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Search in files' }), { target: { value: query } })
  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search in files' }), { key: 'Enter' }) })
}

describe('SearchPanel', () => {
  it('groups matches by file, highlights them and opens one at its line', async () => {
    searchText.mockResolvedValue(RESULT)
    render(<SearchPanel agent={agent()} />)
    await search('needle')
    expect(searchText).toHaveBeenCalledWith('/repo', 'needle', { regex: false, caseSensitive: false, wholeWord: false })
    // scoped to the session folder, like the Files panel
    expect(sessionFs).toHaveBeenCalledWith(undefined, expect.stringMatching(/^s\d+$/), '/repo')
    expect(screen.getByRole('status').textContent).toBe('3 results in 2 files')
    expect(screen.getAllByRole('treeitem').map(t => t.getAttribute('aria-label'))).toEqual(['src/a.ts', 'README.md'])
    const marks = document.querySelectorAll('mark')
    expect([...marks].map(m => m.textContent)).toEqual(['needle', 'needle', 'needle'])
    fireEvent.click(screen.getByTitle('src/a.ts:9'))
    expect(requestOpenFile).toHaveBeenCalledWith(expect.stringMatching(/^s\d+$/), '/repo/src/a.ts', 9)
  })

  it('passes the toggles to the search and moves through matches with the keyboard', async () => {
    searchText.mockResolvedValue(RESULT)
    render(<SearchPanel agent={agent()} />)
    await search('needle')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Match case' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use regular expression' })) })
    expect(searchText).toHaveBeenLastCalledWith('/repo', 'needle', { regex: true, caseSensitive: true, wholeWord: false })
    expect(screen.getByRole('button', { name: 'Match case' }).getAttribute('aria-pressed')).toBe('true')
    const box = screen.getByRole('textbox', { name: 'Search in files' })
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(requestOpenFile).toHaveBeenLastCalledWith(expect.any(String), '/repo/README.md', 1)
  })

  it('folds a file and shows search errors', async () => {
    searchText.mockResolvedValueOnce(RESULT).mockRejectedValueOnce(new Error('invalid pattern: unclosed group'))
    render(<SearchPanel agent={agent()} />)
    await search('needle')
    fireEvent.click(screen.getByTitle('src/a.ts'))
    expect(screen.queryByTitle('src/a.ts:3')).toBeNull()
    await search('needle(')
    expect(screen.getByRole('status').textContent).toBe('invalid pattern: unclosed group')
  })
})

describe('parseGrep', () => {
  it('reads grep -rn output, computes columns and marks truncation', () => {
    const out = './src/a.ts:3:const Needle = 1\n./b.md:10:a needle\ngrep: ./x: Permission denied\n./c.txt:1:needle'
    const r = parseGrep(out, 'needle', {}, 2)
    expect(r.matches).toEqual([
      { path: 'src/a.ts', line: 3, col: 7, text: 'const Needle = 1' },
      { path: 'b.md', line: 10, col: 3, text: 'a needle' },
    ])
    expect(r.truncated).toBe(true)
    expect(parseGrep('./a:1:Needle', 'needle', { caseSensitive: true }, 10).matches[0].col).toBe(1)
  })
})
