import { describe, expect, it, vi } from 'vitest'
import { buildFileTree, sameListing } from './file-tree'
import { createReadQueue } from './read-queue'

function entry(path: string, isDir = false) {
  return { path, name: path.slice(path.lastIndexOf('/') + 1), isDir }
}

describe('explorer rows', () => {
  const listings = new Map([
    ['/w', { entries: [entry('/w/.git', true), entry('/w/.config', true), entry('/w/src', true), entry('/w/readme')] }],
    ['/w/src', { entries: [entry('/w/src/a', true), entry('/w/src/app.ts')] }],
    ['/w/src/a', { entries: [] }],
  ])

  it('walks reachable entries only and never exposes .git', () => {
    const open = new Set(['/w/.git', '/w/.config', '/w/src/a'])
    const hidden = buildFileTree('/w', listings, open, false, null)
    expect([...hidden.positions]).toEqual([['/w/src', 0], ['/w/readme', 1]])
    expect([...hidden.dirs]).toEqual(['/w'])
    const shown = buildFileTree('/w', listings, open, true, null)
    expect([...shown.dirs]).toEqual(['/w', '/w/.config'])
    expect(shown.rows[1]).toMatchObject({ kind: 'notice', message: 'Loading…', depth: 1 })
  })

  it('counts placeholders and inline editing in the same coordinate space as reveal', () => {
    const open = new Set(['/w/src', '/w/src/a'])
    const model = buildFileTree('/w', listings, open, false, { kind: 'file', dir: '/w/src' })
    expect(model.inputIndex).toBe(1)
    expect(model.rows[3]).toMatchObject({ kind: 'notice', message: 'Empty folder', depth: 2 })
    expect(model.positions.get('/w/src/app.ts')).toBe(4)
    expect(model.positions.get('/w/readme')).toBe(5)
    const rename = buildFileTree('/w', listings, open, false, { kind: 'rename', path: '/w/src', isDir: true })
    expect(rename.inputIndex).toBe(0)
    expect(rename.positions.get('/w/src/app.ts')).toBe(3)
  })

  it('retains a listing for content-only writes, but detects kind, error and path changes', () => {
    const a = { entries: [entry('/w/item')] }
    expect(sameListing(a, { entries: [entry('/w/item')] })).toBe(true)
    expect(sameListing(a, { ...a, error: 'denied' })).toBe(false)
    expect(sameListing(a, { entries: [entry('/w/item', true)] })).toBe(false)
    expect(sameListing(a, { entries: [entry('/w/b')] })).toBe(false)
  })
})

describe('visible read queue', () => {
  const flush = async () => { await Promise.resolve(); await Promise.resolve() }

  it('bounds concurrent reads, drops obsolete pending work and ignores late results', async () => {
    const done = new Map<string, (value: string) => void>()
    const read = vi.fn((key: string) => new Promise<string>(resolve => done.set(key, resolve)))
    const publish = vi.fn()
    const request = createReadQueue(2, read, publish)
    request(new Set(['a', 'b', 'c']))
    expect([...done.keys()]).toEqual(['a', 'b'])
    request(new Set(['b', 'd']))
    done.get('a')!('obsolete')
    await flush()
    expect([...done.keys()]).toEqual(['a', 'b', 'd'])
    expect(publish).not.toHaveBeenCalled()
    done.get('b')!('ready')
    await flush()
    expect(publish).toHaveBeenCalledWith('b', 'ready')
    request(new Set())
    done.get('d')!('unmounted')
    await flush()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('coalesces invalidations into one fresh read, even if a different directory changes next', async () => {
    const read = vi.fn(async (key: string) => key)
    const publish = vi.fn()
    const request = createReadQueue(2, read, publish)
    const dirs = new Set(['root', 'src'])
    request(dirs)
    request(dirs, new Set(['src']))
    request(dirs, new Set(['src']))
    request(dirs, new Set(['other']))
    await flush()
    await flush()
    expect(read.mock.calls.flat()).toEqual(['root', 'src', 'src'])
    expect(publish.mock.calls).toEqual([['root', 'root'], ['src', 'src']])
  })
})
