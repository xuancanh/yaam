# YAAM Roadmap, December 2026

Supersedes [roadmap-2026-08.md](roadmap-2026-08.md), which is kept for history.
Inputs: what shipped since August (from the commit log and the code), and
research on Herdr and Orca, the two agent managers that grew fastest this year
([research notes](research-herdr-orca-2026-12.md)).

## 1. Where YAAM stands

**August's plan mostly shipped.** All of Phase 1 (structured sensing: an adapter
registry, Claude hooks and transcripts, Codex rollouts, the OpenCode event bus,
structured signals as the authority) and all of Phase 2 (approvals inbox, YAAM
as an MCP server for its own sessions, answer and interrupt on the command
registry, Master reading structured state) are in. So are typed run results,
adopting sessions started outside YAAM, the ACP client and the Kiro hooks tap.
The product track delivered most of the review pipeline (auto review, pull
requests with "watch and fix", dev-server preview, last-turn diffs, batched diff
comments) and push alerts on the phone.

**And a track August did not plan.** GUI threads: agents driven over ACP (Claude
Code, Codex app-server, Gemini, Antigravity, OpenCode, Kiro, Pi, Oh My Pi,
DeepSeek Harness) with live step rendering, plans, approvals, questions, diffs,
rate-limit meters, full history, find, past conversations, mid-turn steering,
side threads, remote machines over SSH, and a phone view of all of it. Plus a
task ledger, peer tools that let sessions coordinate other sessions, multiple
windows, and a keyless local model for monitors.

**Still open from August:** cross-harness handoff (only same-agent "New with
recap"), enforced spend budgets outside chat, spend analytics, folder-scoped
project memory, adapters contributed by addons, Telegram or Discord bridges,
the always-on framing, and the open-source decision.

**The market moved.** Orca (MIT, 200k stars in nine months, daily releases) and
Herdr (Apache-2.0, 56k stars, YC) both grew on the same formula: open source,
ship constantly, and treat agents as first-class users of the manager itself.
Orca reports that Conductor Cloud shut down in November (unverified). Neither
has what YAAM is built around: an LLM orchestrator over the fleet and a board
whose tasks are verified by watcher agents. Orca tried a kanban and withdrew
it; Herdr keeps no task records at all. Their weak spots are YAAM's strengths:
Orca is heavy (Electron, 400 to 800 MB idle, "suddenly very slow") and defaults
to skipping permission prompts; Herdr splits into a TUI and an app that cannot
share sessions and only scrapes screens.

## 2. What to take from Herdr and Orca

Six lessons, most valuable first. Items YAAM already has are left out (see the
table at the end of the research notes).

1. **Agents are users of the manager.** Orca: "anything you can do in Orca,
   your agents can do", through a CLI installed into agents as skills. Herdr:
   "the entire CLI is the plugin API", plus a socket with a schema and event
   subscriptions. YAAM's peer tools are a start, but they are MCP-only, opt-in,
   and cannot touch the board, worktrees or events.
2. **Status is a protocol agents speak, not a screen we scrape.** Herdr lets
   agents report their own state and resume command (`report-agent`, OSC 7501
   and 7577), ships its detection rules as data updated from its site, and
   explains which rule matched. YAAM structured Claude, Codex, OpenCode and the
   ACP agents, but every other terminal agent still rides hard-coded regexes.
3. **A worker contract makes orchestration cheap and deterministic.** Orca's
   workers end with exactly one `worker_done` carrying task and dispatch ids,
   call `ask` instead of stalling at a prompt, and wake the coordinator only
   when they report. YAAM's watchers and Master still infer completion from
   settle and screen state.
4. **Worktree setup is where parallel work gets annoying.** Orca's `orca.yaml`
   setup scripts, `.worktreeinclude` for `.env` files, shared `node_modules` by
   APFS clone and pre-warmed worktrees remove the friction that makes people
   skip isolation.
5. **Always-on agents start from where work arrives.** Orca's Bots take jobs
   from GitHub, Linear, Slack and schedules, keep `SOUL.md` and `MEMORY.md`,
   and queue decisions for you. YAAM has schedules, watchers and a needs-you
   queue but no inbound triggers and no durable agent memory.
6. **The ecosystem grows where publishing is free.** Herdr's marketplace indexes
   every public GitHub repo with a topic tag (2,400 today). Both projects grew on
   open source and visible shipping. YAAM has a sandboxed addon platform and a
   registry, but publishing goes through a curated index.

Smaller ideas worth taking when nearby: Herdr's "draft wait" (hold an automated
message while you are typing in that session), self-verifying UI edits (keep
the last good version, write an error file, headless screenshot), Orca's account
switching and rate-limit failover, fork a thread from any reply, a picker that
copies a clicked element from the preview into the composer, and migration
guides from other managers.

