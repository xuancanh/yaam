# Rust backend domain implementation

## Backend role

The Rust/Tauri process is YAAM's privileged host. It does not own product
workflow state; it owns capabilities that require native access or should not be
implemented in the webview:

- live PTYs, detached hosts, and process lifecycle;
- GUI agent connections (ACP over stdio, the Codex app-server) and their
  history files;
- filesystem, text search, git, worktree, and GitHub (`gh`) access;
- bounded one-shot command execution;
- durable files and OS credentials;
- stdio MCP child processes;
- structured session sensing: the loopback hook/MCP/CLI listener, transcript
  tails, OpenCode events, and OSC resume reports;
- embedded chat search;
- AWS Bedrock authentication and invocation;
- keep-awake power assertions;
- the mobile-companion server (axum).

Each module under `src-tauri/src/domains` keeps managed state, domain logic,
Tauri command handlers, and tests together.

## Composition root

`lib.rs` builds the Tauri application, installs the dialog, notification, HTTP,
updater, and process plugins, registers managed state and the `yaampreview`
URI scheme, registers every command, and coordinates close flushing.

Managed process-wide states are:

- `SessionManager`: live PTYs keyed by session id;
- `AcpManager`: live GUI agent connections (ACP or Codex app-server) keyed by
  session id;
- `McpManager`: live stdio MCP processes keyed by server id;
- `HookListener`: the loopback hook/MCP/CLI listener (port, token, pending
  tool calls);
- `TranscriptManager` and `OpencodeManager`: per-session transcript tails and
  OpenCode event clients;
- `WatchManager`: recursive file-pane watchers;
- `ChatSearchState`: optional in-memory Tantivy engine;
- `BedrockState`: cached AWS clients keyed by credential configuration;
- `PowerState`: the keep-awake assertion;
- `PreviewStore`: transient rich-preview payloads;
- `RemoteManager`: the optional mobile-companion axum server: URL token,
  paired devices, pending pairing requests, latest published snapshot, and
  queued commands.

On `CloseRequested`, Rust prevents the close and emits `close-requested` with
the window's label. Each window compares the label to its own; the closing one
flushes state and explicitly destroys itself, avoiding an unawaitable webview
teardown write.

`main.rs` dispatches helper invocations of the same binary before Tauri boots:
`--yaam-check-write-sandbox`, the detached terminal host/attach
(`--yaam-host`/`--yaam-attach`), the GUI-thread host/attach
(`--yaam-acp-host`/`--yaam-acp-attach`), and the `yaam` CLI (`--yaam-cli`).

`setup.rs` writes the `~/.yaam/bin/yaam` CLI shim, sets the keychain service to
the app identifier, sets the macOS dock icon for the unbundled development
binary, starts the hook listener eagerly (reattached sessions need it before any
new spawn), and installs the debug logger. `util.rs` holds tilde expansion,
Claude project-dir lookup, the per-session environment (`YAAM_SESSION`, `yaam`
on `PATH`), the bounded subprocess runner used by git and worktree, and
pid-recycling-safe signalling.

## IPC command map

