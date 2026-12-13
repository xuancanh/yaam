import { describe, expect, it } from 'vitest'
import type { AcpItem } from '../../core/types'
import { duration, turnEndLabel, workSummary } from './gui-work'

const tool = (text: string, tool?: string, extra: Partial<AcpItem> = {}): AcpItem => ({ id: text, kind: 'tool', text, status: 'completed', ...(tool && { tool }), ...extra })

describe('work recap', () => {
  it('counts tool calls by kind, the way a person would recap a turn', () => {
    expect(workSummary([
      tool('npm test', 'execute'), tool('git status', 'execute'),
      tool('Edit src/a.ts', 'edit'), tool('Read b.ts', 'read'), tool('Read c.ts', 'read'),
      tool('rg foo', 'search'), tool('mcp', 'other'),
    ])).toBe('Ran 2 commands · 1 edit · Read 2 files · 1 search · 1 tool call')
  })

  it('guesses kinds from titles recorded before kinds were kept', () => {
    expect(workSummary([tool('Edit app.ts'), tool('Read README.md'), tool('Something')])).toBe('1 edit · Read 1 file · 1 tool call')
  })

  it('names a thinking-only stretch', () => {
    expect(workSummary([{ id: 't', kind: 'thought', text: 'hmm' }])).toBe('Thought')
  })
})

describe('turn end', () => {
  it('says how long the agent worked', () => {
    expect(duration(12_400)).toBe('12s')
    expect(duration(72_000)).toBe('1m 12s')
    expect(duration(3_780_000)).toBe('1h 3m')
    expect(turnEndLabel('Turn finished', 1_000, 73_000)).toBe('Worked for 1m 12s')
    expect(turnEndLabel('cancelled', 0, 5_000)).toBe('Cancelled after 5s')
    expect(turnEndLabel('Turn finished')).toBe('Done')
  })
})
