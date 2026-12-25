# YAAM: Yet Another Agent Manager

YAAM is a macOS desktop app for running many coding agents at once. Claude Code, Codex, Gemini CLI, OpenCode, Antigravity, Kiro, Pi, Aider or any shell each run in a session of their own. YAAM shows you which ones are working, how far along they are, and which ones need you. You can drive them yourself, hand work to an orchestrator, or follow along from your phone.

Built with [Tauri 2](https://tauri.app), React and TypeScript.

![Work view: the Sidebar groups sessions by what needs you, a thread shows the agent's steps and plan](docs/workspace.png)

## Install

Download the latest `.dmg` from [Releases](https://github.com/xuancanh/yaam/releases). Updates are signed and install over the air.

The app is ad-hoc signed. If macOS says it is damaged, run `xattr -cr /Applications/YAAM.app`.

To build from source, see [Development](#development).

## Two ways to run an agent

Press **⌘T** for a **thread** or **⌘⇧T** for a **terminal session**. Both can sit side by side in split panes.

- **Threads** run the agent over a structured protocol (the Codex app server, or ACP for Claude Code, Gemini, OpenCode, Antigravity, Kiro, Pi and others) and show the work as a conversation. You get folded tool steps, the live plan, approvals with proposed diffs, subagents you can open, a diff of each turn, and pull request status. See the [coding guide](docs/desktop-coding.md).
- **Terminal sessions** run the agent's own TUI in a real PTY. Claude Code hooks and transcripts, Codex rollouts and agent-reported status give YAAM exact state instead of screen guesses. A session can be detached so it outlives the app, or run on a saved SSH machine inside tmux.

![A thread and a terminal session side by side, with plan progress on the tab](docs/split-panes.png)

## Keep track of everything

- **Progress, not just "busy".** Tabs and Sidebar rows show the agent's plan as `3/5` with a bar and the current step. Notifications say how far a session got and how it ended.
- **Needs you.** Sessions waiting on an approval or a question float to the top with Approve, Deny and Dismiss. You can mute needs-action alerts per session.
- **Activity.** Every session keeps a ledger of what it was asked, the actions it took, the files it changed and its final reply, for threads and terminal sessions alike.
- **Session panels.** Files, Search in files (**⌘⇧F**), Changes (a Git workbench), a quick shell (**⌘J**), Preview for local dev servers, Activity and Subagents. Dock them beside the session, or switch to a side rail where each panel replaces the main view.

![Activity in the side rail: each ask with its actions and result](docs/activity.png)

## Beyond sessions

- **Master.** An optional orchestrator LLM you chat with. It launches and messages sessions, answers questions about them, and builds schedules and tools. Per-session monitors send it short digests instead of raw terminal output. Everything else works without it.
- **Task board.** A kanban where a watcher LLM drives each card: it drafts acceptance criteria, starts one-shot sessions, checks their results and moves the card. Tasks can run in isolated git worktrees, and the review queue merges them back.
- **Chat.** In-app assistants with file, shell, web, MCP and skill tools, ask-before-acting approvals, durable memory, and agents with a home folder and scheduled loops.
- **Phone.** Turn on Settings → Remote Control and pair a phone. It can follow threads and terminals, answer approvals, and start tasks over your LAN, Tailscale or a Cloudflare Tunnel. Everything still executes on your Mac.
- **Workspaces.** Separate sets of sessions, boards and schedules that keep running in the background. You can pop one out into its own window.
- **Addons.** Sandboxed views, Master tools, hooks and agents, with a marketplace and an AI generator. See the [addon docs](docs/addons.md).
- **Schedules and templates.** Run sessions or board tasks on cron, from reusable launch templates.
- **Providers.** Anthropic, OpenAI, Gemini, DeepSeek, Kimi, GLM, AWS Bedrock, any OpenAI- or Anthropic-compatible endpoint, and local servers such as Ollama or LM Studio.
- **Agents can drive YAAM.** A `yaam` command, a local API and open status escape codes let agents report progress and launch work. See [agent-api.md](docs/agent-api.md).

| Task board | Chat |
| --- | --- |
| ![Task board with watcher-driven cards](docs/board.png) | ![A chat agent answering with a table](docs/chat.png) |

## Documentation

[docs/README.md](docs/README.md) is the index. Good starting points:

- [Coding in Work](docs/desktop-coding.md): threads, terminal sessions, panels, approvals and the phone
- [System architecture](docs/architecture.md) and [security model](docs/security.md)
- [Agents driving YAAM](docs/agent-api.md)
- [Addon tutorial](docs/addons-tutorial.md)

## Development

You need Node 20.19+ (or 22.12+), Rust (via rustup) and the Xcode command-line tools.

```sh
cd app
npm install
npm run tauri dev      # run with hot reload
npm run tauri build    # build a bundle
```

[DEVELOPMENT.md](DEVELOPMENT.md) covers the checks to run before a pull request and how releases are made. Issues and pull requests are welcome.

## License

[MIT](LICENSE) © 2026 xuancanh