| Rust domain | Commands | Frontend adapter |
| --- | --- | --- |
| Session | `spawn_session`, `write_session`, `resize_session`, `kill_session`, `live_sessions`, `detect_cli_session` | `infrastructure/native/session.ts`, `SessionProcessPort` |
| GUI agents (ACP / Codex) | `acp_start`, `acp_prompt`, `acp_steer`, `acp_cancel`, `acp_stop`, `acp_model`, `acp_respond_permission`, `acp_answer_question`, `acp_rewind`, `acp_fork`, `acp_set_title`, `acp_list_sessions`, `acp_goal`, `acp_window_boundary`, `acp_task_stop`, `acp_background_stop`, `acp_child_history`, `acp_child_stop`, `acp_hosts_prune`, `gui_installed`, `gui_install` | `infrastructure/native/acp.ts`, `start-gui-agent.ts`, GUI pane |
| Thread history | `thread_history_append`, `thread_history_read`, `thread_history_search`, `thread_history_clear`, `thread_history_prune` | `infrastructure/native/thread-history.ts`, GUI thread paging/find |
| Git | `git_diff`, `git_status`, `git_file_diff`, `git_file_diff_side`, `git_stage`, `git_unstage`, `git_commit`, `git_snapshot`, `git_snapshot_diff` | `infrastructure/native/git.ts`, FilesPane/Drawer/GitWorkbench, last-turn and run diffs |
| GitHub | `github_pr`, `github_pr_create` | `infrastructure/native/github.ts`, PR card |
| Worktree | `worktree_create`, `worktree_diff`, `worktree_check`, `worktree_merge`, `worktree_remove` | `infrastructure/native/worktree.ts`, launch runtime + review surfaces |
| Filesystem | `list_dir`, `list_files_recursive`, `search_text`, `read_text_file`, `read_text_range`, `read_file_b64`, `write_text_file`, `create_dir`, `move_path`, `copy_path`, `delete_path`, `run_credential_command`, `exec_command` | `infrastructure/native/filesystem.ts`, chat/files/search/settings |
| State | `save_state`, `load_state`, `load_state_backup`, `preserve_state`, `save_partition`, `load_partition`, `save_session`, `remove_session`, `load_sessions` | persistence runtime/loaders |
| Sensing | `hooks_info`, `kiro_hooks_install`, `mcp_serve_respond`, `mcp_serve_set_peer_tools`, `cli_skill_status`, `cli_skill_install`, `osc_resume_verify`, `transcript_watch`, `transcript_unwatch`, `claude_transcript_exists`, `discover_sessions`, `free_port`, `opencode_watch`, `opencode_unwatch` | `infrastructure/native/{hooks,transcript,opencode}.ts`, session ports and launch, `mcp-serve.ts` |
| MCP | `mcp_stdio_start`, `mcp_stdio_request`, `mcp_stdio_notify`, `mcp_stdio_stop` | `core/mcp.ts` through native adapters |
| Search | `chat_search_reindex`, `chat_search_upsert`, `chat_search_remove`, `chat_search` | chat search indexer/view |
| Bedrock | `bedrock_invoke` | `llm/client.ts` through native adapter |
| Secrets | `secret_set`, `secret_get`, `secret_delete` | persistence secret mirror |
| Remote | `remote_start`, `remote_stop`, `remote_publish`, `remote_active`, `remote_take_commands`, `remote_wait_commands`, `remote_pending_pairs`, `remote_approve_pair`, `remote_deny_pair`, `remote_set_devices`, `remote_respond`, `remote_attachment`, `remote_push`, `remote_push_count` | `infrastructure/native/remote.ts`, `RemoteCompanion` |
| Detach | `detached_spawn`, `detached_list`, `detached_kill` | `infrastructure/native/detach.ts`, launch runtime + session actions |
| Sandbox | `sandbox_wrapper` | session/template launch runtime |
| Open/preview | `open_external`, `open_path`, `open_devtools`, `preview_stash`, `preview_clear`, `file_icon` | FilesPane/TerminalPane rich preview, native-open actions, Settings developer mode |
| Power | `keep_awake_set`, `keep_awake_active` | `infrastructure/native/power.ts`, `app/keep-awake.ts` |
| Watch | `watch_dir`, `unwatch_dir` | FilesPane native recursive watcher |

Tauri serializes command input/output with serde. The capability adapters in
`infrastructure/native/*` (most re-exported by the `core/native.ts` barrel)
perform any snake-case/camel-case conversion required by the frontend.

## Session domain (`domains/session.rs`)

### Managed state

`SessionManager` wraps a mutex-protected map of session id to:

- PTY master handle;
- PTY writer;
- child killer;
- child pid for graceful process-tree shutdown;
- generation number.

The generation prevents an exit thread from a stopped process from deleting or
reporting the handle of a newly resumed process using the same id.

### Spawn behavior

The domain opens a `portable-pty` pair with the requested/default dimensions.
There are two launch modes:

- Direct terminal mode resolves the selected shell through the login PATH and
  starts it with `-l -i`, setting `SHELL`.
- Command mode runs `/bin/sh -lc <command>` so quoting, operators, environment
  prefixes, and GUI-process PATH behavior work consistently.

Both set `TERM=xterm-256color`; an optional working directory is tilde-expanded
and must exist. Reusing an id shuts down the previous child before inserting the
replacement handle.

Remote-machine sessions need no backend change: the command the frontend hands
command mode is simply an `ssh …` client (a plain `sh -c` run, or `tmux
new-session -A …` when the session is detached), so the PTY is local while the
agent runs on the host. Their remote Files/Git reuse `exec_command` (below) to
run `ls`/`cat`/`git` over the same SSH connection.

