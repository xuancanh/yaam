import { memo, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useActions, useConductorSelector } from '../../store'
import { ACCENT } from '../../core/data'
import { openTerminalSearch } from '../../core/terminals'
import { openThreadFind } from './thread-find'
import { clearFocusedSession, setFocusedSession } from '../../core/focus-session'
import type { Agent } from '../../core/types'
import { AgentAvatar, EditableName, IC, Icon, StatusPill } from '../../components/ui'
import { confirmAction } from '../../components/Confirm'
import { HistoryList } from '../../components/HistoryList'
import { ContextMenu } from '../../components/ContextMenu'
import { ChatPane } from '../chat/ChatPane'
import { TaskReviewFooter, WatcherChat } from '../board/WatcherChat'
import { brainOn } from '../../llm/client'
import { Divider } from './Divider'
import { FilesPane } from './FilesPane'
import { GitPopup, GitWorkbench } from './GitPanel'
import { onEnsureFilesPanel, requestOpenFile } from './open-file-bus'
import { resolveTermPath } from '../../core/terminal-links'
import { MarkdownLinks } from '../../components/Markdown'
import { sessionFs } from './remote-native'
import { SuggestionChips } from './SuggestionChips'
import { GuiPane } from './GuiPane'
import { GuiDraft } from './GuiDraft'
import { ChangedButton, useRepoStatus } from './GuiTools'
import { onTurnChanges, requestTurnReview } from './turn-diff'
import { useAppStore } from '../../core/store'
import { TerminalPane } from './TerminalPane'
import { QuickShell, disposeQuickShell, onQuickShellToggle } from './QuickShell'
import { WorktreeMergeBar } from './WorktreeMergeBar'
import { AddonFrame } from '../addons/AddonFrame'
import { QuickPromptsPanel } from './QuickPromptsPanel'
import { FlowPanel } from './FlowPanel'
import { RunList, RunTicker } from './RunList'
import { onAddonPanel } from '../addons/addon-ui-bus'
import { panelAddons } from '../addons/contributions'
import type { AddonViewContext } from '../../core/entities'

// explorer/changes visibility survives tab switches (panes remount freely)
const filesOpenCache = new Map<string, boolean>()
const gitOpenCache = new Map<string, boolean>()
/** when the user last opened or closed Changes by hand, per session */
const gitTouched = new Map<string, number>()
/** Changes opened by a finished turn, not by the user */
const gitAutoOpened = new Set<string>()
/** sessions whose user closed an auto-opened Changes: stop offering it */
const gitDeclined = new Set<string>()
// where each panel docks — left/right (beside) or bottom (below, full width
// for split layouts where a side dock is too cramped)
type PanelDock = 'left' | 'right' | 'bottom'
const gitDockCache = new Map<string, PanelDock>()
const filesDockCache = new Map<string, PanelDock>()
// the task-watcher conversation, docked beside the session when it works a task
const watcherOpenCache = new Map<string, boolean>()
const watcherDockCache = new Map<string, PanelDock>()
// the session's durable activity (tasks, work evidence, and user actions)
const historyOpenCache = new Map<string, boolean>()
const historyDockCache = new Map<string, PanelDock>()
const historyTabCache = new Map<string, 'tasks' | 'events'>()
// the quick shell — a scratch terminal in the session's folder (⌘J)
const shellOpenCache = new Map<string, boolean>()
const shellDockCache = new Map<string, PanelDock>()
// native panels: quick prompts and the session flow timeline
const promptsOpenCache = new Map<string, boolean>()
const promptsDockCache = new Map<string, PanelDock>()
const flowOpenCache = new Map<string, boolean>()
const flowDockCache = new Map<string, PanelDock>()
// addon panel: which addon is docked (by id) and the context it was opened with
const addonPanelCache = new Map<string, { addonId: string; context: AddonViewContext } | null>()
const addonDockCache = new Map<string, PanelDock>()
// drag-resizable split ratios: each dock area's share of the pane
const splitCache = new Map<string, { left: number; right: number; bottom: number }>()
// "full tab" mode: the docked panels take the whole pane, terminal hidden
const panelFullCache = new Map<string, boolean>()

/** Slim docked-panel header: label + dock switches + host extras + close,
 *  shared by the Files and Changes panels so they behave identically. */
