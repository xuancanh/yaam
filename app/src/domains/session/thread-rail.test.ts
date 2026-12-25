import { describe, expect, it } from 'vitest'
import { diffStats } from './ThreadRail'
import { latestPlan } from './plan'
import { guiLook, guiSurfaceProps } from './gui-look'

describe('thread rail', () => {
  it('counts added and removed lines, not file headers', () => {
    expect(diffStats('--- a/x\n+++ b/x\n@@\n-old\n+new\n+more\n context')).toEqual({ add: 2, del: 1 })
  })

  it('reads the latest plan as steps', () => {
    expect(latestPlan([
      { id: 'p1', kind: 'plan', text: '○ old' },
      { id: 'p2', kind: 'plan', text: '✓ Find it\n→ Fix it\n○ Test it' },
    ])).toEqual([{ text: 'Find it', state: 'done' }, { text: 'Fix it', state: 'active' }, { text: 'Test it', state: 'todo' }])
    expect(latestPlan([{ id: 'u', kind: 'user', text: 'hi' }])).toBeUndefined()
  })
})

describe('thread look', () => {
  it('follows the app by default and scopes a chosen palette to the thread', () => {
    expect(guiSurfaceProps(guiLook(undefined))).toMatchObject({ className: 'gui-surface gui-theme', style: { '--gui-size': '15px', '--gui-width': '800px' } })
    expect(guiSurfaceProps(guiLook(undefined))['data-gui-theme']).toBeUndefined()
    const paper = guiSurfaceProps(guiLook({ guiTheme: 'paper', guiFont: 'serif', guiTextSize: 17, guiWidth: 'wide' }))
    expect(paper['data-gui-theme']).toBe('paper')
    expect(paper.style).toMatchObject({ '--gui-size': '17px', '--gui-width': '1060px' })
    expect(String((paper.style as Record<string, string>)['--gui-font'])).toContain('serif')
    expect(guiLook({ guiTextSize: 99 }).size).toBe(15)
  })
})
