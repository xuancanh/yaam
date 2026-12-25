# Communication protocols and wire data

## Scope

YAAM has several intentionally narrow transports. Product state stays in the
frontend; native processes and network peers exchange bounded messages through
typed adapters. This document is the wire-level reference for contributors
changing a payload, event name, or framing rule.

## Transport map

| Link | Transport | Direction | Payload/framing |
| --- | --- | --- | --- |
| React/runtime ↔ Rust | Tauri `invoke` | request/response | JSON arguments/results, command names in `lib.rs` |
| Rust PTY → webviews | Tauri events | push | `session-data` base64 bytes; `session-exit` JSON |
| Rust agent bridges → webviews | Tauri events | push | `acp-event`, `agent-hook`, `transcript-lines`, `opencode-event`, `mcp-serve-call` JSON |
| Rust filesystem watcher → webview | Tauri event | push | `fs-change` bounded path batch |
| Main ↔ satellite | Tauri events | push | `ws:handoff` live snapshot; `ws:sync` / `ws:reattach` workspace slice payload |
| Agent CLI → YAAM | loopback HTTP | request/response | hook POSTs, MCP JSON-RPC, `yaam` CLI `/rpc` (token-gated) |
| Agent → YAAM, in band | PTY byte stream | push | OSC 7501 status and signed OSC 7577 resume reports |
| Rust ↔ GUI thread agent | newline-delimited JSON-RPC over stdio | bidirectional | ACP, or the Codex app-server protocol |
| Desktop ↔ phone | WebSocket, with HTTP + SSE fallback | bidirectional via queue | JSON commands, snapshot and patch frames, binary PTY frames |
| Desktop → phone push service | Web Push (VAPID, aes128gcm) | push | encrypted lock-screen alerts |
| Detached host ↔ attach client | Unix socket frames | bidirectional | one-byte type + little-endian u32 length + payload |
| ACP host ↔ attach | Unix socket | bidirectional | the agent's stdio lines, relayed unchanged |
| Rust ↔ stdio MCP child | newline-delimited JSON-RPC | bidirectional | one JSON object per line |
| Frontend ↔ provider | HTTPS | request/stream | Anthropic Messages or OpenAI-compatible SSE |

All transports are adapters, not alternate state stores. A received command is
validated, authorized at the appropriate frontend layer, and applied through
normal actions.

## Tauri invoke and events

The command names and argument shapes are registered in
`app/src-tauri/src/lib.rs`; `core/native.ts` and
`infrastructure/native/*` provide the frontend adapters. Rust serializes with
serde. The frontend uses camelCase TypeScript objects while the Tauri argument
keys match the generated command bindings (for example
`spawn_session({ id, command, cwd, rows, cols })`).

### PTY events

```json
// event: session-data
{ "id": "agent-id", "data": "<base64 raw PTY bytes>" }

// event: session-exit
{ "id": "agent-id", "code": 0 }
```

`session-data` is binary-safe: the frontend decodes base64 to `Uint8Array` and
writes bytes to xterm. No terminal text or scrollback is replayed into a live
PTY after reload; a repaint resize is used instead. Exit `code` may be null.
GUI thread agents emit the same `session-exit` when their child exits, with an
extra `connection` field so a stale connection's exit cannot end a newer one.

### Agent events

| Event | Payload | Source |
| --- | --- | --- |
| `acp-event` | `{ agent, kind, ... }`; kinds include `ready`, `prompt`, `update`, `permission`, `question`, `answered`, `response`, `error`, `config`, `window` | `domains/acp.rs`, ACP and Codex app-server threads |
| `agent-hook` | `{ agent, payload }`, the CLI's hook JSON unchanged | hook listener `/hook` |
| `transcript-lines` | `{ agent, lines, backfill? }`, complete JSONL lines oldest first | `domains/transcript.rs` tailer |
| `opencode-event` | `{ agent, payload }` from the OpenCode server's `GET /event` SSE | `domains/opencode.rs` |
| `mcp-serve-call` | `{ callId, agent, name, arguments }`, answered by `mcp_serve_respond` | hook listener `/mcp` and `/rpc` |

