// Lightweight external store for the mobile companion.
// Isolates snapshot/connection updates so a streaming `chats` or `master` delta
// only re-renders the component subscribed to that slice, instead of cascading
// through the entire root MobileApp tree on every 200ms push.
import { useSyncExternalStore } from 'react'
import type { RemoteSnapshot } from '../domains/remote/snapshot'
import { reconcile } from './reconcile'

export interface MobileState {
  snap: RemoteSnapshot | null
  online: boolean
  updatedAt: number
}

let state: MobileState = { snap: null, online: true, updatedAt: 0 }
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) fn()
}

export function getMobileState(): MobileState {
  return state
}

export function subscribeMobile(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function setMobileSnap(next: RemoteSnapshot | null): void {
  const merged = next && state.snap ? reconcile(state.snap, next) : next
  if (merged === state.snap) return
  state = { ...state, snap: merged }
  emit()
}

export function patchMobileSnap(patch: Partial<RemoteSnapshot>): void {
  if (!state.snap) return
  const merged = reconcile(state.snap, { ...state.snap, ...patch })
  if (merged === state.snap) return
  state = { ...state, snap: merged }
  emit()
}

export function setMobileOnline(online: boolean, updatedAt?: number): void {
  const nextUpdated = updatedAt ?? state.updatedAt
  if (state.online === online && state.updatedAt === nextUpdated) return
  state = { ...state, online, updatedAt: nextUpdated }
  emit()
}

export function useMobileSelector<T>(selector: (s: MobileState) => T): T {
  return useSyncExternalStore(
    subscribeMobile,
    () => selector(state),
    () => selector(state),
  )
}
