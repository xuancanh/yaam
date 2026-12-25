# YAAM security model

## Scope

YAAM is a local desktop orchestration tool, not a multi-tenant service. It runs
agent CLIs, commands, MCP servers, and LLM-selected tools with the current OS
user's authority. Its security controls reduce accidental or package-driven
authority and protect selected boundaries; they do not turn arbitrary user
commands into sandboxed operating-system processes.

## Trust zones

| Zone | Trust level | Examples |
| --- | --- | --- |
| Rust host and shipped frontend | Trusted application code | Tauri commands, AppRuntime, built-in actions |
| User configuration | Explicitly trusted capability | CLI commands, credential/refresh commands, MCP binaries, Auto mode |
| LLM output | Untrusted instructions/data | Master tools, chat tools, monitors, watchers, addon agents |
| Agent/MCP output | Untrusted content from trusted processes | Terminal screens, hook events, OSC status reports, local API calls, JSON-RPC tool results, command output |
| Addon package JavaScript/HTML | Untrusted code | Views, Master tool handlers, hooks |
| Remote registries/web content | Untrusted external data | Addon manifests, skills, plugins, fetched pages |
| Persisted local state | User-private but not encrypted | Main JSON, per-session JSON, output/chat history |

## Primary security boundaries

```mermaid
flowchart LR
  L[LLM output] --> G[Tool and approval gates]
  G --> A[Built-in actions]
  A --> IPC[Tauri IPC]
  IPC --> OS[User-level OS capabilities]

  PKG[Addon package] --> IF[Opaque iframe + CSP]
  IF --> RPC[Whitelisted postMessage RPC]
  RPC --> PERM[Addon permission wrapper]
  PERM --> A

  CHAT[Chat write/edit] --> ROOT[Rust canonical root check]
  ROOT --> FS[Filesystem]
```

The main webview is a trusted boundary. Once a request reaches a registered
Rust command, most commands assume the caller is trusted and validate their
specific inputs rather than an actor identity.

## Addon isolation and authorization

### Views

Addon views run in iframes with `sandbox="allow-scripts"` and no
`allow-same-origin`, producing an opaque origin. The injected CSP denies all
default network access and permits only inline script/style plus data/blob
images and data fonts. The view cannot inherit the app origin, Tauri globals,
DOM, storage, or network authority.

The host accepts messages only when `event.source` is the installed addon's
iframe window. Calls use a fixed method whitelist and correlated result ids.
State snapshots are sent only when the addon is enabled and holds `state:read`.

### Tool handlers and hooks

Handler/hook source is evaluated inside a hidden iframe with the same
opaque-origin/no-network design, one frame (and JS realm) per addon. Addons
never share a realm: in a shared frame, one addon's leftover message listener
could read another's exec message and replay its call id to act with that
addon's grants. An addon's frame is torn down when it is disabled, removed, or
idle for a minute. It receives only:

- an input/event value;
- an immutable bounded state snapshot when permitted;
- async API stubs that post messages to the host.

The host revalidates the method, invokes a permission-wrapped `AddonApi`, caps
JSON-serializable API results and the handler's own return value at 256 KiB
(tool results reaching Master are further clipped to 16k characters), and
resets the addon's frame after a 10-second timeout, which affects only that
addon. JavaScript is never evaluated in the main webview.

### Permissions

Addon scopes are:

- `state:read`;
- `sessions:send`;
- `sessions:launch`;
- `tasks`;
- `schedules`;
- `agent`;
- `master:prompt`;
- `ui`;
- `storage`;
- `http`;
- `secrets`;
- `exec`.

Every API method maps to exactly one scope. Disabled addons receive no grants.
Fresh installs auto-grant only `state:read`, `ui`, and `storage`. Machine,
network, secret, shell, and LLM-steering scopes start revoked, including for
legacy packages that predate explicit grants.
Upgrades preserve only grants still requested by the new package.

