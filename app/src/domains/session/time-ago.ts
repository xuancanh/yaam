import type { PastSession } from '../../core/native'

/** "3h ago" from an ISO string, epoch seconds or epoch ms. */
export function ago(at: PastSession['updatedAt'], now = Date.now()) {
  const ms = typeof at === 'number' ? (at < 1e12 ? at * 1000 : at) : at ? Date.parse(at) : NaN
  if (!Number.isFinite(ms)) return ''
  const m = Math.max(0, Math.round((now - ms) / 60000))
  if (m < 1) return 'now'
  if (m < 60) return m + 'm ago'
  if (m < 48 * 60) return Math.round(m / 60) + 'h ago'
  return Math.round(m / 1440) + 'd ago'
}
