import type { Agent } from '../../core/types'
import { useExplanation } from './detection-explain'
import { rulesInfo } from './detection-rules'

const SOURCE: Record<string, string> = {
  hooks: 'the agent’s lifecycle hooks',
  'opencode-bus': 'OpenCode’s event server',
  reported: 'the agent itself (yaam report, task_done or OSC 7501)',
  acp: 'the agent over ACP',
}
const VERDICT = { blocked: 'Waiting for you', working: 'Working', idle: 'Idle' }

/** Why a session is in its state: which source or screen rule decided it. */
export function StatusExplain({ agent }: { agent: Agent }) {
  const e = useExplanation(agent.id)
  if (!e && !agent.reportedResume) return null
  const rules = rulesInfo()
  const box = { background: 'var(--panel2)', border: '1px solid var(--line)', borderRadius: 11, padding: '11px 13px', marginBottom: 20 }
  return (
    <div style={box}>
      <div style={{ fontSize: 11, color: 'var(--mut)' }}>Status · why</div>
      {e && <>
        <div style={{ fontSize: 12.5, color: 'var(--text)', marginTop: 3 }}>
          {VERDICT[e.verdict]} · {e.source === 'rule'
            ? e.ruleId ? <>screen rule <span className="mono">{e.ruleId}</span></> : 'no screen rule matched'
            : <>from {SOURCE[e.source] ?? e.source}</>}
        </div>
        {e.note && <div style={{ fontSize: 11.5, color: 'var(--mut)', marginTop: 2 }}>{e.note}</div>}
        {e.line && <div className="mono" style={{ fontSize: 11.5, color: 'var(--text2)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={e.line}>“{e.line}”</div>}
        {e.source === 'rule' && <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 4 }}>
          Detection rules v{rules.version} ({rules.source}). An agent that reports its own state is never guessed from its screen.
        </div>}
      </>}
      {agent.reportedResume && <div style={{ marginTop: e ? 8 : 3 }}>
        <div style={{ fontSize: 11, color: 'var(--mut)' }}>Resume command the agent reported</div>
        <div className="mono" style={{ fontSize: 12, color: 'var(--text)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis' }} title={agent.reportedResume}>{agent.reportedResume}</div>
      </div>}
    </div>
  )
}
