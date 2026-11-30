import { describe, expect, it, vi } from 'vitest'
vi.mock('@xterm/xterm', () => ({ Terminal: class {} }))
import { encodeAppClick, encodeAppScroll } from './terminals'

const base = { mouse: false, appCursor: false, encoding: 'SGR', cols: 80, rows: 24 }

describe('encodeAppScroll', () => {
  it('sends SGR wheel reports to a mouse-reporting TUI', () => {
    expect(encodeAppScroll({ ...base, mouse: true }, -2)).toBe('\x1b[<64;40;12M'.repeat(2))
    expect(encodeAppScroll({ ...base, mouse: true }, 1)).toBe('\x1b[<65;40;12M')
  })
  it('uses the legacy encoding when the app asked for it', () => {
    expect(encodeAppScroll({ ...base, mouse: true, encoding: 'DEFAULT' }, 1)).toBe('\x1b[M' + String.fromCharCode(97, 72, 44))
  })
  it('falls back to arrow keys, honoring application-cursor mode', () => {
    expect(encodeAppScroll(base, -3)).toBe('\x1b[A'.repeat(3))
    expect(encodeAppScroll({ ...base, appCursor: true }, 2)).toBe('\x1bOB'.repeat(2))
  })
  it('caps a burst and ignores zero', () => {
    expect(encodeAppScroll(base, 0)).toBe('')
    expect(encodeAppScroll(base, 500).length).toBe(30 * 3)
  })
})

describe('encodeAppClick', () => {
  const m = { tracking: 'vt200', encoding: 'SGR', cols: 80, rows: 24 }
  it('sends an SGR press and release at the tapped cell', () => {
    expect(encodeAppClick(m, 12, 5)).toBe('\x1b[<0;12;5M\x1b[<0;12;5m')
  })
  it('clamps to the screen and honors X10 and the legacy encoding', () => {
    expect(encodeAppClick(m, 99, 0)).toBe('\x1b[<0;80;1M\x1b[<0;80;1m')
    expect(encodeAppClick({ ...m, tracking: 'x10' }, 3, 4)).toBe('\x1b[<0;3;4M')
    expect(encodeAppClick({ ...m, encoding: 'DEFAULT' }, 1, 1)).toBe('\x1b[M !!\x1b[M#!!')
  })
})
