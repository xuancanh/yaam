import { useConductorSelector } from '../../store'
import { guiMcpUnavailable } from './gui-mcp'

export function GuiMcpPicker({ selected, onChange }: { selected: string[]; onChange: (ids: string[]) => void }) {
  const servers = useConductorSelector(s => s.mcpServers)
  const enabled = (servers ?? []).filter(s => s.enabled)
  if (!enabled.length) return null
  return <details style={{ width: '100%', fontSize: 12, color: 'var(--mut)', overflowWrap: 'anywhere' }}>
    <summary style={{ cursor: 'pointer', color: 'var(--text2)' }}>MCP servers · {selected.length} selected</summary>
    <p>Share with this agent for this process only. Review the commands and URLs. The agent can run these tools in the project.</p>
    {enabled.map(s => {
      const why = guiMcpUnavailable(s)
      return <label key={s.id} style={{ display: 'flex', gap: 8, padding: '5px 0', alignItems: 'start' }}>
        <input type="checkbox" checked={selected.includes(s.id)} disabled={!!why && !selected.includes(s.id)}
          onChange={e => onChange(e.target.checked ? [...selected, s.id] : selected.filter(id => id !== s.id))} />
        <span><strong>{s.name}</strong><br />{why || (s.transport === 'stdio' ? [s.command, ...(s.args ?? [])].map(v => JSON.stringify(v)).join(' ') : s.url)}</span>
      </label>
    })}
  </details>
}
