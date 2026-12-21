// The list of workspaces, shared by the title-bar menu and the workspace
// sidebar: switch, rename, color, archive, create, and the badges for what
// waits in each one.
import { Fragment, useState } from 'react'
import { useActions, useConductorSelector } from '../../store'
import { WORKSPACE_COLORS, DEFAULT_WORKSPACE_COLOR, uiTint } from '../../core/data'
import { ColorSwatches } from '../../components/ColorSwatches'
import { EditableName, IC, Icon } from '../../components/ui'
import { confirmAction } from '../../components/Confirm'
import { useWorkspaces } from './workspace-list'

const BADGE = { fontSize: 9.5, fontWeight: 700, minWidth: 16, height: 16, padding: '0 4px', borderRadius: 99, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } as const
const BADGE_BLOCKED = { background: 'var(--amber)', color: '#1a1300' } as const
const BADGE_UNSEEN = { background: 'var(--accent-soft)', color: 'var(--accent)' } as const

/** Workspace rows plus color, New and Archived. `onDone` closes a menu. */
export function WorkspaceList({ onDone, dense }: { onDone?: () => void; dense?: boolean }) {
  const s = useWorkspaces()
  const { switchWorkspace, createWorkspace, renameWorkspace, archiveWorkspace, setWorkspaceColor, setView } = useActions()
  const done = () => onDone?.()
  // the workspace whose color picker is open (its dot was clicked)
  const [coloring, setColoring] = useState<string>()
  return <>
    {s.visible.map(w => {
      const current = w.id === s.activeWorkspace
      const r = s.rollup.get(w.id)
      return (
        <Fragment key={w.id}>
        <div
          role="button"
          aria-current={current ? 'true' : undefined}
          onClick={() => { if (!current) { switchWorkspace(w.id); done() } }}
          style={{
            display: 'flex', alignItems: 'center', gap: 9, padding: dense ? '6px 8px' : '8px 10px', borderRadius: 8,
            background: current ? 'var(--accent-faint)' : 'transparent', cursor: current ? 'default' : 'pointer',
          }}
          className={'ws-row' + (current ? '' : ' palette-item')}
        >
          <button
            className="ws-dot"
            title="Workspace color"
            aria-label={`Color of ${w.name}`}
            aria-expanded={coloring === w.id}
            onClick={e => { e.stopPropagation(); setColoring(c => c === w.id ? undefined : w.id) }}
            style={{ width: 16, height: 16, margin: '0 -4px', padding: 0, border: 'none', background: 'transparent', borderRadius: 5, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, cursor: 'pointer' }}
          >
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: w.color ? uiTint(w.color) : (current ? 'var(--accent)' : 'var(--line2)'), boxShadow: coloring === w.id ? '0 0 0 2px var(--panel), 0 0 0 3.5px var(--text2)' : 'none' }} />
          </button>
          <div style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {current
              ? <EditableName name={w.name} onRename={name => renameWorkspace(w.id, name)} fontSize={13} />
              : <span style={{ fontWeight: 600, color: 'var(--text2)' }}>{w.name}</span>}
          </div>
          {(r?.blocked ?? 0) > 0 && <span className="mono" title="waiting on you" style={{ ...BADGE, ...BADGE_BLOCKED }}>{r!.blocked}</span>}
          {(r?.unseen ?? 0) > 0 && <span className="mono" title="finished, not yet viewed" style={{ ...BADGE, ...BADGE_UNSEEN }}>{r!.unseen}</span>}
          <span className="mono" title="sessions" style={{ fontSize: 10, color: 'var(--dim)' }}>{s.countFor(w.id)}</span>
          {s.workspaces.length > 1 && (
            <button
              className="icon-btn ws-archive"
              title="Archive workspace (closes its sessions; recover it later from Archived Workspaces)"
              style={{ width: 20, height: 20, borderRadius: 5 }}
              onClick={e => {
                e.stopPropagation()
                void confirmAction({
                  title: `Archive workspace “${w.name.slice(0, 40)}”?`,
                  detail: 'Closes all its running sessions (including any in a separate window) and moves the workspace — with its board, chats, and schedules — to Archived Workspaces. You can restore it later.',
                  confirmLabel: 'Archive',
                  danger: false,
                }).then(ok => { if (ok) { archiveWorkspace(w.id); done() } })
              }}
            >
              <Icon paths={['M4 7h16v13H4z', 'M2 4h20v3H2z', 'M9 11h6']} size={11} stroke={1.8} />
            </button>
          )}
        </div>
        {coloring === w.id && (
          <div style={{ padding: '0 0 4px 6px' }}>
            <ColorSwatches colors={WORKSPACE_COLORS} current={w.color ?? DEFAULT_WORKSPACE_COLOR} onPick={c => setWorkspaceColor(w.id, c)} />
          </div>
        )}
        </Fragment>
      )
    })}
    <button
      className="palette-item"
      onClick={() => { createWorkspace(''); done() }}
      style={{
        width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px',
        background: 'transparent', border: 'none', borderTop: '1px solid var(--line)',
        marginTop: 4, color: 'var(--accent)', fontSize: 12.5, fontWeight: 600, borderRadius: 8,
      }}
    >
      <Icon paths={IC.plus} size={13} stroke={2} />
      New workspace
    </button>
    <button
      className="palette-item"
      onClick={() => { setView('archived-workspaces'); done() }}
      style={{
        width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px',
        background: 'transparent', border: 'none', color: 'var(--mut)', fontSize: 12.5, fontWeight: 600, borderRadius: 8,
      }}
    >
      <Icon paths={['M4 7h16v13H4z', 'M2 4h20v3H2z', 'M9 11h6']} size={13} stroke={1.8} />
      <span style={{ flex: 1, textAlign: 'left' }}>Archived workspaces</span>
      {s.archivedCount > 0 && <span className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{s.archivedCount}</span>}
    </button>
  </>
}

