import { describe, expect, it } from 'vitest'
import { pickMode, pickModel } from './gui-template'

const models = { id: 'model', current: 'sonnet', options: [{ value: 'opus', name: 'Opus 5.5' }, { value: 'sonnet', name: 'Sonnet 5.5' }] }
const modes = [{ id: 'mode', label: 'Mode', current: 'default', options: [
  { value: 'default', name: 'Ask before edits' }, { value: 'acceptEdits', name: 'Accept edits' }, { value: 'bypassPermissions', name: 'Bypass permissions' }] }]

describe('template settings for GUI agents', () => {
  it('matches the model by value or name, loosely', () => {
    expect(pickModel(models, 'opus')).toBe('opus')
    expect(pickModel(models, 'Opus 5.5')).toBe('opus')
    expect(pickModel(models, 'sonnet')).toBeUndefined()
    expect(pickModel(models, 'gpt')).toBeUndefined()
  })

  it('maps approval levels onto the agent mode', () => {
    expect(pickMode(modes, 'edits')?.value).toBe('acceptEdits')
    expect(pickMode(modes, 'full')?.value).toBe('bypassPermissions')
    expect(pickMode(modes, 'safe')).toBeUndefined()
    expect(pickMode([], 'full')).toBeUndefined()
  })
})
