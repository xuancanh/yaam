# Herdr and Orca: research notes, December 2026

Two research passes on the most visible agent managers this year, read against
what YAAM ships today. Nothing was installed or run; sources are the projects'
repos, docs, release notes and public discussion. Repo figures were checked with
the GitHub API on 2026-12-21. Claims marked *unverified* come from a single
secondary source. The plan that follows from these notes is
[roadmap-2026-12.md](roadmap-2026-12.md).

## Herdr

**What it is.** "tmux for coding agents." Solo founder (Can Celik), YC Fall 2026
([YC](https://www.ycombinator.com/companies/herdr)). Rust throughout. Three
Apache-2.0 repos: the TUI [herdrdev/herdr](https://github.com/herdrdev/herdr)
(56k stars, first release 2026-03-27, about 60 stable releases by October), a
GPUI desktop app [herdr-app](https://github.com/herdrdev/herdr-app) (4.3k stars,
1,205 open issues, created October) and a headless daemon
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`). Free; no paid tier.
The license moved from AGPL to Apache-2.0 at the YC announcement
([blog](https://herdr.dev/blog/herdr-is-joining-y-combinator)). A $6M seed is
*unverified*.

**How it works.**

- Workspaces, tabs and panes, tmux style. A background server keeps PTYs alive
  when you detach; after a restart the layout returns and supported agents
  resume their native session (processes do not survive a reboot). Live handoff
  across updates is opt-in and experimental
  ([session state](https://github.com/herdrdev/herdr/blob/HEAD/docs/next/website/src/content/docs/session-state.mdx)).
- PTY only, deliberately: it does not wrap agents. About 23 agents are
  recognized by process name. Status comes from screen-detection manifests that
  herdr.dev updates without a binary release, with `herdr agent explain` to show
  which rule matched. "Blocked" is strict on purpose: the docs warn that a wrong
  "idle" lets automation type into an approval prompt
  ([agents](https://github.com/herdrdev/herdr/blob/HEAD/docs/next/website/src/content/docs/agents.mdx)).
- Agents can report their own state: `pane report-agent` with a state, a
  sequence number and a `resume_argv` (Crush, Kiro and others do). herdr-core
  goes further and takes status only from an escape sequence, OSC 7501, with
  resume via OSC 7577, never from the screen
  ([add support](https://github.com/herdrdev/herdr/blob/HEAD/docs/next/website/src/content/docs/add-herdr-support.mdx),
  [herdr-core](https://github.com/herdrdev/herdr-core)).
- A socket API: newline-delimited JSON with a bundled JSON Schema, covering
  layout control, reading panes, `agent wait --until blocked`, snapshots and
  event subscriptions; herdr-core has 49 OpenRPC methods including parent and
  child agents and a "draft wait" that holds a message while the user is typing
  ([socket API](https://github.com/herdrdev/herdr/blob/HEAD/docs/next/website/src/content/docs/socket-api.mdx)).
- Plugins (since June): a `herdr-plugin.toml` manifest of actions, event hooks,
  panes, link handlers and startup hooks, in any language, unsandboxed; "the
  entire Herdr CLI is the plugin API". The marketplace indexes every public
  GitHub repo with the `herdr-plugin` topic every 30 minutes. There are 2,400
  such repos today (checked). Review and diff come from plugins.
- The desktop app's "mods" are trusted QuickJS that draw the UI; the app writes
  an AGENTS.md so agents can rebuild the UI, hot-reloads edits, keeps the last
  good version and writes a `.error` file on failure, and offers a headless
  screenshot command and a reset key.
- Phone: official apps that connect to herdr-core over SSH with no relay;
  in-app banners, no push mentioned ([mobile](https://herdr.dev/mobile)).

**Reception.** Praised for polish, clean rendering of Claude Code, stability,
persistence and remote use ([HN, YC thread](https://news.ycombinator.com/item?id=49201003),
[HN, app launch](https://news.ycombinator.com/item?id=50298436)). Complaints:
the TUI and the app run separate servers that cannot share agents, new
keybindings in the app, telemetry and auto-update on by default, worries about
the VC turn. Reviewers note it "organizes terminal processes without keeping
task records" ([flaviocopes](https://flaviocopes.com/herdr-alternatives/)).

## Orca

**What it is.** [stablyai/orca](https://github.com/stablyai/orca), from Stably
AI (YC W22, [YC](https://www.ycombinator.com/companies/stably-ai-orca)). MIT,
Electron and TypeScript with native parts, macOS, Windows, Linux, plus iOS and
Android apps. Created 2026-03-17; 200.8k stars and v1.4.316 on 2026-12-20, one
to three releases a day (checked). Free with your own agent subscriptions; an
enterprise page lists no prices. Funding figures are *unverified*. Several other
projects share the name (orca-cli, weill-labs/orca, VirtusLab/orca); none is
close in reach.

**How it works.**

- One worktree, branch and set of agents per task, with `orca.yaml` setup and
  teardown scripts, `.worktreeinclude` to copy `.env`-style files in, shared
  `node_modules` by APFS clone or symlink, multi-repo project groups, and
  pre-warmed worktrees ([worktrees](https://orca.dev/docs/model/worktrees)).
- 27 agents preconfigured; status from managed hooks; a structured chat UI for
  about 20 of them, switchable per agent with the terminal; fork a chat from
  any reply; "hand off to agent" seeds a new agent from a bounded transcript
  summary ([native chat](https://orca.dev/docs/agents/native-chat)). Defaults to
  the agents' skip-permission flags.
- Orchestration (experimental) through the `orca orchestration` CLI: a
  coordinator with an inbox, tasks as a dependency graph, dispatches, mailbox
  messages and decision gates. A worker must send exactly one `worker_done`
  with its task and dispatch ids and calls `ask` instead of stalling at a
  prompt; the coordinator ends its turn and is woken when mail arrives. Nests
  four deep, can dispatch to paired machines, and is installed into agents as
  skills ([orchestration](https://orca.dev/docs/cli/orchestration)). The line is
  "anything you can do in Orca, your agents can do."
- Bots, the current headline: persistent agents with `SOUL.md` and `MEMORY.md`
  that take jobs from Slack, Linear, GitHub, Discord, webhooks or schedules,
  hand code work to workers in their own worktrees that open PRs, queue
  decisions in a "Needs you" list, run a scheduled read-only "look around"
  pass, and tidy memory nightly. Connectors run through the hosted Orca Cloud
  ([bots](https://orca.dev/docs/bots)).
- Review: batch diff-line comments to the agent, AI commit and PR text, send
  failing checks and PR comments back, GitHub, GitLab, Linear and Jira
  ([review](https://orca.dev/docs/review/github)).
- A Chromium browser per worktree, scriptable by agents, with a Design Mode
  that copies a clicked element's HTML, styles and selector into the chat;
  mobile emulators and computer use ([browser](https://orca.dev/docs/browser/overview)).
- Four ways to run: local, SSH, a remote Orca server over Tailscale, and
  per-worktree cloud VMs from repo recipes (Vercel Sandbox, Fly, Modal, Docker)
  ([ways to run](https://orca.dev/docs/ways-to-run)).
- Usage and rate-limit bars for about 15 providers, one-click Claude and Codex
  account switching, hibernation of idle agents, scrollback and layout restore,
  quick commands, a jump palette across repos and hosts, an agents feed.
- Its kanban "Agent Dashboard" experiment is no longer offered to new users
  ([agents and sessions](https://orca.dev/docs/model/agents-sessions)).

**Reception.** "Of all the 'manage many agents' tools I've tried, Orca is
definitely the best" ([orca.dev](https://orca.dev)); SSH worktrees and Design
Mode stand out to reviewers. Complaints: bloat, lag, 400 to 800 MB idle, rough
edges from daily releases, "suddenly VERY slow"
([#6795](https://github.com/stablyai/orca/issues/6795)), telemetry on by
default. Top requests: multiple windows
([#6074](https://github.com/stablyai/orca/issues/6074), 153 reactions),
multi-repo diffs, an embedded editor with LSP, an account per project, failover
to another account on a rate limit, Docker sandboxes. Orca's own migration guide
says Conductor Cloud shuts down on 2026-11-20 (*unverified beyond Orca's docs*,
[migrate](https://orca.dev/docs/migrate-from-conductor)).

## What YAAM already has (checked in the code)

Several lessons the research suggested turn out to be shipped or half-shipped:

| Idea from Herdr or Orca | YAAM today |
|---|---|
| PTYs outlive the app (Herdr's headline) | Terminal sessions are detached by default: one host process each, reattached on relaunch (`docs/process-model.md`). GUI threads are not: they reopen and replay their history, but a turn in flight dies with the app. |
| Agents drive the manager (Orca's CLI, Herdr's socket) | Manager MCP tools (`get_task`, `report_status`) plus opt-in peer tools (`list_sessions`, `read_session`, `prompt_session`, `spawn_session`, `wait_for_session`). No CLI or socket, no events, no worktree or board actions, no worker contract. |
| Batch diff comments to the agent | Shipped (Changes: Send N comments to agent; also from the phone). |
| Failing checks and PR review back to the agent | Shipped, including "watch and fix automatically". |
| Multiple windows (Orca's top request) | Shipped (workspace satellites). |
| Usage and rate-limit bars | Shipped for Claude and Codex in GUI threads. No account switching or failover. |
| Hand off to another agent | Half: "New with recap" restarts with the same agent; side threads exist. |
| Dev-server preview per worktree | Shipped (preview panel). No element picking. |
| Structured agent UI | Shipped and broader: ACP threads for nine agents with steps, plans, approvals, diffs. |
| Kanban run by agents | Shipped and verified by watchers; Orca dropped its kanban. |
| Push to the phone | Shipped, local-first with no relay; Herdr's phone app has no push. |