`hook-signals.ts` maps hook payloads to `turn-start` (with the prompt),
`activity` (tool, pre/post phase, input, call id, error), `needs`, `turn-end`
(with the last reply) and `session-end`. The session-flow ring and run ledger
read those fields; attention reads `needs` and the turn boundaries.

### Watch and close events

`fs-change` carries a bounded/coalesced envelope for a watched root:

```ts
{ root: string; paths: string[] }
```

`root` is the canonical watcher key and `paths` are sorted/deduplicated visible
paths (`.git` and `node_modules` churn is dropped). The Files pane refreshes the
affected tree; browser builds use polling.
`close-requested` carries the Tauri window label as a string. Rust broadcasts
it after vetoing the OS close; the matching window flushes and then destroys
itself.

### Workspace window events

```ts
interface WsSyncPayload {
  workspaceId: string
  data: WorkspaceData // serialized as JSON/unknown at the bridge
  agents: Agent[]      // only sessions owned by this workspace
  terminals?: TerminalHandoff // final handoff only: in-flight GUI terminal streams
}
```

`ws:sync` is satellite → main, debounced (1.5 s, 5 s maximum wait).
`ws:reattach` has the same shape and is the final handoff before a satellite
closes; a payload with only `workspaceId` means the satellite never received
its snapshot and main keeps its own copy. `ws:handoff` is main → satellite and
carries the live workspace snapshot the satellite waits for before it shows
anything. Both directions cut over at a `window` boundary that
`acp_window_boundary` inserts into the `acp-event` stream, so no GUI event is
lost or applied twice. Main merges the slice and remains the only durable
writer.

## Hook listener and local API

`domains/hooks.rs` binds `127.0.0.1` and records its port and token in
`~/.yaam/hook-listener.json` (owner-only; `hook-listener-dev.json` in debug
builds). Routes:

| Route | Auth | Wire behavior |
| --- | --- | --- |
| `POST /hook?token=&agent=` | query token | CLI hook body (Claude Code, Kiro); re-emitted as `agent-hook`, answered `{}` so the CLI proceeds unchanged |
| `POST /mcp?token=&agent=` | query token | streamable-HTTP MCP: `initialize`, `ping` and `tools/list` answered in Rust; `tools/call` round-trips to the frontend |
| `POST /rpc` | `Authorization: Bearer` | `{tool, arguments, session}` from the `yaam` CLI; `tool: "schema"` lists every tool |

MCP and `/rpc` share one frontend dispatcher (`domains/session/mcp-serve.ts`).
Peer tools are listed only while Settings allows sessions to coordinate each
other. A call the frontend does not answer in time returns an error result. See
[Agents driving YAAM](agent-api.md) for the tools and OSC report formats.

## Mobile companion HTTP protocol

The server listens on the configured port (8712 by default). Every API route
uses the URL token query `t`. Pairing routes require only `t`; state, command, RPC,
stream, terminal, upload, push and presence routes also require the
paired-device token query `d`. Body-carrying routes check auth before reading
the body. Tokens are bearer credentials and must not be placed in referrers or
logs. The page, its code-split `/assets/*`, the service worker, manifest and
icons are static and served without tokens (gzip when accepted).

### WebSocket transport

The phone prefers one multiplexed socket, `GET /api/ws?t=&d=[&z=1]`. Client
text frames are JSON tagged by `type`: `cmd` (`{reqId, cmd: RemoteCommand}`,
acknowledged by `cmd_ack`), `term_sub` (`{id}`), `term_unsub`, `presence`
(`{v}`) and `ping`. Server frames:

- `snap` (full snapshot) on connect and whenever no patch from the previous
  version is available, otherwise `snap_patch` (only the changed top-level
  sections);