/** Workspaces as a column on the left, for when you switch between them often.
 *  Settings → workspaceSidebar; the header button puts them back in the title bar. */
export const WS_SIDEBAR_MIN = 160
export const WS_SIDEBAR_MAX = 420
const clampWidth = (w: number) => Math.max(WS_SIDEBAR_MIN, Math.min(WS_SIDEBAR_MAX, Math.round(w)))

export function WorkspaceSidebar() {
  const { updateSettings } = useActions()
  const width = clampWidth(useConductorSelector(s => s.settings.workspaceSidebarWidth ?? 212))
  // Drag the right edge; double-click puts it back to the default width.
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const move = (ev: PointerEvent) => updateSettings({ workspaceSidebarWidth: clampWidth(width + ev.clientX - startX) })
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      document.body.style.cursor = ''
    }
    document.body.style.cursor = 'col-resize'
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <nav aria-label="Workspaces" style={{
      width, flexShrink: 0, background: 'var(--panel)', borderRight: '1px solid var(--line)',
      display: 'flex', flexDirection: 'column', minHeight: 0, position: 'relative',
    }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workspaces"
        aria-valuenow={width}
        aria-valuemin={WS_SIDEBAR_MIN}
        aria-valuemax={WS_SIDEBAR_MAX}
        tabIndex={0}
        title="Drag to resize, double-click to reset"
        onPointerDown={startResize}
        onDoubleClick={() => updateSettings({ workspaceSidebarWidth: undefined })}
        onKeyDown={e => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            updateSettings({ workspaceSidebarWidth: clampWidth(width + (e.key === 'ArrowRight' ? 16 : -16)) })
          }
        }}
        className="ws-resize"
        style={{ position: 'absolute', top: 0, right: -3, bottom: 0, width: 7, cursor: 'col-resize', zIndex: 5 }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '12px 10px 6px 14px' }}>
        <span className="mono" style={{ flex: 1, fontSize: 10.5, letterSpacing: 0.8, color: 'var(--dim)', fontWeight: 600 }}>WORKSPACES</span>
        <button className="icon-btn" title="Show workspaces as a menu in the title bar" aria-label="Show workspaces as a menu"
          style={{ width: 24, height: 24, borderRadius: 6 }} onClick={() => updateSettings({ workspaceSidebar: false })}>
          <Icon paths={['M4 5h16v14H4z', 'M4 9h16']} size={13} stroke={1.8} />
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 6px 8px' }}>
        <WorkspaceList dense />
      </div>
    </nav>
  )
}
