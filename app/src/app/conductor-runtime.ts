// Runtime wiring: composes the four domain subsystems that own the runtime —
// session/board (attention/monitor/watcher/settle/launch/exit), the addon
// subsystem (API/agent/editor/hooks), chat+boot (integrations/chat/persistence/
// teardown), and master+scheduler — cross-wired through the declaration-cycle
// refs. createAppRuntime assembles the whole thing (kernel + subsystems + action
// composition) as a plain non-React object with an explicit start/dispose
// lifecycle; the React provider is just glue. useConductorRuntime remains for the
// existing hook composition path.
import { setGuiWaker } from '../domains/session/acp-events'
import { wakeGui } from '../domains/session/gui-hibernate'
import { restoreThreadsOnBoot } from '../domains/session/gui-restore'
import type { MutableRefObject } from 'react'
import type { AppState, EventType, NotifKind, SandboxConfig, WorkspaceData, Agent } from './../core/types'
import { useAppStore, dispatch } from '../core/store'
import { browserClock, createStorePort, type Disposable } from '../core/ports'
import type { WindowRole } from '../core/window-role'
import { workspaceWindowLabel } from '../core/window-role'
import { isTauri } from '../infrastructure/native/base'
import { MASTER_GREETING } from '../core/data'
import { scopedFromState, switchWorkspaceIn } from '../domains/workspace/state'
import { captureWorkspace, createWindowHandoff, receiveWorkspace, type WorkspaceHandoff } from './runtime/window-handoff'
import { workspaceBoundary, sendWorkspaceHandoff, listenWorkspaceHandoff } from '../infrastructure/native/windows'
import { emitWsSync, emitWsReattach, onWsEvent, onThisWindowClose, closeAllSatellites, requestAllSatellitesClose, runMainWindowClose, destroyThisWindow, type WsSyncPayload } from '../infrastructure/native/windows'
import { createActivityService } from '../domains/activity/service'
import { createRuntimeRefs } from './runtime/refs'
import type { RuntimeRefs } from './runtime/refs'
import { createSessionRuntime } from './runtime/session'
import type { SessionRuntime } from './runtime/session'
import { createAddonSubsystem } from './runtime/addon'
import type { AddonSubsystem } from './runtime/addon'
import { createChatBoot } from './runtime/chat'
import type { ChatBoot } from './runtime/chat'
import { createMasterSubsystem } from './runtime/master'
import type { MasterSubsystem } from './runtime/master'
import { createConductorActions } from './conductor-actions'
import type { ConductorActionsDeps } from './conductor-actions'
import type { ConductorActions } from './actions'
import { createCommandRegistry } from './commands/registry'
import { createDefaultPolicy } from './commands/policy'
import { registerSessionCommands } from './commands/session-commands'
import { registerBoardCommands } from './commands/board-commands'
import { registerScheduleCommands } from './commands/schedule-commands'
import { telemetry } from '../core/telemetry'

/** Foundation the provider owns and shares with both the runtime and the actions. */
export interface ConductorKernel {
  stateRef: MutableRefObject<AppState>
  dragId: MutableRefObject<string | null>
  later: (ms: number, fn: () => void) => void
  flash: (t: string) => void
  widOf: (s: AppState, agentId: string | null) => string
  logEvent: (type: EventType, agentId: string | null, text: string) => void
  notify: (kind: NotifKind, title: string, detail: string, agentId: string | null) => void
}

/** Everything the action composition needs beyond the kernel and the command
 *  registry entry point (both supplied directly by createAppRuntime). */
export type ConductorRuntimeDeps = Omit<ConductorActionsDeps, keyof ConductorKernel | 'execCommand'>

