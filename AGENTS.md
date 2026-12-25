# AGENTS.md — YAAM working context

Context for AI agents (Claude Code and others) working in this repo. Read this
first; it captures the non-obvious architecture and conventions that the code
alone won't tell you quickly.

## What YAAM is

**YAAM (Yet Another Agent Manager).** A Tauri 2 + React 19 + TypeScript desktop
app for orchestrating multiple **live coding-agent sessions** (Claude Code,
Codex, OpenCode, Gemini CLI, Kiro, or any shell). Terminal sessions are real
PTYs rendered with xterm.js; GUI threads talk to the agent over ACP or the
Codex app-server and render as a chat pane (`docs/desktop-coding.md`). An LLM
"Master" orchestrator sits between the user and those sessions. It is a real
product, not a demo; there is no simulation layer left.

Three roles communicate: **user ↔ Master (LLM) ↔ agent sessions (CLI processes)**.
Each session also has its own lightweight **monitor LLM** that watches output and
only escalates digests to Master, so Master isn't spammed by raw terminal noise.

## Repo layout

```
app/                     Tauri app (the whole product)
  src/                   React frontend. Root holds only the app hub; everything else is grouped.
    App.tsx main.tsx     composition root (mounts the shell + the active domain view) + entry
    store.tsx            small provider: AppRuntime lifecycle + stable ActionsCtx
    app/                 non-React application runtime, subsystem wiring, action composition,
                         commands/ (actor-aware command registry + policy)
    infrastructure/      persistence/ (schema, hydration, subscriptions, save/close runtime)
                         and native/ (one Tauri adapter per backend capability)
    master.ts monitor.ts compatibility barrels (llm/client + domains/master/*)
    store/               store internals: hooks (useConductor/useConductorSelector/useActions),
                         state-helpers, secrets (keychain redaction), + tests
    llm/client.ts        shared LLM core: provider defs + protocol adapters + SSE streaming
    components/          shared UI primitives only: ui.tsx, Markdown.tsx, Confirm.tsx (imperative
                         delete-confirmation dialog), ContextMenu.tsx, HistoryList.tsx, ...
    shared/              dependency-light helpers: zip/filetext/office-render (office & PDF),
                         file-preview, git-repos (multi-repo cwd detection), id
    mobile/              phone companion app (separate Vite build, embedded by the Rust server)
    core/                shared foundation used across domains:
      store.ts           Zustand store (useAppStore) + dispatch
      types.ts entities.ts   AppState (composed from domains/*/slice.ts) + entity/persisted types
      data.ts context.ts ports.ts                 seed/catalogs, ActionsCtx, runtime ports
      native.ts mcp.ts terminals.ts               native barrel, MCP client, xterm registry
      agent-adapters.ts                           per-CLI flags, session-id capture, hook/MCP wiring
      addons.ts highlight.ts skills.ts usage.ts   addon contract, highlighter, skills, usage est.
    domains/             feature domains; each owns its view, components, logic (runner), actions:
      session/           terminal sessions + GUI threads: Workspace, Pane (panels: Files, Search,
                         Changes, Shell, Preview, Activity, Subagents, Watcher, Prompts, addon;
                         docked or in a side rail), TerminalPane, GuiPane, GitPanel (git workbench
                         shared by the review drawer + task drawer), run ledger (runs.ts,
                         run-tracker.ts), progress, NewSessionDialog (worktree + OS sandbox)
      chat/              ChatView, ChatPane, runner, agent (in-app chat agents: slash skills,
                         attachments/vision, ask-mode approvals, durable workspace memory)
      board/             Board + TaskSpecForm + ReviewPanel (review queue: diff/approve-merge/
                         request-changes), RunControl (Work Sidebar), watcher-runner + watcher,
                         task-state (kanban; delete archives, hard delete only from Archived)
      master/            Sidebar + MasterChat + MissionControl, runner + monitor-runner,
                         master/tools/prompt/monitor harnesses
      addons/            AddonsView/AddonView/AddonFrame, addon-api, addon-agent/editor/gen
      activity/          workspace-aware event/notification service
      remote/            phone companion driver: snapshots, command queue, pairing, push alerts
      settings/          SettingsView, ToolsView, integrations + MCP/plugin import
      schedules/         Schedules, TemplatesView
      workspace/         workspace switch/create/archive/delete, satellite windows
      shell/             app chrome + top-level views: TitleBar, IconRail, CommandPalette,
                         ControlCenter, Timeline, Drawer, SlideOver, Toast, UsageSummary
  src-tauri/
    src/                 backend domains; each module keeps its managed state,
                         logic, #[tauri::command] boundary, and tests together
      lib.rs             composition root: modules, managed state, invoke_handler
      main.rs            dispatches helper modes (detached/ACP hosts, `yaam` CLI) before Tauri boots
      setup.rs           one-time startup (CLI shim, hook listener, dock icon, logging); util.rs helpers
      domains/session.rs SessionManager PTY engine + CLI session-id detection
      domains/detach.rs  detached PTY hosts that survive an app restart
      domains/acp.rs, acp/, acp_host.rs   GUI threads: ACP client, Codex app-server, quit-surviving hosts
      domains/thread_history.rs           GUI thread history files (sessions/<id>.history.jsonl)
      domains/hooks.rs cli.rs osc.rs transcript.rs opencode.rs   structured sensing: hook/MCP/CLI
                         listener, `yaam` CLI, OSC resume reports, transcript tails, OpenCode events
      domains/state.rs   atomic persistence: main partition + per-session files
      domains/git.rs, domains/fs.rs   git status/diff/stage/commit/snapshots; fs, text search,
                                      timeout-bounded exec
      domains/github.rs  PR status/create through the user's `gh`
      domains/worktree.rs, worktree/  git-worktree isolation (single- and multi-repo folders):
                                      create/diff/check/merge/remove under ~/.yaam/worktrees
      domains/sandbox.rs              OS write-sandbox wrapper for local sessions
                                      (sandbox-exec/Seatbelt on macOS, bwrap on Linux)
      domains/search.rs  tantivy full-text index over chat transcripts
      domains/mcp.rs     local stdio MCP child-process transport
      domains/bedrock.rs AWS Bedrock InvokeModel bridge + credential parsing/caching
      domains/secrets.rs OS-keychain credential storage (keyring)
      domains/remote.rs remote_ws.rs remote_push.rs   phone companion server (axum, WS, Web Push)
      domains/watch.rs open.rs preview.rs icons.rs power.rs   fs watch, native open, rich preview
                                      scheme, Finder icons, keep-awake
    capabilities/default.json   Tauri ACL permissions
    tauri.conf.json      productName YAAM, identifier dev.yaam.conductor (kept for state compat)
    icons/               app icons, generated from app/app-icon.svg via `tauri icon`
docs/README.md           current architecture/domain/security documentation index
docs/addons.md           canonical addon architecture + authoring reference
registry/                seed addon registry
  src/                   EDITABLE addon sources (toolchain projects: addon.config.ts + view + TS handlers)
  packages/              GENERATED folder-format addons + packed *.yaam.json — never edit by hand
  index.json             registry index (updated by yaam-addon publish / scripts/build-addons.mjs)
  agents/                portable durable-agent profiles (*.agent.json)
  detection-rules.json   screen-detection rules served to installed apps (a test keeps it equal to
                         domains/session/detection-rules.ts)
sdk/                     addon developer toolkit (npm workspace — build with `cd sdk && npm run build`):
  addon-sdk/             @yaam/addon-sdk: typed API mirror + bridge + React bindings + testing stub + ui.css
  yaam-addon/            build tool + CLI (build/pack/publish/dev/validate)
  create-yaam-addon/     scaffolder (react-ts + vanilla templates)
toolkit/                 vanilla (no-build) addon kit: sdk.js + ui.css + template
scripts/pack-addon.mjs   folder-format addon → single-file .yaam.json (vanilla path)
scripts/build-addons.mjs rebuild + publish every registry/src project into registry/packages
scripts/validate-registry.mjs  registry integrity/version/scope-diff check (also runs in CI)
scripts/release.sh       build, sign, and publish a release with OTA updater artifacts (see DEVELOPMENT.md)
design/                  original HTML design mockups (historical reference)
```

