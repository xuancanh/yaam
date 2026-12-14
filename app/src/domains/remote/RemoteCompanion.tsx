// Headless driver for the phone remote: while Settings → Phone remote is on,
// runs the Rust axum server, publishes debounced fleet snapshots, drains the
// command queue, and surfaces pairing requests as explicit approval dialogs.
// Every command is applied through the SAME conductor actions the desktop
// buttons use, so a paired phone can never do anything the UI can't.
//
// MAIN WINDOW ONLY: the command queue is shared process-wide, so if a spun-out
// workspace satellite also mounted this it would drain commands into its own
// pinned state — a phone `workspace_switch` would land in the wrong window and
// the main snapshot (the one the phone sees) would never change. Like every
// other single-owner runtime, it belongs to the main window.
import { guiHistoryPage } from './gui-history'
import { useEffect, useRef } from 'react'
import { isSatelliteWindow } from '../../core/window-role'
import { dispatch, useAppStore } from '../../core/store'
import { useActions, useConductorSelector, sameAgentsIgnoringOutput } from '../../store'
import type { AppState } from '../../core/types'
import {
  gitFileDiffSide, gitStatus, listDir, readFileB64, readTextFile,
  remoteActive, remoteApprovePair, remoteDenyPair, remotePendingPairs, remotePublish,
  remotePush, remotePushCount, remoteRespond, remoteSetDevices, remoteStart, remoteStop, remoteWaitCommands, writeSession,
} from '../../core/native'
import type { RemoteCommand } from '../../core/native'
import { appClickInput, appScrollInput, appScrolls, isAppCursorMode, reclaimTerminal, remoteResize, repaintSession, serializeScreen, terminalSize } from '../../core/terminals'
import { confirmAction } from '../../components/Confirm'
import { b64ToBytes, extractFileText } from '../../shared/filetext'
import { applyGuiCommand } from './gui-command'
import { buildRemoteSnapshot } from './snapshot'
import { newAlerts, pushCandidates, sameGuiAlertInputs } from './push-events'
import { flowFor, onFlow } from '../session/session-flow'
import { liveStepOf } from '../session/runs'
import { checkedGitFile, phoneGitStatus } from './git-review'
import { authorizedRemoteRoot, remoteCommandAllowed } from './authorization'

/** how often to re-read how many devices take push alerts */
const PUSH_COUNT_EVERY_MS = 30_000
/** desktop counts as attended this long after the last key/click (with focus) */
const DESKTOP_ACTIVE_MS = 120_000
/** cap a burst (e.g. several sessions blocking at once) */
const MAX_ALERTS_AT_ONCE = 3

// throttle, not debounce: chat deltas land in the store every animation frame,
// and a debounce that restarts on each one starves the phone until the stream
// pauses. This is the streaming granularity remotes see.
const PUBLISH_EVERY_MS = 200
const POLL_MS = 800 // pairing + phone-presence checks
const COMMAND_WAIT_MS = 1500 // long-poll window of the command drain

const REMOTE_KEY_BYTES: Record<string, string> = {
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  'shift+tab': '\x1b[Z', // CSI Z — back-tab / reverse-tab
  backspace: '\x7f',
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  'ctrl+z': '\x1a',
  'ctrl+l': '\x0c',
  'ctrl+r': '\x12',
  'ctrl+a': '\x01',
  'ctrl+e': '\x05',
  pgup: '\x1b[5~',
  pgdn: '\x1b[6~',
  home: '\x1b[H',
  end: '\x1b[F',
  '1': '1',
  '2': '2',
  '3': '3',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
}

/** Client-side token mint (same alphabet the server uses). */
function mintToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), b => (b % 36).toString(36)).join('')
}

/** One session's terminal, serialized with colors/layout for the mobile xterm. */
type TermSnap = { data: string; cols: number; rows?: number; appScroll?: 'mouse' | 'keys' }
function termSize(id: string): Omit<TermSnap, 'data'> {
  const sz = terminalSize(id)
  const mode = appScrolls(id)
  const app = mode ? { appScroll: mode } : {}
  return sz ? { cols: sz.cols, rows: sz.rows, ...app } : { cols: 80, ...app }
}
function termFor(id: string): TermSnap {
  return { data: serializeScreen(id), ...termSize(id) }
}

const RPC_READ_CAP = 200_000
const approvedGitRoots = new Map<string, string>()