**Traps both of them fell into:** feature sprawl and lag (Orca), a split
product whose halves cannot share sessions (Herdr), keybinding churn,
telemetry and auto-update on by default, skip-permissions as the default, and
shipping faster than issues can be triaged (herdr-app has 1,205 open). YAAM's
answer is a small footprint, safe defaults, and one runtime under every
surface.

## 3. Phase A: YAAM for agents (shipped December 2026, see [agent-api.md](../agent-api.md))

Goal: an agent can do what you can do in YAAM, and report back in a way the
orchestrator can trust.

1. **A `yaam` CLI and local socket with a published schema.** The same command
   registry the UI, Master and addons use (with its gating and audit), exposed
   over a Unix socket: list, read, prompt, spawn, wait (`--until blocked|done`),
   board tasks, worktrees, and an event subscription. The CLI is a thin client.
   MCP peer tools become one more client of the same surface.
2. **Agent skills.** `yaam skill` prints the docs an agent needs; offer to
   install them into Claude, Codex and the ACP agents per folder, the way Orca
   and Herdr do. Keep the setting that gates whether sessions may coordinate
   other sessions.
3. **The worker contract.** Sessions spawned for a task get its ids in their
   environment and finish with one `task_done` (result, summary, artifacts) or
   ask with `task_ask`, which lands in the needs-you queue and on the phone.
   Watchers and Master wake on these instead of on settle. Screen and settle
   inference stays as the fallback for agents that do not report.
4. **Draft wait.** Master, watchers and peer prompts hold a message while you
   are typing in that session's composer or terminal, then deliver it.

Why first: it is the biggest gap against both competitors, it reuses the
command registry and MCP plumbing YAAM already has, and it makes the
orchestrator (YAAM's moat) cheaper and more reliable.

## 4. Phase B: Open status and durable sessions (shipped December 2026; keeping GUI turns running across a quit is a beta setting, Claude Code first)

1. **Read agent-reported status from any terminal.** Parse OSC 7501 and OSC 7577
   from the PTY stream (it works over SSH with no socket), and accept
   `yaam report-status` with a sequence number and a resume command. Agents
   that already support Herdr light up in YAAM without work on either side.
2. **Detection rules as data.** Move the terminal prompt and status patterns
   out of code into versioned rule files that update from the YAAM registry,
   with an "explain" view in the session rail showing which rule matched.
   Keep Herdr's rule: only call a session blocked on a known prompt shape, and
   never type into what might be an approval.
3. **GUI threads that survive the app.** Terminal sessions already outlive YAAM.
   Give ACP threads the same: run the ACP peer in the detached host so a turn
   keeps going while YAAM quits or updates, and reconnect on launch. Add
   hibernation for idle threads (stop the agent, keep the thread, resume on
   the next message) so twenty open threads do not mean twenty processes.

## 5. Phase C: Worktree ergonomics and the preview loop

1. **`yaam.yaml` per repo:** setup and teardown scripts run in each new
   worktree, files to copy in (`.env`, local config), directories to share by
   APFS clone or symlink, and a pre-warmed spare worktree so creation is
   instant. Read `orca.yaml` and `conductor.json` when present so people can
   switch in place.
2. **Pick from the preview.** In the dev-server preview, click an element to
   attach its HTML, computed styles and selector to the composer.
3. **Multi-repo diffs** in the shared diff viewer, since YAAM already detects
   multi-repo folders.

## 6. Phase D: Always-on agents

1. **Inbound triggers into the board.** Local polling first (no hosted
   relay): GitHub issues, PR comments and mentions through `gh`, Linear
   through its API, a webhook endpoint on the existing mobile server. A trigger
   creates a board task from a template; the watcher takes it from there.
2. **Project memory, per folder.** Ship `memory-design.md`: facts, episode
   summaries and harvested corrections keyed by folder, delivered through each
   agent's native channel (AGENTS.md and CLAUDE.md managed blocks, Kiro
   steering), with a nightly tidy pass. This is the durable half of Orca's Bots,
   local and cross-agent.