Note: the identifier is still `dev.yaam.conductor` and the state file is
`conductor-state.json` — kept deliberately so existing installs keep their data.
Don't "fix" these to say yaam; it breaks state compatibility.

## Build / run / verify

Run everything from `app/`. Cargo must be on PATH (`export PATH="$HOME/.cargo/bin:$PATH"`).

- `npm run tauri dev` — run the app with hot reload. Frontend edits HMR instantly;
  Rust edits trigger an automatic recompile + relaunch.
- `npx tsc --noEmit -p tsconfig.app.json` — typecheck the frontend. **Always run
  before committing.** (A bare `npx tsc --noEmit` silently checks NOTHING — the
  root tsconfig is a solution-style config with `files: []`.)
- `npm run lint`: oxlint. It exits 0 with pre-existing warnings, mostly
  `only-export-components` in files that export both a component and helpers,
  plus a few `exhaustive-deps` and one `no-control-regex`. Don't add new ones.
- `npm test`: run the full frontend Vitest suite once (`vitest run`);
  `npx vitest run <path>` runs one file.
- `npm run build`: production frontend build (`tsc -b && vite build`).
- `npm run build:mobile`: rebuild the phone companion bundle into
  `src-tauri/src/domains/remote-app.html` + `remote-dist/assets` (both
  committed). Run it after editing `src/mobile/` or shared code it imports.
