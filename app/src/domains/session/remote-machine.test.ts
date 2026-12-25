import { describe, expect, it } from 'vitest'
import { shq, tmuxName, sshPrefix, wrapLaunch, killRemote, findMachine, testCommand, remoteSessionProbe, codexIdFromRolloutPath, wrapAcpRemote } from './remote-machine'
import type { Machine } from '../../core/types'

const m = (over: Partial<Machine> = {}): Machine =>
  ({ id: 'mc1', label: 'box', host: 'example.com', user: 'ubuntu', ...over })

describe('shq', () => {
  it('single-quotes and escapes embedded quotes', () => {
    expect(shq('a b')).toBe(`'a b'`)
    expect(shq(`it's`)).toBe(`'it'\\''s'`)
  })
})

describe('tmuxName', () => {
  it('prefixes and strips characters tmux rejects', () => {
    expect(tmuxName('a_12-3')).toBe('yaam-a_12-3')
    expect(tmuxName('a.b:c')).toBe('yaam-abc')
  })
})

describe('sshPrefix', () => {
  it('interactive opens a tty; batch fails fast', () => {
    expect(sshPrefix(m(), { interactive: true })).toContain('-tt')
    const batch = sshPrefix(m())
    expect(batch).toContain('BatchMode=yes')
    expect(batch).toContain('ConnectTimeout=8')
    expect(batch).not.toContain('-tt')
  })
  it('adds non-default port and identity file, and the target', () => {
    const p = sshPrefix(m({ port: 2222, identityFile: '~/.ssh/k' }), { interactive: true })
    expect(p).toContain('-p 2222')
    expect(p).toContain(`-i '~/.ssh/k'`)
    expect(p.endsWith(`'ubuntu@example.com'`)).toBe(true)
  })
  it('omits port 22 and shares one connection via controlId', () => {
    const p = sshPrefix(m({ port: 22 }), { controlId: 'a1' })
    expect(p).not.toContain('-p 22')
    expect(p).toContain('ControlMaster=auto')
    expect(p).toContain('yaam-a1')
  })
})

describe('wrapLaunch / killRemote', () => {
  it('a plain machine session runs the agent directly over ssh — no tmux', () => {
    const cmd = wrapLaunch(m({ remoteDir: '/srv/app' }), 'claude --model x', 'a1')
    expect(cmd).toContain('ssh -tt')
    expect(cmd).toContain('sh -c')
    expect(cmd).not.toContain('tmux')
    // the inner command is base64-encoded between the two shells; decode it back
    const b64 = cmd.match(/printf %s ([A-Za-z0-9+/=]+) /)?.[1]
    expect(atob(b64!)).toBe(`cd '/srv/app' && claude --model x`)
  })
  it('a detached machine session runs inside an attach-or-create tmux session', () => {
    const cmd = wrapLaunch(m({ remoteDir: '/srv' }), 'claude', 'a1', undefined, true)
    expect(cmd).toContain('ssh -tt')
    expect(cmd).toContain('tmux new-session -A -s yaam-a1')
  })
  it('omits the cd when no remote dir is set', () => {
    const b64 = wrapLaunch(m(), 'htop', 'a1').match(/printf %s ([A-Za-z0-9+/=]+) /)?.[1]
    expect(atob(b64!)).toBe('htop')
  })
  it('uses the session cwd over the machine default (terminal must match Files/Git)', () => {
    const b64 = wrapLaunch(m({ remoteDir: '/def' }), 'claude', 'a1', '/repo-b').match(/printf %s ([A-Za-z0-9+/=]+) /)?.[1]
    expect(atob(b64!)).toBe(`cd '/repo-b' && claude`)
  })
  it('expands a home-relative cwd on the remote host', () => {
    const b64 = wrapLaunch(m({ remoteDir: '~/work' }), 'claude', 'a1').match(/printf %s ([A-Za-z0-9+/=]+) /)?.[1]
    expect(atob(b64!)).toBe(`cd "$HOME"/'work' && claude`)
  })
  it('kill targets the same tmux session over batch ssh', () => {
    const k = killRemote(m(), 'a1')
    expect(k).toContain('BatchMode=yes')
    expect(k).toContain(`tmux kill-session -t yaam-a1`)
  })
})