On Unix, stop and id replacement send SIGTERM to the child and its process
group, then send SIGKILL after a two-second grace period on a background thread.
The grace period lets agent CLIs flush resume/session files. Non-Unix platforms
or children without a pid use the immediate portable-pty killer.

### I/O and events

One reader thread per session reads up to 8 KiB chunks into a bounded queue.
An emitter thread coalesces queued chunks (12 ms batching window while output
streams, up to 64 KiB per event), base64-encodes the raw PTY bytes, and emits
`session-data`; a bounded tap ring also feeds the remote `/api/term` stream. A
third thread waits for process exit, removes the matching generation, and emits
`session-exit` with an optional exit code.

Commands write and flush PTY input, resize the master (generating normal
terminal resize behavior), kill/remove a handle, and list live ids.

### CLI conversation-id detection

The domain scans known CLI stores for files created within 180 seconds of the
launch timestamp:

- Claude: the encoded project directory under `~/.claude/projects` (every
  non-alphanumeric cwd character becomes `-`, see `util::claude_project_dir`);
- Codex: recursive `~/.codex/sessions` JSONL files;
- OpenCode: recursive storage JSON files with `ses_` stems;
- Oh My Pi (`omp`): `~/.omp/agent/sessions/<dir>/<ts>_<id>.jsonl` (root
  follows `PI_CODING_AGENT_DIR`), matched on the session header's `cwd`.

Creation time is preferred over modification time. Already claimed ids are
excluded so concurrent sessions do not resolve to the same conversation.
Claude and Gemini don't need detection: YAAM mints their id at launch
(`--session-id`). PTY spawns (direct and detached hosts) strip the
`CLAUDECODE`/`CLAUDE_CODE_SESSION_ID`/... variables a parent Claude Code
session exports, so a YAAM started from a Claude terminal can't leak them.

### Tests

Tests cover direct/wrapped launch specifications, shell resolution and failure,
per-CLI id derivation, chronological selection, and duplicate exclusion.

## Filesystem and execution domain (`domains/fs.rs`)

### Path authorization

When a workspace `root` is supplied, `resolve_in_root` is the privileged scope
check. It canonicalizes the root, finds and canonicalizes the target's nearest
existing ancestor, rebuilds any nonexistent tail, and rejects targets outside
the canonical root. This prevents lexical traversal and symlink escapes for
operations that pass a root.

When no root is supplied, access is treated as trusted user-driven access and
only expands a leading tilde.

### File operations

Every file-pane command runs on the blocking pool so a large directory or read
never freezes the window.

- Directory listing returns folders first with case-insensitive ordering and
  fails past 10,000 entries.
- `list_files_recursive` (quick open) returns relative paths, skips noise
  directories, does not follow symlinked directories, and truncates at 20,000
  files instead of failing.
- Text read/write uses UTF-8 with a 16 MiB cap; write creates parent
  directories. `read_text_range` reads a line window.
- Binary read returns base64 and rejects files over the supplied/default 25 MiB
  limit.
- `create_dir`, `move_path`, `copy_path`, and `delete_path` always take a root,
  resolve both ends through `resolve_in_root`, and refuse to move or delete the
  root itself.

### Text search

`search_text` (the pane's Search panel) matches a literal or a regex (`regex`
crate, size-limited) line by line, with case-sensitive and whole-word options.
The walk stays inside the scoped path, never follows symlinks, skips `.git`,
`node_modules`, `target`, `dist`, `build`, `.next`, `.venv`, and `__pycache__`,
skips files over 2 MiB or with a NUL byte in their first 8 KiB, and scans at
most 20,000 files. Results default to 2,000 matches (clamped to 1..20,000) and
report `files_scanned` and `truncated`; long lines are clipped to about 240
characters around the match. Remote machine sessions run the same search with
`grep` over SSH from the frontend.

### Credential commands

User-configured credential export commands run through `/bin/sh -lc`. Non-zero
exit returns code and stderr; successful stdout is trimmed. This is an explicit
trusted configuration capability.

### One-shot command execution

`exec_command` runs `/bin/sh -lc` with optional cwd, null stdin, captured stdout
and stderr, and a timeout capped at five minutes. On Unix it creates a separate
process group and kills the group on timeout. Both output pipes drain on their
own threads to avoid pipe-buffer deadlock. Returned output is merged and capped
at 40,000 bytes, preserving the tail.

### Tests