Addon storage is namespaced by addon id, JSON-only, capped at 256 KiB per value
and 1 MiB total per addon. Hooks are serialized per addon so their storage
read/modify/write transitions cannot overlap.

## LLM action controls

### Master

Master has a global tool catalog with four states:

- Auto — execute without another prompt;
- Ask first — surface an approval and consume one approval on retry;
- Approval — block until the user changes policy;
- Off — disabled.

Session-targeted operations also inspect the selected session's own tool
settings. The tool harness returns blocked decisions to the model rather than
performing the side effect. An integrity retry catches final prose that claims
an action without an action tool call.

### Native coding sessions

The desktop runs a local agent process using its saved command. The agent
can run code with the session's filesystem and network access.

The main process owns each GUI connection and checks live decision tokens.
An exit belongs to one process generation. A delayed reply or stop must
never apply to a replacement. Paired clients can answer one-time requests.
A phone review identifies the checkout, staged or working diff, side,
line and contents. The desktop rechecks them before sending. Changes after
that check can still affect the agent's work.

A provider can supply proposed changes with a permission request. The content
is untrusted and may differ from the eventual disk change. YAAM presents it
as plain text and keeps it out of saved decisions. Watched companion snapshots
include small proposals (up to 16 KB) so a phone can review them. A missing tool input can be supplemented with selected
fields from the same live ACP v1 call. The bridge clears this lookup on turn
completion and discards it on process replacement.

GUI threads on a saved machine run the agent over a plain `ssh` pipe into
the remote login shell, with the remote account's authority. A sandboxed one
runs inside the same `bwrap` wrap as remote terminal sessions
(`sandboxRemoteWrap`), which refuses to start when the host has no bwrap
rather than run unsandboxed. They never get local MCP servers, worktrees,
previews or pull requests.

With Settings > Beta > "Keep GUI turns running when YAAM quits", a local ACP
agent runs under a `--yaam-acp-host` process that outlives the app. Its spec
(launch command and environment) and socket live in `~/.yaam/acp-hosts`
(directory 0700, files 0600). As with detached terminals, the boundary is the
user account: any local process of the user that can open the socket can drive
the agent. The host keeps up to 8 MB of unread output.

GUI items older than the live window are written to
`sessions/<id>.history.jsonl` (0600, at most 256 MB per thread) through the
same durable-item filter as session files. Deleting a session removes its
file; orphaned files untouched for 14 days are pruned.

Agent processes on Unix start in their own process groups. Stopping a live
peer targets the group while YAAM owns the unreaped child. A tool that
creates another process group can outlive it. The delayed stop control
checks the process connection and cancelling turn under the session lock.
Interrupted queue text stays in memory for manual review. Attachment data
does not carry over with those messages.

Before broadcasting GUI errors to windows, the native bridge replaces
recognized sign-in failures and messages containing known credential
markers with generic guidance. It drains agent stderr without logging it.
This filter cannot reliably detect arbitrary secrets in output. Never
put credentials in prompts, screenshots or launch commands.

Workspace archives and session files share a filter for temporary context, private thoughts and tool detail. Draft text and visible
answers can still contain sensitive material. Provider-side history and
copies already delivered to another device have their own lifetimes.

### Chat agents

Chat sessions default to Ask mode. Read-only file/navigation, web fetch, and
list tools run automatically. File mutations, process/AppleScript execution,
raw HTTP, MCP tools, and mutations to board, schedule, memory, or skills create
an inline approval bubble before execution. Users can allow once, deny, or
remember the exact tool+preview for that chat. Approval promises are cancelled
if the chat is stopped or deleted. Auto mode deliberately bypasses prompts.
Truncated streaming tool arguments are never executed.

