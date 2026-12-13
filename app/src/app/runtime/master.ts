// Master + scheduler: the Master agent runtime (owns its loop state), the
// proactive-event routing that either runs Master now or stashes the note for a
// background workspace, and the cron/scheduled-task ticker. Sets masterEventRef.
// Depends on the session runtime (launch/attention) and the addon subsystem
// (Master can drive addons). A plain factory with a start/dispose lifecycle;
// Plain factory (no React) — composed by createAppRuntime.
import { dispatch } from '../../core/store'
import { isUserWatching } from '../../core/focus-session'
import { browserClock, type StatePort } from '../../core/ports'
import * as native from '../../core/native'
import { createMasterRuntime } from '../../domains/master/master-runtime'
import type { MasterRuntime } from '../../domains/master/master-runtime'
import { createSchedulerRuntime } from '../../domains/schedules/runtime'
import { buildChatSession } from '../../domains/chat/actions'
import type { ConductorKernel } from '../conductor-runtime'
import type { RuntimeRefs } from './refs'
import type { SessionRuntime } from './session'
import type { AddonSubsystem } from './addon'
import type { WindowRole } from '../../core/window-role'

export interface MasterSubsystem {
  runMaster: MasterRuntime['run']
  abortMaster: () => void
  /** arm the scheduler ticker */
  start: () => void
  /** stop the scheduler + abort any in-flight Master turn */
  dispose: () => void
}

/** Writes a line to a session's PTY as the master actor (routes through the
 *  shared command). Master's own tool-permission gates apply before it. */
export type MasterSendLine = (sid: string, text: string) => void | Promise<void>
/** Flags + kills a session as the master actor (routes through stop_session). */
export type MasterStopLine = (sid: string) => void
/** Answers a pending escalation as the master actor (routes through
 *  answer_permission_prompt). */
export type MasterAnswerLine = (sid: string, choice: number | 'approve' | 'deny') => void
/** Interrupts a session's turn as the master actor (routes through interrupt_turn). */
export type MasterInterruptLine = (sid: string) => void

export function createMasterSubsystem(k: ConductorKernel, refs: RuntimeRefs, session: SessionRuntime, addon: AddonSubsystem, runChatMessage?: (agentId: string, text: string) => void, sendLine?: MasterSendLine, stopLine?: MasterStopLine, answerLine?: MasterAnswerLine, interruptLine?: MasterInterruptLine, role: WindowRole = { kind: 'main' }): MasterSubsystem {
  const { stateRef, widOf, logEvent, notify, flash } = k
  const { masterEventRef, toolApprovalsRef, userStoppedRef, fireAddonHookRef } = refs
  const state: StatePort = { get: () => stateRef.current, update: dispatch, subscribe: () => () => {} }
  // A satellite never runs Master — explicitly, not just because it happens to
  // lack resolved secrets (a credential command would flip hasCreds to true and
  // turn every satellite into a second Master driving terminals).
  const isMain = role.kind === 'main'

  // a durable agent's scheduled loop: deliver the prompt into its dedicated
  // "scheduled" conversation (created lazily), running in the background
  const sendAgentChat = (durableAgentId: string, prompt: string, scheduleName: string): string | null => {
    if (!runChatMessage) return null
    const s = stateRef.current
    const durable = (s.durableAgents ?? []).find(d => d.id === durableAgentId && !d.archived)
    if (!durable) return null
    let conv = s.agents.find(a => a.kind === 'chat' && !a.archived && a.durableAgentId === durableAgentId && (a.chatTags ?? []).includes('scheduled'))
    if (!conv) {
      conv = buildChatSession(s, { durableAgentId, name: `${durable.name} · scheduled`, tags: ['scheduled'] })
      const created = conv
      dispatch(s2 => ({ ...s2, agents: s2.agents.concat([created]) }))
    }
    runChatMessage(conv.id, `[schedule "${scheduleName}" fired] ${prompt}`)
    return conv.id
  }

  const scheduler = createSchedulerRuntime({
    state, clock: browserClock, logEvent, notify,
    launchSession: session.launchSession, spawnTaskSession: session.spawnTaskSession,
    sendAgentChat,
    fireAddonHook: (hook, event) => fireAddonHookRef.current(hook, event),
    wakeAddonAgent: (addonId, note) => { void refs.runAddonAgentRef.current(addonId, note) },
    canLaunch: native.isTauri,
  })

  const master = createMasterRuntime({
    stateRef, dispatch, toolApprovalsRef, userStoppedRef,
    disposeAddon: addon.disposeAddon, launchSession: session.launchSession, launchFromTemplate: session.launchFromTemplate,
    armResponseWatch: session.armResponseWatch,
    sessionScreenTail: session.sessionScreenTail, logEvent, flash,
    applyAgentStatus: session.applyAgentStatus, setNeedsInput: session.setNeedsInput, makeAddonApi: addon.makeAddonApi,
    sendLine, stopLine, answerLine, interruptLine,
  })
  // Updates about a session the user is watching first-hand. Master is told to
  // write nothing for those, and the monitor already keeps the card current,
  // so each one used to cost a full Master turn (whole state in the prompt, up
  // to 10 iterations) for no visible result. They ride along with the next
  // real turn instead, so Master's picture stays current.
  const watchedNotes: string[] = []
  const withWatched = (note?: string) => {
    if (!watchedNotes.length) return note
    const ctx = `[user-watching] Updates on sessions the user was watching directly (no narration needed; act only if something requires it):\n${watchedNotes.splice(0).join('\n\n')}`
    return note ? `${ctx}\n\n---\n\n${note}` : ctx
  }
  const runMaster: MasterRuntime['run'] = isMain ? note => master.run(withWatched(note)) : () => {}
  masterEventRef.current = isMain ? (note, agentId) => {
    const s = stateRef.current
    const wid = widOf(s, agentId ?? null)
    if (agentId && wid === s.activeWorkspace && isUserWatching(agentId)) {
      watchedNotes.push(note)
      if (watchedNotes.length > 5) watchedNotes.splice(0, watchedNotes.length - 5)
      return
    }
    if (wid === s.activeWorkspace) { void runMaster(note); return }
    dispatch(s2 => {
      const d = s2.workspaceData[wid]
      if (!d) return s2
      return { ...s2, workspaceData: { ...s2.workspaceData, [wid]: { ...d, pendingMasterNotes: d.pendingMasterNotes.concat([note]).slice(-10) } } }
    })
  } : () => {}

  return {
    runMaster,
    abortMaster: () => master.abort(),
    start: () => scheduler.start(),
    dispose: () => { scheduler.dispose(); master.abort() },
  }
}
