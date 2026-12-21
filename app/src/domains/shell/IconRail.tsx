import { useActions, useConductorSelector, shallowEqual } from '../../store'
import { hexToRgba, ACCENT } from '../../core/data'
import type { View } from '../../core/types'
import { IC, Icon, MasterMark } from '../../components/ui'

const NAV: Array<{ id: View; label: string; title?: string; paths: string[] }> = [
  { id: 'workspace', label: 'Work', paths: ['M3 5.5h18v13H3z', 'M9.5 5.5v13'] },
  { id: 'mission', label: 'Mission', title: 'Mission Control — one chat, the deck follows what matters', paths: ['M12 3a9 9 0 100 18 9 9 0 000-18z', 'M12 8a4 4 0 100 8 4 4 0 000-8z', 'M12 12h6.5'] },
  { id: 'chat', label: 'Chat', paths: ['M4 5h16v11H9l-5 4z', 'M8 9h8', 'M8 12h5'] },
  // rail keeps the short "Agents" label; the view itself is the Control Center
  { id: 'overview', label: 'Agents', title: 'Control Center', paths: ['M4 4h6.5v6.5H4z', 'M13.5 4H20v6.5h-6.5z', 'M4 13.5h6.5V20H4z', 'M13.5 13.5H20V20h-6.5z'] },
  { id: 'board', label: 'Board', paths: ['M4 5h4v14H4z', 'M10 5h4v9h-4z', 'M16 5h4v12h-4z'] },
  { id: 'crons', label: 'Schedule', paths: ['M12 3.6a8.4 8.4 0 100 16.8 8.4 8.4 0 000-16.8z', 'M12 8v4.3l2.9 1.7'] },
  { id: 'templates', label: 'Templates', paths: ['M4 5h16v4H4z', 'M4 13h9', 'M4 17h9', 'M15 13l4 4', 'M19 13l-4 4'] },
  { id: 'addons', label: 'Addons', paths: IC.addon },
]

/** Render primary navigation plus enabled addon views for the active workspace. */
export function IconRail() {
  const s = useConductorSelector(x => ({ view: x.view, addons: x.addons, activeAddon: x.activeAddon, missionBeta: x.settings.missionControlBeta === true, hidden: x.settings.railHidden === true, masterHidden: x.settings.sidebarHidden === true, masterBusy: x.masterBusy }), shallowEqual)
  const { setView, openAddon, updateSettings } = useActions()
  const nav = NAV.filter(n => n.id !== 'mission' || s.missionBeta)

  const toggleMaster = () => updateSettings({ sidebarHidden: !s.masterHidden })
  const masterTitle = `${s.masterHidden ? 'Show' : 'Hide'} Master chat (⌘B)`
  const busyDot = s.masterHidden && s.masterBusy && (
    <span aria-label="Master is thinking" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)', animation: 'cpulse 0.9s ease-in-out infinite' }} />
  )

  // Collapsed, the rail and a collapsed Master share one slim bar: Master on
  // top, the way back to the navigation at the bottom.
  if (s.hidden) {
    return (
      <div className="collapse-bar" style={{
        width: 30, flexShrink: 0, background: 'var(--panel)', borderRight: '1px solid var(--line)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '10px 0 8px',
      }}>
        <button
          className="collapse-bar-btn"
          title={masterTitle}
          aria-label={masterTitle}
          aria-pressed={!s.masterHidden}
          onClick={toggleMaster}
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: '4px 0 8px' }}
        >
          <MasterMark size={20} glow={false} />
          {busyDot}
          {s.masterHidden && (
            <span style={{ writingMode: 'vertical-rl', fontSize: 10, fontWeight: 600, letterSpacing: 0.6, color: 'var(--dim)', marginTop: 2 }}>MASTER</span>
          )}
        </button>
        <div style={{ flex: 1 }} />
        <button
          className="collapse-bar-btn"
          title="Show navigation (⌘⇧B)"
          aria-label="Show navigation"
          onClick={() => updateSettings({ railHidden: false })}
          style={{ height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dim)' }}
        >
          <Icon paths={['M9 6l6 6-6 6']} size={14} stroke={2} />
        </button>
      </div>
    )
  }

  return (
    <div style={{
      width: 62, flexShrink: 0, background: 'var(--panel)', borderRight: '1px solid var(--line)',
      display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '12px 0', gap: 4,
    }}>
      <button
        className="collapse-bar-btn"
        title={masterTitle}
        aria-label={masterTitle}
        aria-pressed={!s.masterHidden}
        onClick={toggleMaster}
        style={{ width: 48, marginBottom: 8, padding: '2px 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5 }}
      >
        <MasterMark size={34} />
        {busyDot}
      </button>
      {nav.map(n => {
        const active = n.id === s.view
        return (
          <button
            key={n.id}
            className="rail-btn"
            title={n.title ?? n.label}
            onClick={() => setView(n.id)}
            style={{
              background: active ? hexToRgba(ACCENT, 0.14) : 'transparent',
              color: active ? 'var(--accent)' : 'var(--mut)',
            }}
          >
            <Icon paths={n.paths} size={21} />
            <span style={{ fontSize: 9, fontWeight: 500, letterSpacing: 0.2 }}>{n.label}</span>
          </button>
        )
      })}
      {s.addons.some(a => a.enabled && a.html) && <div style={{ width: 32, height: 1, background: 'var(--line)', margin: '4px 0' }} />}
      {s.addons.filter(a => a.enabled && a.html).map(a => {
        const active = s.view === 'addon' && s.activeAddon === a.id
        return (
          <button
            key={a.id}
            className="rail-btn"
            title={a.desc || a.name}
            onClick={() => openAddon(a.id)}
            style={{
              background: active ? hexToRgba(ACCENT, 0.14) : 'transparent',
              color: active ? 'var(--accent)' : 'var(--mut)',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                fontSize: 17,
                lineHeight: 1,
                fontFamily: "'Noto Emoji Variable'",
                fontWeight: 500,
                fontVariantEmoji: 'text',
              }}
            >
              {a.icon}
            </span>
            <span style={{ fontSize: 9, fontWeight: 500, letterSpacing: 0.2, maxWidth: 46, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</span>
          </button>
        )
      })}
      <div style={{ flex: 1 }} />
      <button
        className="rail-btn"
        title="Hide navigation (⌘⇧B)"
        aria-label="Hide navigation"
        onClick={() => updateSettings({ railHidden: true })}
        style={{ width: 44, height: 30, background: 'transparent', color: 'var(--dim)' }}
      >
        <Icon paths={['M15 6l-6 6 6 6']} size={16} stroke={1.8} />
      </button>
      <button
        className="rail-btn"
        title="Settings"
        onClick={() => setView('settings')}
        style={{ width: 44, height: 40, background: 'transparent', color: s.view === 'settings' ? 'var(--accent)' : 'var(--dim)' }}
      >
        <Icon paths={IC.gear} size={20} />
      </button>
    </div>
  )
}