Tests cover text round trips, directory ordering, recursive listing caps and
symlink handling, text search (literals, regex, skipped directories and binaries,
result caps, line clipping, bad patterns), credential output/error, merged
execution output, timeout enforcement, relative and new scoped paths,
traversal/absolute escape, symlinked file/directory escape, and missing roots.

### Native watch, open, and preview adapters

`domains/watch.rs` owns recursive native directory watchers. Each watched root
has a bounded/coalescing event stream; the frontend receives `fs-change` and
refreshes the affected explorer instead of polling. `unwatch_dir` tears down a
root when the pane unmounts. Browser builds use the frontend polling fallback.

`domains/open.rs` validates external `http(s)` URLs and local paths before
delegating to the platform opener, including reveal-in-Finder/Explorer and
open-in-Visual-Studio-Code modes. `domains/preview.rs` stores a bounded set of
transient HTML payloads behind the `yaampreview` custom URI scheme. The separate
origin lets rich office/HTML previews run their explicitly requested script or
network mode without weakening the main webview CSP; `preview_clear` releases
the payload when its viewer closes.

`domains/sandbox.rs` builds the platform-specific Seatbelt/bubblewrap command
prefix used by session launches. It validates writable roots and fails closed
when a requested policy cannot be enforced; see [Security model](security.md)
for the capability limits.

## Git domain (`domains/git.rs`)

The git domain shells out to the `git` executable in the session cwd:

- full working-tree diff against `HEAD`;
- repository root, current branch, plus porcelain status with the X/Y columns
  split out (staged index state vs worktree state) for the staging UI;
- zero-context diff for a specific path (gutter markers) and full-context
  per-side diffs (`--cached` for staged, plain for unstaged);