Durable-agent home folders are explicit user-selected trust roots. Ranked
`knowledge_search` is read-only but shells out to a timeout/output-bounded grep
over that root. `learn_lesson` and automatic reflection append to bounded
`LESSONS.md`/`JOURNAL.md` files without an inline Ask prompt; when the root is a
Git repository, those brain paths may also be committed automatically. This is
the intentional self-learning path. Other home-folder edits, including edits
requested by scheduled maintenance loops, still follow the conversation's
Ask/Auto tool policy. Imported `AGENT.json` profiles bound text fields, sanitize
colors, validate cron loops, and cap dashboards/apps. Marketplace installs show
the fetched charter, enabled token-spending loops, and mini-app list for explicit
review. A profile's mini-app HTML can execute script only after the user opens
the app, in an opaque-origin `allow-scripts` iframe with a network-denying CSP;
it receives no YAAM RPC bridge.

### Monitors, watchers, and addon agents

Monitor tools are limited to status, input escalation, and Master reporting.
Watcher tools are scoped to one task and its sessions. Addon-agent tools are the
same permission-wrapped `AddonApi` exposed to the package.

### Application command policy

`app/commands/` implements an actor-aware command registry with validation,
capabilities, allow/ask/deny policy, bounded audit history, and one-shot
approvals. `AppRuntime` constructs it. UI session, board and schedule actions
run as the `user` actor; Master's send, stop, prompt-answer and interrupt run
as `master`; addon calls run as an `addon` actor carrying the package id; and
board changes from agent sessions run as a `session` actor. The default policy
derives addon capabilities from the enabled addon's grants and allows the
other actors, whose own gates apply upstream.

Migration is incomplete: watcher and chat tools, and Master's board and
schedule tools, still use their domain-specific gates. The registry is
therefore an active but partial boundary, not yet the single authorization or
audit path for every actor. See [command-authorization.md](command-authorization.md).

### Agent sessions driving YAAM (local API)

Sessions YAAM launches get `$YAAM_SESSION`, `OSC7577_TOKEN` and the `yaam`
command on their PATH ([agent-api.md](agent-api.md)). The hook listener
(`domains/hooks.rs`) binds `127.0.0.1` only. Its port and bearer token are
saved in `~/.yaam/hook-listener.json` (0600; `hook-listener-dev.json` for debug
builds) and reused across restarts so detached sessions keep reporting.
`/hook` and `/mcp` take the token as a query parameter, so it also appears in
the hook and MCP URLs on Claude and Codex command lines and in
`~/.kiro/hooks/yaam-bridge.json`. `/rpc`, used by the `yaam` CLI, takes it as a
bearer header. Hook posts are sensing only: they are forwarded as events and
acknowledged with `{}`, never a decision.

The token identifies a local process of this user, not a session. The caller's
session is self-declared (`agent=` in the URL, or `session` in the `/rpc` body),
so any process that can read the listener file can act as any live session,
including a sandboxed agent (sandbox reads are unrestricted). The frontend
dispatcher (`domains/session/mcp-serve.ts`) answers only for live, unarchived
sessions, and only these tools exist:

- Worker tools (`report_status`, `get_task`, `task_done`, `task_ask`,
  `report_state`): status, the session's own task, and its resume command.
  The state-changing ones are answered only by the main window.
- Coordination, board and event tools (`list_sessions`, `read_session`,
  `prompt_session`, `wait_for_session`, `spawn_session`, `list_tasks`,
  `add_task`, `move_task`, `events`), behind Settings → General → "Sessions can
  coordinate each other" (off by default). MCP lists them only while it is on,
  and every call re-checks the setting, including `/rpc` calls. A session
  reaches only its own workspace, never itself. Prompting a session blocked on
  an approval is refused, so a peer can never answer another session's
  permission prompt. Screens and transcripts are returned as untrusted data.
  Board changes need the session's workspace to be the open one and go through
  the command registry. Only the main window answers, so a satellite cannot
  double-send.

