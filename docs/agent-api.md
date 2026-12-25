# Agents driving YAAM

How a session talks to YAAM instead of YAAM guessing from its screen, and how
YAAM reads the sessions that report nothing. Roadmap phases A and B
([roadmap-2026-12.md](planning/roadmap-2026-12.md)).

## The `yaam` command and the local API

Every session YAAM launches (terminal, detached host, GUI thread) gets:

- `YAAM_SESSION`: its YAAM session id,
- `~/.yaam/bin` on its `PATH`, where `yaam` lives (`$YAAM_BIN` is its full path),
- `OSC7577_TOKEN`: the token that signs its resume reports (below).

`~/.yaam/bin/yaam` is a shim, rewritten at each app start, that runs the app
binary with `--yaam-cli`; the CLI never boots the app. Each command is one tool
call to `POST /rpc` on the loopback hook listener, authenticated with the
listener's bearer token from `~/.yaam/hook-listener.json` (owner-only; debug
builds use `hook-listener-dev.json`; `YAAM_LISTENER_FILE` overrides). The same
tools are served over MCP at `/mcp` to sessions with the manager MCP server,
and both reach one frontend dispatcher (`domains/session/mcp-serve.ts`), so the
CLI and MCP can never disagree. `yaam schema` lists every tool with its JSON
schema; `yaam skill` prints the agent guide (`src-tauri/src/domains/cli-skill.md`),
which Settings > General can install as a skill for Claude Code and Codex.

| Group | Tools | Gate |
|---|---|---|
| Own work | `get_task`, `report_status`, `report_state`, `task_ask`, `task_done` | any session YAAM launched |
| Coordination | `list_sessions`, `read_session`, `prompt_session`, `wait_for_session`, `spawn_session` | "Sessions can coordinate each other" |
| Board and events | `list_tasks`, `add_task`, `move_task`, `events` | same setting; board changes need the session's workspace to be the open one |

Coordination rules: a session only sees its own workspace, never answers
another session's approval, reads other sessions as untrusted data, and GUI
threads are prompted as messages and read as transcripts. Board changes run
through the command registry with a `session` actor, so they are audited like
any other caller.

## The worker contract

- `task_done` (`yaam done`): once per board task. Records `workerDone` on the
  session, wakes the task's watcher with the result (or Master, for a session
  with no task), and emits a `done` event. A second report for the same task is
  refused. `wait_for_session --until done` waits for it.
- `task_ask` (`yaam ask`): the question goes to the needs-you queue and the
  phone, the task's watcher hears it, and the agent ends its turn; the answer
  arrives as its next message.
- `report_state` (`yaam report`): `working`, `blocked`, `idle` or `done`, with
  an optional `seq` (a lower or equal seq than the last applied is ignored),
  `message`, and `resume` command. It marks the session's signals as
  structured, so the screen rules stand down for it.

`events` returns workspace events after a `seq` (state changes, done, ask,
tasks added or moved, sessions spawned), waiting up to its timeout for the
first. The log is in memory and bounded (500 events).

Automated messages (Master, watchers, addons, other sessions) wait while you
are typing into the target session: a keystroke counts for 4 seconds, an
unsent draft for up to a minute, and the wait gives up after two minutes
(`domains/session/draft-wait.ts`).

## Status from the terminal stream

Agents that support Herdr's protocols light up without YAAM-specific work:

- **OSC 7501** `ESC ] 7501 ; state=…:id=…:kind=…:progress=…:app=…:title=<b64>:msg=<b64> ST`
  (states `idle`, `working`, `done`, `blocked`, `error`, `clear`). Root reports
  drive the session's state, and a root `progress` (0 to 100) shows as the
  session's progress while its run is live; a child record (`id`) only counts
  when it blocks. Reports are not signed, so they can change displayed state
  but nothing YAAM runs.
- **OSC 7577** `ESC ] 7577 ; pid=…:time=…:argv=<b64>,…:cwd=<b64>:mac=<hex> ST`
  names the command that resumes the program. Because YAAM may run it later,
  the report must be signed: `mac = sha256(body ":" OSC7577_TOKEN)`, with a time
  within 60 seconds. Tokens derive from `~/.yaam/osc-secret`, so a detached
  session keeps a valid token across app restarts. Verification is in
  `src-tauri/src/domains/osc.rs` and matches Herdr's published test vector. A
  verified command is kept as the session's `reportedResume` and preferred by
  resume for local sessions.

## Detection rules as data

Sessions with no structured source are judged from their screen by named rules
(`domains/session/detection-rules.ts`): `busy`, `tui-prompt`, `plain-prompt`
and `question-line`. The registry publishes the same set as
`registry/detection-rules.json` (a test keeps them identical); at launch YAAM
fetches it next to the registry index and adopts it only when it is valid (every
pattern compiles, bounded size, at least one busy and one prompt rule) and newer.
A session's details show "Status · why": the structured source that decided its
state, or the rule and the screen line it matched.

## GUI threads: sleep and surviving a quit

- **Sleep.** A GUI thread idle past Settings > General > "Idle GUI threads sleep"
  (30 minutes by default) stops its agent. Only threads that can resume their
  conversation sleep, and never with a turn, approval, question, queued message,
  background task or active Codex goal pending. The composer stays; the next
  message (yours, Master's or another session's) resumes the conversation and is
  delivered once the agent is ready (`acpLive.wake`).
- **Keep GUI turns running when YAAM quits** (Settings > Beta). A local ACP
  thread's agent runs under a host process (`--yaam-acp-host`, sockets in
  `~/.yaam/acp-hosts`), and the connection runs an attach (`--yaam-acp-attach`)
  that relays to it. Quitting YAAM ends only the attach; the host keeps the agent
  and holds up to 8 MB of its output. On the next launch the thread reattaches,
  re-initializes and resumes the session (Claude's adapter resumes an active
  session in place), reading the backlog. Any other end of the connection while
  YAAM runs (stop, sleep, failure, a reattach that never completes) ends the
  host too, and at launch the hosts of threads that will not reattach are ended.
  Codex threads and threads on other machines are not included.
