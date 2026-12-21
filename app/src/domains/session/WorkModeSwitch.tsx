// The Work view's two layouts and the buttons that start work, shared by the
// tab strip (Tabs) and the run list's header (Sidebar) so both modes put
// them in the same place: top left, with nothing else above the content.
import { useActions } from '../../store'
import { Icon } from '../../components/ui'

export type WorkMode = 'tabs' | 'runs'

const MODES: Array<{ id: WorkMode; label: string; title: string; paths: string[] }> = [
  { id: 'tabs', label: 'Tabs', title: 'Tabs: tab groups and split panes', paths: ['M3 6.5h18v12H3z', 'M3 10h18', 'M9 6.5V10'] },
  { id: 'runs', label: 'Sidebar', title: 'Sidebar: every run in one list, urgent first (⌘1–9 jumps)', paths: ['M3 5h18v14H3z', 'M9 5v14', 'M5 9h2', 'M5 12h2'] },
]

export function WorkModeSwitch({ mode }: { mode: WorkMode }) {
  const { updateSettings } = useActions()
  return (
    <div className="work-mode" role="group" aria-label="Work layout">
      {MODES.map(m => (
        <button key={m.id} title={m.title} aria-pressed={mode === m.id} onClick={() => updateSettings({ workMode: m.id })}>
          <Icon paths={m.paths} size={12} stroke={1.7} />
          <span>{m.label}</span>
        </button>
      ))}
    </div>
  )
}

/** New thread and new terminal session. */
export function NewWorkButtons({ size = 30 }: { size?: number }) {
  const { newThread, openNewSession } = useActions()
  const style = { width: size, height: size, flexShrink: 0, color: 'var(--mut2)' } as const
  return <>
    <button className="icon-btn" title="New thread (⌘T)" aria-label="New thread" onClick={() => newThread()} style={style}>
      <Icon paths={['M4 5h16v11H9l-5 4z', 'M12 8v5', 'M9.5 10.5h5']} size={size > 26 ? 16 : 14} stroke={1.6} />
    </button>
    <button className="icon-btn" title="New terminal session (⌘⇧T)" aria-label="New terminal session" onClick={() => openNewSession()} style={style}>
      <Icon paths={['M4 5h16v14H4z', 'M7.5 9.5l3 2.5-3 2.5', 'M12.5 15h4']} size={size > 26 ? 16 : 14} stroke={1.6} />
    </button>
  </>
}