Each call waits for the frontend at most 10 s; `spawn_session` gets 30 s and
waiting tools their requested wait (up to 600 s) plus 10 s. Automated
messages to a session wait while the user is typing into it. Residual risk:
with coordination on, a prompt-injected agent can type into its workspace
peers, start sessions and change the board; leave it off unless the sessions
are trusted. Settings can install the agent guide as a skill under
`~/.claude/skills/yaam/` and `~/.codex/skills/yaam/`.

### Terminal status reports (OSC 7501 and 7577)

The desktop terminal consumes OSC 7501 and 7577 sequences in terminal-session
output (`core/terminals.ts`, `domains/session/osc-reports.ts`); GUI threads have
no terminal and are not affected. OSC 7501 is unauthenticated: anything printed
to the terminal, such as a log line or a `cat` of a file, can set the session's
state, raise a needs-input flag with its message (title and message are clipped
to 200 and 300 characters), or report a progress percentage. It changes displayed state,
notifications and watcher or Master wake-ups, not execution.

OSC 7577 names a resume command YAAM may run later, so Rust
(`domains/osc.rs`, `osc_resume_verify`) requires `mac = sha256(body ":"
OSC7577_TOKEN)` and a timestamp within 60 s. Each session's token is derived
from `~/.yaam/osc-secret` (0600) and is exported into that session, so a valid
report proves it came from a process in the session, not that the command is
benign. A verified report, or `report_state`'s `resume` field over the local
API, is stored as the session's `reportedResume` and preferred by resume for
local sessions. It runs with the session's authority, inside its sandbox
wrapper when the session is sandboxed.

### Addon contributions

`contributes` entries (panels, commands, shortcuts, link handlers) need the
addon enabled with the `ui` grant. They only open the already-sandboxed view or
run one of the addon's own tools through its permission-checked API. Link
handlers see the URL a user ⌘/Ctrl-clicked (holding Alt bypasses them).
Shortcuts are validated at install never to shadow the app's own.

## Filesystem controls

### Canonically rooted operations

Rust filesystem commands accept an optional workspace root. With a root they
canonicalize the root and target's nearest existing ancestor, resolve symlinks,
reject traversal/non-root targets, and perform the operation immediately after
the check.

Chat `write_file` and `edit_file` pass the chat cwd as this authoritative root.
The frontend also performs a lexical check for fast, readable errors, but the
Rust check is the security boundary. Tests cover file/directory symlink escapes,
absolute escape, `..`, new files, and missing roots.

### Trusted/unscoped operations

When no root is supplied, filesystem commands operate on the requested user
path. This supports native file pickers, the file pane, skill/plugin import,
attachments, and intentional reads outside a chat cwd.

Chat reads may use absolute paths by design. `exec_command` accepts arbitrary
shell commands and cwd. It limits time and output but is not a filesystem or
network sandbox.

### File-management operations

Chat `create_dir`, `move_path`, `copy_path`, and `delete_path` use dedicated Rust
commands that authorize destinations against the canonical workspace root.
Moves authorize both paths, deletion refuses the root itself, and recursive
copies reject symlinks. `delete_path` remains approval-gated in Ask mode.

### File search

`search_text` (the session Search panel, `domains/fs.rs`) accepts the same
optional root as the other file commands; the panel passes the session's
working folder as both the root and the path, so the walk stays inside it. The walk never follows symlinks (they are
neither descended nor read), skips `.git`, `node_modules`, `target`, `dist`,
`build`, `.next`, `.venv` and `__pycache__`, considers at most 20,000 files,
skips files over 2 MiB or with a NUL byte in the first 8 KiB, and returns at
most 2,000 matches by default (20,000 max) with lines clipped to about 240
characters. Patterns use Rust's linear-time `regex` engine with a 1 MiB
compiled-size limit. On a saved machine the search runs as `grep` over SSH
with shell-quoted arguments and the same skip list.

## Process execution

### PTY sessions

