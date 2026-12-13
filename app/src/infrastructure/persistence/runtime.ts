// The persistence save-side runtime: one owner for the debounced main-partition
// and per-session writers, keychain mirroring, the teardown flush, and save-error
// state. It subscribes to the store directly (not via React), arming a writer
// only when the slices it owns change (pure detectors in ./subscribe). Writes are
// gated on markReady() so nothing overwrites the on-disk state before hydration
// has applied the restored snapshot. Native IPC is fine here (this IS the storage
// layer); it must not touch terminals/xterm — that stays a session concern.
import type { AppState, Agent } from '../../core/types'
import * as native from '../../core/native'
import { selectMainState, selectSession } from './schema'
import { redactSecrets, secretEntries } from '../../store/secrets'
import { mainPartitionChanged, secretsChanged, sessionsChanged } from './subscribe'

export interface PersistenceStorePort {
  getState: () => AppState
  subscribe: (listener: (state: AppState, prev: AppState) => void) => () => void
}

export interface PersistenceRuntime {
  /** Accounts confirmed stored in the OS keychain (so they are redacted from the
   *  plaintext file). Shared with hydration, which seeds it from resolved secrets. */
  readonly keychainReady: Set<string>
  /** Enable writes. Called once the restored snapshot has been applied so the
   *  debounced writers can never clobber saved state during load. */
  markReady: () => void
  /** Wire store subscriptions + the close/unload flush. */
  start: () => void
  /** Persist both partitions from the latest state (teardown); resolves once
   *  every write has settled so a caller can await it before closing. */
  flush: () => Promise<void>
  /** Clear timers, remove listeners, and unsubscribe. */
  dispose: () => void
}

