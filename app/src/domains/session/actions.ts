// Session lifecycle actions: archive/unarchive, delete, resume (respawn the
// CLI's own resume flow), launch a raw command session, send a line to a PTY, and
// stop. These drive the native process + xterm lifecycle, so they take the
// provider's runtime callbacks (launch/probe/dispose/terminal-activity) via ctx.
// Composed into the provider's action surface.
import { useMemo } from 'react'
import type { MutableRefObject } from 'react'
import type { Agent, AppState, EventType, GuiPromptContext, SandboxConfig } from '../../core/types'
import { defaultDetail, mkMemory, mkTools, TAB_COLORS } from '../../core/data'
import { mkId } from '../../shared/id'
import { dispatch } from '../../core/store'
import { interruptedQueue } from './gui-interruption'
import { besideIn, focusSessionIn, removeFromGroups } from './layout-state'
import { envPrefix, sendPromptToSession, typeForCommand } from './command'
import { pausedSession } from '../../core/session-record'
import { guiError, guiTranscript, promptGui } from './acp-events'
import { guiMcpServers } from './gui-mcp'
import { draftBlocker, draftThread, threadAgents } from './thread-draft'
import { startGuiAgent } from './start-gui-agent'
import { adapterFor } from '../../core/agent-adapters'
import { withSensingFlags } from './sensing-flags'
import { rememberCwd } from './recent-cwds'
import { recordTypeUse } from './type-usage'
import { killRemote, tmuxName, wrapLaunch } from './remote-machine'
import { disposeQuickShell } from './QuickShell'
import { sandboxLocalWrap, sandboxRemoteWrap } from './sandbox'
import { probeRemoteCliSession } from './remote-probe'
import { worktreeBusy } from './worktree-users'
import { acpFork, execCommand, worktreeMerge, worktreeRemove } from '../../core/native'
import { realSessionProcessPort } from './ports'
import type { LaunchOpts } from './launch'
import type { SessionProcessPort } from './ports'
import { dropTranscriptEvents } from './transcript-events'
import { inferLegacyTerminalShell } from '../../store/state-helpers'
import { createSessionActivity, withActivityTargets } from '../activity/history'
import { findTaskForAgentInState } from '../board/task-state'
import { clearThreadHistory } from './thread-history'

export interface SessionActionsCtx {
  stateRef: MutableRefObject<AppState>
  flash: (t: string) => void
  logEvent: (type: EventType, agentId: string | null, text: string) => void
  markUserStopped: (id: string) => void
  disposeSessionRuntime: (id: string) => void
  launchSession: (command: string, cwd: string, nameHint?: string, typeId?: string, workspaceId?: string, opts?: LaunchOpts) => string | null
  probeCliSession: (id: string, command: string, cwd: string, isResume: boolean) => void
  armResponseWatch: (id: string) => void
  appendTail: (id: string, line: string) => void
  clearNeeds: (id: string) => void
  bumpSettle: (id: string) => void
  bufferOutput?: (id: string, line: string) => void
  recordTerminalSubmit?: (id: string, text: string) => void
  /** native PTY + terminal capability; defaults to the real IPC-backed port */
  port?: SessionProcessPort
  /** application command registry entry point (routes the PTY write + policy) */
  execCommand?: <R = unknown>(name: string, input: unknown, ctx: { actor: { kind: 'user' } }) => Promise<R>
}

export interface SessionActions {
  /** merge a worktree-isolated session's changes back into the original
   *  checkout and drop the mirror. '' on success, else a failure summary.
   *  `message` overrides the default `yaam: <session name>` commit message. */
  mergeSessionWorktree: (id: string, message?: string) => Promise<string>
  /** drop a session's worktree WITHOUT merging — the changes are discarded and
   *  the session returns to the original checkout. '' on success. */
  discardSessionWorktree: (id: string) => Promise<string>
  archiveSession: (id: string) => void
  unarchiveSession: (id: string) => void
  deleteSession: (id: string) => void
  resume: (id: string, fresh?: boolean, guiMcp?: string[], guiCommand?: string) => void
  /** Open a blank GUI thread; nothing runs until its first message. */
  newThread: (cwd?: string, typeId?: string) => string | null
  /** A side thread next to `id`: same agent and folder, the main thread's
   *  recap in its draft, and nothing written back to the main thread. */
  sideThread: (id: string) => string | null
  /** Switch a GUI thread to one of its agent's past conversations. */
  resumeConversation: (id: string, sessionId: string) => Promise<void>
  /** Copy a GUI thread's conversation into a new thread beside it, to try another direction. */
  forkThread: (id: string) => Promise<string | null>
  /** Start a draft thread's agent with `text` as its opening message. */
  startThread: (id: string, text: string) => boolean
  /** user-initiated full terminal reset (modes + scrollback) — the manual fix
   *  for a corrupted pane; never triggered automatically */
  refreshTerminal: (id: string) => void
  newRealSession: (command: string, cwd: string, terminalShell?: string, isolate?: boolean, detached?: boolean, machineId?: string, sandbox?: SandboxConfig, typeId?: string, draft?: string, guiMcp?: string[]) => string | null
  sendInput: (id: string, text: string) => void
  /** send a possibly multi-line prompt (selection handoffs, quick prompts,
   *  review comments) as one paste, with the same activity record as sendInput */
  sendPrompt: (id: string, text: string, label?: string, context?: GuiPromptContext) => Promise<boolean>
  /** short toast for UI components */
  flash: (text: string) => void
  stopSession: (id: string) => void
  /** track a CLI session discovered in an on-disk store (started outside
   *  YAAM): creates an idle session carrying the CLI id so ▶ resumes the
   *  conversation here, and tails its transcript for live status meanwhile */
  adoptExternalSession: (kind: string, sessionId: string, cwd?: string) => void
}