- `(cd src-tauri && cargo check)` — typecheck Rust. `cargo test --lib` runs the
  colocated backend domain tests.
- `npm run tauri build`: release bundle (.app + .dmg). Ad-hoc signed
  (`signingIdentity: "-"`); no notarization. `createUpdaterArtifacts` is on, so
  the OTA archive is signed with `TAURI_SIGNING_PRIVATE_KEY`; real releases go
  through `scripts/release.sh`.

Whole gate before a commit: `npx tsc --noEmit -p tsconfig.app.json && npm run lint && (cd src-tauri && cargo check)`.

## Architecture notes that will bite you

**One data store, plain domain runtimes.** State lives in one **Zustand** store
(`core/store.ts`); `dispatch(updater)` replaces state with full-object/no-op
semantics. `app/conductor-runtime.ts` builds a non-React `AppRuntime` from four
plain subsystems under `app/runtime/` (session/board, addon, chat/boot,
Master/scheduler), then composes domain-owned action factories. `store.tsx` only
constructs/starts/disposes that runtime and provides its stable actions. Runtime
maps, timers, histories, queues, subscriptions, and abort controllers belong to
their subsystem—not Zustand and not React. Typed refs in `app/runtime/refs.ts`
exist only for genuine construction cycles. Components use
`useConductorSelector`; do not reintroduce full-state subscriptions on hot
surfaces. See `docs/architecture.md` and `docs/frontend-domains.md`.

**StrictMode double-invokes reducers.** Never put side effects (launching,
scheduling, network) inside a dispatch updater — they'll fire twice. Do the
side effect outside `dispatch`, and Master events dedupe on a 10s window.

**Contexts live in `context.ts`, not `store.tsx`.** Moving `createContext` into
the hot-reloaded store recreates context identity on HMR and blanks the app
("useConductor outside provider"). Keep them in the stable module.

**Persistence + migrations.** State is written through one selector per
partition (`infrastructure/persistence/schema.ts`): `selectMainState` → the low-churn main blob
(`conductor-state.json`), and `selectSession` → one file per session
(`sessions/<id>.json`, diff-written so a terminal line rewrites only that
session). Direct Zustand subscriptions in `infrastructure/persistence/runtime.ts`
drive debounced writers. Tauri close is vetoed while an awaited, 3s-bounded
flush completes; `beforeunload` is only a browser fallback. Rust writes are
atomic (temp + fsync + rename + `.bak`) and hydration recovers from the backup.
When you add a new persisted top-level field, you MUST:
1. add it to `PersistedState` (`core/entities.ts`) and to the owning domain's
   slice interface (`domains/<domain>/slice.ts`, composed into `AppState` in
   `core/types.ts`),
2. seed it in that slice's `fresh<Domain>Slice()` (spread by `core/data.ts`
   `seedState()`),
3. hydrate it defensively: `field: p.field ?? s.field ?? <empty>`,
4. add it to the matching selector — `selectMainState` for a normal durable
   field or `selectSession` if it lives on an agent,
5. add its reference to the matching change detector in
   `infrastructure/persistence/subscribe.ts`,
6. **guard every read with `?? []` / `?? {}`** — existing users have saved states
   that predate your field. (The templates crash was exactly this: a saved state
   without `templates` made `s.templates.find` throw. See commit 7edf98a.)