describe('testCommand', () => {
  it('probes reachability, tmux, base64 -d, git, and the working dir over batch ssh', () => {
    const t = testCommand(m({ remoteDir: '/srv' }))
    expect(t).toContain('BatchMode=yes')
    expect(t).toContain('tmux -V')
    expect(t).toContain('base64 -d')
    expect(t).toContain('command -v git')
    expect(t).toContain('command -v bwrap')
    expect(t).toContain('bwrap --ro-bind / /')
    expect(t).toContain(`'/srv'`)
  })
})

describe('findMachine', () => {
  it('resolves by id, tolerates undefined', () => {
    const list = [m({ id: 'x' }), m({ id: 'y' })]
    expect(findMachine(list, 'y')?.id).toBe('y')
    expect(findMachine(list, undefined)).toBeUndefined()
    expect(findMachine(undefined, 'x')).toBeUndefined()
  })
})

describe('remoteSessionProbe', () => {
  it('finds codex rollout files newer than the launch, newest first, over the shared connection', () => {
    const cmd = remoteSessionProbe(m({ id: 'a1' }), 'a1', 1_700_000_000.9)
    expect(cmd).toContain('$HOME/.codex/sessions')
    expect(cmd).toContain('rollout-*.jsonl')
    // epoch is floored, `-newermt @<sec>` works on GNU + BSD find
    expect(cmd).toContain('-newermt @1700000000')
    expect(cmd).toContain('-exec ls -t {} +')
    // reuses the terminal session's ControlMaster (batch, not interactive)
    expect(cmd).toContain('ControlMaster=auto')
    expect(cmd).not.toContain('-tt')
  })
})

describe('codexIdFromRolloutPath', () => {
  it('extracts the trailing 36-char UUID from a rollout filename', () => {
    const uuid = '22222222-2222-2222-2222-222222222222'
    expect(codexIdFromRolloutPath(`/home/u/.codex/sessions/2026/07/07/rollout-2026-07-07T10-05-00-${uuid}.jsonl`)).toBe(uuid)
  })
  it('ignores anything too short to carry a UUID', () => {
    expect(codexIdFromRolloutPath('rollout.jsonl')).toBeUndefined()
    expect(codexIdFromRolloutPath('')).toBeUndefined()
  })
})

describe('GUI agents over ssh', () => {
  it('pipes the agent through the remote login shell, no terminal', () => {
    const m = { id: 'm', label: 'box', host: 'box.lan', user: 'dev', port: 2222 } as Machine
    const cmd = wrapAcpRemote(m, 'claude-agent-acp', 'a1', '~/proj')
    expect(cmd).toMatch(/^ssh -o BatchMode=yes -o ConnectTimeout=8 -p 2222 /)
    expect(cmd).not.toContain('-tt')
    expect(cmd).toContain("'dev@box.lan'")
    const b64 = /printf %s (\S+) \| base64 -d/.exec(cmd)![1]
    expect(atob(b64)).toBe(`cd "$HOME"/'proj' && exec claude-agent-acp`)
    expect(cmd).toContain('${SHELL:-/bin/sh}" -lc')
  })

  it('runs a sandbox wrap as a group, since the wrap execs the agent itself', () => {
    const m = { id: 'm', label: 'box', host: 'box.lan', user: 'dev' } as Machine
    const cmd = wrapAcpRemote(m, 'set -- bwrap; exec "$@" sh -c agent', 'a1', '/srv/app', true)
    const b64 = /printf %s (\S+) \| base64 -d/.exec(cmd)![1]
    expect(atob(b64)).toBe(`cd '/srv/app' && { set -- bwrap; exec "$@" sh -c agent; }`)
  })
})
