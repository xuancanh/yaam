import { isSatelliteWindow } from './core/window-role'
import { isTauri } from './infrastructure/native/base'
import { AddonPopup } from './domains/addons/AddonPopup'
import { lazy, Suspense } from 'react'
import { ConductorProvider, useConductorSelector } from './store'
import { TitleBar } from './domains/shell/TitleBar'
import { IconRail } from './domains/shell/IconRail'
import { WorkspaceSidebar } from './domains/shell/WorkspaceList'
import { Sidebar } from './domains/master/Sidebar'
import { Workspace } from './domains/session/Workspace'
import { SlideOver } from './domains/shell/SlideOver'
import { Drawer } from './domains/shell/Drawer'
import { CommandPalette } from './domains/shell/CommandPalette'
import { Toast } from './domains/shell/Toast'
import { SaveErrorBanner } from './domains/shell/SaveErrorBanner'
import { RemoteCompanion } from './domains/remote/RemoteCompanion'

// Keep the terminal workspace responsive at startup. Secondary product areas
// are substantial and mutually exclusive, so fetch their UI only on first use.
const ControlCenter = lazy(() => import('./domains/shell/ControlCenter').then(m => ({ default: m.ControlCenter })))
const Board = lazy(() => import('./domains/board/Board').then(m => ({ default: m.Board })))
const Timeline = lazy(() => import('./domains/shell/Timeline').then(m => ({ default: m.Timeline })))
const Schedules = lazy(() => import('./domains/schedules/Schedules').then(m => ({ default: m.Schedules })))
const TemplatesView = lazy(() => import('./domains/schedules/TemplatesView').then(m => ({ default: m.TemplatesView })))
const ToolsView = lazy(() => import('./domains/settings/ToolsView').then(m => ({ default: m.ToolsView })))
const AddonsView = lazy(() => import('./domains/addons/AddonsView').then(m => ({ default: m.AddonsView })))
const ChatView = lazy(() => import('./domains/chat/ChatView').then(m => ({ default: m.ChatView })))
const SettingsView = lazy(() => import('./domains/settings/SettingsView').then(m => ({ default: m.SettingsView })))
const AddonView = lazy(() => import('./domains/addons/AddonView').then(m => ({ default: m.AddonView })))
const ArchivedWorkspacesView = lazy(() => import('./domains/workspace/ArchivedWorkspacesView').then(m => ({ default: m.ArchivedWorkspacesView })))
const MissionControl = lazy(() => import('./domains/master/MissionControl').then(m => ({ default: m.MissionControl })))

function ViewFallback() {
  return <div style={{ padding: 24, color: 'var(--dim)', fontSize: 13 }}>Loading view…</div>
}

/** Select the active top-level view from the centralized navigation state. */
function MainArea() {
  let view = useConductorSelector(x => x.view)
  const missionBeta = useConductorSelector(x => x.settings.missionControlBeta === true)
  // Mission Control is behind the beta flag — flipping it off while the deck
  // is open (or having it persisted as the last view) falls back to Work
  if (view === 'mission' && !missionBeta) view = 'workspace'
  return (
    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg)' }}>
      {view === 'workspace' && <Workspace />}
      {view !== 'workspace' && (
        <Suspense fallback={<ViewFallback />}>
          {view === 'overview' && <ControlCenter />}
          {view === 'board' && <Board />}
          {view === 'timeline' && <Timeline />}
          {view === 'crons' && <Schedules />}
          {view === 'templates' && <TemplatesView />}
          {view === 'tools' && <ToolsView />}
          {view === 'addons' && <AddonsView />}
          {view === 'chat' && <ChatView />}
          {view === 'settings' && <SettingsView />}
          {view === 'addon' && <AddonView />}
          {view === 'archived-workspaces' && <ArchivedWorkspacesView />}
          {view === 'mission' && <MissionControl />}
        </Suspense>
      )}
    </div>
  )
}

/** Compose the persistent title bar, navigation, Master sidebar, and active view. */
function Shell() {
  const ready = useConductorSelector(s => s.satelliteReady)
  // A satellite window shows one workspace, so it has no list to show.
  const workspaceSidebar = useConductorSelector(s => s.settings.workspaceSidebar === true) && !isSatelliteWindow()
  if (isTauri && isSatelliteWindow() && !ready) return <div role="status" style={{ margin: 'auto', padding: 48 }}>
    Connecting to workspace…<Toast />
  </div>
  return (
    <div style={{ height: '100vh', width: '100vw', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <TitleBar />
      <SaveErrorBanner />
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <IconRail />
        {workspaceSidebar && <WorkspaceSidebar />}
        <Sidebar />
        <MainArea />
      </div>
      <SlideOver />
      <Drawer />
      <CommandPalette />
      <AddonPopup />
      <Toast />
      <RemoteCompanion />
    </div>
  )
}

/** Install the state provider around the complete desktop application shell. */
export default function App() {
  return (
    <ConductorProvider>
      <Shell />
    </ConductorProvider>
  )
}
