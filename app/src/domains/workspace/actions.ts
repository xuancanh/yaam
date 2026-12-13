// Workspace-domain actions: switch (replaying queued Master events), create,
// rename, and delete (tearing down the workspace's sessions). Composed into the
// provider's action surface.
import { useMemo } from 'react'
import type { MutableRefObject } from 'react'
import type { AppState } from '../../core/types'
import type { Agent, ArchivedWorkspace, WorkspaceData } from '../../core/entities'
import { pausedSession } from '../../core/session-record'
import { mkId } from '../../shared/id'
import { moveSessionIn, scopedFromState, switchWorkspaceIn } from './state'
import { nextAttention } from '../session/attention-rollup'
import { activeSessionId, focusSessionIn } from '../session/layout-state'
import { MASTER_GREETING } from '../../core/data'
import { realSessionProcessPort } from '../session/ports'
import type { SessionProcessPort } from '../session/ports'
import { killRemote } from '../session/remote-machine'
import { execCommand } from '../../core/native'
import { openWorkspaceWindow, closeWorkspaceWindow, requestWorkspaceWindowClose } from '../../infrastructure/native/windows'

export interface WorkspaceActionsCtx {
  dispatch: (f: (s: AppState) => AppState) => void
  stateRef: MutableRefObject<AppState>
  later: (ms: number, fn: () => void) => void
  flash: (t: string) => void
  runMaster: (note?: string) => void
  markUserStopped: (id: string) => void
  disposeSessionRuntime: (id: string) => void
  /** cancel any in-flight Master turn (workspace being deleted) */
  abortMaster: () => void
  /** native PTY capability for tearing down the workspace's sessions */
  port?: SessionProcessPort
}

export interface WorkspaceActions {
  switchWorkspace: (id: string) => void
  /** focus the next session that is blocked on the user or finished unseen,
   *  switching workspace if needed; repeated calls cycle through them */
  jumpToAttention: () => void
  createWorkspace: (name: string) => void
  renameWorkspace: (id: string, name: string) => void
  /** set a workspace's accent color (hex); tints the logo + switcher dot */
  setWorkspaceColor: (id: string, color: string) => void
  deleteWorkspace: (id: string) => void
  /** close a workspace: kill its sessions (incl. detached) and preserve its
   *  full state under Archived Workspaces for restore or later deletion */
  archiveWorkspace: (id: string) => void
  /** bring an archived workspace back (its sessions return paused/resumable) */
  restoreWorkspace: (id: string) => void
  /** permanently drop an archived workspace — only reachable from its page */
  deleteArchivedWorkspace: (id: string) => void
  /** spin a workspace out into its own OS window; hides it from this switcher */
  openWorkspaceInWindow: (id: string) => void
  /** satellite closed — merge its final slice back and re-enable it here */
  reattachWorkspace: (id: string, data?: WorkspaceData, agents?: Agent[]) => void
  /** satellite periodic sync — merge its slice into the background copy (stays detached) */
  mergeDetachedWorkspace: (id: string, data: WorkspaceData, agents: Agent[]) => void
  /** re-home a session into another workspace (its process keeps running) */
  moveSessionToWorkspace: (id: string, workspaceId: string) => void
}

export function useWorkspaceActions(ctx: WorkspaceActionsCtx): WorkspaceActions {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => createWorkspaceActions(ctx), [ctx.dispatch, ctx.stateRef, ctx.later, ctx.flash, ctx.runMaster, ctx.markUserStopped, ctx.disposeSessionRuntime, ctx.abortMaster, ctx.port])
}

