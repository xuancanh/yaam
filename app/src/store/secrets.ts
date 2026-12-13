// Credential handling for persistence: which fields are secret, how to redact
// them from the on-disk state, and how to restore them. Secrets live in the OS
// keychain (see domains/secrets.rs); the plaintext state file only keeps
// non-secret data. Redaction is conditional on the secret being confirmed in
// the keychain, so a keychain failure degrades to plaintext rather than losing
// the credential.
import type { AppState, MainPartition } from '../core/types'

export interface SecretEntry {
  /** opaque keychain account id */
  account: string
  /** current in-memory value (may be empty) */
  value: string
}

/** Every credential-bearing field in the state, as keychain entries. */
export function secretEntries(s: AppState): SecretEntry[] {
  const out: SecretEntry[] = [
    { account: 'master.apiKey', value: s.settings.apiKey ?? '' },
    { account: 'github.token', value: s.settings.githubToken ?? '' },
    { account: 'remote.urlToken', value: s.settings.remoteToken ?? '' },
  ]
  for (const d of s.settings.remoteDevices ?? []) {
    out.push({ account: `remote.device.${d.id}.token`, value: d.token ?? '' })
  }
  for (const t of s.chatAgentTypes ?? []) out.push({ account: `chat.${t.id}.apiKey`, value: t.apiKey ?? '' })
  for (const m of s.mcpServers ?? []) {
    out.push({ account: 'mcp.' + m.id + '.headers', value: m.headers ?? '' })
    out.push({ account: 'mcp.' + m.id + '.env', value: m.env ?? '' })
  }
  for (const p of s.settings.brainProfiles ?? []) out.push({ account: `brain.${p.id}.apiKey`, value: p.apiKey ?? '' })
  return out
}

/** Blank the secret fields whose account is confirmed in the keychain, so the
 *  plaintext file never holds a credential we've safely stored elsewhere. */
export function redactSecrets(main: MainPartition, keychainReady: Set<string>): MainPartition {
  const red = { ...main }
  if (keychainReady.has('master.apiKey') && red.settings) {
    red.settings = { ...red.settings, apiKey: '' }
  }
  if (keychainReady.has('github.token') && red.settings) {
    red.settings = { ...red.settings, githubToken: '' }
  }
  if (keychainReady.has('remote.urlToken') && red.settings) {
    red.settings = { ...red.settings, remoteToken: '' }
  }
  if (red.settings?.remoteDevices?.length) {
    red.settings = {
      ...red.settings,
      remoteDevices: red.settings.remoteDevices.map(d =>
        keychainReady.has(`remote.device.${d.id}.token`) ? { ...d, token: '' } : d),
    }
  }
  if (red.chatAgentTypes) {
    red.chatAgentTypes = red.chatAgentTypes.map(t =>
      keychainReady.has(`chat.${t.id}.apiKey`) ? { ...t, apiKey: '' } : t)
  }
  if (red.mcpServers) {
    red.mcpServers = red.mcpServers.map(m => ({
      ...m,
      ...(keychainReady.has('mcp.' + m.id + '.headers') ? { headers: '', storedHeaders: true } : {}),
      ...(keychainReady.has('mcp.' + m.id + '.env') ? { env: '', storedEnv: true } : {}),
    }))
  }
  if (red.settings?.brainProfiles?.length) {
    red.settings = {
      ...red.settings,
      brainProfiles: red.settings.brainProfiles.map(p =>
        keychainReady.has(`brain.${p.id}.apiKey`) ? { ...p, apiKey: '' } : p),
    }
  }
  return red
}

/** Apply resolved keychain values back onto state (only where currently empty,
 *  so legacy plaintext still present in the loaded file is never overwritten). */
export function applyResolvedSecrets(s: AppState, resolved: Record<string, string>): AppState {
  const next = { ...s }
  const master = resolved['master.apiKey']
  if (master && !next.settings.apiKey) next.settings = { ...next.settings, apiKey: master }
  const gh = resolved['github.token']
  if (gh && !next.settings.githubToken) next.settings = { ...next.settings, githubToken: gh }
  const remote = resolved['remote.urlToken']
  if (remote && !next.settings.remoteToken) next.settings = { ...next.settings, remoteToken: remote }
  if (next.settings.remoteDevices?.length) {
    next.settings = {
      ...next.settings,
      remoteDevices: next.settings.remoteDevices.map(d => {
        const value = resolved[`remote.device.${d.id}.token`]
        return value && !d.token ? { ...d, token: value } : d
      }),
    }
  }
  next.chatAgentTypes = (next.chatAgentTypes ?? []).map(t => {
    const v = resolved[`chat.${t.id}.apiKey`]
    return v && !t.apiKey ? { ...t, apiKey: v } : t
  })
  next.mcpServers = (next.mcpServers ?? []).map(m => {
    const headers = resolved['mcp.' + m.id + '.headers']
    const env = resolved['mcp.' + m.id + '.env']
    return {
      ...m,
      ...(headers && !m.headers ? { headers, storedHeaders: undefined } : {}),
      ...(env && !m.env ? { env, storedEnv: undefined } : {}),
    }
  })
  if (next.settings.brainProfiles?.length) {
    next.settings = {
      ...next.settings,
      brainProfiles: next.settings.brainProfiles.map(p => {
        const v = resolved[`brain.${p.id}.apiKey`]
        return v && !p.apiKey ? { ...p, apiKey: v } : p
      }),
    }
  }
  return next
}
