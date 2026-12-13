import { useEffect, useState } from 'react'
import { openExternal } from '../../core/native'
import { Icon } from '../../components/ui'
import { isLoopback, setPreview } from './preview-state'

const btn = { width: 26, height: 26, borderRadius: 7, flex: 'none' } as const

/** A local dev server beside the thread. Sandboxed and cross-origin: the page
 * cannot reach YAAM. Only loopback addresses load here; others open outside. */
export function PreviewPanel({ id, url }: { id: string; url: string }) {
  const [reload, setReload] = useState(0)
  const [address, setAddress] = useState(url)
  useEffect(() => setAddress(url), [url])
  const go = () => {
    const next = /^\d{2,5}$/.test(address.trim()) ? 'http://localhost:' + address.trim() : address.trim()
    if (isLoopback(next)) { setPreview(id, next); setReload(n => n + 1) }
    else if (/^https?:\/\//.test(next)) void openExternal(next)
  }
  return <section aria-label="Preview" style={{ flex: '0 0 46%', minWidth: 320, display: 'flex', flexDirection: 'column', borderLeft: '1px solid var(--line)', background: 'var(--panel)' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '6px 8px', borderBottom: '1px solid var(--line)' }}>
      <button className="icon-btn" style={btn} title="Reload" aria-label="Reload preview" onClick={() => setReload(n => n + 1)}>
        <Icon size={13} stroke={1.8} paths={['M21 12a9 9 0 11-2.6-6.4', 'M21 4v5h-5']} />
      </button>
      <input className="mono" aria-label="Preview address" value={address} spellCheck={false} onChange={e => setAddress(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') go() }}
        style={{ flex: 1, minWidth: 0, fontSize: 11.5, padding: '5px 8px', background: 'var(--bg)', color: 'var(--text2)', border: '1px solid var(--line2)', borderRadius: 7 }} />
      <button className="icon-btn" style={btn} title="Open in browser" aria-label="Open in browser" onClick={() => void openExternal(url)}>
        <Icon size={13} stroke={1.8} paths={['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5']} />
      </button>
      <button className="icon-btn" style={btn} title="Close preview" aria-label="Close preview" onClick={() => setPreview(id, undefined)}>
        <Icon size={12} stroke={2} paths={['M6 6l12 12', 'M18 6L6 18']} />
      </button>
    </div>
    <iframe key={url + reload} title="Dev server preview" src={url} sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
      style={{ flex: 1, border: 'none', background: '#fff' }} />
  </section>
}