/** The workspace actions as a plain factory (no React), for unit testing. */
export function createWorkspaceActions(ctx: WorkspaceActionsCtx): WorkspaceActions {
  const { dispatch, stateRef, later, flash } = ctx
  const port = ctx.port ?? realSessionProcessPort

  // Stop and fully dispose every session in a workspace (used by both archive
  // and permanent delete): kill the child process and drop all runtime state.
  const killWorkspaceSessions = (agents: Agent[], archiving = false) => {
    for (const a of agents) {
      if (a.acp) {
        void port.acpStop(a.id, a.acpLive?.connection).catch(() => {})
        ctx.disposeSessionRuntime(a.id)
        if (!archiving) void port.removeSession(a.id).catch(() => {})
        continue
      }
      ctx.markUserStopped(a.id)
      // Detached sessions keep a real process alive BEYOND the managed PTY, so a
      // plain killSession would only drop the attach client and orphan it:
      //  - LOCAL detached: the PTY lives in a separate host process
      //  - MACHINE detached: the agent lives in a remote tmux (killing the ssh
      //    PTY alone just detaches it), so end it over ssh
      if (a.detached && !a.machine) port.detachedKill(a.id).catch(() => {})
      else if (a.detached && a.machine) void execCommand(killRemote(a.machine, a.id))
      port.killSession(a.id).catch(() => {})
      ctx.disposeSessionRuntime(a.id)
      if (!archiving) void port.removeSession(a.id).catch(() => {})
    }
  }

  // The plain switch: stash the current workspace, hydrate the target, and
  // replay any Master events that queued while it was in the background.
  // Replay Master events that queued while `id` was in the background.
  const replayPending = (id: string, pending: string[]) => {
    if (!pending.length) return
    later(600, () => {
      if (stateRef.current.activeWorkspace !== id) return
      void ctx.runMaster(`[events queued while this workspace was in the background]\n${pending.join('\n\n')}\n\nSummarize these for the user (grouped, brief).`)
    })
  }
  // A teardown of the active workspace falls back to another one inside its
  // dispatch; that switch consumed the fallback's queued notes without
  // replaying them. Snapshot them first, replay for whichever became active.
  const withFallbackReplay = (teardown: () => void) => {
    const before = stateRef.current.activeWorkspace
    const queued = Object.fromEntries(Object.entries(stateRef.current.workspaceData ?? {}).map(([k, d]) => [k, d?.pendingMasterNotes ?? []]))
    teardown()
    const after = stateRef.current.activeWorkspace
    if (after !== before) replayPending(after, queued[after] ?? [])
  }

  const doSwitch = (id: string) => {
    // A Master turn works on the active workspace's flat slice: left running,
    // its later iterations described the new workspace and its answer landed
    // in that workspace's chat. Stop it with the workspace it belongs to.
    if (id !== stateRef.current.activeWorkspace) ctx.abortMaster()
    const pending = stateRef.current.workspaceData[id]?.pendingMasterNotes ?? []
    dispatch(s => switchWorkspaceIn(s, id, MASTER_GREETING))
    replayPending(id, pending)
  }

  return {
    jumpToAttention: () => {
      const s = stateRef.current
      const next = nextAttention(s, activeSessionId(s))
      if (!next) { flash('No session needs you right now'); return }
      if (next.workspaceId !== s.activeWorkspace) doSwitch(next.workspaceId)
      dispatch(x => ({ ...focusSessionIn(x, next.id), view: 'workspace' }))
    },
    switchWorkspace: id => {
      // A detached workspace is owned by its satellite window — activating it
      // here too would have two windows driving the same sessions and PTYs.
      // Instead RECLAIM it: ask the satellite to close gracefully (it hands
      // its final slice back over ws:reattach), then finish the switch here.
      if ((stateRef.current.detachedWorkspaces ?? []).includes(id)) {
        flash('Pulling the workspace back from its window…')
        void requestWorkspaceWindowClose(id)
        const t0 = Date.now()
        const poll = () => {
          if (!(stateRef.current.detachedWorkspaces ?? []).includes(id)) {
            doSwitch(id)
            return
          }
          if (Date.now() - t0 > 4000) {
            // window gone or unresponsive — reattach from the last synced
            // copy and make sure no orphan window survives
            dispatch(s => ({ ...s, detachedWorkspaces: (s.detachedWorkspaces ?? []).filter(w => w !== id) }))
            void closeWorkspaceWindow(id)
            doSwitch(id)
            return
          }
          later(150, poll)
        }
        later(150, poll)
        return
      }
      doSwitch(id)
    },

    createWorkspace: name => {
      const id = mkId('ws')
      const trimmed = name.trim() || `Workspace ${stateRef.current.workspaces.length + 1}`
      dispatch(s => switchWorkspaceIn(
        { ...s, workspaces: s.workspaces.concat([{ id, name: trimmed }]) },
        id, MASTER_GREETING,
      ))
      flash(`Workspace “${trimmed}” created`)
    },

    renameWorkspace: (id, name) => dispatch(s => ({
      ...s,
      workspaces: s.workspaces.map(w => (w.id === id ? { ...w, name: name.trim() || w.name } : w)),
    })),

    setWorkspaceColor: (id, color) => dispatch(s => ({
      ...s,
      workspaces: s.workspaces.map(w => (w.id === id ? { ...w, color } : w)),
    })),

    openWorkspaceInWindow: id => {
      const s0 = stateRef.current
      const detached0 = s0.detachedWorkspaces ?? []
      const name = s0.workspaces.find(w => w.id === id)?.name ?? 'Workspace'
      const open = () => openWorkspaceWindow(id, name).catch(error => {
        dispatch(s => ({ ...s, detachedWorkspaces: (s.detachedWorkspaces ?? []).filter(w => w !== id) }))
        flash('Could not open workspace window · ' + String(error))
      })
      if (detached0.includes(id)) { void open(); return }
      if (s0.workspaces.length <= 1) { flash('Keep at least one workspace in this window'); return }
      // if it's the active workspace, switch away first so main stashes it into
      // workspaceData and stops rendering it — one window per workspace
      if (s0.activeWorkspace === id && !s0.workspaces.some(w => w.id !== id && !detached0.includes(w.id))) {
        flash('Keep at least one workspace in this window'); return
      }
      withFallbackReplay(() => {
        dispatch(s => {
          const detached = s.detachedWorkspaces ?? []
          let next = s
          if (s.activeWorkspace === id) {
            const fallback = s.workspaces.find(w => w.id !== id && !detached.includes(w.id))!
            next = switchWorkspaceIn(s, fallback.id, MASTER_GREETING)
          }
          return { ...next, detachedWorkspaces: [...(next.detachedWorkspaces ?? []), id] }
        })
      })
      // This window stops tracking the workspace's sessions: drop their xterm
      // entries so session-data broadcasts no longer decode (or drive settle
      // timers) here. The satellite renders its own terminals; on reattach
      // main's entries are recreated lazily when the panes mount again.
      for (const a of s0.agents) {
        if ((a.workspaceId ?? s0.activeWorkspace) === id) port.disposeTerminal(a.id)
      }
      void open()
      flash(`Opened “${name}” in a new window`)
    },

    reattachWorkspace: (id, data, agents) => dispatch(s => mergeWorkspaceSlice(s, id, data, agents, false)),

    mergeDetachedWorkspace: (id, data, agents) => dispatch(s => mergeWorkspaceSlice(s, id, data, agents, true)),

    deleteWorkspace: id => {
      const s0 = stateRef.current
      if (s0.workspaces.length <= 1) {
        flash('Cannot delete the last workspace')
        return
      }
      // a spun-out workspace closes its window first, then tears down
      if ((s0.detachedWorkspaces ?? []).includes(id)) void closeWorkspaceWindow(id)
      // Master only ever works on the active workspace: tearing down a
      // background one must not cancel the turn in the one the user is in
      if (s0.activeWorkspace === id) ctx.abortMaster()
      killWorkspaceSessions(s0.agents.filter(a => a.workspaceId === id))
      withFallbackReplay(() => {
        dispatch(s => {
          let next = s
          if (s.activeWorkspace === id) {
            const fallback = s.workspaces.find(w => w.id !== id)!
            next = switchWorkspaceIn(s, fallback.id, MASTER_GREETING)
          }
          const workspaceData = { ...next.workspaceData }
          delete workspaceData[id]
          return {
            ...next,
            workspaces: next.workspaces.filter(w => w.id !== id),
            workspaceData,
            agents: next.agents.filter(a => a.workspaceId !== id),
            detachedWorkspaces: (next.detachedWorkspaces ?? []).filter(w => w !== id),
          }
        })
      })
      flash('Workspace deleted')
    },

    archiveWorkspace: id => {
      const s0 = stateRef.current
      if (s0.workspaces.length <= 1) {
        flash('Cannot archive the last workspace')
        return
      }
      // close its window (if spun out), cancel any Master turn, then kill every
      // session — running AND detached — before stashing the state
      if ((s0.detachedWorkspaces ?? []).includes(id)) void closeWorkspaceWindow(id)
      if (s0.activeWorkspace === id) ctx.abortMaster()
      killWorkspaceSessions(s0.agents.filter(a => a.workspaceId === id), true)
      withFallbackReplay(() => {
        dispatch(s => {
          const ws = s.workspaces.find(w => w.id === id)
          if (!ws) return s
          // the active workspace's slice is flat on state; an inactive one is
          // already stashed in workspaceData
          const data = s.activeWorkspace === id ? scopedFromState(s) : (s.workspaceData[id] ?? scopedFromState(s))
          // stored sessions are paused snapshots — their processes are now dead
          const agents = s.agents.filter(a => a.workspaceId === id).map(pausedSession)
          let next = s
          if (s.activeWorkspace === id) {
            const fallback = s.workspaces.find(w => w.id !== id && !(s.detachedWorkspaces ?? []).includes(w.id))
              ?? s.workspaces.find(w => w.id !== id)!
            next = switchWorkspaceIn(s, fallback.id, MASTER_GREETING)
          }
          const workspaceData = { ...next.workspaceData }
          delete workspaceData[id]
          const entry: ArchivedWorkspace = { workspace: ws, data, agents, archivedAt: Date.now() }
          return {
            ...next,
            workspaces: next.workspaces.filter(w => w.id !== id),
            workspaceData,
            agents: next.agents.filter(a => a.workspaceId !== id),
            detachedWorkspaces: (next.detachedWorkspaces ?? []).filter(w => w !== id),
            archivedWorkspaces: [entry, ...(next.archivedWorkspaces ?? [])],
          }
        })
      })
      flash('Workspace archived')
    },

    restoreWorkspace: id => {
      const entry = (stateRef.current.archivedWorkspaces ?? []).find(a => a.workspace.id === id)
      if (!entry) return
      // bring it back as an inactive workspace (the user switches to it); its
      // sessions return paused and resume on demand
      dispatch(s => ({
        ...s,
        workspaces: s.workspaces.some(w => w.id === id) ? s.workspaces : [...s.workspaces, entry.workspace],
        workspaceData: { ...s.workspaceData, [id]: entry.data },
        agents: [...s.agents.filter(a => a.workspaceId !== id), ...(entry.agents ?? []).map(pausedSession)],
        archivedWorkspaces: (s.archivedWorkspaces ?? []).filter(a => a.workspace.id !== id),
      }))
      flash(`Workspace “${entry.workspace.name.slice(0, 40)}” restored`)
    },

    moveSessionToWorkspace: (id, wsId) => {
      const s0 = stateRef.current
      const agent = s0.agents.find(a => a.id === id)
      const target = s0.workspaces.find(w => w.id === wsId)
      if (!agent || !target) return
      const from = agent.workspaceId ?? s0.activeWorkspace
      if (from === wsId) return
      // a detached workspace lives in its own window whose satellite slice is
      // authoritative — a move from here would be clobbered on the next merge
      const detached = s0.detachedWorkspaces ?? []
      if (detached.includes(wsId) || detached.includes(from)) {
        flash('Cannot move sessions to or from a workspace open in its own window')
        return
      }
      dispatch(s => moveSessionIn(s, id, wsId))
      flash(`Moved “${agent.name}” to ${target.name}`)
    },

    deleteArchivedWorkspace: id => {
      const s = stateRef.current
      const entry = (s.archivedWorkspaces ?? []).find(a => a.workspace.id === id)
      for (const agent of entry?.agents ?? []) {
        if (!s.agents.some(a => a.id === agent.id)) void port.removeSession(agent.id).catch(() => {})
      }
      dispatch(s => ({
        ...s,
        archivedWorkspaces: (s.archivedWorkspaces ?? []).filter(a => a.workspace.id !== id),
      }))
      flash('Archived workspace deleted')
    },
  }
}

