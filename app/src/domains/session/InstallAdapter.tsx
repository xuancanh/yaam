import { useState } from 'react'
import { guiInstall } from '../../core/native'
import { adapterPackage } from './gui-agents'

/** One-click npm install for a missing ACP adapter. Renders nothing for
 * executables YAAM doesn't know how to install. */
export function InstallAdapter({ executable, shell, onInstalled }: { executable: string; shell: string; onInstalled: () => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle')
  const [error, setError] = useState('')
  const pkg = adapterPackage(executable)
  if (!pkg) return null
  const command = 'npm install -g ' + pkg
  const install = () => {
    setState('busy'); setError('')
    guiInstall(executable, shell).then(() => { setState('done'); onInstalled() },
      err => { setState('idle'); setError(String(err).replace(/^Error: /, '')) })
  }
  return <div style={{ display: 'grid', gap: 5, marginTop: 6 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" className="approve-btn" style={{ padding: '5px 11px', fontSize: 12 }} disabled={state !== 'idle'} onClick={install}>
        {state === 'busy' ? 'Installing…' : state === 'done' ? 'Installed' : 'Install ' + executable}
      </button>
      <code className="mono" style={{ fontSize: 11.5, color: 'var(--mut)', userSelect: 'all' }}>{command}</code>
    </div>
    {error && <div role="alert" className="mono" style={{ fontSize: 11.5, color: 'var(--red-soft)', whiteSpace: 'pre-wrap' }}>{error}</div>}
  </div>
}