Agent CLIs and shells are user-selected programs. Command sessions run through
`/bin/sh -lc`; terminal sessions start the selected executable directly. By
default they inherit user-level OS authority: YAAM manages lifecycle and
terminal I/O but does not sandbox their filesystem, network, or subprocess
access unless the session opts into the write sandbox below.

### Session write sandbox (opt-in)

Command sessions (and templates) can opt into an OS-enforced write sandbox.
The spawn command is wrapped in a platform wrapper —
`sandbox-exec -p <profile>` (Seatbelt) on macOS, `bwrap --ro-bind / / …`
(bubblewrap) on Linux and on remote SSH machines — so the whole process tree,
including everything the agent spawns, inherits the restriction.

Policy (allow-default): reads are unrestricted; **file writes are limited to**
the session working directory (the worktree workdir when combined with
worktree isolation), `/tmp` + `TMPDIR`, minimal PTY/standard-I/O devices, the agent
state directories for the built-in CLIs (`~/.claude`, `~/.codex`, `~/.gemini`,
`~/.aider`), and any template-configured extra paths. Generic `~/.config`,
`~/.cache`, `~/.local`, and `~/.yaam` access is deliberately not granted because
those trees contain startup configuration, executable PATH entries, and YAAM's
own state. Network is allowed by
default so agent CLIs keep working; a template can additionally deny all
network (`(deny network*)` / `--unshare-net`). Local wrappers are built by the
`sandbox_wrapper` backend command, which validates and canonicalizes every root
(symlinks, `/tmp` → `/private/tmp`). macOS profiles are passed inline rather
than written beneath a sandbox-writable directory. Linux also gets a separate
PID namespace, preventing `/proc/<host-pid>/root` from bypassing the mount
policy; its System V/POSIX IPC namespace is isolated too. Seatbelt denies Apple
Events and LaunchServices `open` requests so an agent cannot ask another GUI
process to perform an outside write. Known Docker/Podman control sockets are
also denied/masked because daemon access is equivalent to host write/exec access.
Each working repo's `.git/config` and `.git/hooks` stay read-only so an agent cannot turn a
later Git invocation into execution outside the sandbox; local YAAM detached-host
sockets are hidden for the same reason.
Built-in agent-state roots must be real directories rather than symlinks, and
device access is limited to a fresh minimal `/dev` on Linux and PTY/standard-I/O
nodes on macOS.

On each local YAAM GUI launch and resume, the wrapper runs a short check in the
same sandbox before executing the agent. On macOS it creates a private temporary
directory and checks that a normal file can be created while a synthetic
`.git/config` receives a permission denial. On Linux it checks the read-only
root mount in the current mount namespace. Failure prevents the command from
running. Desktop and companion require a live handshake before displaying the
active sandbox label. These checks sample one write restriction. They cannot
certify every path, network policy, or provider permission. Login shell startup
and separately configured services such as external MCP servers have their own
trust boundaries.

The feature is **fail-closed**: if the wrapper can't be built (unsupported OS,
missing `sandbox-exec`/`bwrap`, bad cwd) the launch or resume errors instead of
running unprotected, and a remote host without bubblewrap aborts before the
agent starts. Home and filesystem-root write grants are rejected because they
would make the sandbox badge misleading. Resume regenerates the wrapper from the persisted per-session
config. Limits: plain terminal sessions can't be sandboxed (no command string
to wrap); reads are not restricted; `sandbox-exec` is deprecated by Apple but
ships with current macOS and is the same primitive Chrome/Bazel/Claude Code
use. This is a guardrail against agent mistakes, not a hard boundary against a
deliberately malicious program run by the user.

On Unix, normal stop sends SIGTERM to the child and process group, followed by
SIGKILL after a two-second grace period. This is lifecycle hygiene and resume
file protection, not privilege isolation.