- `rpc_res` (`{id, json}`) for RPC commands sent on this socket;
- `term_reset` / `term_closed` (`{id}`) around a terminal subscription;
- `pong`, an application heartbeat sent with a protocol ping every 12 s; the
  socket closes after two intervals with no frame from the client;
- binary `0x01` frames: `[0x01][u8 id length][id][raw PTY bytes]`, no base64;
- binary `0x02` frames: gzip-compressed JSON text, used with `z=1` for text
  over 2 KB.

The writer has a bounded outbox with a 5 s per-frame timeout, so a slow link
never blocks incoming commands. A full outbox or lagged PTY broadcast pauses the
terminal and resubscribes to a fresh ring backlog once there is room, rather
than dropping bytes mid escape sequence. Revoking the device closes the socket.

### Endpoint reference

| Method/path | Auth | Wire behavior |
| --- | --- | --- |
| `GET /api/ping?t=` | URL token | `{ "ok": true }` preflight |
| `POST /api/pair/request?t=` | URL token | body `{device_id,name}`; returns `pending` or `already-paired` |
| `GET /api/pair/status?t=&device=` | URL token | `{status:"pending"\|"unknown"}` or `{status:"paired",token}` |
| `GET /api/ws?t=&d=` | both | WebSocket transport above |
| `GET /api/state?t=&d=` | both | latest `RemoteSnapshot` JSON, or `{}` before first publish |
| `GET /api/stream?t=&d=` | both | SSE fallback: `data:` events containing the full snapshot on each publish |
| `GET /api/term?t=&d=&id=` | both | SSE fallback: base64 PTY bytes, ring backlog first (128 KB, prefixed with the DEC modes such as alternate screen and mouse tracking that were trimmed off its front), then live chunks |
| `POST /api/command?t=&d=` | both | body `RemoteCommand`; queues it for desktop polling |
| `GET /api/rpc?t=&d=&id=[&wait=]` | both | `{ready:false}` or consumes `{ready:true,json:<answer>}`; `wait` holds the request open for the answer |
| `POST /api/upload?t=&d=` | both | raw JPEG/PNG/WebP/GIF body (12 MB max); returns a server-chosen desktop path; newest 40 kept |
| `GET /api/push/key?t=&d=` | both | VAPID public key and this device's subscription |
| `POST /api/push/subscribe`, `/api/push/unsubscribe` | both | store or drop the device's Web Push subscription (`~/.yaam/remote-push.json`) |
| `GET /api/presence?t=&d=&v=` | both | `v=1` marks the companion on screen, `0` hidden; `204` |

The server returns `403` for failed auth, `400` for malformed/oversized
commands, `415` for a non-image upload, `429` when pending pairs or the command
queue is full, and `404` for a terminal that is not in the published snapshot
or has no live tap. Responses carry no-store, no-referrer, nosniff,
anti-framing headers and a restrictive CSP.

### RemoteCommand

```ts
interface RemoteCommand {
  kind: string       // allowlisted command kind
  id: string         // task/chat/session/request id
  agent_id?: string  // target chat/session where applicable
  text?: string      // message, input, or RPC JSON
  ok?: boolean       // approval/answer decision
  cid?: string       // client id; a repeat of a recent one is acknowledged, not queued again
}
```

The server sets the authenticated device id on each queued command; a
`device_id` in client JSON is never trusted. Fixed-byte `session_key` presses
for a published session are written to the PTY directly in Rust, without a
desktop round trip.