**Multi-window: one state owner, satellites are runtime-lite.** A workspace can
be spun out into its own OS window (`core/window-role.ts`: `?win=ws&ws=<id>`).
All windows share one Tauri backend (PTYs/`invoke`/`session-*` broadcasts are
global), but only the **main** window runs persistence, Master/scheduler, addon
hooks, and integrations — a `workspace` satellite gates those off
(`role.kind === 'main'` checks in `conductor-runtime.ts`/`chat.ts`) and instead
forwards its slice to main via `ws:sync`/`ws:reattach` events
(`infrastructure/native/windows.ts`), so there is never a second writer of
`conductor-state.json`. Never start persistence or the autonomous loops in a
satellite — and the gating is defense-in-depth, not just call-site discipline:
`createPersistenceRuntime({ isMain: false })` refuses every write path
(including markReady's secret-migration re-save), and
`createMasterSubsystem(..., role)` makes `runMaster`/`masterEvent` explicit
no-ops in a satellite regardless of credentials. `detachedWorkspaces` is runtime-only (NOT in `selectMainState`) and
hides spun-out workspaces from that window's switcher; main's scheduler skips
detached workspaces, so a spun-out workspace's schedules pause until it
reattaches. See
`docs/architecture.md` § Multi-window workspace satellites.

**Terminals are a module-level registry, not React state.** `terminals.ts` owns
xterm instances keyed by session id. Panes attach/detach the DOM element on
mount/unmount; live PTYs get **zero** replayed scrollback (replaying into an
alternate-screen TUI corrupts it) and a `repaintSession` SIGWINCH jiggle instead.

## LLM layer

Provider-agnostic. `PROVIDERS` in `llm/client.ts`: `anthropic`, `openai`,
`deepseek`, `kimi`, `gemini`, `glm`, `bedrock`, `local` (keyless Ollama / LM
Studio / llama-server), `custom` (OpenAI-compatible), `anthropic-compat`.
`buildMonitorCfg` lets monitors, watchers and addon agents run on the `local`
provider (`settings.monitorProvider`) while Master stays remote. Two wire protocols: Anthropic Messages and OpenAI
chat-completions, adapted to a common internal shape; `callApiStream` adds SSE
streaming for both (Bedrock falls back to buffered). HTTP goes through the
Tauri http plugin to dodge CORS.

- **Credentials**: `hasCreds(settings)` is the gate — true if provider is bedrock
  (AWS credential chain), or there's an API key, or a **credential command** is
  set. A credential command (e.g. `claude default-credential-export`) is a shell
  command whose stdout yields the key/token; parsed, cached until its stated
  expiry, and re-run on 401/403. Bedrock parses AWS credential JSON
  (`aws configure export-credentials` shape, nested `Credentials`, or `AWS_*`
  env lines) in `src-tauri/src/domains/bedrock.rs`, with an optional refresh command (`aws sso login`).
- **Master harness** (`domains/master/master.ts`): tool loop capped at 10 iters, temperature
  0.2, with an **integrity check** — if the model claims it took an action but
  called no tool, the turn is retried. Master must actually drive terminals via
  the `press_keys` / `send_to_session` tools; the no-narration prompt rules and
  the integrity check exist to stop hallucinated "I did X" replies.
- **Monitors** (`domains/master/monitor.ts`): one per session, private capped history, only
  `report_to_master` surfaces a digest to Master. Sessions bound to a board task
  bypass the generic monitor — their task's **watcher** is the monitor.
- **Task watchers** (`domains/board/watcher.ts`): one per kanban task — a mini-Master that
  owns spawning (always ONE-SHOT sessions; can run several), verifies acceptance
  criteria against `check_session` ground truth, moves the card, and chats with
  the user in the card thread. Invariants live in the memory notes: task sessions
  are always ephemeral; template schedules always create board tasks; templates
  themselves stay purpose-neutral (the spawn path layers `taskWorkText` into
  `{task}` and appends the criteria/goal contract after the composed prompt).
- **Chat agents** (`domains/chat/agent.ts`): Chat-view sessions (`Agent.kind==='chat'`,
  no PTY) with file/exec/skill/MCP tools and streaming; per-type provider config
  (`chatAgentTypes`, `buildChatCfg`), per-session model, optional persona
  (`personas`) and chosen skill sources (`skills.ts` registries + local `skills`).
  File writes are sandboxed to the chat's working folder; truncated tool-call
  args (`incompleteArgs`) are refused, not run with `{}`. Streaming routes a
  thinking channel separate from the answer (rendered as a collapsible block);
  thinking is kept out of replayed API history. Excluded from workspace
  tabs/groups/overview; transcripts feed the Tantivy index (`src-tauri/src/domains/search.rs`) and
  chats auto-title after the first turn unless renamed.
- **Addon agents** (`domains/addons/addon-agent.ts`): optional per-addon harness whose tools
  are the addon's permission-scoped API; woken by subscribed hooks or `agent.wake`.

## Settle / detection pipeline (subtle — don't casually change)

Structured sources win where a session has them: lifecycle hooks (Claude,
Kiro), the OpenCode event bus, ACP/Codex events for GUI threads, and agent
reports (OSC 7501, `yaam`/MCP `report_status`); `signal-sources.ts` tracks that
coverage and the screen heuristics stand down for covered sessions. See
`docs/agent-api.md`. For everything else:

Terminals, especially full-screen TUIs, redraw constantly and emit no newlines.
Detection is driven by a **raw-activity settle timer** (~3s of quiet), then a
screen scan of the xterm buffer (`readScreen`), not by line streaming. Screen
rules are data (`domains/session/detection-rules.ts`, updatable from
`registry/detection-rules.json`). Key rules:

- Alternate-screen (TUI) sessions are exempt from the plain prompt heuristic;
  scroll/arrow/mouse CSI sequences don't count as user input (they used to spam
  Master).
