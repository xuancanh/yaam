import { SESSION_RUNTIME_KEYS, type Agent, type ArchivedWorkspace, type SessionRecord } from './entities'

// Both session files and whole-workspace archives cross the same privacy boundary.
export function sessionRecord(a: Agent): SessionRecord {
  const durable = { ...a } as Partial<Agent>
  for (const k of SESSION_RUNTIME_KEYS) delete durable[k]
  if (a.acpFeed) durable.acpFeed = a.acpFeed.filter(item => item.kind !== 'thought')
    .map(item => item.kind === 'tool' ? { ...item, detail: undefined } : item)
  return { ...(durable as SessionRecord), log: (a.log ?? []).slice(-200) }
}

export function pausedSession(a: Agent): Agent {
  return { ...sessionRecord(a), status: 'idle', responding: false }
}

export function pausedArchive(entry: ArchivedWorkspace): ArchivedWorkspace {
  return { ...entry, agents: (entry.agents ?? []).map(pausedSession) }
}