3. **A read-only "look around" schedule** per workspace that proposes tasks to
   the board instead of acting.

## 7. Phase E: Accounts and spend

1. **Account profiles** for Claude and Codex, chosen per workspace or folder,
   switchable in one click, with failover to another profile when a rate limit
   is reached (the meters already show it coming).
2. **Budgets that stop work**, per task and per workspace, enforced through
   adapter flags where they exist and through the orchestrator elsewhere.
3. **Spend analytics** from the per-turn usage GUI threads now report: per task,
   workspace and model.
4. **Cross-agent handoff.** "Continue with another agent" on a thread or card,
   seeded from a bounded summary of the transcript, the way Orca's hand-off and
   YAAM's existing recap work.

## 8. Ecosystem and distribution track (runs alongside)

1. **Decide on open source now.** Every independent that grew this year is
   open source; every one that died was closed and quiet. A decision either way
   beats drifting.
2. **A community tier for the addon registry** that indexes public GitHub repos
   with a `yaam-addon` topic, labeled as community, with the sandbox and
   permission grants as the stated difference from Herdr's unsandboxed plugins.
3. **Addons that agents can build safely:** keep the last good version on a bad
   edit, write an error file, a headless screenshot command, and a reset that
   cannot be rebound. This makes ✦ Generate trustworthy.
4. **Adapters as addons** (carried from August): an addon can contribute an
   agent type with its launch command, status rules and resume command.
5. **Cheap reach:** a Homebrew cask, migration guides from Conductor, Orca and
   Herdr, and a public changelog.

## 9. Positioning

Orca is the IDE, Herdr is the terminal multiplexer, YAAM is the staff. Keep
investing in what neither has: the Master orchestrator, watcher-verified board
tasks, structured threads for every ACP agent, sandboxed addons and the OS
write sandbox, safe permission defaults, and a local-first phone companion with
push and no relay. Compete on footprint and steadiness: a release that is fast
and quiet beats a daily release that is "suddenly very slow".

## 10. Explicitly deferred

- **Hosted relay or cloud runners.** Orca's per-worktree cloud VMs and hosted
  connectors are real, but YAAM's local-first stance is the differentiator.
  Saved SSH machines cover most of it; revisit after Phase D.
- **Racing several agents on one task** as a headline feature: it multiplies
  cost, and reviewers note it.
- **An embedded editor with LSP** (an Orca request): heavy, and it fights the
  footprint goal.
- **Team multiplayer**, as in August.
- **Container sandboxes**, as in August, unless users hit the limits of the OS
  write sandbox.

## 11. Sequencing

Phase A first: it closes the biggest gap with both competitors and feeds the
orchestrator. Phase B next, because open status and durable threads are what
users of Herdr expect from any manager, and rules-as-data ends the
release-by-release breakage of terminal detection. Phases C, D and E are
independent; C is the cheapest and most visible, D is the strategic bet (always-on
local agents with memory), E rides on usage data that already exists. The
ecosystem track starts with the open-source decision, which shapes everything
in it.