function DockStrip({ label, dock, onDock, onPopup, onClose, full, onToggleFull, extras }: {
  label: string
  dock: PanelDock
  onDock: (d: PanelDock) => void
  onPopup?: () => void
  onClose: () => void
  full?: boolean
  onToggleFull?: () => void
  /** host-specific buttons rendered before the dock cluster */
  extras?: React.ReactNode
}) {
  return (
    <div className="flat-tools" style={{ height: 30, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1, padding: '0 6px 0 10px', borderBottom: '1px solid var(--line)', background: 'var(--panel)' }}>
      <span className="mono" style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.8, color: 'var(--dim)' }}>{label}</span>
      <div style={{ flex: 1 }} />
      {extras}
      <button
        className="icon-btn"
        title="Dock to the left of the session"
        style={{ width: 22, height: 22, borderRadius: 6, color: dock === 'left' ? 'var(--accent)' : undefined }}
        onClick={e => { e.stopPropagation(); onDock('left') }}
      >
        <Icon paths={['M4 5h16v14H4z', 'M10 5v14']} size={12} stroke={1.7} />
      </button>
      <button
        className="icon-btn"
        title="Dock to the right of the session"
        style={{ width: 22, height: 22, borderRadius: 6, color: dock === 'right' ? 'var(--accent)' : undefined }}
        onClick={e => { e.stopPropagation(); onDock('right') }}
      >
        <Icon paths={['M4 5h16v14H4z', 'M14 5v14']} size={12} stroke={1.7} />
      </button>
      <button
        className="icon-btn"
        title="Dock below the session (full width — better for split tabs)"
        style={{ width: 22, height: 22, borderRadius: 6, color: dock === 'bottom' ? 'var(--accent)' : undefined }}
        onClick={e => { e.stopPropagation(); onDock('bottom') }}
      >
        <Icon paths={['M4 5h16v14H4z', 'M4 13h16']} size={12} stroke={1.7} />
      </button>
      {onToggleFull && (
        <button
          className="icon-btn"
          title={full ? 'Restore the terminal' : 'Expand to the full tab (hide the terminal)'}
          style={{ width: 22, height: 22, borderRadius: 6, color: full ? 'var(--accent)' : undefined }}
          onClick={e => { e.stopPropagation(); onToggleFull() }}
        >
          {full
            ? <Icon paths={['M9 4v5H4', 'M15 4v5h5', 'M9 20v-5H4', 'M15 20v-5h5']} size={12} stroke={1.7} />
            : <Icon paths={['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5']} size={12} stroke={1.7} />}
        </button>
      )}
      {onPopup && (
        <button
          className="icon-btn"
          title="Open as a full-size popup"
          style={{ width: 22, height: 22, borderRadius: 6 }}
          onClick={e => { e.stopPropagation(); onPopup() }}
        >
          <Icon paths={['M14 4h6v6', 'M20 4L11 13', 'M10 5H5a1 1 0 00-1 1v13a1 1 0 001 1h13a1 1 0 001-1v-5']} size={12} stroke={1.7} />
        </button>
      )}
      <button
        className="icon-btn"
        title={`Close the ${label.toLowerCase()} panel`}
        style={{ width: 22, height: 22, borderRadius: 6 }}
        onClick={e => { e.stopPropagation(); onClose() }}
      >
        <Icon paths={IC.close} size={10} stroke={2} />
      </button>
    </div>
  )
}

/** Render one terminal pane with session controls and optional file explorer.
 *  `standalone` hosts the pane outside the tab-group grid (the Runs rail):
 *  grid-only controls (minimize / maximize / pane focus) disappear. */
