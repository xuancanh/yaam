import { afterEach, describe, expect, it } from 'vitest'
import { forgetTyping, noteTyping } from '../../core/typing'
import { isUserTyping, whenNotTyping } from './draft-wait'

afterEach(() => forgetTyping())

describe('draft wait', () => {
  it('counts a recent keystroke, or an unsent draft for longer', () => {
    noteTyping('s', 1000)
    expect(isUserTyping('s', 3000, false)).toBe(true)
    expect(isUserTyping('s', 6000, false)).toBe(false)
    expect(isUserTyping('s', 30_000, true)).toBe(true)
    expect(isUserTyping('s', 70_000, true)).toBe(false)
    expect(isUserTyping('other', 1000, true)).toBe(false)
  })

  it('holds a message until the user stops, never forever', async () => {
    let clock = 0
    const sleep = async (ms: number) => { clock += ms }
    noteTyping('s', 0)
    await whenNotTyping('s', { now: () => clock, sleep, draft: () => false })
    expect(clock).toBe(4000)
    clock = 0
    noteTyping('s', 0)
    await whenNotTyping('s', { now: () => clock, sleep, draft: () => true, maxMs: 10_000 })
    expect(clock).toBe(10_000)
  })
})