/** fs/git browsing computed on the desktop with its normal native adapters;
 *  the answer lands in the server's response store for the phone to pick up. */
async function answerRpc(kind: string, requestId: string, payload: string, actions: ReturnType<typeof useActions>): Promise<void> {
  const respond = (v: unknown) => remoteRespond(requestId, JSON.stringify(v))
  try {
    switch (kind) {
      case 'rpc_gui': {
        await applyGuiCommand(useAppStore.getState(), JSON.parse(payload), actions)
        return await respond({ ok: true })
      }
      case 'rpc_gui_history':
        return await respond(await guiHistoryPage(useAppStore.getState(), JSON.parse(payload)))
      case 'rpc_fs_list': {
        const root = authorizedRemoteRoot(useAppStore.getState(), payload)
        if (!root) return await respond({ error: 'path outside active session folders' })
        const entries = await listDir(payload, root)
        return await respond({ entries: entries.map(e => ({ name: e.name, path: e.path, isDir: e.isDir })) })
      }
      case 'rpc_fs_read': {
        const root = authorizedRemoteRoot(useAppStore.getState(), payload)
        if (!root) return await respond({ error: 'path outside active session folders' })
        const name = payload.slice(payload.lastIndexOf('/') + 1)
        // office docs: extract readable text desktop-side (same as the chat pipeline)
        if (/\.(docx|xlsx|pptx)$/i.test(name)) {
          const extracted = await extractFileText(name, b64ToBytes(await readFileB64(payload, root)))
          return await respond({ text: extracted.text ?? '(no text extracted)', kind: 'office' })
        }
        const text = await readTextFile(payload, root)
        return await respond({ text: text.length > RPC_READ_CAP ? `${text.slice(0, RPC_READ_CAP)}\n… (truncated)` : text })
      }
      case 'rpc_fs_b64': {
        // binary payloads for the rich viewer (images, PDFs) — size-capped
        const root = authorizedRemoteRoot(useAppStore.getState(), payload)
        if (!root) return await respond({ error: 'path outside active session folders' })
        const b64 = await readFileB64(payload, root)
        if (b64.length > 8_000_000) return await respond({ error: 'file too large to preview remotely' })
        return await respond({ b64 })
      }
      case 'rpc_git_status': {
        const root = authorizedRemoteRoot(useAppStore.getState(), payload)
        if (!root) return await respond({ error: 'path outside active session folders' })
        await listDir(payload, root) // canonical/symlink-safe authorization
        const { status: st, cwd, repositories } = await phoneGitStatus(payload, root)
        if (!authorizedRemoteRoot(useAppStore.getState(), cwd)) throw new Error('Session folder changed.')
        if (approvedGitRoots.size >= 100) approvedGitRoots.clear()
        approvedGitRoots.set(st.root, cwd)
        return await respond({ root: st.root, branch: st.branch, repositories, files: st.files })
      }
      case 'rpc_git_diff': {
        const req = JSON.parse(payload) as { root: string; path: string; staged: boolean }
        // A repository root can be above the session directory.
        const cwd = approvedGitRoots.get(req.root)
        const scope = cwd && authorizedRemoteRoot(useAppStore.getState(), cwd)
        if (!cwd || !scope) throw new Error('Refresh Git status for the active folder.')
        await listDir(cwd, scope)
        const status = await gitStatus(cwd)
        if (status.root !== req.root || !checkedGitFile(status.files, req.path, req.staged) ||
          !authorizedRemoteRoot(useAppStore.getState(), cwd)) throw new Error('Changes moved. Refresh Git status.')
        return await respond({ diff: await gitFileDiffSide(req.root, req.path, req.staged) })
      }
      default:
        return await respond({ error: `unknown rpc ${kind}` })
    }
  } catch (e) {
    await respond({ error: e instanceof Error ? e.message : String(e) }).catch(() => {})
  }
}

