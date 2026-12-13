import { useState } from 'react'
import { useActions, useConductorSelector } from '../../store'
import { dispatch } from '../../core/store'
import { ContextMenu } from '../../components/ContextMenu'
import type { AppearanceSettings } from '../../core/types'
import { GUI_FONTS, GUI_SIZE, GUI_THEMES, GUI_WIDTHS, SWATCH, guiLook } from './gui-look'


const seg = (on: boolean) => ({
  flex: 1, border: 'none', borderRadius: 6, padding: '5px 0', fontSize: 12, cursor: 'pointer',
  background: on ? 'var(--panel3)' : 'transparent', color: on ? 'var(--text)' : 'var(--mut)',
})
const label = { fontSize: 11, color: 'var(--dim)', letterSpacing: .4, margin: '10px 0 6px' } as const

/** Theme, font, size and width for GUI threads, reachable from any thread. */
export function GuiLookButton({ id }: { id?: string }) {
  const [at, setAt] = useState<{ x: number; y: number }>()
  return <>
    <button className="link-btn" aria-haspopup="menu" title="Thread appearance" onClick={e => {
      const r = e.currentTarget.getBoundingClientRect()
      setAt({ x: r.left, y: r.top - 8 })
    }} style={{ fontSize: 12, color: 'var(--mut)', padding: '2px 6px', fontWeight: 600 }}>Aa</button>
    {at && <GuiLookMenu x={at.x} y={at.y} id={id} onClose={() => setAt(undefined)} />}
  </>
}

function GuiLookMenu({ x, y, id, onClose }: { x: number; y: number; id?: string; onClose: () => void }) {
  const { updateSettings } = useActions()
  const appearance = useConductorSelector(s => s.settings.appearance)
  const own = useConductorSelector(s => id ? s.agents.find(a => a.id === id)?.paneTheme : undefined)
  const [scope, setScope] = useState<'all' | 'this'>(own ? 'this' : 'all')
  const look = guiLook(appearance)
  const theme = scope === 'this' ? own ?? 'auto' : look.theme
  const patch = (p: Partial<AppearanceSettings>) => updateSettings({ appearance: { ...appearance, ...p } })
  const pickTheme = (t: typeof look.theme) => {
    if (scope === 'all' || !id) { patch({ guiTheme: t }); return }
    dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id ? { ...a, paneTheme: t === 'auto' ? undefined : t } : a) }))
  }
  return <ContextMenu x={x} y={y - 300} width={268} label="Thread appearance" onClose={onClose}>
    <div style={{ padding: '4px 10px 10px' }}>
      <div style={{ ...label, marginTop: 4, display: 'flex', alignItems: 'center' }}>
        <span style={{ flex: 1 }}>THEME</span>
        {id && <span role="radiogroup" aria-label="Theme applies to" style={{ display: 'flex', gap: 2, background: 'var(--bg)', borderRadius: 6, padding: 2, letterSpacing: 0 }}>
          {([['all', 'All threads'], ['this', 'This thread']] as const).map(([v, name]) => <button key={v} role="radio" aria-checked={scope === v}
            onClick={() => setScope(v)} style={{ ...seg(scope === v), flex: 'none', padding: '2px 7px', fontSize: 10.5 }}>{name}</button>)}
        </span>}
      </div>
      <div role="radiogroup" aria-label="Thread theme" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
        {GUI_THEMES.map(([id, name]) => {
          const [bg, panel, accent] = SWATCH[id] ?? ['var(--bg2)', 'var(--panel)', 'var(--accent)']
          const on = theme === id
          return <button key={id} role="radio" aria-checked={on} title={scope === 'this' && id === 'auto' ? 'Follow the thread theme' : name} onClick={() => pickTheme(id)}
            style={{ display: 'grid', gap: 4, justifyItems: 'center', background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: on ? 'var(--text)' : 'var(--mut)', fontSize: 10.5 }}>
            <span style={{ width: 44, height: 28, borderRadius: 7, background: bg, border: `2px solid ${on ? 'var(--accent)' : 'var(--line2)'}`, display: 'grid', placeItems: 'center' }}>
              <span style={{ width: 24, height: 10, borderRadius: 3, background: panel, borderLeft: `3px solid ${accent}` }} />
            </span>
            {name}
          </button>
        })}
      </div>
      <div style={label}>FONT</div>
      <div role="radiogroup" aria-label="Thread font" style={{ display: 'flex', gap: 2, background: 'var(--bg)', borderRadius: 8, padding: 2 }}>
        {GUI_FONTS.map(([id, name, stack]) => <button key={id} role="radio" aria-checked={look.font === id} onClick={() => patch({ guiFont: id })}
          style={{ ...seg(look.font === id), fontFamily: stack }}>{name}</button>)}
      </div>
      <div style={label}>TEXT SIZE</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button className="open-btn" aria-label="Smaller text" disabled={look.size <= GUI_SIZE.min} onClick={() => patch({ guiTextSize: look.size - 1 })} style={{ padding: '2px 10px' }}>−</button>
        <span className="mono" style={{ flex: 1, textAlign: 'center', fontSize: 12 }}>{look.size}px</span>
        <button className="open-btn" aria-label="Larger text" disabled={look.size >= GUI_SIZE.max} onClick={() => patch({ guiTextSize: look.size + 1 })} style={{ padding: '2px 10px' }}>+</button>
      </div>
      <div style={label}>LINE WIDTH</div>
      <div role="radiogroup" aria-label="Thread width" style={{ display: 'flex', gap: 2, background: 'var(--bg)', borderRadius: 8, padding: 2 }}>
        {GUI_WIDTHS.map(([id, name]) => <button key={id} role="radio" aria-checked={look.width === id} onClick={() => patch({ guiWidth: id })} style={seg(look.width === id)}>{name}</button>)}
      </div>
    </div>
  </ContextMenu>
}
