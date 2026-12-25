# YAAM process model

## Overview

YAAM is one desktop application with a privileged Rust host and one or more
frontend webviews. It is not a collection of independent worker services. The
main webview owns product orchestration and persistence; Rust owns OS-facing
capabilities; child processes run only when a user-selected feature launches
them.

```text
OS process: YAAM
├─ main Tauri webview
│  ├─ AppRuntime / Zustand / domain runtimes
│  ├─ Master, scheduler, monitors, watchers, chat loops
│  └─ persistence + addon/integration ownership
├─ optional workspace satellite webviews (same Rust host)
├─ Rust managed state
│  ├─ PTY session manager → one agent CLI/shell process tree per session
│  ├─ ACP manager → one stdio agent per GUI thread (ACP or `codex app-server`)
│  ├─ MCP manager → one stdio child per configured server
│  ├─ hook listener → loopback axum server (CLI hooks, MCP, `yaam` local API)
│  ├─ transcript tailers, OpenCode event clients, keep-awake assertion
│  ├─ search index, Bedrock clients, keychain adapter
│  ├─ native file/git/worktree/watch/preview/sandbox adapters
│  └─ optional axum mobile server and command queue
└─ separate-lifetime hosts:
   ├─ one detached host per detached terminal session (`--yaam-host`)
   └─ with Settings > Beta > "Keep GUI turns running", one ACP host per local
      GUI thread (`--yaam-acp-host`, see agent-api.md)
```

The webviews share the same backend process: PTYs, Tauri commands, and
`session-*` broadcasts are global. A satellite is a rendering/runtime peer, not
a second application instance with its own durable store.

## Startup and boot order

1. The binary checks its first arguments before Tauri boots: the write-sandbox
   self-check, detached and ACP host/attach modes, and `--yaam-cli` (the
   `yaam` command agents run) all exit without starting the app.
2. Tauri creates managed Rust state and registers command handlers/plugins.
   Setup rewrites the `~/.yaam/bin/yaam` shim and starts the hook listener on
   loopback, reusing the previous run's port and token when it can so
   reattached sessions reach it.
3. The webview reads its role from the URL (`main` or `ws=<workspace>`).
4. `createAppRuntime()` builds the kernel and four plain subsystems: session/
   board, addon, chat/boot, and Master/scheduler.
5. Hydration loads main/session partitions, applies defensive migrations, and
   restores sessions to idle. Live PTYs are reattached; detached hosts are
   reconnected; dead sessions receive a relaunch marker.
6. The main role resolves keychain values, marks persistence ready, starts
   integrations, then starts Master/addon/scheduler loops, reconnects GUI
   threads that were open at quit, and ends ACP hosts that will not reattach.
   Satellites skip keychain resolution, persistence, integrations, Master,
   scheduler, thread-history archiving, PR watching, GUI sleep, and OSC
   report handling.
7. Both roles may run local session settle/monitor/watcher machinery for the
   workspace they render. Satellite changes sync back to main through the
   workspace event protocol.

StrictMode-safe construction is important: timers, queues, provider histories,
abort registries, xterm instances, and live maps belong to runtime factories and
are disposed explicitly. React components render selectors; they do not own
process lifetimes.

## Session process trees

### Local interactive/command session

The Rust session manager opens a `portable-pty` pair and starts either the
selected login shell or `/bin/sh -lc <command>`. The reader emits bounded raw
chunks as Tauri events and a separate waiter emits one generation-tagged exit.
Unix stop sends SIGTERM to the process group, waits briefly, then sends SIGKILL.

### Remote-machine session

The PTY is still local to YAAM, but its command is an SSH client. Non-detached
mode runs the agent through `ssh -tt ... sh -c ...`; detached mode uses a remote
tmux session and reconnects to it after disconnect. Remote Files/Git use the
same SSH control connection through bounded `exec_command` calls.

### Detached session