export function RemoteCompanion() {
  const enabled = useConductorSelector(s => s.settings.remoteEnabled === true) && !isSatelliteWindow()
  const devices = useConductorSelector(s => s.settings.remoteDevices)
  /** user edited/regenerated the token in Settings → restart the server on it */
  const tokenKey = useConductorSelector(s => s.settings.remoteToken ?? '')
  const rotate = useConductorSelector(s => s.settings.remoteTokenRotate === true)
  const actions = useActions()
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  /** pairing requests already showing a dialog — never double-prompt */
  const prompted = useRef(new Set<string>())

  const startedRef = useRef(false)

  // keep the server's device set in sync with the persisted copy (revokes too)
  useEffect(() => {
    if (enabled) void remoteSetDevices(devices ?? [])
  }, [enabled, devices])

  // hot-swap the URL token in place without restarting the HTTP listener or
  // dropping active SSE/terminal streams (`remote_start` updates the token when
  // the server is already running)
  useEffect(() => {
    if (!enabled || !startedRef.current || !tokenKey) return
    void remoteStart(undefined, tokenKey)
      .then(info => {
        dispatch(s => ({ ...s, remoteInfo: info }))
        if (useAppStore.getState().settings.remoteToken !== info.token) {
          actionsRef.current.updateSettings({ remoteToken: info.token, remoteTokenAt: Date.now() })
        }
      })
      .catch(() => {})
  }, [enabled, tokenKey])

  // auto-rotation: mint a fresh token once the user-chosen period elapses.
  // Updating the setting restarts the server on the new token; paired devices
  // keep working (their tokens are independent), only links must be re-copied.
  useEffect(() => {
    if (!enabled || !rotate) return
    const check = () => {
      const st = useAppStore.getState().settings
      const periodMs = Math.max(0.1, st.remoteTokenRotateHours ?? 24) * 3_600_000
      if (Date.now() - (st.remoteTokenAt ?? 0) >= periodMs) {
        actionsRef.current.updateSettings({ remoteToken: mintToken(), remoteTokenAt: Date.now() })
      }
    }
    check()
    const iv = setInterval(check, 60_000)
    return () => clearInterval(iv)
  }, [enabled, rotate])

  useEffect(() => {
    // Satellite windows must never touch the server lifecycle: the Rust remote
    // manager is process-wide, so a satellite mounting with enabled=false would
    // remoteStop() the very server the MAIN window is running — opening a
    // workspace window would kill the phone remote out from under the phone.
    if (isSatelliteWindow()) return
    if (!enabled) {
      dispatch(s => (s.remoteInfo ? { ...s, remoteInfo: null } : s))
      void remoteStop()
      return
    }
    let dead = false
    let throttle: ReturnType<typeof setTimeout> | null = null

    let wasActive = false
    let lastPublished = ''
    // Sessions a phone is viewing whose LIVE byte stream is down (session_focus
    // with snap:true), keyed per device so one phone blurring never breaks another.
    const focusedRemote = new Map<string, Set<string>>()
    // PTYs sized to a phone (fit mode), keyed per device so multi-phone viewers
    // only reclaim back to desktop width once the LAST phone blurs.
    const resizedByPhone = new Map<string, Set<string>>()
    const addOwner = (m: Map<string, Set<string>>, id: string, dev: string) => {
      let set = m.get(id)
      if (!set) { set = new Set(); m.set(id, set) }
      set.add(dev)
    }
    const delOwner = (m: Map<string, Set<string>>, id: string, dev: string): boolean => {
      const set = m.get(id)
      if (!set) return true
      set.delete(dev)
      if (set.size === 0) { m.delete(id); return true }
      return false
    }
    const snapTermFor = (id: string): TermSnap =>
      ((focusedRemote.get(id)?.size ?? 0) > 0 ? termFor(id) : { data: '', ...termSize(id) })
    // sessions whose structured flow a phone has open (session_watch); the
    // flow ring lives outside the store, so its changes schedule a publish
    const viewers = new Map<string, Set<string>>()
    const watched = new Map<string, () => void>()
    const snapFlowFor = (id: string) => (watched.has(id) ? flowFor(id) : null)
    // lock-screen alerts. Unlike snapshots these matter most when NO phone is
    // connected, so they run on their own (cheap: no terminals or flows) and
    // only while some device has push turned on.
    let pushSubs = 0
    let alertKeys: Set<string> | null = null // null: next look only seeds
    let alertWs = ''
    let lastInput = 0
    const onInput = () => { lastInput = Date.now() }
    window.addEventListener('keydown', onInput, true)
    window.addEventListener('pointerdown', onInput, true)
    const refreshPushCount = () => {
      void remotePushCount().then(n => {
        if (dead) return
        if (n && !pushSubs) alertKeys = null
        pushSubs = n
      }).catch(() => {})
    }
    refreshPushCount()
    const pushTimer = setInterval(refreshPushCount, PUSH_COUNT_EVERY_MS)
    // what alerts depend on, by identity: output churn (every 100ms while a
    // session prints) leaves it all unchanged, and the full snapshot build
    // then ran for nothing up to five times a second
    let alertInputs: { agents: AppState['agents']; tasks: unknown; messages: unknown; approvals: unknown; busy: unknown; ws: string } | null = null
    const alertInputsSame = (st: AppState) => {
      const prev = alertInputs
      alertInputs = { agents: st.agents, tasks: st.tasks, messages: st.messages, approvals: st.pendingToolApprovals, busy: st.masterBusy, ws: st.activeWorkspace }
      return !!prev && prev.tasks === st.tasks && prev.messages === st.messages && prev.approvals === st.pendingToolApprovals
        && prev.busy === st.masterBusy && prev.ws === st.activeWorkspace && sameAgentsIgnoringOutput(prev.agents, st.agents)
        && st.agents.every((a, i) => sameGuiAlertInputs(prev.agents[i], a))
    }
    const checkAlerts = (prebuilt?: ReturnType<typeof buildRemoteSnapshot>) => {
      if (!pushSubs) return
      const st = useAppStore.getState()
      if (alertKeys && alertInputsSame(st)) return
      const snap = prebuilt ?? buildRemoteSnapshot(st)
      const cur = pushCandidates(snap)
      const keys = new Set(cur.keys())
      // first look, or a workspace switch: everything reads as new, but none
      // of it just happened
      if (!alertKeys || snap.workspaceId !== alertWs) { alertKeys = keys; alertWs = snap.workspaceId; return }
      const fresh = newAlerts(alertKeys, cur)
      alertKeys = keys
      if (!fresh.length) return
      // someone is working at the desktop right now: it already shows this
      if (document.hasFocus() && Date.now() - lastInput < DESKTOP_ACTIVE_MS) return
      for (const a of fresh.slice(0, MAX_ALERTS_AT_ONCE)) void remotePush(a).catch(() => {})
    }

    const publish = (forceCheck = false) => {
      if (dead) return
      // When idle (no phone connected), skip calling remoteActive() 5x/sec on
      // every desktop store mutation — the 800ms presence poll detects new
      // connections and invokes publish(true).
      if (!wasActive && !forceCheck) {
        checkAlerts()
        return
      }
      void remoteActive().then(active => {
        if (dead) return
        if (!active || !wasActive) lastPublished = '' // a reconnecting phone needs a send
        wasActive = active
        if (!active) {
          checkAlerts()
          return
        }
        // Build the snapshot once and share it with push alert checking.
        const snap = buildRemoteSnapshot(useAppStore.getState(), snapTermFor, snapFlowFor, id => viewers.has(id), a => liveStepOf(a, flowFor(a.id), a.runs?.at(-1)?.startedAt))
        checkAlerts(snap)
        // ts zeroed: a clock in the payload would make every publish unique
        // and defeat the server's skip-identical-snapshot check
        const json = JSON.stringify({ ...snap, ts: 0 })
        // the same bytes again: skip the IPC hop and the server's compare
        if (json === lastPublished) return
        lastPublished = json
        void remotePublish(json)
      }).catch(() => {})
    }

    // stable connect links: always run on the persisted token (minted once,
    // rotated only by the user or the auto-rotation timer above)
    void remoteStart(undefined, useAppStore.getState().settings.remoteToken)
      .then(info => {
        if (dead) return
        startedRef.current = true
        dispatch(s => ({ ...s, remoteInfo: info }))
        const cur = useAppStore.getState().settings
        if (cur.remoteToken !== info.token) {
          actionsRef.current.updateSettings({ remoteToken: info.token, remoteTokenAt: Date.now() })
        }
        // re-hydrate paired devices after EVERY (re)start — a phone that
        // reaches the fresh server before hydration would read as unpaired
        // and get bounced back to the pairing screen
        void remoteSetDevices(cur.remoteDevices ?? [])
        publish(true)
      })
      .catch(e => {
        console.error('[yaam] remote companion failed to start:', e)
        dispatch(s => ({ ...s, toast: `Phone remote failed: ${e instanceof Error ? e.message : String(e)}` }))
      })

    const schedule = () => {
      if (throttle) return
      throttle = setTimeout(() => { throttle = null; publish() }, PUBLISH_EVERY_MS)
    }
    const unsub = useAppStore.subscribe(schedule)

    const applyCommand = (c: RemoteCommand) => {
      if (!remoteCommandAllowed(useAppStore.getState(), c)) {
        console.warn('[yaam] rejected out-of-scope remote command:', c.kind)
        return
      }
      if (c.kind.startsWith('rpc_')) { void answerRpc(c.kind, c.id, c.text, actionsRef.current); return }
      const a = actionsRef.current
      switch (c.kind) {
        case 'master_send': return a.sendMessage(c.text)
        // the desktop and the phone share ONE active workspace — switching
        // from the phone switches the desktop too (by design, like the tabs)
        case 'workspace_switch': return a.switchWorkspace(c.id)
        case 'chat_send': return a.sendChatMessage(c.id, c.text)
        // start a fresh conversation with a durable agent (c.id = agent id);
        // the phone spots the new chat in the next snapshot and opens it
        case 'chat_new': return void a.newChatSession(undefined, undefined, undefined, undefined, undefined, c.id || undefined)
        case 'task_chat': return a.sendTaskChat(c.id, c.text)
        case 'task_start': return a.startTask(c.id)
        // phone drafts can span lines: paste them as one prompt so an embedded
        // newline does not submit early
        case 'session_input': return c.text.includes('\n') ? a.sendPrompt(c.id, c.text, 'Sent a prompt from the phone') : a.sendInput(c.id, c.text)
        case 'session_key': {
          // Arrow keys respect DECCKM (application cursor mode): TUIs expect
          // SS3 (`\x1bOA`) instead of CSI (`\x1b[A`) when DECCKM is active.
          const arrowDir: Record<string, string> = { up: 'A', down: 'B', right: 'C', left: 'D' }
          const dir = arrowDir[c.text]
          const seq = dir
            ? `\x1b${isAppCursorMode(c.id) ? 'O' : '['}${dir}`
            : REMOTE_KEY_BYTES[c.text]
          if (seq) void writeSession(c.id, seq).catch(() => {})
          return
        }
        // a phone drag over a full-screen TUI: the app does the scrolling
        case 'session_scroll': {
          const seq = appScrollInput(c.id, Number(c.text))
          if (seq) void writeSession(c.id, seq).catch(() => {})
          return
        }
        // a phone tap on a mouse-reporting TUI: click its button
        case 'session_click': {
          try {
            const d = JSON.parse(c.text || '{}') as { col?: number; row?: number }
            const seq = d.col && d.row ? appClickInput(c.id, d.col, d.row) : null
            if (seq) void writeSession(c.id, seq).catch(() => {})
          } catch { /* malformed */ }
          return
        }
        case 'prompt_answer': return a.answerPrompt(c.id, Number(c.text))
        case 'prompt_approve': return a.approve(c.id)
        case 'prompt_deny': return a.deny(c.id)
        // exclusive terminal focus: the focused device owns the PTY size, and
        // snapshots start carrying this session's serialized screen (the
        // fallback for its live byte stream)
        case 'session_focus': {
          const dev = c.device_id || '_default'
          try {
            const d = JSON.parse(c.text || '{}') as { rows?: number; cols?: number; snap?: boolean; mirror?: boolean; repaint?: boolean }
            // older phones send no flag and only ever relied on the snapshot
            if (d.snap === false) delOwner(focusedRemote, c.id, dev)
            else addOwner(focusedRemote, c.id, dev)
            // mirror: the phone renders the desktop's own layout and pans, so
            // the desktop keeps (or takes back) its size instead of yielding
            if (d.mirror) {
              if (delOwner(resizedByPhone, c.id, dev)) reclaimTerminal(c.id)
              if (d.repaint && appScrolls(c.id)) repaintSession(c.id)
            } else if (d.rows && d.cols) {
              remoteResize(c.id, d.rows, d.cols)
              addOwner(resizedByPhone, c.id, dev)
              if (d.repaint && appScrolls(c.id)) repaintSession(c.id)
            }
          } catch { addOwner(focusedRemote, c.id, dev) }
          return
        }
        case 'session_blur': {
          const dev = c.device_id || '_default'
          delOwner(focusedRemote, c.id, dev)
          if (delOwner(resizedByPhone, c.id, dev)) return reclaimTerminal(c.id)
          return
        }
        case 'session_watch': {
          addOwner(viewers, c.id, c.device_id || '_default')
          if (!watched.has(c.id) && !useAppStore.getState().agents.find(agent => agent.id === c.id)?.acp) {
            watched.set(c.id, onFlow(c.id, schedule))
          }
          return schedule()
        }
        case 'session_unwatch': {
          if (!delOwner(viewers, c.id, c.device_id || '_default')) return
          watched.get(c.id)?.()
          watched.delete(c.id)
          return schedule()
        }
        case 'session_stop': return a.stopSession(c.id)
        case 'session_resume': return a.resume(c.id)
        case 'approve_master': return a.resolveToolApproval(c.id, c.ok)
        case 'approve_chat': return a.approveChatTool(c.agent_id, c.id, c.ok)
        // quick-reply chip tapped on the phone (agent_id = chat, id = message)
        case 'chat_reply': return a.sendQuickReply(c.agent_id, c.id, c.text)
        case 'chat_rate': return a.rateChatReply(c.agent_id, c.id, c.ok ? 'up' : 'down', c.text || undefined)
        default: console.warn('[yaam] unknown remote command:', c.kind)
      }
    }

    const promptPair = (req: { id: string; name: string }) => {
      if (prompted.current.has(req.id)) return
      prompted.current.add(req.id)
      void confirmAction({
        title: `Pair “${req.name || 'unknown device'}”?`,
        detail: 'This device asked to connect to the phone remote. Once paired it can watch your fleet and send chat, task, and session commands until you revoke it in Settings.',
        confirmLabel: 'Pair device',
        danger: false,
      }).then(async ok => {
        prompted.current.delete(req.id)
        try {
          if (ok) {
            const dev = await remoteApprovePair(req.id)
            const cur = useAppStore.getState().settings.remoteDevices ?? []
            actionsRef.current.updateSettings({ remoteDevices: cur.filter(d => d.id !== dev.id).concat([dev]) })
            dispatch(s => ({ ...s, toast: `Paired ${dev.name || 'device'}` }))
          } else {
            await remoteDenyPair(req.id)
          }
        } catch (e) {
          console.error('[yaam] pairing failed:', e)
        }
      })
    }

    // command drain: a long-poll that returns the moment a phone queues
    // something, so taps and rpc browsing are not gated on a timer tick
    void (async () => {
      while (!dead) {
        try {
          const cs = await remoteWaitCommands(COMMAND_WAIT_MS)
          // a wait still in flight across a restart already took these off the
          // queue, so apply them rather than drop the phone's taps
          for (const c of cs) applyCommand(c)
          if (dead) return
          // republish right away so the phone sees its own action reflected.
          // Not for scrolls and taps: their effect is the app redrawing over
          // the live terminal stream, and a full snapshot per scroll step had
          // the phone re-parsing and re-rendering the whole app mid-gesture.
          if (cs.some(c => c.kind !== 'session_scroll' && c.kind !== 'session_click')) setTimeout(() => publish(true), 60)
        } catch {
          await new Promise(r => setTimeout(r, POLL_MS)) // server restarting
        }
      }
    })()

    const poll = setInterval(() => {
      void remotePendingPairs().then(reqs => {
        if (dead) return
        for (const r of reqs) promptPair(r)
      }).catch(() => {})
      // a phone (re)connected while publishing was idle — hand it a fresh
      // snapshot now instead of waiting for the next store change
      void remoteActive().then(active => {
        if (dead) return
        if (!active) {
          wasActive = false
          // every phone is gone: stop paying for their open views
          for (const off of watched.values()) off()
          watched.clear()
          viewers.clear()
          focusedRemote.clear()
          for (const id of resizedByPhone.keys()) reclaimTerminal(id)
          resizedByPhone.clear()
        } else if (!wasActive) {
          publish(true)
        }
      }).catch(() => {})
    }, POLL_MS)

    return () => {
      dead = true
      startedRef.current = false
      if (throttle) clearTimeout(throttle)
      unsub()
      clearInterval(pushTimer)
      window.removeEventListener('keydown', onInput, true)
      window.removeEventListener('pointerdown', onInput, true)
      for (const off of watched.values()) off()
      for (const id of resizedByPhone.keys()) reclaimTerminal(id) // the remote is going away
      clearInterval(poll)
      void remoteStop()
      dispatch(s => (s.remoteInfo ? { ...s, remoteInfo: null } : s))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled])

  return null
}
