# YAAM documentation

These documents describe the current implementation. When code and an older
planning document disagree, the implementation documents below are canonical.

## Using YAAM

- [Coding in Work](desktop-coding.md): GUI threads and terminal sessions,
  progress and needs-action, session panels (Files, Search, Changes, Shell,
  Preview, Activity, Subagents) and the side rail, approvals and the phone.
- [Agents driving YAAM](agent-api.md): the `yaam` command and local API, the
  worker contract, agent-reported status (OSC 7501/7577), detection rules as
  data, and GUI threads that sleep or keep running across a quit.
- [Durable agents](durable-agents.md): identity, file brain, reflection, loops,
  dashboards, import/export and marketplace lifecycle.
- [On-device LLM for monitors](local-llm.md): the local-server provider, the
  planned built-in llama.cpp engine, and the 2026-11 Qwen3 benchmark.

## Architecture

- [System architecture](architecture.md): processes, runtime composition,
  state, data flows, persistence, technologies and operating constraints.
- [Frontend domains](frontend-domains.md): application-runtime and React
  domains, their state, actions, services, UI, dependencies and tests.
- [Backend domains](backend-domains.md): Rust/Tauri domains and the IPC command
  boundary.
- [Process model](process-model.md): Tauri/webview ownership, PTY trees, GUI
  agent processes, detached hosts, child processes, boot, reload and shutdown.
- [Communication protocols](communication-protocol.md): Tauri events, window
  sync, hooks and the local API, mobile HTTP/WebSocket/SSE, detached frames,
  MCP and provider wire formats.
- [Persistence schema](persistence-schema.md): partitions, hydration,
  migrations, keychain mirroring, atomic writes and field-addition rules.
- [Terminal streaming and watcher deep dive](tui-streaming-and-watcher.md): PTY
  bytes, settle detection, structured signals, monitors, watchers and their
  bounded flows.
- [Current implementation design](design-runtime-2026-07.md): the July 2026
  design chapter for workspace ownership, remote control, terminal/files
  boundaries, sandboxing and persistence, with dated notes on later changes.

## Security

- [Security model](security.md): trust zones, authorization layers, secret and
  filesystem handling, addon isolation and known limitations.
- [Command authorization](command-authorization.md): actor identity, capability
  policy, approvals, audit entries and migration status.
- [Session sandbox audit (2026-07)](sandbox-audit-2026-07.md): threat model,
  findings, executed hardening, lifecycle coverage and residual limitations.
- [Engineering audit (2026-07)](engineering-audit-2026-07.md): a dated
  codebase review.

## Addons and chat

- [Addon architecture and authoring](addons.md): package format, permissions,
  view bridge, handlers, hooks, agents and registry format.
- [Addon tutorial](addons-tutorial.md): a hands-on walkthrough for building and
  publishing a registry addon.
- [Chat requirements](chat-requirements.md): product and safety requirements
  for conversations, tools, compaction, providers and durable agents.

## Product and contributor references

- [Product overview](../README.md)
- [Development guide](../DEVELOPMENT.md)
- [Repository agent context](../AGENTS.md)
- [Planning documents](planning/README.md): roadmaps (December 2026 is
  current), proposals and historical implementation plans.

The `design/` directory is the original HTML visual prototype. Runtime behavior
is defined by `app/src` and `app/src-tauri/src`; the implementation documents
above record what the prototype does not.
