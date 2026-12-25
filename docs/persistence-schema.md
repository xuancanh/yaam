# Persistence schema and lifecycle

## Storage model

YAAM keeps one logical Zustand `AppState`, but persists it as a low-churn main
partition plus one file per agent/session. The compatibility names are fixed:
the main file is `conductor-state.json` under the app data directory and the
service identifier remains `dev.yaam.conductor`.

| Partition | Native path | Selector | Contents |
| --- | --- | --- | --- |
| Main | `conductor-state.json` (+ `.bak`) | `selectMainState` | settings, workspaces, scoped slices, archived workspaces, tasks, schedules, templates, addons, chat memory, durable agents, Master history, activity/notifications |
| Session | `sessions/<id>.json` (+ `.bak`) | `selectSession` | one agent's durable record and a capped log tail |
| GUI thread history | `sessions/<id>.history.jsonl` | `createThreadHistory` | older items of a GUI thread's feed, one JSON object per line |
| Legacy named | `<name>.json` (+ `.bak`) | compatibility loader | older `sessions` partition and pre-split snapshots |

`SCHEMA_VERSION` is currently `1`. Hydration is intentionally field-defensive,
so additive fields usually do not require a version bump; a bump is reserved
for a shape change that the migration code must distinguish explicitly.

## What is persisted

`selectMainState` excludes the `agents` array and includes:

- tasks, cron schedules, templates, tools, agent/chat types, MCP servers
  (without runtime tool counts and errors), skills and registries;
- workspaces, active workspace, `workspaceData`, archived workspaces (their
  sessions stored paused), tab groups, active group, and minimized ids;
- addons and addon storage;
- shared chat memory, durable-agent profiles, assistant memory, harness log
  (newest 200);
- Master messages (newest 60), activity events (60), and notifications (30).
  Background workspace slices in `workspaceData` are trimmed to the same caps.

`selectSession` writes `sessionRecord(agent)`: the agent minus the runtime keys
in `SESSION_RUNTIME_KEYS` (`status`, `escReason`, `responding`, `suggestions`,
`chatActivity`, `acpLive`), plus the last 200 log entries. GUI thread feeds
(`acpFeed`) drop thinking items, and tool items lose their output, diffs and
progress; paths and line counts stay. The record also carries the session's run
ledger (`runs`, newest 100 asks) and user flags such as `ignoreNeeds`.
Hydration restores a session as idle; the runtime then reattaches a still-live
PTY, reconnects a GUI thread that was open (`acpWasOpen`), or prints a relaunch
marker.

A GUI thread keeps only its newest feed items in state. Items that fall off the
front are appended to `sessions/<id>.history.jsonl` with the same privacy
filter and paged back in on scroll (`thread_history_*` commands, Rust
`thread_history.rs`). Only the main window appends. Each file is created
`0600` and stops growing at 256 MB. At boot, files for ids that are neither
live sessions nor sessions inside an archived workspace are pruned; deleting a
session removes its history unless its workspace is being archived.

Session and task `history` arrays are nested durable fields and are capped at
200 entries by the activity writer. A task-linked event is materialized in both
the per-session partition and the task's main/workspace partition using the same
event id. This preserves task history after a session is deleted and makes both
views cheap to render. The two partitions are independently debounced, so the
copies are convergent audit views rather than a cross-file transaction log; no
security or authorization decision may depend on their presence.

Runtime-only state includes PTY/xterm objects, provider histories, timers,
queues, abort controllers, pending approval promises, `detachedWorkspaces`,
keychain readiness, search indexes, the per-session flow ring
(`session-flow.ts`), structured-signal coverage, and OSC-reported progress
percentages.

## Hydration and migrations

`loadSnapshot()` loads the main file and session directory concurrently. If the
main JSON is invalid, it retries the `.bak`; unreadable individual session
files are skipped. If no split session files exist, it falls back to the legacy
`sessions.json` partition and then agents embedded in the old main snapshot.

`buildHydration()` then:

- seeds missing fields from the current `seedState()`;
- validates workspaces and active workspace;
- migrates removed board columns and legacy Personas;
- drops unknown, duplicate, or chat ids from tab groups;
- preserves the current one-to-six pane cap and clamps active panes;
- restores interrupted chats with a visible marker and marks running chat
  turns stopped;
- marks pending Master GUI delegations interrupted and expires unresolved GUI
  approval requests;
- resets restored process status to idle and returns the sessions requiring
  terminal reattachment.

If loading fails (for example the main file and its backup are both
unreadable), hydration copies them aside as
`conductor-state.unreadable-<ms>.json` (and `.bak`) before saves are enabled,
boots fresh with `bootStatus: 'failed'`, and says where the copy went. If the
copy fails, saving stays off for that run.

Satellites run the same defensive state hydration but pass
`resolveSecrets: false`; only the main window reads missing credentials from
the OS keychain.

## Save pipeline

The main persistence runtime subscribes directly to Zustand, not through React.
After hydration calls `markReady()`, changes arm independent writers:

- main partition: debounced by about 800 ms with a 4 s maximum wait; an
  unchanged serialized blob is not rewritten;
- existing session changes: debounced by about 800 ms with a 4 s maximum wait,
  identity- and JSON-diffed; failures back off from 800 ms to 30 s for up to
  five attempts;
- added/removed sessions: written immediately for structural durability;
- secrets: a changed credential marks the mirror dirty, and the next main
  write (including close and workspace archive) first syncs the keychain
  through one shared queue;
- browser fallback: best-effort `beforeunload` flush.

Native writes are serialized. Rust writes a unique temporary file,
flushes/syncs it, rotates the previous primary to `.bak`, and renames the temp
into place. The main file uses a full sync (`F_FULLFSYNC` on macOS); session
files use plain `fsync`. Main is capped at 64 MB and a session file at 16 MB.
Close is vetoed until the main runtime awaits a bounded flush.
Failed writes leave the affected session dirty or retain a deletion tombstone
so a later sweep retries instead of silently declaring success. A persistent
save failure shows a sticky banner until a write succeeds again.

## Secret mirror

Credential fields are represented in memory by normal settings/profile values,
but `secretEntries()` maps them to opaque keychain accounts. The mirror tracks
exact account/value pairs and skips unchanged writes. New values are written to
the keychain before the main JSON is redacted; removed dynamic accounts are
deleted. If a keychain write fails, the value remains in plaintext state so the
user does not lose it silently, and the save error is surfaced.

## Adding a persisted field

Follow all six steps:

1. Add the field to `PersistedState` and `AppState`.
2. Seed it in `core/data.ts`.
3. Hydrate defensively with `p.field ?? s.field ?? <empty>`.
4. Add it to `selectMainState` or `selectSession`.
5. Add the field reference to the matching detector in `subscribe.ts`.
6. Add old-snapshot, round-trip, and deletion/retry tests; guard every read with
   `?? []` or `?? {}`.

Never persist runtime maps or rename the compatibility file/service names.
Changes that affect secret redaction also require keychain mirror and failure
tests, including a satellite boot case.