/** Map the four subsystems + cycle refs into the runtime deps the actions need. */
function assembleRuntimeDeps(
  refs: RuntimeRefs, session: SessionRuntime, addon: AddonSubsystem, chat: ChatBoot, master: MasterSubsystem,
): ConductorRuntimeDeps {
  return {
    connectMcp: chat.connectMcp, refreshSkillCatalog: chat.refreshSkillCatalog,
    mcpSessions: chat.mcpSessions, skillCatalogs: chat.skillCatalogs,
    fireAddonHook: (hook, event) => refs.fireAddonHookRef.current(hook, event),
    spawnSessionForTask: session.spawnSessionForTask, startTaskViaWatcher: session.startTaskViaWatcher,
    runWatcher: session.runWatcher, pushTaskChat: session.pushTaskChat,
    markUserStopped: (id: string) => refs.userStoppedRef.current.add(id),
    disposeWatcher: session.disposeWatcher, taskSessions: refs.taskSessionsRef,
    launchFromTemplate: (templateId: string, task?: string, isolate?: boolean, sandbox?: SandboxConfig | false) => session.launchFromTemplate(templateId, task, undefined, undefined, undefined, undefined, isolate, undefined, sandbox),
    runChatMessage: chat.runChatMessage, stopChatMessage: chat.stopChatMessage,
    retryChatMessage: chat.retryChatMessage, resetChatRuntime: chat.resetChatRuntime,
    replayChatMessage: chat.replayChatMessage,
    resolveChatApproval: chat.resolveChatApproval,
    compactChatContext: chat.compactChatContext,
    installPackage: addon.installPackage, sendAddonChat: addon.sendAddonChat,
    makeAddonApi: addon.makeAddonApi, disposeAddon: addon.disposeAddon,
    runMaster: master.runMaster, disposeSessionRuntime: chat.disposeSessionRuntime, abortMaster: master.abortMaster,
    toolApprovals: refs.toolApprovalsRef,
    armResponseWatch: session.armResponseWatch, clearFlagged: session.clearFlagged, dismissFlagged: session.dismissFlagged,
    launchSession: session.launchSession, probeCliSession: session.probeCliSession,
    appendTail: session.appendTail, clearNeeds: session.clearNeeds, bumpSettle: session.bumpSettle,
    bufferOutput: session.bufferOutput, recordTerminalSubmit: session.recordTerminalSubmit,
  }
}

/** The non-React application runtime: owns state mirroring, timers, every domain
 *  subsystem, and the composed action surface. Constructed once; the provider
 *  calls start()/dispose() and hands `actions` to the UI. */
export interface AppRuntime {
  actions: ConductorActions
  start: () => void
  dispose: () => void
}

