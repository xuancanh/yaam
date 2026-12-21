import { useEffect, useRef, useState } from 'react'
import { useActions, useConductorSelector, shallowEqual } from '../../store'
import { APP_VERSION } from '../../core/addons'
import { isSatelliteWindow } from '../../core/window-role'
import { NOTIF_COLORS, hexToRgba } from '../../core/data'
import { IC, Icon, MasterMark } from '../../components/ui'
import { keepAwakeDesired } from '../../app/keep-awake'
import { WorkspaceList } from './WorkspaceList'
import { useWorkspaces } from './workspace-list'

const BADGE = { fontSize: 9.5, fontWeight: 700, minWidth: 16, height: 16, padding: '0 4px', borderRadius: 99, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } as const
const BADGE_BLOCKED = { background: 'var(--amber)', color: '#1a1300' } as const
const BADGE_UNSEEN = { background: 'var(--accent-soft)', color: 'var(--accent)' } as const

/** Switch, create, rename, delete, and spin workspace-scoped state pools out
 *  into their own OS window. In a spun-out (satellite) window this collapses to a
 *  pinned label — a satellite shows exactly one workspace and cannot switch.
 *  The menu opens on hover and closes when the pointer leaves; a click pins it
 *  open. With the workspace sidebar on, the list lives there instead. */