Detached sessions deliberately escape the app's lifecycle: the host process
runs in its own session/process group (`setsid`) with the user's full
authority and keeps running after YAAM quits. Its unix socket
(`~/.yaam/detached/<id>.sock`) accepts any local process with filesystem
access to it — the boundary is the user account, same as the PTY itself.
Stopping a detached session from the app SIGTERMs the host's process group.

### One-shot execution

Chat/utility commands run in a separate process group on Unix, with null stdin,
timeout capped at five minutes, process-group kill on timeout, and 40 KiB output
cap. These are availability controls, not privilege reduction.

### MCP servers

Configured stdio MCP servers are local executables with supplied args, cwd, and
environment. They run with user authority and can implement arbitrary tools.
Chat Ask mode requires approval for MCP tool calls. Auto mode can use a connected
server without asking. Review the executable before enabling it, since discovery
already starts the process. Reconfiguration or removal invalidates cached Chat
sessions and their pending approvals. A request already received by the server
can still have effects. ACP agents manage their own connections. YAAM excludes
servers with private headers or environment settings from ACP launch options.
Keep credentials out of command arguments, server names and URL paths.

## Network model

The Tauri HTTP plugin capability permits:

- any HTTPS destination;
- HTTP on `localhost` or `127.0.0.1`.

It is used for LLM APIs, HTTP MCP, registries, web search/fetch, and raw chat
HTTP tools. Remote HTTP responses are untrusted and may influence an LLM.

There is no per-domain host allowlist, response content sanitizer beyond the
specific parsers/caps, or localhost SSRF confirmation. Auto-mode agents and MCP
tools can make network requests allowed by their implementation.

Addon frames do not inherit this HTTP capability because they have an opaque
origin, a network-denying CSP, and only the host RPC surface.
Permission-gated addon `http.request` separately enforces the package host
allowlist, substitutes declared secrets only into headers/bodies, and does not
follow redirects. The allowlisted server receives substituted secrets and its
bounded response is visible to the addon, so `http` + `secrets` is a trust grant
to both package and destination, not a non-disclosure boundary.

### Mobile companion server

The opt-in mobile companion (Settings → Remote Control) is the one place YAAM
*listens* beyond loopback (the local API listener binds `127.0.0.1`): a Rust
axum server on `0.0.0.0:8712`. Its exposure is deliberately layered:

- **Pairing credential vs device credential.** The 24-character URL token is
  the pairing credential: it lets a device ask to pair, nothing more
  (pending list capped at 5, device ids validated and deduped). State and
  command routes require a 32-character per-device token, minted only by
  `remote_approve_pair` (an explicit confirmation dialog the user answers on
  the desktop). Rotating the URL token retires old connect links for NEW
  pairings; devices already paired keep working on any link until revoked
  or until the remote is turned off.
- **Revocable on both ends.** Paired devices persist in settings and render
  as revocable chips; the frontend re-hydrates the server's device set on
  every start and settings change, so a revoke locks the device out
  immediately, including streams it already has open: every SSE stream
  re-checks its credentials whenever they change (revoke, remote off) and
  ends. The phone stores its token in localStorage.
- **Command queue, not execution.** The server executes nothing and holds no
  credentials — it stores the frontend-published snapshot and a queue of
  `{ kind, id, text, ok }` commands. The frontend applies each through the
  same gated conductor actions as the desktop buttons (chat send, task
  chat/start, session input/stop/resume, approvals), so a paired phone's
  authority is exactly the desktop UI's. Routes with a body check the device
  before reading it (no unauthenticated 12 MB buffering), and the terminal
  byte stream (SSE `/api/term` or the multiplexed `/api/ws` WebSocket) is
  limited to sessions in the published snapshot. Earlier GUI thread messages
  (`rpc_gui_history`) are paged only for unarchived GUI sessions in the open,
  non-detached workspace, without the agent's private thoughts.

- **Device-scoped responses.** The desktop uses a request key scoped to the
  authenticated device for both WebSocket and HTTP replies. Devices can reuse
  the same request and retry IDs without consuming each other’s answers.