// Memoized: Workspace re-renders on layout and status changes, and every pane's
// docked panels (diffs, file tree) re-rendered with it.
export const Pane = memo(function Pane({ agent, index, active, showRing, maximized, standalone }: { agent: Agent; index: number; active: boolean; showRing: boolean; maximized: boolean; standalone?: boolean }) {
  const { setActivePane, openPanel, resume, stopSession, toggleMaximize, minimizePane, renameSession, refreshTerminal, archiveSession, deleteSession } = useActions()
  // the board task this session is working (drives the review footer in Changes)
  const task = useConductorSelector(x => x.tasks.find(t =>
    !t.archived && (t.agentId === agent.id || (t.agentIds ?? []).includes(agent.id))))
  // watcher chat is only worth a toggle when the brain can answer — or when an
  // earlier brain-on run already left a conversation worth reading
  const watcherAvailable = useConductorSelector(x => brainOn(x.settings))
  const fs = useMemo(() => sessionFs(agent.machine, agent.id), [agent.machine, agent.id])
  const machineLabel = agent.machine ? (agent.machine.label || 'remote') : ''
  const [filesOpen, setFilesOpen] = useState(filesOpenCache.get(agent.id) ?? false)
  // a task waiting on review lands with its changes open (snapshot at mount —
  // live task updates must not fight the user's toggle)
  const [gitOpen, setGitOpen] = useState(() => gitOpenCache.get(agent.id) ?? task?.col === 'review')
  // Every hand toggle of Changes is the user's call; auto-open defers to it.
  const toggleGit = () => setGitOpen(v => {
    gitOpenCache.set(agent.id, !v)
    gitTouched.set(agent.id, Date.now())
    if (v && gitAutoOpened.has(agent.id)) gitDeclined.add(agent.id)
    gitAutoOpened.delete(agent.id)
    if (!v) gitDeclined.delete(agent.id)
    return !v
  })
  const autoReview = useConductorSelector(x => x.settings.guiAutoReview) ?? true
  useEffect(() => !agent.acp || !autoReview ? undefined : onTurnChanges(agent.id, () => {
    const now = useAppStore.getState().agents.find(a => a.id === agent.id)
    const started = now?.acpFeed?.findLast(i => i.kind === 'user')?.at ?? 0
    if (gitDeclined.has(agent.id) || (gitTouched.get(agent.id) ?? 0) > started) return
    requestTurnReview(agent.id)
    gitAutoOpened.add(agent.id)
    gitOpenCache.set(agent.id, true)
    setGitOpen(true)
  }), [agent.id, agent.acp, autoReview])
  const repo = useRepoStatus(agent)
  const [gitDock, setGitDock] = useState<PanelDock>(gitDockCache.get(agent.id) ?? 'right')
  const [filesDock, setFilesDock] = useState<PanelDock>(filesDockCache.get(agent.id) ?? 'right')
  const [gitPopup, setGitPopup] = useState(false)
  // watcher conversation panel: dock defaults to the roomier bottom area (the
  // chat reads better full-width than in a narrow side rail)
  const [watcherOpen, setWatcherOpen] = useState(watcherOpenCache.get(agent.id) ?? false)
  const [watcherDock, setWatcherDock] = useState<PanelDock>(watcherDockCache.get(agent.id) ?? 'bottom')
  const setDock = (d: PanelDock) => { gitDockCache.set(agent.id, d); setGitDock(d) }
  const setFDock = (d: PanelDock) => { filesDockCache.set(agent.id, d); setFilesDock(d) }
  const setWDock = (d: PanelDock) => { watcherDockCache.set(agent.id, d); setWatcherDock(d) }
  // session activity: task/work evidence + user actions, newest first
  const history = useConductorSelector(x => x.agents.find(a => a.id === agent.id)?.history)
  const [historyOpen, setHistoryOpen] = useState(historyOpenCache.get(agent.id) ?? false)
  const toggleHistory = () => setHistoryOpen(v => { historyOpenCache.set(agent.id, !v); return !v })
  const [historyTab, setHistoryTabState] = useState(historyTabCache.get(agent.id) ?? 'tasks')
  const setHistoryTab = (t: 'tasks' | 'events') => { historyTabCache.set(agent.id, t); setHistoryTabState(t) }
  const openTasks = () => { setHistoryTab('tasks'); historyOpenCache.set(agent.id, true); setHistoryOpen(true) }
  const [historyDock, setHistoryDock] = useState<PanelDock>(historyDockCache.get(agent.id) ?? 'right')
  const setHDock = (d: PanelDock) => { historyDockCache.set(agent.id, d); setHistoryDock(d) }
  // quick shell panel: docks bottom by default (a wide shell reads best);
  // bumping shellGen remounts QuickShell after an explicit Restart
  const [shellOpen, setShellOpen] = useState(shellOpenCache.get(agent.id) ?? false)
  const [shellDock, setShellDock] = useState<PanelDock>(shellDockCache.get(agent.id) ?? 'bottom')
  const [shellGen, setShellGen] = useState(0)
  const setSDock = (d: PanelDock) => { shellDockCache.set(agent.id, d); setShellDock(d) }
  const toggleShell = () => setShellOpen(v => { shellOpenCache.set(agent.id, !v); return !v })
  const restartShell = () => { disposeQuickShell(agent.id); setShellGen(g => g + 1) }
  // ⌘J / the palette toggle the panel for whichever pane hosts the session
  useEffect(() => onQuickShellToggle(agent.id, toggleShell), [agent.id]) // eslint-disable-line react-hooks/exhaustive-deps
  // drag-resizable panel splits: each dock area's share of the pane
  const [split, setSplitState] = useState(() => splitCache.get(agent.id) ?? { left: 0.42, right: 0.45, bottom: 0.42 })
  const setSplit = (patch: Partial<{ left: number; right: number; bottom: number }>) =>
    setSplitState(cur => {
      const next = { ...cur, ...patch }
      splitCache.set(agent.id, next)
      return next
    })
  // "full tab": expand the docked panels over the whole pane, hiding the
  // terminal (which stays alive — its xterm is registry-owned and re-attaches)
  const [panelFull, setPanelFull] = useState(panelFullCache.get(agent.id) ?? false)
  const toggleFull = () => setPanelFull(v => { panelFullCache.set(agent.id, !v); return !v })
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null)
  // Toggle the pane-local file explorer and repaint the terminal after resizing.
  const toggleFiles = () => {
    setFilesOpen(v => {
      filesOpenCache.set(agent.id, !v)
      return !v
    })
  }
  // register as the watched session while this pane is the focused one, so
  // Master chat and notifications stay quiet about what the user already sees
  useEffect(() => {
    if (!active) return
    setFocusedSession(agent.id)
    return () => clearFocusedSession(agent.id)
  }, [active, agent.id])
  const [promptsOpen, setPromptsOpen] = useState(promptsOpenCache.get(agent.id) ?? false)
  const [promptsDock, setPromptsDockState] = useState<PanelDock>(promptsDockCache.get(agent.id) ?? 'right')
  const setPDock = (d: PanelDock) => { promptsDockCache.set(agent.id, d); setPromptsDockState(d) }
  const togglePrompts = () => setPromptsOpen(v => { promptsOpenCache.set(agent.id, !v); return !v })
  const [flowOpen, setFlowOpen] = useState(flowOpenCache.get(agent.id) ?? false)
  const [flowDock, setFlowDockState] = useState<PanelDock>(flowDockCache.get(agent.id) ?? 'right')
  const setFlDock = (d: PanelDock) => { flowDockCache.set(agent.id, d); setFlowDockState(d) }
  const toggleFlow = () => setFlowOpen(v => { flowOpenCache.set(agent.id, !v); return !v })
  // addon panels: views that dock beside this session and receive it as context
  const panelCandidates = useConductorSelector(x => panelAddons(x).map(a => a.id).join('\n'))
  const panelIds = useMemo(() => (panelCandidates ? panelCandidates.split('\n') : []), [panelCandidates])
  const [addonPanel, setAddonPanelState] = useState(addonPanelCache.get(agent.id) ?? null)
  const [addonDock, setAddonDockState] = useState<PanelDock>(addonDockCache.get(agent.id) ?? 'right')
  const setAddonPanel = (v: { addonId: string; context: AddonViewContext } | null) => { addonPanelCache.set(agent.id, v); setAddonPanelState(v) }
  const setADock = (d: PanelDock) => { addonDockCache.set(agent.id, d); setAddonDockState(d) }
  const panelAddon = useConductorSelector(x => (addonPanel ? x.addons.find(a => a.id === addonPanel.addonId && a.enabled) : undefined))
  const openAddonPanelHere = (addonId: string) => setAddonPanel({ addonId, context: { placement: 'panel', sessionId: agent.id, cwd: agent.cwd } })
  useEffect(() => onAddonPanel(agent.id, r => setAddonPanel({ addonId: r.addonId, context: { ...r.context, cwd: agent.cwd } })), [agent.id, agent.cwd]) // eslint-disable-line react-hooks/exhaustive-deps
  // A path in a reply opens in this session's Files panel, which browses the
  // session's own machine (over SSH for remote sessions) from its folder.
  const links = useMemo(() => ({ file: (path: string, line?: number) => requestOpenFile(agent.id, resolveTermPath(path, agent.cwd || ''), line) }), [agent.id, agent.cwd])
  // ctrl/cmd+clicking a file path in the terminal opens it in the Files panel
  useEffect(() => onEnsureFilesPanel(agent.id, () => {
    filesOpenCache.set(agent.id, true)
    setFilesOpen(true)
  }), [agent.id])
  return (
    <MarkdownLinks.Provider value={links}>
    <div
      onClick={() => { if (!standalone) setActivePane(index) }}
      style={{
        flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column',
        background: 'var(--bg2)', boxShadow: showRing && active ? `inset 0 0 0 1.5px ${ACCENT}` : 'none',
        position: 'relative',
      }}
    >
      <div style={{
        height: 42, flexShrink: 0, background: 'var(--panel)', borderBottom: '1px solid var(--line)',
        display: 'flex', alignItems: 'center', gap: 9, padding: '0 11px',
      }}>
        <AgentAvatar agent={agent} />
        <div style={{ minWidth: 0, overflow: 'hidden' }}>
          <EditableName name={agent.name} onRename={name => renameSession(agent.id, name)} fontSize={12.5} />
          <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {agent.repo}{agent.acp ? (repo ? ' · ' + repo.branch : '') : ' · ' + agent.branch}{machineLabel ? <span style={{ color: 'var(--accent)' }}> · {machineLabel}</span> : null}{agent.worktree ? <span style={{ color: 'var(--amber)' }}> · isolated</span> : null}{agent.detached ? <span style={{ color: 'var(--green)' }}> · detached</span> : null}
          </div>
        </div>
        <div style={{ marginLeft: 6 }}>
          <StatusPill agent={agent} />
        </div>
        {agent.acp && !!repo?.changed && <ChangedButton changed={repo.changed} open={gitOpen} onToggle={toggleGit} />}
        {agent.kind === 'chat' ? <div style={{ flex: 1 }} /> : <RunTicker id={agent.id} onOpen={openTasks} />}
        <button
          className="icon-btn"
          title={filesOpen ? 'Hide the files panel' : 'Files — explorer & viewer beside the session'}
          style={{ width: 27, height: 27, borderRadius: 7, color: filesOpen ? 'var(--accent)' : undefined }}
          onClick={e => { e.stopPropagation(); toggleFiles() }}
        >
          <Icon paths={['M3 7a2 2 0 012-2h4l2 2h9a1 1 0 011 1v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z']} size={15} stroke={1.6} />
        </button>
        {agent.cwd && (
          <button
            className="icon-btn"
            title={gitOpen ? 'Hide the changes panel' : task?.col === 'review' ? 'Changes — review the task: diff, approve & merge, or request changes' : agent.worktree ? 'Changes — diff, stage, commit & merge the worktree back' : 'Changes — live diff, stage & commit beside the session'}
            style={{ width: 27, height: 27, borderRadius: 7, color: gitOpen ? 'var(--accent)' : task?.col === 'review' || agent.worktree ? 'var(--amber)' : undefined }}
            onClick={e => { e.stopPropagation(); toggleGit() }}
          >
            <Icon paths={['M6 3v12', 'M6 15a3 3 0 103 3', 'M18 9a3 3 0 10-3-3', 'M18 9a9 9 0 01-9 9']} size={15} stroke={1.7} />
          </button>
        )}
        <button
          className="icon-btn"
          title={shellOpen ? 'Hide the quick shell (⌘J)' : "Terminal — a quick shell in this session's folder (⌘J)"}
          style={{ width: 27, height: 27, borderRadius: 7, color: shellOpen ? 'var(--accent)' : undefined }}
          onClick={e => { e.stopPropagation(); toggleShell() }}
        >
          <Icon paths={['M4 5h16v14H4z', 'M7.5 9.5l3 2.5-3 2.5', 'M12.5 15h4']} size={15} stroke={1.6} />
        </button>
        {task && (watcherAvailable || (task.chat ?? []).some(m => m.role !== 'system')) && (
          <button
            className="icon-btn"
            title={watcherOpen ? 'Hide the watcher chat' : "Watcher — the task's monitor conversation: progress notes, questions, and your replies"}
            style={{ width: 27, height: 27, borderRadius: 7, color: watcherOpen ? 'var(--accent)' : task.awaitingUser ? 'var(--amber)' : undefined }}
            onClick={e => { e.stopPropagation(); setWatcherOpen(v => { watcherOpenCache.set(agent.id, !v); return !v }) }}
          >
            <Icon paths={['M4 5h16v10H9l-4 4z']} size={15} stroke={1.7} />
          </button>
        )}
        {/* panels that live in the More menu get a toolbar button while open, so
            the open ones stay visible and one click closes them */}
        {promptsOpen && (
          <button className="icon-btn" title="Hide quick prompts" style={{ ...TB, color: 'var(--accent)' }} onClick={e => { e.stopPropagation(); togglePrompts() }}>
            <Icon paths={PROMPTS_ICON} size={14} stroke={1.6} />
          </button>
        )}
        {flowOpen && (
          <button className="icon-btn" title="Hide the flow" style={{ ...TB, color: 'var(--accent)' }} onClick={e => { e.stopPropagation(); toggleFlow() }}>
            <Icon paths={FLOW_ICON} size={14} stroke={1.7} />
          </button>
        )}
        {historyOpen && (
          <button className="icon-btn" title="Hide activity" style={{ ...TB, color: 'var(--accent)' }} onClick={e => { e.stopPropagation(); toggleHistory() }}>
            <Icon paths={ACTIVITY_ICON} size={15} stroke={1.7} />
          </button>
        )}
        {panelAddon && (
          <button className="icon-btn" title={`Hide ${panelAddon.contributes?.panel?.title ?? panelAddon.name}`} style={{ ...TB, color: 'var(--accent)', fontSize: 13 }} onClick={e => { e.stopPropagation(); setAddonPanel(null) }}>
            {panelAddon.icon || <Icon paths={ADDON_ICON} size={15} stroke={1.6} />}
          </button>
        )}
        <button
          className="icon-btn"
          title="More: panels, terminal tools, session settings"
          aria-haspopup="menu"
          style={{ ...TB, color: moreMenu ? 'var(--accent)' : undefined }}
          onClick={e => {
            e.stopPropagation()
            if (moreMenu) { setMoreMenu(null); return }
            const r = e.currentTarget.getBoundingClientRect()
            setMoreMenu({ x: r.right - 236, y: r.bottom + 5 })
          }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></svg>
        </button>
        {moreMenu && (
          <ContextMenu x={moreMenu.x} y={moreMenu.y} width={236} label={`More for ${agent.name}`} onClose={() => setMoreMenu(null)}>
            <MenuSection label="PANELS" first />
            {agent.kind !== 'chat' && <MenuToggle on={promptsOpen} icon={<Icon paths={PROMPTS_ICON} size={13} stroke={1.6} />} label="Quick prompts" onPick={() => { setMoreMenu(null); togglePrompts() }} />}
            {agent.kind !== 'chat' && !agent.guiDraft && <MenuToggle on={flowOpen} icon={<Icon paths={FLOW_ICON} size={13} stroke={1.7} />} label="Flow timeline" onPick={() => { setMoreMenu(null); toggleFlow() }} />}
            <MenuToggle on={historyOpen} icon={<Icon paths={ACTIVITY_ICON} size={14} stroke={1.7} />} label="Tasks & activity" onPick={() => { setMoreMenu(null); toggleHistory() }} />
            {panelIds.map(id => (
              <AddonMenuItem key={id} addonId={id} on={addonPanel?.addonId === id && !!panelAddon}
                onPick={() => { setMoreMenu(null); if (addonPanel?.addonId === id && panelAddon) setAddonPanel(null); else openAddonPanelHere(id) }} />
            ))}
            {agent.acp && !agent.guiDraft && (
              <button role="menuitem" className="context-menu-item" onClick={() => { setMoreMenu(null); openThreadFind(agent.id) }}>
                <Icon paths={['M11 4a7 7 0 100 14 7 7 0 000-14z', 'M20 20l-4-4']} size={13} />
                <span style={{ flex: 1 }}>Find in thread</span><span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>⌘F</span>
              </button>
            )}
            {!agent.acp && agent.kind !== 'chat' && <MenuSection label="TERMINAL" />}
            {!agent.acp && agent.kind !== 'chat' && (
              <button role="menuitem" className="context-menu-item" onClick={() => { setMoreMenu(null); openTerminalSearch(agent.id) }}>
                <Icon paths={['M11 5a6 6 0 100 12 6 6 0 000-12z', 'M15.5 15.5L20 20']} size={13} stroke={1.7} />
                <span style={{ flex: 1 }}>Find in terminal</span>
                <span className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>⌘F</span>
              </button>
            )}
            {!agent.acp && agent.kind !== 'chat' && (
              <button role="menuitem" className="context-menu-item" title="Full reset of the display and scrollback (fixes a corrupted pane; a live TUI repaints with Ctrl+L)" onClick={() => { setMoreMenu(null); refreshTerminal(agent.id) }}>
                <Icon paths={['M21 12a9 9 0 11-2.6-6.4', 'M21 4v5h-5']} size={13} stroke={1.8} />
                Clear terminal
              </button>
            )}
            <MenuSection label="SESSION" />
            <button role="menuitem" className="context-menu-item" onClick={() => { setMoreMenu(null); openPanel(agent.id, 'memory') }}>
              <Icon paths={['M7 7h10v10H7z', ...IC.chip]} size={13} />
              Memory & context
            </button>
            <button role="menuitem" className="context-menu-item" onClick={() => { setMoreMenu(null); openPanel(agent.id, 'tools') }}>
              <Icon paths={[...IC.sliders, 'M6 9m-2 0a2 2 0 104 0 2 2 0 10-4 0', 'M12 15m-2 0a2 2 0 104 0 2 2 0 10-4 0', 'M18 7m-2 0a2 2 0 104 0 2 2 0 10-4 0']} size={13} />
              Tools & permissions
            </button>
          </ContextMenu>
        )}
        <div style={SEP} />
        {agent.kind !== 'chat' && !agent.guiDraft && (agent.status === 'idle' || agent.status === 'error') && (
          <button className="icon-btn" title={agent.acp && !agent.acpCanResume ? "Start a fresh GUI session" : "Resume session"} style={{ width: 27, height: 27, borderRadius: 7, color: 'var(--green)' }} onClick={e => { e.stopPropagation(); resume(agent.id) }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l11 7-11 7z" /></svg>
          </button>
        )}
        {agent.kind === 'real' && (agent.status === 'running' || (agent.acp && agent.status === 'needs')) && (
          <button className="icon-btn" title="Stop session" style={{ width: 27, height: 27, borderRadius: 7, color: 'var(--red-soft)' }} onClick={e => { e.stopPropagation(); stopSession(agent.id) }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
          </button>
        )}
        {!standalone && (
          <button className="icon-btn" title="Minimize to dock" style={{ width: 27, height: 27, borderRadius: 7 }} onClick={e => { e.stopPropagation(); minimizePane(index) }}>
            <Icon paths={['M5 19h14']} size={14} stroke={1.8} />
          </button>
        )}
        {!standalone && (
          <button className="icon-btn" title={maximized ? 'Restore grid' : 'Maximize pane'} style={{ width: 27, height: 27, borderRadius: 7, color: maximized ? 'var(--accent)' : undefined }} onClick={e => { e.stopPropagation(); toggleMaximize(index) }}>
            {maximized
              ? <Icon paths={['M9 4v5H4', 'M15 4v5h5', 'M9 20v-5H4', 'M15 20v-5h5']} size={14} stroke={1.8} />
              : <Icon paths={['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5']} size={14} stroke={1.8} />}
          </button>
        )}
        <button
          className="icon-btn danger"
          title="Close session — stops the process and archives it (recoverable from Archived)"
          style={{ width: 27, height: 27, borderRadius: 7 }}
          onClick={e => {
            e.stopPropagation()
            if (agent.guiDraft) {
              if (!agent.acpDraft?.trim()) { deleteSession(agent.id); return }
              void confirmAction({ title: 'Discard this draft?', detail: 'The unsent message is lost.', confirmLabel: 'Discard', danger: true })
                .then(ok => { if (ok) deleteSession(agent.id) })
              return
            }
            const running = agent.status === 'running' || agent.status === 'needs'
            void confirmAction({
              title: `Close “${agent.name}”?`,
              detail: running
                ? 'The running process will be stopped and the session archived. You can restore it from the Archived list in Agents.'
                : 'The session will be archived. You can restore it from the Archived list in Agents.',
              confirmLabel: running ? 'Stop & archive' : 'Archive',
              danger: running,
            }).then(ok => { if (ok) archiveSession(agent.id) })
          }}
        >
          <Icon paths={IC.close} size={14} stroke={1.8} />
        </button>
      </div>

      {(() => {
        const closeFiles = () => { filesOpenCache.set(agent.id, false); setFilesOpen(false) }
        const closeGit = () => { if (gitOpen) toggleGit() }
        const closeWatcher = () => { watcherOpenCache.set(agent.id, false); setWatcherOpen(false) }
        const closeHistory = () => { historyOpenCache.set(agent.id, false); setHistoryOpen(false) }
        const closeShell = () => { shellOpenCache.set(agent.id, false); setShellOpen(false) }
        const filesPanel = filesOpen && (
          <>
            <DockStrip label="FILES" dock={filesDock} onDock={setFDock} onClose={closeFiles} full={panelFull} onToggleFull={toggleFull} />
            <FilesPane agent={agent} />
          </>
        )
        const gitPanel = gitOpen && agent.cwd && (
          <>
            <DockStrip label={agent.worktree ? "WORKTREE CHANGES" : "WORKING TREE"} dock={gitDock} onDock={setDock} onPopup={() => setGitPopup(true)} onClose={closeGit} full={panelFull} onToggleFull={toggleFull} />
            <GitWorkbench
              agentId={agent.kind !== 'chat' && (agent.status === 'running' || agent.status === 'needs') ? agent.id : undefined}
              cwd={agent.cwd}
              worktree={agent.worktree}
              fs={fs}
              compact={gitDock === 'right'}
              turnDiff={agent.acpTurnDiff}
              turnOwner={agent.id}
              footer={
                task && task.col === 'review'
                  ? <TaskReviewFooter task={task} onClose={closeGit} />
                  : agent.worktree
                    ? <WorktreeMergeBar agent={agent} />
                    : undefined
              }
            />
          </>
        )
        const watcherPanel = watcherOpen && task && (
          <>
            <DockStrip label="WATCHER" dock={watcherDock} onDock={setWDock} onClose={closeWatcher} full={panelFull} onToggleFull={toggleFull} />
            <WatcherChat task={task} />
          </>
        )
        const historyPanel = historyOpen && (
          <>
            <DockStrip label="TASKS & ACTIVITY" dock={historyDock} onDock={setHDock} onClose={closeHistory} full={panelFull} onToggleFull={toggleFull} />
            {agent.kind !== 'chat' && (
              <div role="tablist" style={{ display: 'flex', gap: 3, padding: '6px 10px', borderBottom: '1px solid var(--line)' }}>
                {([['tasks', 'Tasks'], ['events', 'Events']] as const).map(([id, label]) => (
                  <button key={id} role="tab" aria-selected={historyTab === id} onClick={() => setHistoryTab(id)}
                    style={{ border: 'none', borderRadius: 7, padding: '4px 10px', fontSize: 11, cursor: 'pointer', background: historyTab === id ? 'var(--bg3)' : 'transparent', color: historyTab === id ? 'var(--text)' : 'var(--dim)' }}>{label}</button>
                ))}
              </div>
            )}
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              {agent.kind !== 'chat' && historyTab === 'tasks'
                ? <RunList id={agent.id} />
                : <HistoryList entries={history} emptyHint="No activity yet — tasks, work milestones, file changes, and your actions will appear here." />}
            </div>
          </>
        )
        const shellPanel = shellOpen && (
          <>
            <DockStrip
              label="TERMINAL"
              dock={shellDock}
              onDock={setSDock}
              onClose={closeShell}
              full={panelFull}
              onToggleFull={toggleFull}
              extras={
                <button
                  className="icon-btn"
                  title="Restart the shell (kills the current one)"
                  style={{ width: 22, height: 22, borderRadius: 6 }}
                  onClick={e => { e.stopPropagation(); restartShell() }}
                >
                  <Icon paths={['M21 12a9 9 0 11-2.6-6.4', 'M21 4v5h-5']} size={11} stroke={1.8} />
                </button>
              }
            />
            <QuickShell key={shellGen} agent={agent} />
          </>
        )
        const addonPanelEl = addonPanel && panelAddon && (
          <>
            <DockStrip label={(panelAddon.contributes?.panel?.title ?? panelAddon.name).toUpperCase()} dock={addonDock} onDock={setADock} onClose={() => setAddonPanel(null)} full={panelFull} onToggleFull={toggleFull} />
            <AddonFrame addon={panelAddon} context={addonPanel.context} />
          </>
        )
        const promptsPanel = promptsOpen && (
          <>
            <DockStrip label="PROMPTS" dock={promptsDock} onDock={setPDock} onClose={togglePrompts} full={panelFull} onToggleFull={toggleFull} />
            <QuickPromptsPanel agent={agent} />
          </>
        )
        const flowPanel = flowOpen && (
          <>
            <DockStrip label="FLOW" dock={flowDock} onDock={setFlDock} onClose={toggleFlow} full={panelFull} onToggleFull={toggleFull} />
            <FlowPanel agent={agent} />
          </>
        )
        const sidePanels = (side: PanelDock) => [
          ...(promptsPanel && promptsDock === side ? [promptsPanel] : []),
          ...(flowPanel && flowDock === side ? [flowPanel] : []),
          ...(addonPanelEl && addonDock === side ? [addonPanelEl] : []),
          ...(filesPanel && filesDock === side ? [filesPanel] : []),
          ...(gitPanel && gitDock === side ? [gitPanel] : []),
          ...(watcherPanel && watcherDock === side ? [watcherPanel] : []),
          ...(historyPanel && historyDock === side ? [historyPanel] : []),
          ...(shellPanel && shellDock === side ? [shellPanel] : []),
        ]
        const leftPanels = sidePanels('left')
        const rightPanels = sidePanels('right')
        const bottomPanels = sidePanels('bottom')
        // full-tab mode only applies while a panel is actually open; otherwise
        // there'd be nothing to show with the terminal hidden.
        const full = panelFull && leftPanels.length + rightPanels.length + bottomPanels.length > 0
        // one dock area: panels stack (vertically beside, side-by-side below).
        // `size` undefined → grow to fill (full mode); otherwise a fixed share.
        const dockArea = (panels: React.ReactNode[], dir: 'column' | 'row', size?: number) => (
          <div style={{
            ...(size === undefined ? { flex: 1 } : { flexBasis: `${size * 100}%`, flexGrow: 0, flexShrink: 1 }),
            minWidth: 0, minHeight: 0, display: 'flex', flexDirection: dir,
          }}>
            {panels.map((p, i) => (
              <div key={i} style={{
                flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--panel)',
                ...(i > 0 ? (dir === 'column' ? { borderTop: '1px solid var(--line)' } : { borderLeft: '1px solid var(--line)' }) : {}),
              }}>
                {p}
              </div>
            ))}
          </div>
        )
        // in full mode the top row only exists if a left/right panel is docked
        // there — a lone bottom panel then owns the whole pane.
        const topRow = !full || leftPanels.length + rightPanels.length > 0
        return (
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            {topRow && (
              <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
                {leftPanels.length > 0 && <>
                  {dockArea(leftPanels, 'column', full ? undefined : split.left)}
                  {!full && <>
                    <Divider dir="col" onRatio={r => setSplit({ left: r })} />
                    <div style={{ width: 1, flexShrink: 0, background: 'var(--line)' }} />
                  </>}
                </>}
                {!full && (
                  <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                    {agent.kind === 'chat'
                      ? <ChatPane agent={agent} active={active} />
                      : agent.guiDraft
                        ? <GuiDraft key={agent.id} agent={agent} />
                      : agent.acp
                        ? <GuiPane key={agent.id} agent={agent} active={active} changesOpen={gitOpen}
                            openShell={shellOpen ? undefined : toggleShell}
                            toggleChanges={toggleGit} />
                        : <TerminalPane agent={agent} active={active} />}
                  </div>
                )}
                {full && leftPanels.length > 0 && rightPanels.length > 0 &&
                  <div style={{ width: 1, flexShrink: 0, background: 'var(--line)' }} />}
                {rightPanels.length > 0 && <>
                  {!full && <>
                    <div style={{ width: 1, flexShrink: 0, background: 'var(--line)' }} />
                    <Divider dir="col" onRatio={r => setSplit({ right: 1 - r })} />
                  </>}
                  {dockArea(rightPanels, 'column', full ? undefined : split.right)}
                </>}
              </div>
            )}
            {bottomPanels.length > 0 && <>
              {!full && <>
                <Divider dir="row" onRatio={r => setSplit({ bottom: 1 - r })} />
                <div style={{ height: 1, flexShrink: 0, background: 'var(--line)' }} />
              </>}
              {full && topRow && <div style={{ height: 1, flexShrink: 0, background: 'var(--line)' }} />}
              {dockArea(bottomPanels, 'row', full ? undefined : split.bottom)}
            </>}
          </div>
        )
      })()}

      <SuggestionChips agent={agent} />

      {gitPopup && agent.cwd && <GitPopup agent={agent} onClose={() => setGitPopup(false)} />}
    </div>
    </MarkdownLinks.Provider>
  )
})

/** One row of the addon-panel picker. */
// pane header toolbar: one size for every icon button, a hairline between groups
const TB = { width: 27, height: 27, borderRadius: 7 } as const
const SEP = { width: 1, height: 16, background: 'var(--line2)', margin: '0 2px', flexShrink: 0 } as const
const PROMPTS_ICON = ['M13 2L4 14h7l-1 8 9-12h-7l1-8z']
const FLOW_ICON = ['M5 4v16', 'M5 7h8', 'M5 12h12', 'M5 17h6']
const ACTIVITY_ICON = ['M12 7v5l3 2', 'M12 3a9 9 0 100 18 9 9 0 000-18z']
const ADDON_ICON = ['M10 4h4v3a2 2 0 104 0V4h2v6h-3a2 2 0 100 4h3v6h-6v-3a2 2 0 10-4 0v3H4v-6h3a2 2 0 100-4H4V4h6z']

function MenuSection({ label, first }: { label: string; first?: boolean }) {
  return <div className="mono" style={{ fontSize: 9, letterSpacing: .7, color: 'var(--dim)', padding: first ? '2px 9px 3px' : '8px 9px 3px', borderTop: first ? undefined : '1px solid var(--line)', marginTop: first ? 0 : 4 }}>{label}</div>
}

function MenuToggle({ on, icon, label, onPick }: { on: boolean; icon: ReactNode; label: string; onPick: () => void }) {
  return (
    <button role="menuitemcheckbox" aria-checked={on} className="context-menu-item" onClick={onPick} style={on ? { color: 'var(--accent)' } : undefined}>
      <span style={{ width: 14, display: 'inline-flex', justifyContent: 'center' }}>{icon}</span>
      <span style={{ flex: 1 }}>{label}</span>
      {on && <span style={{ fontSize: 11 }}>✓</span>}
    </button>
  )
}

function AddonMenuItem({ addonId, on, onPick }: { addonId: string; on: boolean; onPick: () => void }) {
  const a = useConductorSelector(x => x.addons.find(y => y.id === addonId))
  if (!a) return null
  return <MenuToggle on={on} icon={<span style={{ fontSize: 12 }}>{a.icon}</span>} label={a.contributes?.panel?.title ?? a.name} onPick={onPick} />
}