function WorkspaceSwitcher() {
  const s = useWorkspaces()
  const sidebar = useConductorSelector(x => x.settings.workspaceSidebar === true)
  const { updateSettings } = useActions()
  const [open, setOpen] = useState<false | 'hover' | 'pinned'>(false)
  const box = useRef<HTMLDivElement>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const later = (fn: () => void, ms: number) => { window.clearTimeout(timer.current); timer.current = window.setTimeout(fn, ms) }
  const { active, elsewhere } = s

  // Satellite window: pinned to one workspace — render a static badge, no switching.
  if (isSatelliteWindow()) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, background: 'var(--panel2)', border: '1px solid var(--line)', borderRadius: 8, padding: '5px 11px', color: 'var(--text)', fontSize: 12.5, fontWeight: 600 }}>
        <span style={{ color: 'var(--accent)', fontSize: 11 }}>⧉</span>
        {active?.name ?? 'Workspace'}
        <span className="mono" style={{ fontSize: 9, color: 'var(--dim)' }}>window</span>
      </div>
    )
  }
  if (sidebar) return null

  const close = () => { window.clearTimeout(timer.current); setOpen(false) }
  return (
    <div
      ref={box}
      style={{ position: 'relative' }}
      onMouseEnter={() => later(() => setOpen(o => o || 'hover'), 120)}
      onMouseLeave={() => later(() => setOpen(o => {
        // Keep it while you rename a workspace or after you clicked it open.
        if (o === 'pinned' || box.current?.contains(document.activeElement)) return o
        return false
      }), 280)}
    >
      <button
        aria-haspopup="menu"
        aria-expanded={!!open}
        onClick={() => { window.clearTimeout(timer.current); setOpen(o => o === 'pinned' ? false : 'pinned') }}
        style={{
          display: 'flex', alignItems: 'center', gap: 7, background: 'var(--panel2)',
          border: '1px solid var(--line)', borderRadius: 8, padding: '5px 11px',
          color: 'var(--text)', fontSize: 12.5, fontWeight: 600,
        }}
      >
        <span style={{ color: active?.color ?? 'var(--accent)', fontSize: 11 }}>▣</span>
        {active?.name ?? 'Default'}
        {elsewhere.blocked + elsewhere.unseen > 0 && (
          <span
            title={`Other workspaces: ${elsewhere.blocked} waiting on you, ${elsewhere.unseen} finished unseen (⌘⇧A jumps)`}
            className="mono"
            style={{ ...BADGE, ...(elsewhere.blocked ? BADGE_BLOCKED : BADGE_UNSEEN) }}
          >
            {elsewhere.blocked + elsewhere.unseen}
          </span>
        )}
        <span style={{ color: 'var(--dim)', fontSize: 9, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .12s' }}>▼</span>
      </button>
      {open && (
        <>
          {open === 'pinned' && <div onClick={close} style={{ position: 'fixed', inset: 0, zIndex: 44 }} />}
          {/* the gap under the button belongs to the menu, so the pointer can cross it */}
          <div role="menu" style={{ position: 'absolute', top: '100%', left: 0, paddingTop: 6, zIndex: 45 }}>
            <div style={{
              width: 280, background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 12,
              boxShadow: '0 18px 50px rgba(0,0,0,.55)', overflow: 'hidden', padding: 6,
            }}>
              <WorkspaceList onDone={close} />
              <button
                className="palette-item"
                onClick={() => { updateSettings({ workspaceSidebar: true }); close() }}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px',
                  background: 'transparent', border: 'none', color: 'var(--mut)', fontSize: 12.5, fontWeight: 600, borderRadius: 8,
                }}
              >
                <Icon paths={['M4 5h16v14H4z', 'M9 5v14']} size={13} stroke={1.8} />
                <span style={{ flex: 1, textAlign: 'left' }}>Show as a sidebar</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/** Render workspace notifications and actions from the title-bar bell. */
/** Small lightning chip shown while the keep-awake assertion is held —
 *  transparency for a mode that changes power behavior. Click opens Settings. */
function KeepAwakeChip() {
  const active = useConductorSelector(x => keepAwakeDesired(x))
  const { setView } = useActions()
  if (!active) return null
  return (
    <button
      className="icon-btn"
      title="Keep Awake is holding the Mac out of idle sleep (Settings → General → Power)"
      style={{ width: 30, height: 30, color: 'var(--green)' }}
      onClick={() => setView('settings')}
    >
      <Icon paths={['M13 2L5 13h5l-1 9 8-11h-5z']} size={14} stroke={1.6} />
    </button>
  )
}

function NotifPopover() {
  const s = useConductorSelector(x => ({ notifications: x.notifications }), shallowEqual)
  const { readAllNotif, clickNotif } = useActions()

  return (
    <div style={{
      position: 'absolute', top: 38, right: 0, width: 340, background: 'var(--panel2)',
      border: '1px solid var(--line2)', borderRadius: 13, boxShadow: '0 18px 50px rgba(0,0,0,.55)',
      zIndex: 45, overflow: 'hidden',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 14px', borderBottom: '1px solid var(--line)' }}>
        <span className="grotesk" style={{ fontWeight: 600, fontSize: 13 }}>Notifications</span>
        <button onClick={readAllNotif} style={{ background: 'transparent', border: 'none', color: 'var(--accent)', fontSize: 11.5, fontWeight: 600 }}>
          Mark all read
        </button>
      </div>
      <div style={{ maxHeight: 340, overflowY: 'auto' }}>
        {s.notifications.length === 0 && (
          <div style={{ padding: '24px 14px', textAlign: 'center', color: 'var(--dim)', fontSize: 12 }}>
            Nothing yet — session and schedule events show up here.
          </div>
        )}
        {s.notifications.map(n => {
          const color = NOTIF_COLORS[n.kind] || 'var(--mut)'
          return (
            <button
              key={n.id}
              className="notif-item"
              onClick={() => clickNotif(n)}
              style={{
                width: '100%', textAlign: 'left', display: 'flex', gap: 10, padding: '12px 14px',
                background: n.read ? 'transparent' : hexToRgba(NOTIF_COLORS[n.kind] || '#8B93A1', 0.06),
                border: 'none', borderBottom: '1px solid var(--line-soft)',
              }}
            >
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: color, marginTop: 5, flexShrink: 0, opacity: n.read ? 0 : 1 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)', lineHeight: 1.35 }}>{n.title}</div>
                <div style={{ fontSize: 11.5, color: 'var(--mut)', marginTop: 2, lineHeight: 1.4 }}>{n.detail}</div>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', marginTop: 3 }}>{n.time}</div>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Render the draggable desktop title bar and global controls. */
export function TitleBar() {
  const s = useConductorSelector(x => ({
    needsCount: x.agents.reduce((n, a) => n + (a.status === 'needs' && (a.workspaceId ?? x.activeWorkspace) === x.activeWorkspace ? 1 : 0), 0),
    workspaces: x.workspaces, activeWorkspace: x.activeWorkspace, notifications: x.notifications, notifOpen: x.notifOpen,
  }), shallowEqual)
  const { openPalette, gotoNeeds, toggleNotif, setView, openWorkspaceInWindow } = useActions()
  const needsCount = s.needsCount
  const unread = s.notifications.filter(n => !n.read).length
  const isMac = navigator.platform.toUpperCase().includes('MAC')
  const logoColor = s.workspaces.find(w => w.id === s.activeWorkspace)?.color

  return (
    <div
      data-tauri-drag-region
      style={{
        height: 46, flexShrink: 0, background: 'var(--panel)', borderBottom: '1px solid var(--line)',
        display: 'flex', alignItems: 'center', gap: 14, padding: '0 14px',
      }}
    >
      {/* space for the native macOS traffic lights (titleBarStyle: Overlay) */}
      {isMac && <div data-tauri-drag-region style={{ width: 58, flexShrink: 0 }} />}
      <div data-tauri-drag-region style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
        <MasterMark size={24} color={logoColor} />
        <span className="grotesk" style={{ fontWeight: 600, fontSize: 15, letterSpacing: 0.2, pointerEvents: 'none' }}>YAAM</span>
        <span className="mono" style={{ fontSize: 10, color: 'var(--dim)', border: '1px solid var(--line)', borderRadius: 5, padding: '2px 6px', pointerEvents: 'none' }}>v{APP_VERSION}</span>
      </div>
      <WorkspaceSwitcher />
      <button className="cmdk-btn" onClick={openPalette} style={{ margin: '0 auto' }}>
        <span style={{ color: 'var(--dim)' }}>{isMac ? '⌘K' : 'Ctrl K'}</span>
        <span>Route a task · spin up an agent · build a tool</span>
      </button>
      {needsCount > 0 && (
        <button className="needs-btn" onClick={gotoNeeds}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--amber)', animation: 'cpulse 1.6s ease-in-out infinite' }} />
          {needsCount} needs action
        </button>
      )}
      <KeepAwakeChip />
      <button className="icon-btn" title="Activity timeline" style={{ width: 30, height: 30 }} onClick={() => setView('timeline')}>
        <Icon paths={['M3 12h4l2.5 6 5-12 2.5 6h4']} />
      </button>
      <div style={{ position: 'relative' }}>
        <button className="icon-btn" title="Notifications" style={{ width: 30, height: 30, position: 'relative' }} onClick={toggleNotif}>
          <Icon paths={IC.bell} />
          {unread > 0 && (
            <span style={{
              position: 'absolute', top: -4, right: -4, minWidth: 16, height: 16, borderRadius: 8,
              background: 'var(--red)', color: '#fff', fontSize: 10, fontWeight: 700,
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 4px',
              border: '2px solid var(--panel)',
            }}>
              {unread}
            </span>
          )}
        </button>
        {s.notifOpen && <NotifPopover />}
      </div>
      {!isSatelliteWindow() && s.workspaces.length > 1 && (
        <button
          className="icon-btn"
          title="Open this workspace in a new window"
          style={{ width: 30, height: 30 }}
          onClick={() => openWorkspaceInWindow(s.activeWorkspace)}
        >
          <Icon paths={IC.newWindow} />
        </button>
      )}
    </div>
  )
}