export function createAppRuntime(role: WindowRole = { kind: 'main' }): AppRuntime {
  // ── foundation kernel (no React) ─────────────────────────────────────────
  const stateRef: MutableRefObject<AppState> = { current: useAppStore.getState() }
  // The store→stateRef mirror is (un)subscribed in start/dispose, not here, so a
  // dispose→start cycle (React StrictMode dev remount) re-arms it rather than
  // leaving stateRef frozen.
  let unsubMirror: (() => void) | undefined
  const dragId: MutableRefObject<string | null> = { current: null }

  // tracked timers so teardown can cancel outstanding work
  const timers = new Set<Disposable>()
  const later = (ms: number, fn: () => void) => {
    const d: Disposable = browserClock.setTimeout(() => { timers.delete(d); fn() }, ms)
    timers.add(d)
  }
  let toastTimer: Disposable | undefined
  const flash = (t: string) => {
    dispatch(s => ({ ...s, toast: t }))
    toastTimer?.dispose()
    toastTimer = browserClock.setTimeout(() => dispatch(s => ({ ...s, toast: null })), 2600)
  }

  const statePort = createStorePort()
  const activity = createActivityService(statePort)
  const kernel: ConductorKernel = {
    stateRef, dragId, later, flash,
    widOf: activity.widOf, logEvent: activity.logEvent, notify: activity.notify,
  }

  // ── domain subsystems, cross-wired through the cycle refs ────────────────
  const refs = createRuntimeRefs()

  // one command registry + policy governs use cases across actors (addons are
  // gated by their granted capabilities; the UI/Master/watcher/chat are trusted).
  // Audit flows into telemetry — denials surface as warnings, not silent drops.
  const registry = createCommandRegistry(createDefaultPolicy(id => {
    const a = stateRef.current.addons.find(x => x.id === id)
    return a?.enabled ? a.granted : []
  }), {
    onAudit: e => telemetry.emit({
      severity: e.decision === 'deny' ? 'warn' : 'debug',
      domain: 'commands', message: `${e.command} · ${e.decision}`, actor: e.actor.kind,
      detail: e.error ? { error: e.error } : undefined,
    }),
  })
  refs.execCommandRef.current = (name, input, ctx) => registry.execute(name, input, ctx)
  registerSessionCommands(registry, { stateRef, markUserStopped: id => refs.userStoppedRef.current.add(id), promptAnswer: refs.promptAnswerRef })
  registerBoardCommands(registry, statePort, (hook, event) => refs.fireAddonHookRef.current(hook, event))
  registerScheduleCommands(registry, statePort)
  const addonExec = (name: string, input: unknown, addonId: string) =>
    void registry.execute(name, input, { actor: { kind: 'addon', addonId } }).catch(() => {})
  const masterSendLine = (sid: string, text: string) =>
    registry.execute<void>('send_to_session', { sessionId: sid, text }, { actor: { kind: 'master' } })
  const masterStopLine = (sid: string) =>
    void registry.execute('stop_session', { sessionId: sid }, { actor: { kind: 'master' } }).catch(() => {})
  const masterAnswerLine = (sid: string, choice: number | 'approve' | 'deny') =>
    void registry.execute('answer_permission_prompt', { sessionId: sid, choice }, { actor: { kind: 'master' } }).catch(() => {})
  const masterInterruptLine = (sid: string) =>
    void registry.execute('interrupt_turn', { sessionId: sid }, { actor: { kind: 'master' } }).catch(() => {})

  const handoff = createWindowHandoff(role, () => stateRef.current)
  const session = createSessionRuntime(kernel, refs, role.kind === 'main', handoff)
  const addon = createAddonSubsystem(kernel, refs, session, addonExec)
  const chat = createChatBoot(kernel, refs, session, role)
  const master = createMasterSubsystem(kernel, refs, session, addon, chat.runChatMessage, masterSendLine, masterStopLine, masterAnswerLine, masterInterruptLine, role)

  const actions = createConductorActions({
    ...kernel,
    ...assembleRuntimeDeps(refs, session, addon, chat, master),
    execCommand: registry.execute,
  })
  // sleeping GUI threads wake through the resume action
  setGuiWaker((id, text) => wakeGui(id, sid => actions.resume(sid), text))
  // close the cycle: addons (built earlier) reach the board review verbs here
  refs.taskReviewRef.current = { approve: actions.approveTaskReview, reject: actions.rejectTaskReview }
  // and registry commands reach the prompt-answer verbs
  refs.promptAnswerRef.current = { answerPrompt: actions.answerPrompt, approve: actions.approve, deny: actions.deny }

  // teardown for the multi-window wiring (satellite sync / main listeners)
  const windowDisposers: Array<() => void> = []
  let syncTimer: Disposable | undefined
  // satellites handing their slice back during main's close sequence notify
  // these watchers so the grace wait can end as soon as all handoffs landed
  const reattachWatchers = new Set<(label: string) => void>()

  return {
    actions,
    start() {
      // refresh + (re)arm the store mirror in case state moved between build and start
      stateRef.current = useAppStore.getState()
      unsubMirror ??= useAppStore.subscribe(next => { stateRef.current = next })
      session.start(); chat.start()

      if (role.kind === 'main') {
        master.start(); addon.start()
        windowDisposers.push(restoreThreadsOnBoot(id => actions.resume(id)))
        // main is the sole persistence writer: absorb each satellite's workspace
        // slice into the background copy so its edits round-trip to disk.
        // Also release ownership if a nonresponsive window is reclaimed by
        // the switcher's fallback or a detached workspace is deleted.
        windowDisposers.push(useAppStore.subscribe((s, previous) => {
          if (s.detachedWorkspaces === previous.detachedWorkspaces) return
          for (const id of previous.detachedWorkspaces ?? []) {
            if (!s.detachedWorkspaces?.includes(id)) handoff.receive(id)
          }
        }))
        handoff.outgoing = id => {
          const snapshot = captureWorkspace(stateRef.current, id)
          if (snapshot) snapshot.terminals = handoff.terminals.snapshot(snapshot.agents)
          if (snapshot) void sendWorkspaceHandoff(id, snapshot).catch(() => {
            actions.reattachWorkspace(id, undefined, undefined)
            kernel.flash('Could not move the workspace. It is available in this window.')
          })
        }
        windowDisposers.push(onWsEvent<WsSyncPayload>('ws:sync', p => {
          if (stateRef.current.detachedWorkspaces?.includes(p.workspaceId)) {
            actions.mergeDetachedWorkspace(p.workspaceId, p.data as WorkspaceData, p.agents as Agent[])
          }
        }))
        windowDisposers.push(onWsEvent<WsSyncPayload>('ws:reattach', p => {
          if (stateRef.current.detachedWorkspaces?.includes(p.workspaceId)) {
            if (p.terminals) handoff.terminals.restore(p.agents as Agent[], p.terminals)
            actions.reattachWorkspace(p.workspaceId, p.data as WorkspaceData, p.agents as Agent[])
            if (!p.data) kernel.flash('Workspace returned here because the new window could not finish opening.')
          }
          const label = workspaceWindowLabel(p.workspaceId)
          for (const cb of reattachWatchers) cb(label)
        }))
        // closing the main window quits the app: FIRST close the satellites
        // gracefully so each hands its final slice back over ws:reattach (a
        // plain destroy would skip that handshake and silently lose every edit
        // since the last 1.5s sync), wait (bounded) for the handoffs, THEN
        // flush (bounded) and destroy stragglers + main so no orphan survives.
        windowDisposers.push(onThisWindowClose(() => runMainWindowClose({
          requestSatelliteClose: requestAllSatellitesClose,
          onReattach: cb => { reattachWatchers.add(cb) },
          flush: () => chat.flush(),
          destroySatellites: closeAllSatellites,
          destroyMain: destroyThisWindow,
          setTimeout: (fn, ms) => browserClock.setTimeout(fn, ms),
        })))
      } else {
        // satellite: pin to its workspace once hydration is ready, then keep main
        // in sync with a debounced forward of the workspace slice + its sessions.
        const wsId = role.workspaceId
        const slice = (): WsSyncPayload => ({
          workspaceId: wsId,
          data: scopedFromState(stateRef.current),
          agents: stateRef.current.agents.filter(a => a.workspaceId === wsId),
        })
        let pinned = false
        let requested = false
        let closing = false
        let disposed = false
        const abandon = () => {
          if (disposed || pinned) return
          // Never send a stale disk slice if the live copy failed to arrive.
          disposed = true
          void emitWsReattach({ workspaceId: wsId }).finally(destroyThisWindow)
        }
        const startup = isTauri ? browserClock.setTimeout(abandon, 15000) : undefined
        windowDisposers.push(() => { disposed = true; startup?.dispose() })
        handoff.outgoing = () => {
          syncTimer?.dispose()
          const last = slice()
          last.terminals = handoff.terminals.snapshot(last.agents as Agent[])
          void emitWsReattach(last).then(destroyThisWindow)
        }
        const close = () => {
          if (!closing) {
            closing = true
            syncTimer?.dispose()
            if (!pinned) abandon()
            else void workspaceBoundary(wsId, true).catch(() => {
              closing = false
              kernel.flash('Could not return this workspace. Please close the window again.')
            })
          }
        }
        const request = async () => {
          requested = true
          if (!isTauri) {
            pinned = true
            handoff.receive(wsId)
            dispatch(s => switchWorkspaceIn(s, wsId, MASTER_GREETING))
            return
          }
          const stop = await listenWorkspaceHandoff<WorkspaceHandoff>(snapshot => {
            if (disposed || pinned || snapshot.workspace.id !== wsId) return
            startup?.dispose()
            handoff.terminals.restore(snapshot.agents, snapshot.terminals ?? [])
            dispatch(s => receiveWorkspace(s, snapshot))
            pinned = true
            handoff.receive(wsId)
          })
          if (disposed) { stop(); return }
          windowDisposers.push(stop)
          await handoff.ready
          if (!disposed) await workspaceBoundary(wsId, false)
        }
        // trailing debounce with a max-wait: a busy satellite changes state
        // every 100ms while its sessions print, so a pure trailing timer would
        // never hand main its slice until output went quiet
        let syncArmedAt = 0
        const armSync = () => {
          if (syncTimer) {
            if (Date.now() - syncArmedAt >= 5000) return
            syncTimer.dispose()
          } else syncArmedAt = Date.now()
          syncTimer = browserClock.setTimeout(() => { syncTimer = undefined; void emitWsSync(slice()) }, 1500)
        }
        windowDisposers.push(useAppStore.subscribe(() => {
          const st = stateRef.current
          if (!requested && !disposed && st.bootStatus === 'ready') void request().catch(abandon)
          if (pinned && !closing && st.activeWorkspace === wsId) armSync()
        }))
        // closing only this satellite: hand its final slice back to main, then
        // destroy just this window (the app and main keep running).
        windowDisposers.push(onThisWindowClose(close))
      }
    },
    dispose() {
      session.dispose(); chat.dispose()
      if (role.kind === 'main') { master.dispose(); addon.dispose() }
      syncTimer?.dispose()
      for (const d of windowDisposers) d()
      windowDisposers.length = 0
      reattachWatchers.clear()
      toastTimer?.dispose()
      for (const d of timers) d.dispose()
      timers.clear()
      unsubMirror?.(); unsubMirror = undefined
    },
  }
}
