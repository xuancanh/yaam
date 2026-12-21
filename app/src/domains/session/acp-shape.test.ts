import { describe, expect, it } from 'vitest'
import { meters, piTerminal, planEntries, stepDiffs, stepTitle, thoughtTitle, turnUsage } from './acp-shape'

describe('what a step is, whichever agent sent it', () => {
  it('reads the heading a thought is on', () => {
    // Codex summary parts and Gemini thoughts lead with a bold line; the newest wins
    expect(thoughtTitle('**Inspecting the loader**\n\nIt reads config first.\n\n**Tracing the cache**\n\nThen...')).toBe('Tracing the cache')
    expect(thoughtTitle('**Planning** the refactor of the module')).toBe('Planning')
    expect(thoughtTitle('## Checking tests\nnpm test runs vitest')).toBe('Checking tests')
    expect(thoughtTitle('just thinking out loud')).toBeUndefined()
  })

  it('titles a step the way its terminal would', () => {
    // agy writes a summary of each step
    expect(stepTitle({ title: 'ls -la; cat README.txt', name: 'run_command', rawInput: { CommandLine: 'ls -la; cat README.txt', toolSummary: 'List files and read README' } }))
      .toEqual({ title: 'List files and read README', command: 'ls -la; cat README.txt' })
    // Pi and dsh send only the tool name
    expect(stepTitle({ title: 'read', rawInput: { path: 'src/app.ts' } })).toEqual({ title: 'Read src/app.ts' })
    expect(stepTitle({ title: 'grep', rawInput: { pattern: 'TODO', path: 'src' } })).toEqual({ title: 'Search TODO in src' })
    expect(stepTitle({ title: 'edit', locations: [{ path: '/r/a.ts', line: 3 }] })).toEqual({ title: 'Edit /r/a.ts' })
    // OpenCode's bash: the command comes later, with a description
    expect(stepTitle({ title: 'bash', rawInput: { command: 'ls -la', description: 'List files' } })).toEqual({ title: 'List files', command: 'ls -la' })
    // a real title stays
    expect(stepTitle({ title: 'Read README.txt', rawInput: { file_path: '/r/README.txt' } })).toEqual({ title: 'Read README.txt' })
  })

  it('counts the lines an edit changed, from a patch or from before and after', () => {
    const patch = stepDiffs({ content: [{ type: 'diff', path: 'a.ts', patch: { format: 'git_patch', text: '@@ -1,2 +4,2 @@\n-old\n+new\n+more\n same' } }] })!
    expect(patch.files).toEqual([{ path: 'a.ts', add: 2, del: 1, line: 4 }])
    const whole = stepDiffs({ content: [{ type: 'diff', path: 'b.ts', oldText: 'a\nb\nc', newText: 'a\nB\nc\nd' }] })!
    expect(whole.files[0]).toMatchObject({ path: 'b.ts', add: 2, del: 1 })
    expect(whole.diffs[0].patch).toContain('-b')
    expect(whole.diffs[0].patch).toContain('+B')
    const created = stepDiffs({ content: [{ type: 'diff', path: 'c.ts', newText: 'x' }] })!
    expect(created.files[0]).toMatchObject({ kind: 'add', add: 1 })
    expect(stepDiffs({ content: [{ type: 'content', content: { text: 'x' } }] })).toBeUndefined()
  })

  it('finds a checklist in every plan shape', () => {
    expect(planEntries({ entries: [{ content: 'a', status: 'completed' }] })).toEqual([{ content: 'a', status: 'completed' }])
    // ACP v2 nests it
    expect(planEntries({ plan: { type: 'items', entries: [{ content: 'b', status: 'pending' }] } })).toEqual([{ content: 'b', status: 'pending' }])
    // agy update_steps / Gemini write_todos: only the tool input has it
    expect(planEntries({ name: 'write_todos', rawInput: { todos: [{ description: 'Read', status: 'done' }, { description: 'Fix', status: 'in-progress' }] } }))
      .toEqual([{ content: 'Read', status: 'completed' }, { content: 'Fix', status: 'in_progress' }])
    expect(planEntries({ name: 'read', rawInput: { path: 'x' } })).toBeUndefined()
  })

  it('reads limits, turn usage and Pi shell output', () => {
    expect(meters({ meters: [{ meterId: 'five_hour', label: '5-hour limit', usedPercent: 42, resetsAt: '2026-12-21T12:00:00.000Z', status: 'ok' }] }))
      .toEqual([{ id: 'five_hour', label: '5-hour limit', used: 42, resetsAt: Date.parse('2026-12-21T12:00:00.000Z'), status: 'ok' }])
    expect(turnUsage({ usage: { inputTokens: 4, outputTokens: 208, cachedReadTokens: 40539, totalTokens: 62452 } })).toEqual({ input: 4, output: 208, cached: 40539, total: 62452 })
    expect(turnUsage({ _meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 3 } } } })).toEqual({ input: 10, output: 5, reasoning: 3, total: 15 })
    expect(turnUsage({ stopReason: 'end_turn' })).toBeUndefined()
    expect(piTerminal({ _meta: { terminal_output: { data: 'hi\n' }, terminal_exit: { exit_code: 2 } } })).toEqual({ output: 'hi\n', exitCode: 2 })
  })
})

describe('step display helpers', () => {
  it('shows paths relative to the session and a thought body without its heading', async () => {
    const { relative, withoutHeading } = await import('./gui-steps')
    expect(relative('Edit /repo/src/a.ts', '/repo')).toBe('Edit src/a.ts')
    expect(relative('Edit /repo2/a.ts', '/repo')).toBe('Edit /repo2/a.ts')
    expect(withoutHeading('**Tracing the path**\n\nThe body.', 'Tracing the path')).toBe('The body.')
    expect(withoutHeading('Plain text', 'Other')).toBe('Plain text')
  })
})
