import { describe, expect, it } from 'vitest'
import { sessionState } from './session-state'

describe('session state', () => {
  it('reads a GUI thread from draft to done', () => {
    expect(sessionState({ status: 'idle', guiDraft: {}, acp: true }).label).toBe('Draft')
    expect(sessionState({ status: 'running', acp: true, acpLive: { connection: 'c' } }).label).toBe('Starting')
    expect(sessionState({ status: 'running', acp: true, acpLive: { connection: 'c', ready: true, busy: true } }).label).toBe('Working')
    expect(sessionState({ status: 'needs', acp: true }).label).toBe('Needs you')
    expect(sessionState({ status: 'running', acp: true, attention: true, acpLive: { connection: 'c', ready: true } }).label).toBe('Done')
    expect(sessionState({ status: 'running', acp: true, acpLive: { connection: 'c', ready: true } }).label).toBe('Ready')
    expect(sessionState({ status: 'idle', acp: true }).label).toBe('Ended')
    expect(sessionState({ status: 'error', acp: true }).label).toBe('Failed')
  })

  it('keeps terminal sessions on running and paused', () => {
    expect(sessionState({ status: 'running' }).label).toBe('Running')
    expect(sessionState({ status: 'running', responding: true }).label).toBe('Working')
    expect(sessionState({ status: 'idle' }).label).toBe('Paused')
  })
})