export function createPersistenceRuntime(
  store: PersistenceStorePort,
  opts: { onToast: (msg: string) => void; onSaveStatus?: (msg: string | null) => void; isMain?: boolean },
): PersistenceRuntime {
  // Only the main window owns the on-disk state; a workspace satellite forwards
  // its slice to main over ws:sync and must never write files — not even the
  // secret-migration re-save in markReady, which would race main's writer.
  const ownsWrites = opts.isMain !== false
  const keychainReady = new Set<string>()
  // Last values confirmed to match Keychain. This prevents an update to one
  // credential from rewriting every other item (and re-triggering macOS ACL
  // prompts for unchanged items after an app update).
  const mirroredSecrets = new Map<string, string>()
  const savedAgents = new Map<string, Agent>()
  // Ids present at the last sweep. Structural change (add/remove) is judged
  // against this, not savedAgents: a failed write drops its entry from
  // savedAgents to stay dirty, and must not make every later dispatch look
  // structural (that bypassed the backoff and rewrote on each output flush).
  const savedIds = new Set<string>()
  // Last JSON confirmed written per session. Runtime-only edits (responding,
  // attention, a re-created identity after ws:sync) change the object but not
  // the durable content; those skip the IPC + fsync entirely.
  const savedJson = new Map<string, string>()
  let ready = false
  let saveFailed = false
  let mainTimer: number | undefined
  let sessionTimer: number | undefined
  // Max-wait for the trailing debounces: output flushes change agents every
  // 100ms, so a pure trailing timer never fired during a long agent run and a
  // crash lost everything since the last moment of global quiet.
  const MAX_WAIT_MS = 4000
  let mainArmedAt = 0
  let lastMainJson: string | undefined
  let sessionArmedAt = 0
  // Consecutive session-write failures. A persistently failing disk (full,
  // read-only, …) must not spin an 800ms re-arm forever: back off exponentially
  // and give up after MAX_SAVE_ATTEMPTS. On give-up the failed identity stays
  // dirty (dropped from savedAgents below), so the next real state change
  // re-arms a write naturally.
  const MAX_SAVE_ATTEMPTS = 5
  let sessionAttempt = 0
  let started = false
  const unsubs: Array<() => void> = []

  // Sticky save-error signal: toasts auto-dismiss, so a missed one would leave
  // a failing disk invisible. Per-partition flags (a session success must not
  // clear a still-failing main partition) collapse to one message, emitted only
  // on change. Set on the first failure of a streak, cleared by that
  // partition's next success — including after the retry streak gives up, so
  // the signal outlives the backoff and dies only when a write truly lands.
  let mainFailing = false
  let sessionFailing = false
  let lastSignal: string | null = null
  const emitSaveSignal = () => {
    const msg = mainFailing || sessionFailing
      ? "Changes aren't being saved to disk — recent work may be lost on restart"
      : null
    if (msg === lastSignal) return
    lastSignal = msg
    opts.onSaveStatus?.(msg)
  }
  const onSaveOk = (partition: 'main' | 'session') => {
    saveFailed = false
    if (partition === 'main') mainFailing = false; else sessionFailing = false
    emitSaveSignal()
  }

  // warn once per failure streak, not on every debounced save
  const onSaveError = (where: string, partition: 'main' | 'session', e: unknown) => {
    console.error(`[yaam] ${where} save failed:`, e)
    if (partition === 'main') mainFailing = true; else sessionFailing = true
    emitSaveSignal()
    if (!saveFailed) {
      saveFailed = true
      opts.onToast('Could not save state to disk — recent changes may be lost on restart')
    }
  }

  // Main (low-churn) partition: everything durable except the agents. Reads the
  // latest state at fire time and omits credentials confirmed in Keychain.
  const armMain = () => {
    if (!ready || !ownsWrites) return
    if (mainTimer) {
      if (Date.now() - mainArmedAt >= MAX_WAIT_MS) return // let the pending save land
      window.clearTimeout(mainTimer)
    } else mainArmedAt = Date.now()
    mainTimer = window.setTimeout(() => {
      mainTimer = undefined
      void withSecrets(async () => {
        if (!started) return
        const json = mainJson()
        // a satellite's ws:sync replaces its slice with equal content every few
        // seconds; an identical blob needs no IPC, fsync and .bak rotation
        if (json === lastMainJson) return
        lastMainJson = json
        await native.saveStateFile(json).then(() => onSaveOk('main')).catch(e => {
          if (lastMainJson === json) lastMainJson = undefined
          onSaveError('main', 'main', e)
        })
      })
    }, 800)
  }

  // Bounded retry for the sessions writer: re-arm with exponential backoff
  // (800ms → doubling, capped at 30s) up to MAX_SAVE_ATTEMPTS, then stop until
  // the next state change. The toast was already shown on the first failure.
  const retrySessions = (where: string) => {
    // One re-arm per sweep: sibling failures in the same pass share the retry.
    // (If a real state change armed a fresh debounce in the meantime, that
    // sweep retries the still-dirty identity anyway.)
    if (sessionTimer !== undefined) return
    sessionAttempt += 1
    if (sessionAttempt >= MAX_SAVE_ATTEMPTS) {
      console.error(`[yaam] ${where} gave up after ${MAX_SAVE_ATTEMPTS} attempts; will retry on the next state change`)
      return
    }
    armSession(Math.min(800 * 2 ** (sessionAttempt - 1), 30_000))
  }

  // Sessions: one file per session. Diff against the last-saved set and write
  // ONLY the agents whose object identity changed (immutable updates ⇒ a changed
  // reference means changed content), and delete files for removed agents.
  const writeSessions = () => {
    if (!ownsWrites) return
    sessionTimer = undefined // this sweep consumed the pending timer, if any
    const next = new Map<string, Agent>()
    for (const a of store.getState().agents) {
      next.set(a.id, a)
      if (savedAgents.get(a.id) !== a) {
        const json = JSON.stringify(selectSession(a))
        if (savedJson.get(a.id) === json) continue
        savedJson.set(a.id, json)
        native.saveSession(a.id, json).then(() => { onSaveOk('session'); sessionAttempt = 0 }).catch(e => {
          if (savedJson.get(a.id) === json) savedJson.delete(a.id)
          onSaveError('session', 'session', e)
          // This identity was optimistically recorded below. Remove it only if
          // it is still current, so the unchanged session remains dirty and a
          // retry cannot overwrite a newer in-flight revision.
          if (savedAgents.get(a.id) === a) savedAgents.delete(a.id)
          retrySessions('session save')
        })
      }
    }
    let archiveWrite: Promise<void> | undefined
    for (const id of savedAgents.keys()) {
      if (!next.has(id)) {
        const removed = savedAgents.get(id)!
        savedJson.delete(id)
        const st = store.getState()
        const archived = st.archivedWorkspaces?.find(w => w.agents?.some(a => a.id === id))
        const removeArchived = async (entry: NonNullable<typeof archived>) => {
          if (!archiveWrite) {
            // A quick restore may exactly match the previous debounced save.
            // That state is no longer on disk once the archive is written.
            lastMainJson = undefined
            archiveWrite = withSecrets(() => native.saveStateFile(mainJson(), true))
          }
          await archiveWrite
          // A restore can overtake the main write. Never delete its new file.
          const now = store.getState()
          if (!now.agents.some(a => a.id === id) && now.archivedWorkspaces?.includes(entry)) {
            await native.removeSession(id, true)
          }
        }
        const removal = archived ? removeArchived(archived) : native.removeSession(id)
        removal.then(() => { onSaveOk('session'); sessionAttempt = 0 }).catch(e => {
          onSaveError('session removal', 'session', e)
          // Keep a tombstone-like old identity so the next sweep retries the
          // delete. Do not restore it if a session with this id was re-added.
          if (!store.getState().agents.some(a => a.id === id)) savedAgents.set(id, removed)
          retrySessions('session removal')
        })
      }
    }
    savedAgents.clear()
    for (const [id, a] of next) savedAgents.set(id, a)
    savedIds.clear()
    for (const id of next.keys()) savedIds.add(id)
  }
  const armSession = (delay = 800) => {
    if (!ready || !ownsWrites) return
    if (sessionTimer) {
      if (Date.now() - sessionArmedAt >= MAX_WAIT_MS) return // let the pending sweep land
      window.clearTimeout(sessionTimer)
    } else sessionArmedAt = Date.now()
    sessionTimer = window.setTimeout(writeSessions, delay)
  }
  // A session was added or removed (vs the last save) — a structural change, as
  // opposed to a content update on an existing session. New/deleted sessions are
  // persisted immediately so a just-created chat survives a quick restart instead
  // of waiting out the content debounce (and racing the unload flush).
  const sessionSetChanged = (agents: readonly Agent[]) => {
    if (agents.length !== savedIds.size) return true
    for (const a of agents) if (!savedIds.has(a.id)) return true
    return false
  }

  // All main writers, including close and workspace archive, share one
  // credential queue. Saving first would rotate plaintext into the backup.
  let dirtySecrets = false
  let syncing: Promise<void> | undefined
  async function mirrorSecrets() {
    const entries = secretEntries(store.getState())
    const accounts = new Set(entries.map(e => e.account))
    for (const account of keychainReady) {
      if (!accounts.has(account)) entries.push({ account, value: '' })
    }
    for (const { account, value } of entries) {
      try {
        if (value) {
          if (keychainReady.has(account) && mirroredSecrets.get(account) === value) continue
          await native.secretSet(account, value)
          mirroredSecrets.set(account, value)
          keychainReady.add(account)
        } else if (keychainReady.has(account)) {
          await native.secretDelete(account)
          keychainReady.delete(account)
          mirroredSecrets.delete(account)
        }
      } catch {
        // A failed rotation leaves the old value in Keychain. Preserve
        // the new value in the file under the existing fallback policy.
        if (value) {
          keychainReady.delete(account)
          mirroredSecrets.delete(account)
        }
        console.error('[yaam] keychain update failed')
      }
    }
  }

  function withSecrets(save: () => Promise<void>): Promise<void> {
    if (syncing) return syncing.then(() => withSecrets(save))
    if (!dirtySecrets || !native.isTauri) return save()
    dirtySecrets = false
    syncing = mirrorSecrets().finally(() => { syncing = undefined })
    return syncing.then(() => withSecrets(save))
  }

  function mainJson() {
    return JSON.stringify(redactSecrets(selectMainState(store.getState()), keychainReady))
  }

  // Persist both partitions from the latest state, through the same selectors as
  // the debounced writers so they can never drift apart. Resolves once every
  // write settles, so teardown can await durability before closing the window.
  const flush = async (): Promise<void> => {
    if (!ownsWrites) return // satellites never write — main owns the files
    // before hydration has applied the restored snapshot, the store holds seed
    // state: a quit during boot must not write that over the real files
    if (!ready) return
    const st = store.getState()
    const writes: Array<Promise<unknown>> = [
      withSecrets(() => native.saveStateFile(mainJson()))
        .then(() => onSaveOk('main')).catch(e => onSaveError('main', 'main', e)),
    ]
    for (const a of st.agents) {
      if (savedAgents.get(a.id) !== a) {
        const json = JSON.stringify(selectSession(a))
        if (savedJson.get(a.id) === json) continue
        writes.push(native.saveSession(a.id, json)
          .then(() => onSaveOk('session')).catch(e => onSaveError('session', 'session', e)))
      }
    }
    await Promise.allSettled(writes)
  }
  // Fallback flush for a plain-browser dev context, where there is no Tauri
  // close lifecycle to coordinate with (best-effort, can't be awaited).
  const onBeforeUnload = () => { void flush() }

  return {
    keychainReady,
    markReady() {
      ready = true
      // The hydrated sessions are exactly what is on disk: seed the saved set
      // so the first output flush after boot doesn't look structural and
      // rewrite every session file at once.
      for (const a of store.getState().agents) { savedAgents.set(a.id, a); savedIds.add(a.id) }
      // Hydration has already resolved these accounts from Keychain, so their
      // in-memory values are known mirrors and must not be written back. Any
      // legacy plaintext credential is migrated once after boot.
      const entries = secretEntries(store.getState())
      for (const { account, value } of entries) {
        if (keychainReady.has(account) && value) mirroredSecrets.set(account, value)
      }
      if (ownsWrites && native.isTauri && entries.some(({ account, value }) => value && !keychainReady.has(account))) {
        dirtySecrets = true
        armMain()
      }
    },
    start() {
      if (started) return
      started = true
      unsubs.push(store.subscribe((s, prev) => {
        if (ready && secretsChanged(s, prev)) dirtySecrets = true
        if (mainPartitionChanged(s, prev)) armMain()
      }))
      unsubs.push(store.subscribe((s, prev) => {
        if (!sessionsChanged(s, prev)) return
        if (ready && sessionSetChanged(s.agents)) {
          if (sessionTimer) window.clearTimeout(sessionTimer)
          writeSessions()
        } else armSession()
      }))
      // The Tauri close→flush→destroy handshake is owned by the (role-aware)
      // app runtime, which flushes only for the main window and also closes its
      // workspace satellites. Here we keep just the plain-browser fallback.
      if (!native.isTauri) window.addEventListener('beforeunload', onBeforeUnload)
    },
    flush,
    dispose() {
      started = false
      if (mainTimer) window.clearTimeout(mainTimer)
      if (sessionTimer) window.clearTimeout(sessionTimer)
      for (const u of unsubs) u()
      unsubs.length = 0
      mainTimer = undefined; sessionTimer = undefined
      window.removeEventListener('beforeunload', onBeforeUnload)
    },
  }
}
