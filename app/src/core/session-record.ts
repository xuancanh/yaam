import { SESSION_RUNTIME_KEYS, type AcpItem, type Agent, type ArchivedWorkspace, type SessionRecord } from './entities'

/** What of a GUI thread item is written to disk: no thinking, no tool output. */
export function durableFeedItem(item: AcpItem): AcpItem | undefined {
  if (item.kind === 'thought') return undefined
  // Output and diffs can carry file contents; paths and line counts stay.
  return item.kind === 'tool' ? { ...item, detail: undefined, diffs: undefined, progress: undefined } : item
}

// Session files, whole-workspace archives and thread history cross the same privacy boundary.
export function sessionRecord(a: Agent): SessionRecord {
  const durable = { ...a } as Partial<Agent>
  for (const k of SESSION_RUNTIME_KEYS) delete durable[k]
  if (a.acpFeed) durable.acpFeed = a.acpFeed.flatMap(item => durableFeedItem(item) ?? [])
  return { ...(durable as SessionRecord), log: (a.log ?? []).slice(-200) }
}

export function pausedSession(a: Agent): Agent {
  return { ...sessionRecord(a), status: 'idle', responding: false }
}

export function pausedArchive(entry: ArchivedWorkspace): ArchivedWorkspace {
  return { ...entry, agents: (entry.agents ?? []).map(pausedSession) }
}