- staging operations for the git workbench: `git_stage` (`add`), `git_unstage`
  (`restore --staged`), and `git_commit` (rejects empty messages, returns
  git's summary line);
- working-tree snapshots: `git_snapshot` writes the whole tree (including
  untracked files) through a scratch index and returns a tree id without moving
  any ref; `git_snapshot_diff` diffs a snapshot against the tree now. Last-turn
  review and the run ledger's changed files use them.

Git subprocesses run under the shared wall-clock timeout and output cap in
`util.rs`. Porcelain parsing normalizes renamed destinations and quoted paths.
History rewrites remain out of scope.

`domains/github.rs` reads the current branch's pull request (`github_pr`) and
pushes the branch and opens a PR filled from its commits (`github_pr_create`)
through the user's own `gh` CLI in their login shell. The script is fixed and
inputs are positional, never interpolated.

Tests cover modified/staged/untracked parsing, rename destinations, and quoted
paths.

## Worktree domain (`domains/worktree.rs`)

Worktree isolation for sessions and board tasks. A working folder may be one
git repo **or a plain folder whose immediate subfolders are each their own
repo** (multi-repo workspace); both are mirrored under
`~/.yaam/worktrees/<slug>/`:

- `worktree_create` — one `git worktree add` (branch `yaam/<slug>`) per
  detected repo, recording each repo's fork ref; in multi-repo folders,
  non-repo entries (loose config files, docs) are symlinked so the workspace
  shape survives. Metadata lands in `.yaam-worktree.json`; the returned
  `workdir` is what the session uses as its cwd.
- `worktree_diff` — per-repo diff against the fork ref, with `git add -A -N`
  (intent-to-add) first so brand-new files appear.
- `worktree_check` (`worktree/preflight.rs`): a real three-way merge
  calculation per repo in an isolated index and object directory, including
  uncommitted and new worktree files; no refs move. It returns one line per
  repo (files to integrate, no conflicts detected) or an error naming the repo
  and the conflict, so the review surface can warn before merging.
- `worktree_merge` — per repo: stage + commit outstanding work on the
  isolation branch, skip repos with no commits ahead, verify the source
  checkout is still on the fork branch, then `merge --no-ff`; a conflict
  aborts the merge and reports per-repo results instead of leaving the source
  mid-merge.
- `worktree_remove` — `git worktree remove --force` per repo, optional branch
  deletion, then the mirror folder is removed.

`.yaam-worktree.json` lives INSIDE the worktree root — the agent's writable
cwd — so its `repo.source` paths are untrusted. Before any diff/merge/remove
acts on the metadata, `load_info` verifies each recorded source against git
ground truth (`rev-parse --git-common-dir` on the worktree and on the recorded
source, canonicalized and compared): a tampered source pointing at an
unrelated repo is refused outright, so an agent can never redirect a merge or
`branch -D` at a repo it shouldn't touch.

Tests run against real temporary git repositories: single-repo round trip
(isolate → edit → diff shows new files → merge back), multi-repo folders with
symlinked loose entries and per-repo skip/merge results, the tampered-metadata
refusal, and the no-repo error.

## State domain (`domains/state.rs`)

### Layout

All files live under Tauri's application-data directory:

- `conductor-state.json` for the main partition;
- arbitrary validated legacy/named partitions;
- `sessions/<id>.json` for each session;
- `sessions/<id>.history.jsonl` for a GUI thread's older items
  (`domains/thread_history.rs`, below).

`preserve_state` copies an unreadable main file and its backup aside as
`conductor-state.unreadable-<stamp>.json[.bak]` before the frontend starts
fresh, so a failed hydration never overwrites the user's data.
`remove_session` also deletes the session's thread history unless
`keep_draft` is set (an archived workspace keeps it).

The legacy `conductor` name and app identifier are intentionally preserved for
installed-state compatibility.

### Atomic writes and recovery

Names must be non-empty ASCII alphanumeric/hyphen/underscore stems, preventing
path traversal. Writes:

1. create a unique sibling temp file;
2. set Unix mode `0600`;
3. write and `sync_all`;
4. rotate the previous primary to `.bak`;
5. rename the temp file into place.

Main and named partition loads can fall back to backup. Session loading reads
primary JSON files and recovers orphaned backups only when a primary is absent.
Unreadable session files are skipped by the frontend loader.

Tests cover safe names, backup rotation/recovery, permissions, primary
preference, orphaned session backups, and missing session directories.

## MCP domain (`domains/mcp.rs`)

The Rust MCP domain implements only the stdio transport. Protocol semantics
remain in the frontend MCP client.

### Managed process

Each `Proc` owns a child, stdin pipe, and channel of complete stdout lines. Drop
kills and waits for the child. `McpManager` maps server ids to individually
mutex-protected processes so a slow request on one server does not lock every
server.

### Start and request behavior

Start executes the configured binary directly with arguments, environment, and
optional cwd. It augments PATH with common macOS CLI locations. stdout is read
line-by-line into a channel; stderr is logged.

A request writes newline-delimited JSON-RPC, extracts the request id, and waits
for the matching response line. Interleaved notifications/requests are skipped.
Timeout is clamped from one to 120 seconds. Requests serialize per server because
the process mutex is held through the response wait.

Notifications write without waiting. Stop drops the process. Starting an
existing id replaces and kills the old process.

Current protocol limitation: reverse/server-initiated requests such as
`roots/list` are not serviced.

Tests round-trip a fake server with an interleaved notification and verify
missing-server errors.

## Search domain (`domains/search.rs`)

The chat search domain holds an optional in-memory Tantivy engine. Reindexing
creates a new schema/index and replaces the previous engine atomically under a
mutex; after the initial full reindex, `chat_search_upsert` (replace by message
id) and `chat_search_remove` keep it current without a rebuild. Fields store chat id, message id, role, and searchable text. Each message
is truncated at a valid UTF-8 boundary to 20,000 bytes.

Search uses Tantivy's lenient query parser and returns scored top documents,
defaulting to 30 and capping at 100. The index is intentionally non-durable;
the frontend rebuilds it from persisted transcripts on load.

Tests cover search-before-index, metadata/limit behavior, replacement of old
documents, and Unicode-safe truncation.

## Bedrock domain (`domains/bedrock.rs`)

### Credentials

The domain supports:

- the standard AWS SDK chain, optionally with a profile;
- user credential-command JSON in AWS export, nested `Credentials`, camel-case,
  uppercase, epoch, and ISO expiry shapes;
- `AWS_*` environment assignment output.

Credential-command clients cache until five minutes before reported expiry; a
missing expiry defaults to one hour. Standard-chain clients rely on SDK refresh.

### Invocation and refresh

Clients are cached by region/profile/credential-command. InvokeModel receives a
model id and already constructed JSON body. Authentication-like errors may run
the configured refresh command, evict/rebuild the client, and retry once.
Non-authentication failures return immediately.

Tests cover accepted/rejected credential formats, seconds/milliseconds expiry,
and auth-error classification.

## Remote domain (`domains/remote.rs`)

The mobile-companion server, built on **axum** (dedicated thread running a
two-worker multi-thread tokio runtime; the listener is bound synchronously so port
conflicts surface to the caller, and `remote_stop` shuts down gracefully via a
oneshot; the bind retries briefly so a stop→start token change survives the
old listener's shutdown). `remote_start` accepts the frontend's persisted URL
token (minting one only when absent) and returns one connect URL per reachable
interface, classified via `if-addrs` (LAN private ranges, Tailscale's CGNAT
100.64/10, `wg*`/`utun*` for WireGuard/VPN).

Threat model: the transport is **plaintext HTTP over a trusted LAN only** —
anyone on the network path can read the URL token and device tokens off the
wire. Advertised connect URLs therefore exclude public-internet interfaces
whenever a private one (LAN/Tailscale/WireGuard/VPN) is available; when only
public interfaces exist they are still advertised (the server has to be
reachable) but `RemoteInfo.warning` is set and Settings renders it next to the
connect links. For exposure beyond the LAN, front the server with an encrypted
tunnel (the frontend's public-URL override, e.g. Cloudflare Tunnel / Tailscale
serve) rather than relying on a raw public address.

Routes:

- `GET /` and fallback: the embedded mobile app shell (`include_str!` of
  `remote-app.html`, served gzip-compressed when accepted);
- `GET /assets/{name}`: the code-split mobile bundle chunks, embedded at
  compile time from `remote-dist/assets` by `build.rs`. `npm run build:mobile`
  produces both;
- `GET /api/ws?t&d`: the multiplexed WebSocket transport (`remote_ws.rs`):
  snapshot deltas, binary PTY frames, commands, RPC answers, and presence over
  one socket, with a decoupled bounded writer so a slow link never blocks
  incoming keys; the HTTP/SSE routes below remain as the fallback;
- `GET /api/ping?t` — URL-token check before the pairing screen;
- `POST /api/pair/request?t` — queue a pairing request (device id validated,
  pending list capped at 5 and deduped);
- `GET /api/pair/status?t&device` — pending / paired. The minted device token
  is included EXACTLY ONCE: the first status read after the desktop approval
  that minted it (one-time claim, consumed on read). After that — and for any
  device hydrated from persisted settings — the answer is `paired` with no
  token, so the base URL token plus a guessable client-chosen device id can
  never recover a paired device's token;
- `GET /api/state?t&d` — the last published snapshot, verbatim;
- `GET /api/stream?t&d` — SSE: the snapshot pushed on every publish (watch
  channel bump);
- `GET /api/term?t&d&id` — SSE: one session's RAW terminal bytes, ring backlog
  first then live chunks from the session domain's PTY tap;
- `POST /api/command?t&d` — queue a `{ kind, id, agent_id, text, ok }` command
  (actions and `rpc_*` browsing requests alike);
- `GET /api/rpc?t&d&id` — pick up a desktop rpc answer (consumed on read,
  store capped; answered via the `remote_respond` command).
- `POST /api/upload?t&d` — raw image body (sniffed type, 12MB cap) saved to
  `~/.yaam/remote-uploads`; answers the absolute path. `remote_attachment`
  later reads an upload back for a phone-sent GUI prompt, only when it is a
  fresh (under 24 hours), non-symlinked, single-link JPEG/PNG/WebP file in
  that folder (4 MiB cap);
- `GET /api/push/key?t&d`, `POST /api/push/subscribe?t&d`,
  `POST /api/push/unsubscribe?t&d` — the VAPID public key and this device's
  Web Push subscription + preferences (`remote_push.rs`);
- `GET /api/presence?t&d&v` — "companion on screen" heartbeat; `remote_push`
  sends nothing while a phone reported itself visible in the last 25s;
- `GET /sw.js`, `/manifest.webmanifest`, `/icon.png`, `/icon-192.png`,
  `/icon-maskable.png`, `/apple-touch-icon.png` — public: the service worker
  (`remote-sw.js`: push alerts, plus a network-first app-shell cache so the
  installed app opens offline; `/api/*` is never cached), the install
  manifest, and its icons (`remote-assets/`).

Push: `remote_push(req)` encrypts one payload per subscribed device whose
preferences want its kind (`needs` | `done`) and POSTs it to that device's
push service; 404/410 answers drop the subscription. The frontend decides
WHAT to send (`domains/remote/push-events.ts` diffs alert keys on each
throttled publish, only while `remote_push_count() > 0`, and skips while the
desktop itself is focused and in use).

State and command routes require BOTH the URL token and a paired device token
(403 otherwise). Device tokens are minted only by `remote_approve_pair` —
i.e. an explicit user approval on the desktop — and the paired set is
re-hydrated from frontend settings via `remote_set_devices`, so revoking a
device in Settings locks it out. The server executes nothing and holds no
credentials; the frontend drains commands with `remote_take_commands` /
`remote_wait_commands` and applies them through normal conductor actions.
`remote_active` reports whether any phone is plausibly watching (a live
subscriber or an authenticated request in the last 15s); the desktop skips
snapshot serialization and publishing while it is false.

Terminal bytes are exposed separately from the JSON snapshot: `/api/term` sends
the bounded ring backlog followed by live PTY tap chunks. The frontend snapshot
builder serializes only the phone-focused session's terminal buffer, keeping
ordinary workspace updates small while preserving live terminal focus.

Tests cover the token/device auth matrix, the pairing flow end-to-end
(including the exactly-once token handout and that an already-claimed token is
never re-served), pending-list caps/dedup, interface classification, the
public-interface exclusion/warning in advertised URLs, rpc result gating, and
command serde.

## Detach domain (`domains/detach.rs`)

Detachable sessions. The binary's entry point dispatches on `--yaam-host` /
`--yaam-attach` before Tauri boots (`app_lib::detach_entry`). The host owns a
`portable-pty` pair running `/bin/sh -lc <cmd>`, a 200 KB output ring, and a
unix-socket accept loop serving one client at a time (client frames:
`[type u8][len u32][payload]` — DATA, RESIZE, KILL; server side is raw PTY
bytes with ring replay on connect). The attach client bridges its own
stdio/SIGWINCH to that socket and runs inside a normal app PTY session.

Commands: `detached_spawn` writes the spec (`~/.yaam/detached/<id>.json`),
launches the host with `setsid` + null stdio, waits for the socket, and
returns the attach command line; `detached_list` probes sockets and prunes
stale specs; `detached_kill` SIGTERMs the host's process group and removes
the files. The host records its pid into the spec at startup and deletes
socket + spec on child exit.

Tests cover frame round trips and a real end-to-end host: backlog replay,
stdin echo through the PTY, a second client reconnecting (the app-restart
case), and the kill frame.

## GUI agent domain (`domains/acp.rs`, `domains/acp/`, `domains/acp_host.rs`)

GUI threads ([Coding in Work](desktop-coding.md)) run the agent as a plain
child process with no PTY. `AcpManager` maps session ids to connections.

- `acp.rs` is the ACP client: newline-delimited JSON-RPC 2.0 over stdio,
  `initialize` → `session/new` (or `session/resume`/`session/load`) →
  `session/prompt`, plus answers to
  the agent's own requests (permission, questions). Inbound messages the
  frontend needs are forwarded as `acp-event`; client methods YAAM did not
  advertise (`fs/*`, `terminal/*`) are declined with method-not-found. Child exit
  emits the same `session-exit` event PTY sessions use. Commands cover prompt,
  mid-turn steer, cancel, model, rewind, fork, title, past-session listing,
  Codex goals, background task/subagent stop, and a subagent's history.
  `gui_installed`/`gui_install` probe for and npm-install a known adapter
  through the login shell, the executable passed positionally.
- `acp/codex.rs` speaks the Codex app-server protocol directly and normalizes
  its thread events into the same session updates; `acp/v2.rs` handles the
  ACP v2 preview (foreground activity and insertion receipts);
  `acp/approval.rs` keeps only display fields of tool inputs for approvals.
- `acp_window_boundary` orders GUI events at a workspace handoff between
  windows so both see the same last delta.
- `acp_host.rs` (Settings > Beta) runs a local ACP agent under a host process
  that outlives YAAM, with an attach process relaying stdio
  (`--yaam-acp-host`/`--yaam-acp-attach`); `acp_hosts_prune` ends the hosts of
  threads that will not reattach. See [Agents driving YAAM](agent-api.md).

`domains/thread_history.rs` keeps a GUI thread's older items out of app state:
one JSON object per line in `sessions/<id>.history.jsonl`, appended as the live
thread trims, paged back with `thread_history_read`, searched with
`thread_history_search`, and pruned for sessions that no longer exist.

## Session sensing domain (`hooks.rs`, `cli.rs`, `osc.rs`, `transcript.rs`, `opencode.rs`)

Structured signals that replace screen guessing where a CLI offers them. The
protocol and tool list are in [Agents driving YAAM](agent-api.md).

- `hooks.rs` is a loopback axum listener that requires a bearer token. Its
  port and token are saved to `~/.yaam/hook-listener.json`
  (`hook-listener-dev.json` in debug builds) and reused on the next run, so
  sessions that outlived the app still reach it. `POST /hook` forwards Claude Code lifecycle hooks as
  `agent-hook` events and acknowledges with `{}` (sensing, not control).
  `POST /mcp` serves YAAM's manager MCP tools and `POST /rpc` serves the same
  tools to the CLI; each call round-trips to the frontend through
  `mcp-serve-call` and `mcp_serve_respond`. `kiro_hooks_install` writes the Kiro
  hook bridge; `mcp_serve_set_peer_tools` mirrors the peer-coordination setting.
- `cli.rs` is the `yaam` command (`--yaam-cli`, shimmed at `~/.yaam/bin/yaam`):
  each subcommand is one `/rpc` tool call. `cli_skill_status`/`cli_skill_install`
  manage the agent skill (`cli-skill.md`) for Claude Code and Codex.
- `osc.rs` verifies OSC 7577 resume reports against the session's
  `OSC7577_TOKEN` (`osc_resume_verify`); OSC 7501 status is parsed in the
  frontend.
- `transcript.rs` poll-tails a Claude transcript or Codex rollout and emits
  complete new lines as `transcript-lines` (bounded per tick, pathological lines
  skipped). `discover_sessions` lists recent on-disk CLI sessions for adoption;
  `claude_transcript_exists` checks a conversation before resuming it.
- `opencode.rs` subscribes to an OpenCode TUI's own loopback server (`GET
  /event` SSE, port pinned at launch through `free_port`) with a small
  hand-rolled HTTP client and emits `opencode-event`.

## Power domain (`domains/power.rs`)

`keep_awake_set` holds a system idle-sleep assertion while sessions work. On
macOS a `caffeinate -i -w <pid>` child holds it and exits on its own if YAAM
dies; the display still sleeps and a closed lid still sleeps the machine. Other
platforms accept the call but do nothing yet.

## Icons domain (`domains/icons.rs`)

`file_icon(path)` returns the OS's own icon for a path — the macOS Finder
icon via NSWorkspace, converted TIFF→PNG in memory and base64-encoded — so
the file explorer shows real system icons. Other platforms return an error
and the frontend falls back to its colored glyph set. Tests assert real PNG
bytes for real paths.

## Secrets domain (`domains/secrets.rs`)

Secrets are stored with the `keyring` crate under the app identifier as the
service (`dev.yaam.conductor`, set by `setup.rs`), keyed by opaque
frontend-generated account names.

- Set creates/replaces a password; an empty value deletes it.
- Get maps missing entries to `None`.
- Delete treats a missing entry as success.

The concrete store is macOS Keychain, Windows Credential Manager, or Linux
Secret Service according to the platform feature. Frontend account names cover
Master and chat keys, GitHub tokens, remote URL/device tokens, MCP headers, and
durable-agent brain profiles; the backend only sees opaque account names.

## Tauri capability configuration

The `main` window and workspace satellites (`ws-*`) receive core
window/webview/event permissions, dialog, notification, updater, and
process-restart permissions, and HTTP plugin access to HTTPS plus
localhost/127.0.0.1 HTTP. The shipped application CSP restricts
scripts to the app origin, permits IPC/HTTPS/local connections, and explicitly
lists the `yaampreview`/localhost preview origins; addon frames inject their own
more restrictive CSP and opaque-origin sandbox independently.

Command-level Rust handlers generally trust the app frontend (main or
satellite window) as the caller. Actor-level policy is
implemented in frontend orchestration layers, not enforced by Rust.

See [Security model](security.md) for implications.

## Backend test architecture

There are about 240 Rust unit tests (`#[test]` and `#[tokio::test]`) in this
snapshot. Tests are colocated inside each
domain module and call internal implementation functions directly, avoiding a
running Tauri application where possible. Temporary filesystem fixtures use
RAII cleanup. MCP uses a shell-based fake server; Bedrock tests focus on pure
credential/error logic rather than external AWS calls.