- **Two bounded writes.** Phone photos (`POST /api/upload`) are type-sniffed
  (JPEG/PNG/WebP/GIF only), written under random server-chosen names in
  `~/.yaam/remote-uploads` (newest 40 kept), and only their path goes back.
  Push subscriptions (`/api/push/*`) are stored per paired device in
  `~/.yaam/remote-push.json` (0600, with the VAPID signing key) and dropped
  on unpair.
- **Push without a relay, no SSRF.** Alerts go straight from the desktop to
  the browser's push service, end-to-end encrypted (RFC 8291 aes128gcm) and
  VAPID-signed (RFC 8292), so the push service sees only ciphertext.
  Subscription endpoints must be https on a known push service (FCM, Apple,
  Mozilla, WNS); a paired phone cannot aim the desktop's outbound POST at
  another host. `/sw.js`, the manifest and the icon are public and hold no
  secrets. Alert text can still show on a locked phone: terminal-session and
  task alerts carry session names, the question or result line, task titles
  and watcher notes, and Master or chat alerts carry a reply excerpt. GUI
  thread alerts use generic text.

Paired phones CAN type into live session terminals, message chat agents,
stream raw terminal output, and browse files/diffs under live session working
folders (rpc requests are path-scoped on the desktop before answering) —
pairing a device is trusting its holder with those capabilities; approve
requests only for devices you recognize. The URL token persists across
restarts by default (Settings offers regenerate + auto-rotate); device tokens
are only ever minted through the explicit pairing dialog.

Residual risk: the built-in transport is plain HTTP, so on an untrusted LAN
the tokens and snapshot (session names, terminal tails, task/chat content)
are sniffable. Tailscale/WireGuard interfaces get their own connect URLs and
encrypt in transit; a Cloudflare Tunnel (public-URL override; the app uses
only relative paths) terminates TLS at the edge. The feature is off by
default.

## Secret handling

Credential-bearing fields include the Master API key, chat-agent keys, GitHub
tokens, remote URL/device tokens, MCP headers and environment variables, and durable-agent brain-profile
keys. The persistence runtime mirrors them to the OS keychain under service
`dev.yaam.conductor`.

Only accounts confirmed written to the keychain are redacted from the main JSON
file. The main writer waits for changed credentials before saving, including
during workspace archive and close. The mirror compares exact account and value
pairs, skips unchanged writes and deletes removed accounts. A denied lookup
leaves other recovered values intact. MCP servers with unresolved saved credentials
stay disconnected. Satellite workspace windows hydrate without
resolving keychain entries, leaving the main window as the sole keychain reader
and writer. If keychain storage fails, YAAM intentionally keeps the value in
plaintext state to avoid silent credential loss and logs the failure. Browser
preview has no keychain and stores state in localStorage.

The Rust backend caches resolved secrets for its process lifetime, so a webview
reload does not query Keychain again. On macOS it first probes each legacy
file-keychain item with interaction disabled. If a rebuilt binary is no longer
in that item's ACL, the one authorized read is staged through a temporary
recovery entry and the item is recreated by the current binary. This is the
programmatic equivalent of making the current build a trusted application: it
stops repeat prompts on subsequent reloads/reopens without opening the secret to
other applications. The recovery entry is deleted after recreation; if
recreation is interrupted, the next read restores from it before continuing.

Secrets exist in frontend memory while in use. Credential commands and AWS
refresh commands are arbitrary user-configured shell commands. Bedrock signing
and AWS credential-chain handling occur in Rust.

Persistence files use `0600` on Unix and atomic backup writes, but they are not
encrypted. Terminal output, chat transcripts, task chat, prompts, and tool traces
may contain sensitive data and are persisted unless excluded by their schema.

## Persistence integrity and availability

- Partition/session names reject separators and traversal.
- Writes use unique temp files, fsync, backup rotation, and rename.
- Frontend writes serialize per partition to avoid temp/rename races.
- Main hydration can recover backup; session loader can recover orphaned
  backups.