- Permission/needs-input detection only runs **after output settles**, using
  `TUI_PROMPT_RE` / option extraction, with dedupe.
- "Finished responding" is deterministic: on settle, if the session isn't the
  one being actively watched, set `attention` + notify — not gated on the LLM.
- `Agent.ignoreNeeds` (Ignore needs action) makes `setNeedsInput` raise nothing
  for that session (a GUI thread still shows Waiting), and settle skips its
  Master/monitor prompt notes; only a task watcher still hears the prompt.

## Sessions, resume, ephemeral

- CLI session ids (for resume): Claude and Gemini get an id minted at launch
  (`--session-id`); Claude's `/clear` and `/resume` are followed through the
  `SessionStart` hook. Codex, OpenCode, and omp ids are captured by **file
  birthtime**, not mtime, from their session stores (newest file created after
  spawn; mtime is unreliable because a concurrent conversation can touch an
  older file). See `detect_cli_session`.
- **Ephemeral agents** (`Agent.ephemeral`, from templates in `-p`/`exec` mode):
  a clean process exit is task *completion*, not an anomaly — it's logged/notified
  as "completed", the monitor summarizes the final screen, and `autoArchive`
  optionally tidies the pane ~12s later. Non-ephemeral exits are treated as before.

## Agent templates, cron, scheduling

