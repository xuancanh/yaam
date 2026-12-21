import { afterEach, describe, expect, it } from 'vitest'
import publishedRaw from '../../../../registry/detection-rules.json?raw'
import { BUILTIN_RULES, adoptRules, compileRules, matchRule, questionLine, resetRules, rulesInfo } from './detection-rules'
import { detectPrompt } from './prompt-detection'
import { refreshDetectionRules, rulesUrl } from './detection-updates'
import type { AppState } from '../../core/types'

afterEach(() => resetRules())

describe('detection rules as data', () => {
  it('ships the same rules the registry publishes', () => {
    const published = JSON.parse(publishedRaw)
    expect(published).toEqual(BUILTIN_RULES)
  })

  it('names the rule and line that decided a screen', () => {
    const d = detectPrompt(['Edit file src/a.ts', 'Do you want to make this edit?', '❯ 1. Yes', '  2. No'], true)
    expect(d).toMatchObject({ promptDetected: true, question: 'Do you want to make this edit?', rule: { id: 'claude.do-you-want' }, line: 'Do you want to make this edit?' })
    expect(detectPrompt(['Thinking… (esc to interrupt)', 'Do you want to proceed?'], true)).toMatchObject({ busy: true, promptDetected: false, rule: { id: 'tui.busy.interrupt' } })
    expect(detectPrompt(['build ok', 'Overwrite? [y/N]'], false)).toMatchObject({ promptDetected: true, rule: { id: 'plain.yes-no' } })
    expect(detectPrompt(['permission denied', 'done'], false).promptDetected).toBe(false)
    expect(questionLine(['menu', 'Which one?', '1. a'])).toBe('Which one?')
  })

  it('takes a newer valid set and refuses a broken or older one', () => {
    const newer = { ...BUILTIN_RULES, version: 2, rules: [...BUILTIN_RULES.rules, { id: 'acme.confirm', kind: 'tui-prompt', pattern: 'acme wants to', flags: 'i' }] }
    expect(adoptRules({ ...newer, version: 1 })).toBe(false)
    expect(adoptRules({ version: 3, rules: [{ id: 'x', kind: 'busy', pattern: '(' }] })).toBe(false)
    expect(compileRules({ version: 3, rules: [{ id: 'b', kind: 'busy', pattern: 'x' }] })).toBeUndefined() // no prompt rule
    expect(adoptRules(newer)).toBe(true)
    expect(rulesInfo()).toMatchObject({ version: 2, source: 'registry' })
    expect(matchRule('tui-prompt', 'ACME wants to delete')?.id).toBe('acme.confirm')
  })

  it('checks the registry next to its index and caches what it adopts', async () => {
    expect(rulesUrl('https://raw.githubusercontent.com/x/y/main/registry/index.json')).toBe('https://raw.githubusercontent.com/x/y/main/registry/detection-rules.json')
    expect(rulesUrl('/local/folder/index.json')).toBeUndefined()
    const state = { settings: { registryUrl: 'https://r.example/index.json' } } as unknown as AppState
    let saved: unknown
    const newer = { ...BUILTIN_RULES, version: 5 }
    expect(await refreshDetectionRules(() => state, r => { saved = r }, async () => JSON.stringify(newer))).toBe(true)
    expect(saved).toEqual(newer)
    expect(await refreshDetectionRules(() => state, () => {}, async () => { throw new Error('offline') })).toBe(false)
  })
})