export function useSessionActions(ctx: SessionActionsCtx): SessionActions {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => createSessionActions(ctx), [ctx.stateRef, ctx.flash, ctx.logEvent, ctx.markUserStopped, ctx.disposeSessionRuntime, ctx.launchSession, ctx.probeCliSession, ctx.armResponseWatch, ctx.appendTail, ctx.clearNeeds, ctx.bumpSettle, ctx.bufferOutput, ctx.recordTerminalSubmit, ctx.port, ctx.execCommand])
}

/** The session lifecycle actions as a plain factory (no React), so they can be
 *  unit-tested with a fake SessionProcessPort and the real store. */
export function createSessionActions(ctx: SessionActionsCtx): SessionActions {
  const { stateRef, flash, logEvent, markUserStopped, disposeSessionRuntime, launchSession, probeCliSession, armResponseWatch, appendTail, clearNeeds, bumpSettle } = ctx
  const port = ctx.port ?? realSessionProcessPort
  const recordTerminalSubmit = ctx.recordTerminalSubmit ?? ((id: string, text: string) => {
    const st = stateRef.current
    const task = findTaskForAgentInState(st, id)
    const event = createSessionActivity(st, id, {
      category: 'action', actor: 'user', kind: 'send', text: text.trim() ? 'Submitted terminal input' : 'Pressed Enter in terminal',
      detail: text.trim().slice(0, 1000) || undefined,
    }, task?.task.id)
    dispatch(s => withActivityTargets(s, event, {
      sessionId: id, taskId: task?.task.id, workspaceId: task?.workspaceId,
    }))
    armResponseWatch(id)
  })
  const actions: SessionActions = {
    mergeSessionWorktree: async (id, message) => {
      const agent = ctx.stateRef.current.agents.find(a => a.id === id)
      if (!agent?.worktree) return 'this session has no worktree'
      if (agent.status === 'running' || agent.status === 'needs') return 'stop the session before merging its worktree'
      const busy = worktreeBusy(stateRef.current.agents, agent.worktree.root)
      if (busy) return busy
      const results = await worktreeMerge(agent.worktree.root, message?.trim() || `yaam: ${agent.name.slice(0, 60)}`).catch(e => [
        { name: 'worktree', status: 'error', detail: e instanceof Error ? e.message : String(e) },
      ])
      const summary = results.map(r => `${r.name}: ${r.status}${r.detail ? ` — ${r.detail}` : ''}`).join('\n')
      if (results.some(r => r.status === 'error')) return summary
      try {
        const inUse = worktreeBusy(stateRef.current.agents, agent.worktree.root)
        if (inUse) throw new Error(inUse)
        await worktreeRemove(agent.worktree.root)
      } catch (e) {
        return `changes merged, but worktree cleanup failed: ${e instanceof Error ? e.message : String(e)}`
      }
      const event = createSessionActivity(stateRef.current, id, {
        category: 'decision', actor: 'user', kind: 'approve', text: 'Merged session worktree', detail: summary,
      })
      dispatch(s => withActivityTargets({
        ...s,
        agents: s.agents.map(a => a.id === id
          ? { ...a, cwd: agent.worktree!.base, worktree: undefined, log: a.log.concat([{ t: 'sys' as const, x: `worktree merged back:\n${summary}` }]) }
          : a),
      }, event, { sessionId: id, taskId: event.taskId }))
      ctx.logEvent('done', id, `Merged worktree changes from “${agent.name}”`)
      ctx.flash('Worktree merged back')
      return ''
    },

    discardSessionWorktree: async id => {
      const agent = ctx.stateRef.current.agents.find(a => a.id === id)
      if (!agent?.worktree) return 'this session has no worktree'
      if (agent.status === 'running' || agent.status === 'needs') return 'stop the session before discarding its worktree'
      try {
        const inUse = worktreeBusy(stateRef.current.agents, agent.worktree.root)
        if (inUse) throw new Error(inUse)
        await worktreeRemove(agent.worktree.root)
      } catch (e) {
        return e instanceof Error ? e.message : String(e)
      }
      const event = createSessionActivity(stateRef.current, id, {
        category: 'decision', actor: 'user', kind: 'deny', text: 'Discarded session worktree',
      })
      dispatch(s => withActivityTargets({
        ...s,
        agents: s.agents.map(a => a.id === id
          ? { ...a, cwd: agent.worktree!.base, worktree: undefined, log: a.log.concat([{ t: 'sys' as const, x: 'worktree discarded — changes were not merged' }]) }
          : a),
      }, event, { sessionId: id, taskId: event.taskId }))
      ctx.logEvent('edit', id, `Discarded worktree of “${agent.name}”`)
      ctx.flash('Worktree discarded')
      return ''
    },

    archiveSession: id => {
      const agent = stateRef.current.agents.find(a => a.id === id)
      if (!agent?.acp && (agent?.status === 'running' || agent?.status === 'needs')) {
        markUserStopped(id)
        port.killSession(id).catch(() => {})
      }
      // free the xterm buffer + runtime registries; the agent (with its log
      // tail) stays persisted and the terminal is rebuilt on unarchive
      disposeSessionRuntime(id)
      void port.unwatchTranscript(id)
      void port.unwatchOpencode(id)
      if (agent?.acp) void port.acpStop(id, agent.acpLive?.connection).catch(() => {})
      dropTranscriptEvents(id)
      // the quick shell rides along with its session — no orphaned PTYs
      disposeQuickShell(id)
      const event = createSessionActivity(stateRef.current, id, { category: 'action', actor: 'user', kind: 'archive', text: 'Archived session' })
      dispatch(s => withActivityTargets({
        ...s,
        ...removeFromGroups(s, id),
        agents: s.agents.map(a => a.id === id ? { ...pausedSession(a), archived: true } : a),
        minimizedIds: s.minimizedIds.filter(x => x !== id),
        drawer: s.drawer?.agentId === id ? null : s.drawer,
      }, event, { sessionId: id, taskId: event.taskId }))
      flash(`Archived ${agent?.name ?? 'session'}`)
      logEvent('edit', id, `Archived session ${agent?.name ?? id}`)
    },

    unarchiveSession: id => {
      // the xterm was disposed on archive — recreate it and replay the retained
      // (dimmed) tail, mirroring how restore rebuilds a paused session
      const agent = stateRef.current.agents.find(a => a.id === id)
      if (agent && agent.kind !== 'chat' && !agent.acp) {
        port.disposeTerminal(id)
        const term = port.attachTerminal(id, line => { appendTail(id, line); ctx.bufferOutput?.(id, line) }, () => clearNeeds(id), () => bumpSettle(id), text => recordTerminalSubmit(id, text))
        for (const l of agent.log) term.writeln(`\x1b[90m${l.x}\x1b[0m`)
        term.writeln('\x1b[33m── unarchived · press ▶ to relaunch ──\x1b[0m')
      }
      const event = createSessionActivity(stateRef.current, id, { category: 'action', actor: 'user', kind: 'restore', text: 'Restored session' })
      dispatch(s => focusSessionIn(withActivityTargets(s, event, { sessionId: id, taskId: event.taskId }), id))
    },

    deleteSession: id => {
      const agent = stateRef.current.agents.find(a => a.id === id)
      if (!agent?.acp) {
        markUserStopped(id)
        port.killSession(id).catch(() => {})
      }
      disposeSessionRuntime(id)
      void port.unwatchTranscript(id)
      void port.unwatchOpencode(id)
      if (agent?.acp) void port.acpStop(id, agent.acpLive?.connection).catch(() => {})
      dropTranscriptEvents(id)
      port.removeSession(id).catch(() => {}) // drop its persisted file too
      const task = findTaskForAgentInState(stateRef.current, id)
      const event = createSessionActivity(stateRef.current, id, {
        category: 'action', actor: 'user', kind: 'delete', text: `Deleted session · ${agent?.name ?? id}`,
      }, task?.task.id)
      dispatch(s => {
        const without = {
        ...s,
        ...removeFromGroups(s, id),
        agents: s.agents.filter(a => a.id !== id),
        tasks: s.tasks.map(t => (t.agentId === id || t.agentIds?.includes(id)
          ? { ...t, agentId: t.agentId === id ? null : t.agentId, agentIds: (t.agentIds ?? []).filter(x => x !== id) }
          : t)),
        minimizedIds: s.minimizedIds.filter(x => x !== id),
        drawer: s.drawer?.agentId === id ? null : s.drawer,
        panel: s.panel?.agentId === id ? null : s.panel,
        }
        return task ? withActivityTargets(without, event, { taskId: task.task.id, workspaceId: task.workspaceId }) : without
      })
      flash(`Deleted ${agent?.name ?? 'session'}`)
      logEvent('edit', null, `Deleted session ${agent?.name ?? id}`)
    },

    resume: (id, fresh, guiMcp, guiCommand) => {
      // resuming a minted-id CLI keeps writing the same transcript: tail only
      // what the resumed process appends
      // (with recent history read back, so the flow timeline is not empty
      // until the resumed agent does something new)
      const watchResumedTranscript = (sid: string, a: Agent, adapter: ReturnType<typeof adapterFor>) => {
        if (adapter?.store.kind === 'claude-projects' && a.cliSessionId) {
          void port.watchTranscript(sid, 'claude', a.cwd || '', a.cliSessionId, false, true)
        }
      }
      const agent = stateRef.current.agents.find(a => a.id === id)
      if (agent?.kind === 'chat') return // chat agents have no process; just send a message
      if (agent?.guiDraft) return // a draft starts from its first message, not from resume
      // Keep the old ID until the replacement confirms its identity.
      if (agent?.acp && agent.cmd) {
        if (agent.status === 'running' || agent.status === 'needs') return
        if (guiCommand !== undefined && (!fresh || !guiCommand.trim() || /[\r\n\0]/.test(guiCommand))) return
        // A different program must never receive the previous provider's resume id.
        const changed = guiCommand && guiCommand.trim() !== agent.cmd
          ? { cmd: guiCommand.trim(), model: guiCommand.trim(), cliSessionId: undefined, acpCanResume: false } : {}
        const acpLive = { connection: crypto.randomUUID(), interruptedQueue: interruptedQueue(agent.acpLive) }
        dispatch(s => ({
          ...s,
          agents: s.agents.map(a => a.id === id
            ? { ...a, ...changed, status: 'running' as const, escReason: undefined, acpLive, acpHibernated: undefined, responding: false, log: a.log.concat([{ t: 'sys' as const, x: 'acp session restarted' }]) }
            : a),
        }))
        const env = stateRef.current.agentTypes.find(t => t.id === agent.typeId && t.acp && t.enabled)?.env
        const restart = async () => {
          const servers = guiMcpServers(guiMcp ?? [], stateRef.current.mcpServers ?? [])
          await startGuiAgent(port, { ...agent, ...changed, acpLive }, agent.cwd ?? '', stateRef.current.settings?.shell || 'zsh', env,
            !fresh && agent.acpCanResume ? agent.cliSessionId : undefined, servers)
        }
        void restart().catch(err => {
          if (stateRef.current.agents.find(a => a.id === id)?.acpLive?.connection !== acpLive.connection) return
          dispatch(s => ({
            ...s,
            agents: s.agents.map(a => a.id === id
              ? { ...a, status: 'error' as const, log: a.log.concat([{ t: 'err' as const, x: String(err) }]) }
              : a),
          }))
        })
        return
      }
      const terminalShell = agent?.terminalShell ?? inferLegacyTerminalShell(agent?.cmd)
      let resumeNote = 'session resumed'
      if (agent?.kind === 'real' && agent.cmd && agent.status !== 'running') {
        // Detached sessions own the real CLI in their host process, so the
        // agent type's normal resume command never applies: resume goes
        // through detachedSpawn, which reattaches a live host or relaunches
        // the stored command when the host ended.
        let cmd = agent.cmd
        const type = stateRef.current.agentTypes.find(t => t.id === agent.typeId)
          ?? typeForCommand(agent.cmd, stateRef.current.agentTypes)
        const machine = agent.machine
        if (machine) {
          // Remote resume rebuilds the ssh wrap. We minted the CLI session id at
          // launch (claude --session-id), so restart with the resume command
          // (claude --resume <id>) — the conversation carries over on the host
          // instead of starting fresh. Detached also reattaches its tmux session
          // (new-session -A ignores the command while it's alive, and resumes the
          // id if it had ended); plain just re-runs the resume command over ssh.
          if (type?.resumeCmd?.includes('{id}') && agent.cliSessionId) {
            cmd = type.resumeCmd.replace('{id}', agent.cliSessionId)
            resumeNote = agent.detached
              ? `reattaching to ${machine.label} · tmux ${tmuxName(id)}`
              : `resuming ${type.name} session ${agent.cliSessionId} on ${machine.label}`
          } else if (type?.resumeCmd && !type.resumeCmd.includes('{id}')) {
            cmd = type.resumeCmd
            resumeNote = agent.detached
              ? `reattaching to ${machine.label} · tmux ${tmuxName(id)}`
              : `restarting on ${machine.label} · ${cmd}`
          } else {
            resumeNote = agent.detached
              ? `reattaching to ${machine.label} · tmux ${tmuxName(id)}`
              : `restarting on ${machine.label}`
          }
        } else if (agent.reportedResume) {
          // The agent told us how to resume its conversation (OSC 7577 or
          // `yaam report --resume`); that beats the type's generic command.
          cmd = agent.reportedResume
          resumeNote = agent.detached ? 'reattaching detached session (if it had ended: resuming via the command the agent reported)'
            : `resuming via the command the agent reported · ${cmd}`
        } else if (type?.resumeCmd) {
          // Local sessions, detached included: a live detached host ignores
          // this command and is simply reattached, but a DEAD host relaunches
          // it, and relaunching the bare launch command started a brand-new
          // conversation and lost the old one (e.g. after a reboot)
          if (type.resumeCmd.includes('{id}')) {
            if (agent.cliSessionId) {
              cmd = type.resumeCmd.replace('{id}', agent.cliSessionId)
              resumeNote = `resuming ${type.name} session ${agent.cliSessionId}`
            } else if (type.resumeFallbackCmd) {
              cmd = type.resumeFallbackCmd
              resumeNote = `no captured session id — resuming most recent via · ${cmd}`
            }
          } else {
            cmd = type.resumeCmd
            resumeNote = `resuming via · ${cmd}`
          }
          if (agent.detached) resumeNote = `reattaching detached session (if it had ended: ${resumeNote})`
        } else if (agent.detached) {
          resumeNote = 'reattaching detached session — relaunches it if it had ended'
        }
        const adapter = adapterFor(type, agent.cmd)
        // Claude deletes conversations after its retention period (30 days by
        // default). Resuming a deleted one prints "No conversation found" and
        // then runs as a NEW conversation under an id we never learn, so its
        // flow timeline and the next resume both pointed at a missing file.
        // Start a fresh conversation under a newly minted, tracked id instead.
        const resolveResume = async (): Promise<string> => {
          const sid = agent.cliSessionId
          if (!sid || cmd === agent.cmd || !agent.cmd || adapter?.sessionId !== 'mint' || !adapter.mintFlag
            || adapter.store.kind !== 'claude-projects') return cmd
          if (await port.claudeTranscriptExists(agent.cwd || '', sid)) return cmd
          const fresh = crypto.randomUUID()
          dispatch(s => ({
            ...s,
            agents: s.agents.map(a => a.id === id
              ? { ...a, cliSessionId: fresh, log: a.log.concat([{ t: 'sys' as const, x: `conversation ${sid} is no longer on disk (Claude deletes old transcripts) · started a new one · ${fresh}` }]) }
              : a),
          }))
          void port.watchTranscript(id, 'claude', agent.cwd || '', fresh, true)
          return agent.cmd.replace(/^(\s*\S+)/, `$1 ${adapter.mintFlag(fresh)}`)
        }
        // the respawn reuses this xterm. NEVER wipe the scrollback
        // automatically — re-normalize the modes (alt screen, mouse tracking,
        // …) and let the respawned CLI repaint its own content. If the old
        // TUI died mid-render, warn: the pane header's Clear-terminal button
        // is the explicit fix for a garbled screen.
        const wasCorrupted = port.isAltScreen(id)
        port.restoreTerminalModes(id)
        if (wasCorrupted) resumeNote += ' · the previous TUI was killed mid-render — if the screen looks garbled, use the pane\'s ↻ Clear terminal button'
        // spawn at the pane's REAL size — the pane is already mounted on
        // resume, so nothing would ever correct the backend's 24×80 default
        // and the CLI would keep rendering for the wrong terminal
        const size = port.terminalSize(id)
        const failResume = (err: unknown) => {
          dispatch(s => ({
            ...s,
            agents: s.agents.map(a => a.id === id
              ? { ...a, status: 'error' as const, log: a.log.concat([{ t: 'err' as const, x: String(err) }]) }
              : a),
          }))
          // the pane's red status dot is easy to miss — surface a toast too
          // (phrased with "failed" so Toast.tsx gives it the longer linger
          // it uses for errors instead of the normal 2.6s flash)
          flash(`Resume failed for ${agent?.name ?? 'session'} · ${String(err)}`)
        }
        if (machine) {
          // rebuild the same ssh wrap around the resume command resolved above
          // (resume-by-id for claude, else the plain command); a sandboxed
          // session re-enters its bwrap sandbox on the host
          Promise.resolve().then(() => {
            const base = `${envPrefix(type?.env)}${cmd}`.trim()
            const inner = agent.sandbox ? sandboxRemoteWrap(base, agent.cwd || machine.remoteDir, agent.sandbox) : base
            const commandShell = stateRef.current.settings?.shell || 'zsh'
            return port.spawnSession(id, wrapLaunch(machine, inner, id, agent.cwd, agent.detached), undefined, size?.rows, size?.cols, undefined, commandShell)
          }).then(() => { setTimeout(() => port.repaintTerminal(id), 400) })
            .catch(failResume)
          // best-effort: (re)capture codex's session id from the host so a future
          // resume can `codex resume <id>`. Recovers the id if it wasn't caught at
          // launch (e.g. app closed early) or after a clean restart; no-op for
          // claude (id already known) and harmless when the id is unchanged.
          probeRemoteCliSession(id, machine, type?.probe, true)
        } else if (agent.detached) {
          // Ensure the host first: a live one is simply reattached; a dead one
          // is relaunched from the stored command. Legacy agents persisted the
          // attach wrapper as their cmd — pass '' so the host's on-disk spec
          // (which kept the real command) is reused instead.
          const legacyAttach = cmd.includes('--yaam-attach')
          const hostShell = terminalShell ? undefined : (stateRef.current.settings?.shell || 'zsh')
          const spawnHost = (hostCmd: string) => port.detachedSpawn(id, hostCmd, agent.cwd || undefined, hostShell, size?.rows, size?.cols)
            .then(attachCmd => port.spawnSession(id, attachCmd, agent.cwd || undefined, size?.rows, size?.cols, undefined, undefined))
            .then(() => { setTimeout(() => port.repaintTerminal(id), 400) })
            .catch(failResume)
          void (async () => {
            const resumeCmd = legacyAttach ? cmd : await resolveResume()
            const hostBase = legacyAttach ? ''
              : `${envPrefix(type?.env)}${adapter && !terminalShell ? await withSensingFlags(port, id, resumeCmd, adapter) : resumeCmd}`.trim()
            // a sandboxed relaunch rebuilds its wrapper first (fail closed); ''
            // reuses the host's on-disk spec, which kept the wrap from launch
            if (agent.sandbox && hostBase) {
              const w = await port.sandboxWrapper(id, agent.cwd || '', agent.sandbox.extraPaths ?? [], !!agent.sandbox.denyNetwork)
              await spawnHost(sandboxLocalWrap(w, hostBase))
            } else await spawnHost(hostBase)
          })().catch(failResume)
          watchResumedTranscript(id, agent, adapter)
        } else {
          const commandShell = terminalShell ? undefined : (stateRef.current.settings?.shell || 'zsh')
          const spawnLocal = (spawnCommand: string) => port.spawnSession(id, spawnCommand, agent.cwd || undefined, size?.rows, size?.cols, terminalShell, commandShell)
            .then(() => {
              // …and nudge a repaint once the CLI has booted, so resumed TUIs
              // draw a correct first frame even if layout shifted meanwhile
              setTimeout(() => port.repaintTerminal(id), 400)
            })
          const spawnWith = (base: string) => {
            // fail closed: a sandboxed session that can't rebuild its wrapper
            // errors instead of resuming unsandboxed
            if (agent.sandbox && !terminalShell) {
              return port.sandboxWrapper(id, agent.cwd || '', agent.sandbox.extraPaths ?? [], !!agent.sandbox.denyNetwork)
                .then(w => spawnLocal(sandboxLocalWrap(w, base)))
            }
            return spawnLocal(base)
          }
          // a resumed CLI is a new process: re-wire hooks/MCP/event server, or
          // it runs blind (and /clear id changes go unseen) from here on
          if (adapter && !terminalShell) {
            resolveResume()
              .then(c => withSensingFlags(port, id, c, adapter))
              .then(c => spawnWith(`${envPrefix(type?.env)}${c}`.trim()))
              .catch(failResume)
          } else spawnWith(`${envPrefix(type?.env)}${cmd}`.trim()).catch(failResume)
          watchResumedTranscript(id, agent, adapter)
          // minted ids (claude/gemini) are already known and kept by resume;
          // file probing would only risk grabbing a sibling session born in the
          // same folder. A /clear later is caught by the SessionStart hook.
          if (!(adapter?.sessionId === 'mint' && agent.cliSessionId)) probeCliSession(id, cmd, agent.cwd || '', true)
        }
      }
      const event = createSessionActivity(stateRef.current, id, {
        category: 'action', actor: 'user', kind: 'launch', text: 'Resumed session', detail: resumeNote,
      })
      dispatch(s => focusSessionIn(withActivityTargets({
        ...s,
        agents: s.agents.map(a => a.id === id
          ? { ...a, terminalShell, status: 'running' as const, log: a.log.concat([{ t: 'sys', x: resumeNote }]) }
          : a),
      }, event, { sessionId: id, taskId: event.taskId }), id))
    },

    refreshTerminal: id => {
      // restore sane modes first so the reset lands on the normal buffer,
      // then wipe; a live process repaints on the follow-up resize/redraw
      port.restoreTerminalModes(id)
      port.resetTerminal(id)
      flash('Terminal cleared')
    },

    newThread: (cwd, typeId) => {
      const agent = draftThread(stateRef.current, { cwd, typeId })
      if (!agent) { flash('No GUI agent is enabled. Turn one on in Settings → Agents.'); return null }
      dispatch(s => ({ ...focusSessionIn({ ...s, agents: s.agents.concat([agent]) }, agent.id), newSessionOpen: false }))
      return agent.id
    },

    sideThread: id => {
      const st = stateRef.current
      const main = st.agents.find(a => a.id === id)
      if (!main?.acp) return null
      const side = draftThread(st, { cwd: main.cwd, typeId: main.typeId })
      if (!side) return null
      const recap = guiTranscript(main, 12)
      const draft = [
        'Side question about the thread "' + main.name + '". Answer from the context below and by reading files. Do not edit files or run commands that change anything.',
        recap ? 'Context:\n' + recap : '',
        'Question: ',
      ].filter(Boolean).join('\n\n')
      const named = { ...side, name: 'Side · ' + main.name, acpDraft: draft }
      dispatch(s => ({ ...besideIn({ ...s, agents: s.agents.concat([named]) }, id, named.id), newSessionOpen: false }))
      return named.id
    },

    resumeConversation: async (id, sessionId) => {
      const agent = stateRef.current.agents.find(a => a.id === id)
      if (!agent?.acp || agent.guiDraft) return
      if (agent.status === 'running' || agent.status === 'needs') {
        markUserStopped(id)
        await port.acpStop(id, agent.acpLive?.connection).catch(() => {})
        // The exit handler marks it stopped; resume refuses a live session.
        for (let i = 0; i < 50 && ['running', 'needs'].includes(stateRef.current.agents.find(a => a.id === id)?.status ?? ''); i++) {
          await new Promise(r => setTimeout(r, 100))
        }
      }
      void clearThreadHistory(id)
      dispatch(s => ({
        ...s,
        agents: s.agents.map(a => a.id === id
          ? { ...a, cliSessionId: sessionId, acpCanResume: true, acpFeed: [], acpHistoryClipped: undefined, acpTurnDiff: undefined }
          : a),
      }))
      actions.resume(id, false)
    },

    forkThread: async id => {
      const main = stateRef.current.agents.find(a => a.id === id)
      if (!main?.acp || main.guiDraft || !main.acpLive?.ready) { flash('Start the thread before forking it.'); return null }
      let sessionId: string
      try { sessionId = await acpFork(id) } catch (err) { flash(String(err).replace(/^Error: /, '')); return null }
      const draft = draftThread(stateRef.current, { cwd: main.cwd, typeId: main.typeId })
      if (!draft || !sessionId) return null
      // A stopped thread that holds the fork: resuming it shows the copied conversation.
      const forked: Agent = { ...draft, guiDraft: undefined, name: 'Fork · ' + main.name, short: 'FK', nameIsDefault: false, cwd: main.cwd,
        cliSessionId: sessionId, acpCanResume: true, acpFeed: [], status: 'idle' }
      dispatch(s => ({ ...besideIn({ ...s, agents: s.agents.concat([forked]) }, id, forked.id), newSessionOpen: false }))
      logEvent('route', forked.id, 'Forked thread · ' + main.name)
      actions.resume(forked.id, false)
      return forked.id
    },

    startThread: (id, text) => {
      const st = stateRef.current
      const draft = st.agents.find(a => a.id === id)
      const prompt = text.trim()
      if (!draft?.guiDraft || !draft.acp || !prompt) return false
      const blocked = draftBlocker(draft)
      if (blocked) { flash(blocked); return false }
      const { isolate, sandbox, mcp } = draft.guiDraft
      const acpLive = { connection: crypto.randomUUID(), boot: prompt }
      const started: Agent = {
        ...draft, guiDraft: undefined, status: 'running', launchedAt: Date.now(), acpLive,
        sandbox: sandbox && !draft.machine ? {} : undefined,
        log: [{ t: 'sys', x: `spawning · ${draft.cmd} @ ${draft.machine ? draft.machine.host + ':' : ''}${draft.cwd}` }],
      }
      dispatch(s => ({
        ...s,
        agents: s.agents.map(a => a.id === id ? started : a),
        settings: {
          ...s.settings,
          recentCwds: rememberCwd(s.settings.recentCwds, draft.cwd ?? '', draft.machineId),
          ...(draft.typeId ? { agentTypeUsage: recordTypeUse(s.settings.agentTypeUsage, draft.typeId) } : {}),
        },
      }))
      // A thread that never started goes back to being a draft, text intact,
      // so the fix (install, sign in, another folder) is one Enter away.
      const fail = (err: unknown) => dispatch(s => ({
        ...s,
        agents: s.agents.map(a => a.id === id && a.acpLive?.connection === acpLive.connection && !a.acpFeed?.length
          ? { ...a, guiDraft: draft.guiDraft, status: 'idle' as const, acpLive: undefined, cwd: draft.cwd, worktree: undefined, sandbox: undefined,
              acpDraft: a.acpDraft?.trim() ? a.acpDraft : prompt, launchedAt: undefined, log: [{ t: 'err' as const, x: String(err).replace(/^Error: /, '') }] }
          : a.id === id && a.acpLive?.connection === acpLive.connection
            ? { ...a, status: 'error' as const, log: a.log.concat([{ t: 'err' as const, x: String(err) }]) } : a),
      }))
      const type = threadAgents(st.agentTypes).find(t => t.id === draft.typeId)
      const servers = draft.machine ? [] : guiMcpServers(mcp ?? [], st.mcpServers ?? [])
      const shell = st.settings?.shell || 'zsh'
      const spawn = (dir: string) => {
        const current = stateRef.current.agents.find(a => a.id === id)
        if (current?.acpLive?.connection !== acpLive.connection) return Promise.resolve()
        return startGuiAgent(port, current, dir, shell, type?.env, undefined, servers)
      }
      if (isolate && !draft.machine) {
        port.createWorktree(draft.cwd!, id).then(wt => {
          dispatch(s => ({
            ...s,
            agents: s.agents.map(a => a.id === id
              ? { ...a, cwd: wt.workdir, worktree: { root: wt.root, base: wt.base, workdir: wt.workdir },
                  log: a.log.concat([{ t: 'sys' as const, x: `isolated in worktree ${wt.root}` }]) }
              : a),
          }))
          return spawn(wt.workdir)
        }).catch(fail)
      } else spawn(draft.cwd!).catch(fail)
      logEvent('route', id, 'Started thread · ' + draft.name)
      return true
    },

    newRealSession: (command, cwd, terminalShell, isolate, detached, machineId, sandbox, typeId, draft, guiMcp) => {
      // an explicit type matters when several types share a binary (DeepSeek
      // runs `claude` with its own env); the command match is only a fallback
      const id = launchSession(command, cwd, undefined, typeId, undefined, { terminalShell, isolate, detached, machineId, sandbox, ...(guiMcp?.length ? { guiMcp } : {}) })
      if (id) {
        if (draft) dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id && a.acp ? { ...a, acpDraft: draft } : a) }))
        const usedType = typeId || (terminalShell ? 'shell' : '')
        dispatch(s => ({
          ...s,
          settings: {
            ...s.settings,
            ...(cwd.trim() ? { recentCwds: rememberCwd(s.settings.recentCwds, cwd, machineId) } : {}),
            ...(usedType ? { agentTypeUsage: recordTypeUse(s.settings.agentTypeUsage, usedType) } : {}),
          },
        }))
        const label = command.trim().slice(0, 80)
        logEvent('route', id, `Launched session · ${label}`)
        const event = createSessionActivity(stateRef.current, id, {
          category: 'lifecycle', actor: 'user', kind: 'launch', text: 'Launched session',
        })
        dispatch(s => withActivityTargets(s, event, { sessionId: id }))
        flash('Session launched')
      }
      return id
    },

    sendInput: (id, text) => {
      armResponseWatch(id)
      const event = createSessionActivity(stateRef.current, id, {
        category: 'action', actor: 'user', kind: 'send', text: 'Sent terminal input', detail: text.trim().slice(0, 240) || undefined,
      })
      dispatch(s => withActivityTargets({
        ...s,
        agents: s.agents.map(a => a.id === id
          ? { ...a, log: a.log.concat([{ t: 'you', x: text }]) }
          : a),
      }, event, { sessionId: id, taskId: event.taskId }))
      // route the PTY write through the command registry (user actor) so every
      // caller shares one send path + policy; fall back to the port directly
      // when no registry is wired (unit tests, standalone use)
      if (ctx.execCommand) void ctx.execCommand('send_to_session', { sessionId: id, text }, { actor: { kind: 'user' } })
      else port.sendLine(id, text)
    },

    flash: text => flash(text),

    sendPrompt: async (id, text, label, context) => {
      const gui = stateRef.current.agents.find(a => a.id === id)?.acp
      if (gui) {
        try { await (context ? port.acpPrompt(id, text, context) : promptGui(id, text, port.acpPrompt)) }
        catch (err) { guiError(id, err); return false }
      } else armResponseWatch(id)
      const event = createSessionActivity(stateRef.current, id, {
        category: 'action', actor: 'user', kind: 'send', text: label ?? 'Sent a prompt', detail: text.trim().slice(0, 240) || undefined,
      })
      dispatch(s => withActivityTargets({
        ...s,
        agents: s.agents.map(a => a.id === id ? { ...a, log: a.log.concat([{ t: 'you', x: text }]) } : a),
      }, event, { sessionId: id, taskId: event.taskId }))
      if (!gui) sendPromptToSession(id, text)
      return true
    },

    adoptExternalSession: (kind, sessionId, cwd) => {
      const st = stateRef.current
      if (st.agents.some(a => a.cliSessionId === sessionId)) {
        flash('That session is already tracked')
        return
      }
      const type = st.agentTypes.find(t => t.probe === kind) ?? st.agentTypes.find(t => t.id === kind)
      const id = mkId('a')
      const dir = (cwd ?? '').trim()
      const folder = dir ? dir.split('/').pop() || dir : undefined
      const name = `${folder ?? kind} · adopted`
      const agent: Agent = {
        id, name, short: name.slice(0, 2).toUpperCase(),
        color: TAB_COLORS[Math.floor(Math.random() * TAB_COLORS.length)],
        repo: folder ?? '~', branch: 'live',
        // idle, honestly: the CLI runs in someone else's terminal right now
        status: 'idle', model: type?.model ?? kind, kind: 'real',
        cmd: type?.model ?? kind, cwd: dir, cliSessionId: sessionId,
        typeId: type?.id, workspaceId: st.activeWorkspace,
        memory: mkMemory(), tools: mkTools(),
        log: [{ t: 'sys', x: `adopted external ${kind} session · ${sessionId}` }],
        ...defaultDetail(), usageVersion: 1,
      }
      const term = port.attachTerminal(id, line => { appendTail(id, line); ctx.bufferOutput?.(id, line) }, () => clearNeeds(id), () => bumpSettle(id), text => recordTerminalSubmit(id, text))
      term.writeln(`\x1b[90madopted external ${kind} session ${sessionId}${dir ? ` @ ${dir}` : ''} — ▶ resumes the conversation here\x1b[0m`)
      dispatch(s => ({ ...s, agents: s.agents.concat([agent]) }))
      // live sensing while it runs elsewhere: tail only what it writes from now on
      if (kind === 'claude' || kind === 'codex') void port.watchTranscript(id, kind, dir, sessionId, false, true)
      logEvent('route', id, `Adopted external ${kind} session${folder ? ` in ${folder}` : ''}`)
      flash(`Adopted ${kind} session${folder ? ` · ${folder}` : ''}`)
    },

    stopSession: id => {
      const agent = stateRef.current.agents.find(a => a.id === id)
      // a LOCAL detached session's PTY lives in a host process — end it for real,
      // not just drop the attach client
      if (agent?.detached && !agent.machine) void port.detachedKill(id)
      // a DETACHED machine session's agent lives in a remote tmux session —
      // killing the local ssh PTY alone would just detach it, so end it over ssh
      // (a plain machine session dies with the ssh PTY via SIGHUP). If we can't
      // reach the host, say so instead of silently claiming it stopped.
      const machine = agent?.detached ? agent.machine : undefined
      if (machine) {
        const warn = (msg: string) => dispatch(s => ({
          ...s,
          agents: s.agents.map(a => a.id === id ? { ...a, log: a.log.concat([{ t: 'warn' as const, x: msg }]) } : a),
        }))
        void execCommand(killRemote(machine, id))
          .then(r => { if (r.code !== 0) warn(`⚠ couldn't stop the remote tmux session on ${machine.host} (${r.output.trim().slice(0, 120) || `exit ${r.code}`}) — it may still be running; check with: tmux kill-session -t ${tmuxName(id)}`) })
          .catch(e => warn(`⚠ couldn't reach ${machine.host} to stop the remote tmux session (${e instanceof Error ? e.message : String(e)}) — it may still be running`))
      }
      // stop-flag + kill go through the shared command (user actor); the UI
      // status/log/toast stay here. Fall back to the port when unwired.
      if (ctx.execCommand) void ctx.execCommand('stop_session', { sessionId: id }, { actor: { kind: 'user' } })
      else if (agent?.acp) void port.acpStop(id, agent.acpLive?.connection).catch(() => {})
      else { markUserStopped(id); void port.killSession(id).catch(() => {}) }
      const event = createSessionActivity(stateRef.current, id, { category: 'action', actor: 'user', kind: 'stop', text: 'Stopped session' })
      dispatch(s => withActivityTargets({
        ...s,
        agents: s.agents.map(a => a.id === id
          ? { ...a, status: 'idle' as const, log: a.log.concat([{ t: 'sys', x: 'stopped by you' }]) }
          : a),
      }, event, { sessionId: id, taskId: event.taskId }))
      flash('Session stopped')
    },
  }
  return actions
}
