import { expect, it } from 'vitest'
import { ago } from './time-ago'

it('reads ISO strings, epoch seconds and epoch ms', () => {
  const now = Date.parse('2026-12-14T12:00:00Z')
  expect(ago('2026-12-14T09:00:00Z', now)).toBe('3h ago')
  expect(ago(now / 1000 - 600, now)).toBe('10m ago')
  expect(ago(now - 3 * 86400000, now)).toBe('3d ago')
  expect(ago(null, now)).toBe('')
})