Allowlisted kinds include `master_send`, `chat_send`, `chat_new`, `chat_reply`,
`chat_rate`, `task_chat`, `task_start`, `session_input`, `session_key`,
`session_scroll` (a phone drag over a full-screen TUI: a signed line count the
desktop encodes as mouse-wheel reports or arrow keys, as its own xterm would),
`session_click` (a phone tap on a mouse-reporting TUI: `{col,row}`, 1-based,
sent as a left press and release in the app's mouse protocol), `session_focus`,
`session_blur`, `session_watch` / `session_unwatch` (include a terminal
session's flow timeline in snapshots while a phone has it open),
`prompt_answer`, `prompt_approve`, `prompt_deny`, `session_stop`,
`session_resume`, `approve_master`, `approve_chat`, `workspace_switch`, and
`rpc_fs_list`, `rpc_fs_read`, `rpc_fs_b64`, `rpc_git_status`, `rpc_git_diff`,
`rpc_gui` (a GUI thread action: send, steer, interrupt, cancel, answer,
configure or review comments)
and `rpc_gui_history` (a page of a thread's older items). The queue caps at 128
commands; kind/id/agent fields and text (128 KB) have independent byte limits.

### RemoteSnapshot

The desktop publishes one bounded JSON object scoped to the active workspace:

```ts
interface RemoteSnapshot {
  ts: number
  workspace: string
  workspaceId: string
  workspaces: { id: string; name: string; windowed?: boolean }[]
  sessions: SessionWire[]
  tasks: TaskWire[]
  durables: DurableWire[]
  chats: ChatWire[]
  master: { busy: boolean; brain: boolean; msgs: RemoteMsg[] }
  approvals: RemoteApproval[]
}
```

Session terminal serialization is special: only a phone-focused session gets a
serialized xterm buffer in the snapshot. Live focus uses a WebSocket terminal
subscription (or `/api/term`); ordinary
snapshot publishes keep other `term` values empty. Message text, task count,
screen lines, and response stores are capped. The snapshot is a view model, not
a persistence format, and fields may be added compatibly with defensive mobile
parsing.

## Detached host frame protocol

Detached sessions run a separate `--yaam-host` process. The Unix socket frame is:

```
[type: u8][length: little-endian u32][payload: length bytes]
```

`DATA` frames carry raw PTY bytes in either direction: host → attach streams
output, while attach → host forwards user input. The attach client sends
`RESIZE` frames containing four little-endian `u16` bytes (`rows`, then `cols`)
and `KILL` to stop the host. Payload and frame lengths are bounded before
allocation. A reconnect receives the host's bounded output ring, then live
frames; no application JSON is mixed into the PTY byte stream.

The ACP host (`--yaam-acp-host`) uses no frames: the attach process relays the
agent's newline-delimited JSON-RPC between its own stdio and the host socket.
The newest attach replaces the previous one and first receives what the agent
wrote while nobody was attached (up to 8 MB).

## GUI thread wire format

`acp_start` speaks newline-delimited JSON-RPC 2.0 to the agent's stdio. For ACP,
YAAM is the client: `initialize`, `session/new` (or `session/load` to replay a
past conversation), then `session/prompt`, and it answers the agent's
`session/request_permission`. Client methods YAAM does not advertise (`fs/*`,
`terminal/*`) get method-not-found. Direct Codex uses the Codex app-server
protocol instead (`turn/start` acknowledges, `turn/completed` ends the turn).
Both are normalized in Rust into the same `acp-event` kinds. Agent stderr is
drained and discarded because it can contain credentials.

## MCP and provider wire formats

Local stdio MCP uses one newline-delimited JSON-RPC object per line. The client
performs `initialize`, sends `notifications/initialized`, lists tools, and
serializes calls per server. Interleaved notifications are consumed without
stealing a request response; line, record, queue, and result sizes are capped.

The LLM client normalizes two provider protocols: Anthropic Messages and
OpenAI-compatible chat completions. Both may stream SSE deltas; adapters emit a
common internal sequence of text, thinking, tool-call, stop-reason, and
incomplete-argument events. Bedrock uses the same internal shape but may fall
back to a bounded buffered response.

## Compatibility rules

- Treat unknown JSON fields as ignorable and missing optional fields as empty.
- Never change event names, token query names, compatibility state filenames,
  WebSocket frame tags, or detached frame ordering without a migration path.
- Add size limits before parsing or allocating untrusted lengths.
- Keep raw terminal bytes binary-safe; do not convert PTY data to JSON text.
- Add a wire fixture/regression test whenever a command kind, event payload, or
  remote snapshot field changes.
