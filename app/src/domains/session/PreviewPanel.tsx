import { useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { openExternal } from '../../core/native'
import { Icon } from '../../components/ui'
import { useConductorSelector } from '../../store'
import { isLoopback, setPreview } from './preview-state'
import { detectServers } from './dev-servers'

const btn = { width: 26, height: 26, borderRadius: 7, flex: 'none' } as const
/** the ports dev servers usually take, checked when nothing was announced */
const COMMON_PORTS = [3000, 5173, 8080, 8000, 4200, 4321, 5000, 3001, 8888]
const toUrl = (s: string) => /^\d{2,5}$/.test(s.trim()) ? 'http://localhost:' + s.trim() : s.trim()

/** Loopback servers worth offering: the ones the agent announced, then the
 *  common dev ports that answer right now. */
function useServers(agent: Agent, active: boolean): { url: string; up?: boolean }[] {
  const feed = useConductorSelector(x => agent.acp ? x.agents.find(a => a.id === agent.id)?.acpFeed : undefined)
  const announced = agent.acp ? detectServers(feed ?? [], 200) : []
  const key = announced.join(' ')
  const [up, setUp] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (!active) return
    let live = true
    const urls = [...new Set([...(key ? key.split(' ') : []), ...COMMON_PORTS.map(p => 'http://localhost:' + p)])]
    for (const url of urls) {
      fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(1500) })
        .then(() => true, () => false)
        .then(ok => { if (live) setUp(cur => ({ ...cur, [url]: ok })) })
    }
    return () => { live = false }
  }, [key, active])
  const list = [...new Set([...(key ? key.split(' ') : []), ...Object.keys(up).filter(u => up[u])])]
  return list.map(url => ({ url, up: up[url] }))
}

/** A local dev server beside the session. Sandboxed and cross-origin: the page
 * cannot reach YAAM. Only loopback addresses load here; others open outside. */
export function PreviewPanel({ agent, url }: { agent: Agent; url: string }) {
  const id = agent.id
  const [reload, setReload] = useState(0)
  const [address, setAddress] = useState(url)
  useEffect(() => setAddress(url), [url])
  const servers = useServers(agent, !url)
  const go = (raw = address) => {
    const next = toUrl(raw)
    if (isLoopback(next)) { setPreview(id, next); setReload(n => n + 1) }
    else if (/^https?:\/\//.test(next)) void openExternal(next)
  }
  return <section aria-label="Preview" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--panel)' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '6px 8px', borderBottom: '1px solid var(--line)' }}>
      <button className="icon-btn" style={btn} title="Reload" aria-label="Reload preview" disabled={!url} onClick={() => setReload(n => n + 1)}>
        <Icon size={13} stroke={1.8} paths={['M21 12a9 9 0 11-2.6-6.4', 'M21 4v5h-5']} />
      </button>
      <input className="mono" aria-label="Preview address" value={address} spellCheck={false} placeholder="localhost:3000 or a port"
        onChange={e => setAddress(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') go() }}
        style={{ flex: 1, minWidth: 0, fontSize: 11.5, padding: '5px 8px', background: 'var(--bg)', color: 'var(--text2)', border: '1px solid var(--line2)', borderRadius: 7 }} />
      <button className="icon-btn" style={btn} title="Open in browser" aria-label="Open in browser" disabled={!url} onClick={() => void openExternal(url)}>
        <Icon size={13} stroke={1.8} paths={['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5']} />
      </button>
    </div>
    {url ? (
      <iframe key={url + reload} title="Dev server preview" src={url} sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
        style={{ flex: 1, border: 'none', background: '#fff' }} />
    ) : (
      <div style={{ flex: 1, overflowY: 'auto', padding: '18px 16px', display: 'grid', gap: 10, alignContent: 'start' }}>
        <div style={{ fontSize: 12.5, color: 'var(--text2)' }}>Preview a local dev server</div>
        <div style={{ fontSize: 11.5, color: 'var(--dim)', lineHeight: 1.5 }}>
          Type a port or a localhost address above, or pick a server that is answering.{agent.machine ? ' This shows servers on this computer, not on the remote machine.' : ''}
        </div>
        {servers.length > 0 && <div style={{ display: 'grid', gap: 4 }}>
          {servers.map(s => (
            <button key={s.url} className="preview-server" onClick={() => go(s.url)}>
              <span style={{ width: 7, height: 7, borderRadius: 4, flex: 'none', background: s.up ? 'var(--green)' : s.up === false ? 'var(--faint)' : 'var(--line3)' }} />
              <span className="mono" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.url.replace('http://', '')}</span>
              <span style={{ fontSize: 11, color: 'var(--accent)' }}>Open</span>
            </button>
          ))}
        </div>}
      </div>
    )}
  </section>
}