- `AgentTemplate` (types.ts): mode `ephemeral | interactive`, prompt (`{task}`
  placeholder), system prompt, model, approval (`safe|edits|full`), cwd, extra
  args, autoArchive. `buildTemplateCommand()` in `domains/schedules/template-command.ts`
  composes the prompt; the per-CLI flags live in `core/agent-adapters.ts`.
  claude: `-p`, `--model`, `--append-system-prompt`,
  `--permission-mode acceptEdits`, `--dangerously-skip-permissions`; codex:
  `exec --skip-git-repo-check`, `-m`, `--sandbox read-only`,
  `--sandbox workspace-write`, `--dangerously-bypass-approvals-and-sandbox`.
  It's shell-quote-safe, and takes an optional `contract` appended after the
  composed prompt (the board's criteria/goal layer).
- Templates launch from the Templates view, NewSessionDialog, board tasks, cron
  schedules, and Master (`run_template` tool; `create_schedule` accepts a template).
- The 15s ticker in `domains/schedules/runtime.ts` fires cron schedules AND scheduled board tasks
  (`BoardTask.scheduleAt`), across all workspaces (active and background pools).

## Workspaces

Agents are global with a `workspaceId` tag. Pane layout is **tab groups**
(`TabGroup[]` + `activeGroup`, Chrome-style: each group owns slots/orientation/
splits; a session lives in at most one group; legacy `focusedIds` migrates via
`groupsFromLegacy`). The **scoped slice**
(messages/crons/tasks/events/notifications/groups) is swapped between flat state
and `workspaceData[id]` on switch (see `switchWorkspaceIn`, `scopedFromState`,
`applyScoped` in `domains/workspace/state.ts`). Templates and agentTypes are global, not scoped.
Background workspaces still fire schedules and queue Master notes.

## Addons

A full platform — see `docs/addons.md` for the canonical reference. In short:
addons are packages (single-file manifest 2 JSON, or the folder format manifest 3:
`addon.yaml` + real html/js/md files, strict YAML-subset parser in `addons.ts`)
with four capability types — a sandboxed iframe **view**, sandboxed Master
**tools**, lifecycle **hooks** (`onSessionExit`,
`onNeedsInput`, `onTaskMoved`, `onCronFired`, `masterPromptAppend`), and an
**agent** (its own LLM harness). A `contributes` block (parsed in
`core/addon-contributes.ts`, needs the `ui` grant) adds UI entry points: a view
panel docked in session panes, palette commands with shortcuts / session-tab
menu items, and terminal link handlers; all host the view through
`AddonFrame.tsx`. All converge on one permission-enforced
`AddonApi` built by `app/runtime/addon.ts` and wrapped by `enforcePermissions()`.
Scopes: `state:read`, `sessions:send`, `sessions:launch`, `tasks`, `schedules`,
`agent`, `master:prompt`, `ui`, `storage`. Views talk to the app over postMessage
(`yaam:state` push + `yaam:call` RPC, incl. `agent.wake`). Management lives in the
Addons marketplace view (multi-registry, local folder registries, ✦ Generate).

Security invariants (don't regress): fresh installs auto-grant only low-risk
scopes (`state:read`, `ui`, `storage`) — the rest (`sessions:*`, `tasks`,
`schedules`, `agent`, `master:prompt`) start off and are enabled per-addon.
`masterPromptAppend` only fires for addons holding `master:prompt`. Views get an
injected `default-src 'none'` CSP (no network) and only receive state snapshots
when the addon holds `state:read`; disabled addons get an empty grant set.
Tool and hook JavaScript also runs in an opaque-origin, network-denied iframe
with whitelisted/permission-checked RPC, a timeout, and result-size cap—never
evaluate package code in the main webview.

When extending the addon API surface: add to `AddonApi` → implement in
`makeAddonApiRaw` → map in `METHOD_PERMISSION`/`ALL_PERMISSIONS` → whitelist in
`ADDON_RPC_METHODS` → update the LLM-facing docs in `domains/master/tools.ts`
(create_addon), `addon-editor.ts`, AND `addon-gen.ts` → mirror it in the SDK
(`sdk/addon-sdk/src/types.ts` + `permissions.ts`). The mirror is gate-enforced:
`app/src/core/addon-sdk-compat.ts` fails the app typecheck and the SDK's
host-compat tests fail until both sides agree.

Shipped addons are built from `registry/src/` (see `docs/addons-tutorial.md`
§8): edit the source project, bump its version in `addon.config.ts`, then
`node scripts/build-addons.mjs <slug>` regenerates `registry/packages/`.
Dev installs (Addons → Dev install…) watch a folder and hot-reinstall on
change — `Addon.devPath` + `domains/addons/dev-watch.ts`.

## Conventions

- Match surrounding style: inline style objects, no CSS framework, CSS vars from
  `index.css` (`--bg`, `--panel`, `--line`, `--accent` gold `#F5C451`, `--green`,
  `--amber`, `--red-soft`, `--mut`, `--dim`, `--faint`). Fonts: Space Grotesk
  (`.grotesk`), IBM Plex Sans (body), JetBrains Mono (`.mono`).
- The YAAM logo is `MasterMark` in `ui.tsx` (gold rounded square + three ascending
  bars). App icons/favicon derive from `app/app-icon.svg` — regenerate with
  `npx tauri icon app-icon.svg` if it changes.
- Comments state constraints the code can't show; don't narrate the obvious.
- Enter into a session is sent as a **separate keypress 250ms after the text**
  (TUIs treat text+`\r` in one chunk as a paste). See `sendLineToSession`.

## Gotchas checklist

- New persisted field → do all 6 persistence steps above AND guard reads with `?? []`.
- New cross-referencing callback → wire through a ref if it forms a cycle.
- Don't put side effects in dispatch updaters (StrictMode double-fire).
- Don't move contexts out of `context.ts`.
- Don't replay scrollback into a live PTY.
- Don't rename the `dev.yaam.conductor` identifier or `conductor-state.json`.
- macOS "app is damaged": `xattr -cr /Applications/YAAM.app` (unsigned/ad-hoc).