/** Merge a satellite's authoritative workspace slice back into this (main) state.
 *  `reattach` also removes the workspace from the detached set (its window closed);
 *  a plain sync keeps it detached. The workspace's own sessions are replaced with
 *  the satellite's copy; sessions in other workspaces are untouched. */
function mergeWorkspaceSlice(s: AppState, id: string, data: WorkspaceData | undefined, agents: Agent[] | undefined, keepDetached: boolean): AppState {
  // A final sync can arrive after archive, delete or a prior reattachment.
  if (!s.detachedWorkspaces?.includes(id)) return s
  // Master notes for a spun-out workspace queue here in main (the satellite
  // runs no Master); the satellite's slice always carries none, so keep ours
  // or every sync wiped them
  const queued = s.workspaceData[id]?.pendingMasterNotes ?? []
  const slice = data && queued.length ? { ...data, pendingMasterNotes: queued } : data
  const workspaceData = slice ? { ...s.workspaceData, [id]: slice } : s.workspaceData
  const nextAgents = agents ? mergeAgents(s.agents, id, agents) : s.agents
  const detached = s.detachedWorkspaces ?? []
  return {
    ...s,
    workspaceData,
    agents: nextAgents,
    detachedWorkspaces: keepDetached ? detached : detached.filter(w => w !== id),
  }
}

/** Replace a workspace's sessions with the satellite's copy, in place. An
 *  incoming session equal to the one held keeps the held object: the sync
 *  repeats every few seconds, and a fresh identity per session rewrote every
 *  session file and re-rendered everything subscribed to agents. Order is
 *  kept (they used to move to the end on each sync); new ones are appended. */
function mergeAgents(current: Agent[], workspaceId: string, incoming: Agent[]): Agent[] {
  const byId = new Map(incoming.map(a => [a.id, a]))
  const out: Agent[] = []
  let changed = false
  for (const a of current) {
    if (a.workspaceId !== workspaceId) { out.push(a); continue }
    const next = byId.get(a.id)
    if (!next) { changed = true; continue } // gone in the satellite
    byId.delete(a.id)
    if (JSON.stringify(next) === JSON.stringify(a)) out.push(a)
    else { out.push(next); changed = true }
  }
  for (const a of byId.values()) { out.push(a); changed = true }
  return changed ? out : current
}