- Writes are disabled until hydration applies the restored snapshot.
- OS close waits up to three seconds for a final flush.
- Session logs, UI histories, addon storage values, command results, search
  messages, and sandbox results have explicit bounds.

These controls protect against crashes and accidental corruption, not malicious
local file modification. Persisted JSON is parsed and defensively hydrated but
is not signed.

### macOS release identity

Local development and ad-hoc bundles use the configured ad-hoc signing identity
(`signingIdentity: "-"`). macOS may therefore associate each rebuilt bundle
with a different code identity. YAAM repairs the legacy ACL after one authorized
read, so the same build does not ask again; a newly rebuilt ad-hoc binary may
still require one authorization per existing credential. Release distribution
should use one stable Developer ID/application signing identity across updates.

## Main webview and IPC boundary

The shipped main webview uses an application CSP: scripts are limited to the app
origin, connections are limited to Tauri IPC plus HTTPS and local development
endpoints, and images/frames/objects explicitly allow only the app assets,
`yaampreview`, and the documented local preview origins. Rich HTML previews use
the separate `yaampreview` scheme so opting into preview JavaScript or network
does not weaken the privileged main document. Frames may also load
`http://localhost:*` and `http://127.0.0.1:*` for the session Preview panel
(`domains/session/PreviewPanel.tsx`). It loads only loopback `http://`
addresses (other addresses open in the external browser) in an iframe with
`sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals
allow-downloads"`. The page keeps its own localhost origin, which is
cross-origin to the app, so it cannot reach app state or IPC. With no address
chosen, the main webview checks the servers a GUI agent announced plus common
dev ports (3000, 5173, 8080, 8000, 4200, 4321, 5000, 3001, 8888) with
`no-cors` fetches and a 1.5 s timeout, using only whether they answer. The
panel shows servers on this computer, never on a remote machine. A
script-injection vulnerability
in first-party UI code would still be high impact; keep untrusted content in
sandboxed frames or escaped React rendering.

Rust commands do not receive the frontend actor identity and generally do not
enforce Master/chat/addon policy. Those checks occur before IPC. Addon isolation
is stronger because package code cannot reach IPC directly; it can only request
host RPC.

## Prompt injection and untrusted model context

Terminal screens, web pages, files, MCP results, addon snapshots, and registry
skills can contain instructions that an LLM may follow. System prompts tell
agents to ground claims and use scoped tools, but prompt text is not a hard
security boundary.

Effective controls are the executable boundaries:

- Master catalog/session policy;
- chat Ask mode and canonical write root;
- addon permission wrapper and iframe isolation;
- the coordination setting and workspace scope for agent sessions;
- bounded/cancellable runtimes;
- Rust path/name validation.

Users should review third-party skills, MCP servers, addons, and Auto-mode
requests as executable trust decisions.

## Security change checklist

- New Tauri command: define caller/trust assumptions, validate paths/names and
  sizes in Rust, register it in `lib.rs`, and add a typed native adapter.
- New chat tool: classify whether it needs Ask-mode approval, root enforcement,
  timeout/output bounds, and cancellation.
- New local API tool: add it to `hooks.rs` and the `mcp-serve.ts` dispatcher,
  decide whether it is a worker tool or sits behind the coordination setting,
  answer state changes only in the main window, and return other sessions'
  output as untrusted data. Remember the caller's session id is self-declared.
- New addon API method: update the API type, method-permission map, whitelist,
  raw implementation, sandbox tests, and addon documentation.
- New persisted secret: add keychain account mapping, redaction, hydration, and
  failure behavior tests.
- New remote registry/content type: cap size, validate schema, avoid evaluating
  content in the main webview, and document trust implications.
- New MCP capability: decide how server-initiated requests, roots, and user
  approvals are handled before enabling it.