The app launches a separate YAAM host binary with a private spec file and Unix
socket. That host owns the PTY and a bounded output ring after the app exits.
The normal app process later starts an attach client inside its own PTY. Stop
terminates the host process group and removes its socket/spec; stale specs are
pruned by `detached_list`.

### GUI thread

A GUI thread has no PTY. `acp_start` runs the agent command through the login
shell (`<shell> -lc exec <command>`) with piped stdio and speaks
newline-delimited JSON-RPC to it: ACP for most agents, the Codex app-server
protocol for direct Codex. A thread on a saved machine runs the same command
through an `ssh` pipe, with the local client started in the home folder. The
child's exit emits the same `session-exit` event a PTY does. An idle thread
can sleep (its agent is stopped) and wakes on the next message.

With the "Keep GUI turns running" beta, a local ACP thread's command is an
attach (`--yaam-acp-attach`) that relays stdio to a host process
(`--yaam-acp-host`, sockets and specs in `~/.yaam/acp-hosts`). The host owns the
agent and buffers up to 8 MB of output while no app is attached.

## Other child processes and threads

- MCP stdio servers are child processes supervised by `McpManager`; requests
  serialize per server and teardown kills the process.
- The hook listener runs on its own thread with a current-thread Tokio
  runtime. It forwards Claude Code hook POSTs as `agent-hook` events and
  relays MCP and `/rpc` tool calls to the frontend, which owns the answers.
- Transcript tailers poll a CLI's JSONL transcript; OpenCode clients hold an
  SSE connection to each OpenCode TUI's loopback server. On macOS, keep-awake
  is a `caffeinate -i -w <pid>` child that exits if YAAM dies.
- Credential, git, filesystem, search, and sandbox helper commands are bounded
  one-shot subprocesses where needed; they do not become long-lived YAAM
  services.
- The remote axum server runs on a dedicated thread with a two-worker Tokio
  runtime and stores only a snapshot, queues, pairing state, push
  subscriptions, and capped RPC answers.
- Session PTY readers, exit waiters, watcher callbacks, and detached socket loops
  are native threads/tasks with generation/ownership checks to prevent stale
  exits from clobbering replacement sessions.

## Shutdown and reload

The Rust close handler vetoes the OS close and broadcasts `close-requested` with
the target window label. Main flushes durable state, asks satellites to close,
stops integrations and runtime loops, then destroys the window. A satellite
flushes its final workspace slice to main through `ws:reattach` and then
destroys itself. Browser builds use a best-effort `beforeunload` fallback.

A webview reload does not imply process shutdown: live PTYs remain in Rust and
are discovered via `live_sessions`; terminals repaint rather than replaying
scrollback into an alternate-screen TUI. Detached hosts, ACP hosts, and remote
tmux sessions outlive both reloads and ordinary app quits by design. Without
the ACP host beta, a GUI thread's turn does not survive a quit; threads that
were connected reconnect on the next launch and reload their conversation
where the agent supports it.

## Ownership and failure rules

- Rust owns native handles; frontend runtimes own orchestration maps and aborts.
- Main owns the only persistence writer and keychain resolver.
- A session id replacement increments a Rust generation so an old exit cannot
  remove the new process.
- A natural ephemeral exit is task completion; non-ephemeral exits are routed to
  monitors/attention handling.
- Unknown remote terminal ids fail before a tap is allocated.
- Bounded queues/rings, timeouts, output caps, and cancellation prevent a noisy
  PTY, MCP server, watcher, or remote phone from growing process memory without
  limit.

## Operational implications

The process model assumes user-authorized OS authority for CLIs, shell commands,
MCP binaries, and provider credential commands. The optional session write
sandbox wraps a whole process tree but is not a general VM. Addon code never
enters the main webview process; it runs in opaque-origin frames and uses host
RPC. See [Security model](security.md) and [Communication protocols](communication-protocol.md)
when changing a boundary.
