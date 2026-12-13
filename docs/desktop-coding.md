# Coding in Work

**Work → New agent session** offers two interfaces:

- **Native CLI** runs the agent's own terminal UI in a PTY, locally or over SSH. Use it for templates, detached sessions and anything that depends on the agent's TUI.
- **YAAM GUI** runs a local coding agent over a structured protocol and shows the conversation as a chat pane, with tool calls, plans, approvals and proposed diffs. It needs an absolute local folder and stops when YAAM quits.

## Agents

| Choice | Default command | Protocol |
| --- | --- | --- |
| Codex | `codex app-server` | [Codex app-server](https://developers.openai.com/codex/app-server/), workspace writes, on-request approvals |
| Claude Code | `claude-agent-acp` | ACP via the [Claude adapter](https://github.com/agentclientprotocol/claude-agent-acp) |
| Codex via ACP | `codex-acp` | ACP via the [Codex adapter](https://github.com/agentclientprotocol/codex-acp) |
| OpenCode | `opencode acp` | ACP |
| Gemini CLI | `gemini --acp` | ACP |
| Antigravity | `agy acp` | ACP, built into the [Antigravity CLI](https://antigravity.google/docs/cli/acp/) |
| Kiro | `kiro-cli acp` | ACP |
| DeepSeek Harness | `dsh --profile acp` | ACP |
| Custom ACP | your command | ACP over stdio |

The dialog warns when the executable is not on the login shell's PATH. For the Claude and Codex adapters it also offers **Install**, which runs `npm install -g` for that one package in the login shell (Node.js required); a stopped session whose adapter is missing offers the same button. YAAM never installs anything without that click. Sign in with the agent's own CLI first. Session records store the command, so keep credentials out of it.

**Advanced** offers an isolated git worktree, the OS write sandbox and, for ACP agents, MCP servers to pass to the agent. Codex has its own sandbox. If the two conflict, Codex asks before retrying outside its sandbox.

## The pane

A new session opens on a blank thread: the greeting and the composer sit together in the middle, and the composer docks to the bottom after the first message. There is no first-prompt field in the launch dialog; you type the task in the thread, where `@`, `/`, attachments and the model picker already work.

- **Transcript.** Each stretch of tool calls and thinking folds into one recap line, such as `Ran 2 commands · 1 edit · Read 3 files`, with failures counted in red. While the agent works, the line shows its current step. Click it for every call. Replies, plans, subagents, approvals and errors always stay visible.
- **Composer.** Enter sends and Shift+Enter inserts a newline. ↑ in an empty composer recalls your last message. While a turn runs, Enter queues up to five follow-ups, which you can edit or remove. Messages from Master, quick prompts, suggestions and addons join the same queue. A failed or cancelled turn pauses the queue. On Codex, **Steer** sends the draft into the running turn. The round button sends; while a turn runs it becomes **Stop**, and **Queue** appears once you type. Esc also stops. If the agent has not confirmed after ten seconds, **End process** appears.
- **Context.** Type `@` to attach a project file, or `/` for agent commands and saved skills. Drop project files on the composer or paste an image. **+** opens the file and image pickers and lists recent tool output and replies from other GUI sessions. Click an attached file to narrow its line range. YAAM rechecks attachments before sending, and refuses one that changed since you attached it.
- **Approvals.** A permission request appears above the composer with the command or path and, for edits, a line diff of what the agent proposes. Number keys pick an option (1 is the first button). Enter never answers, since it may still be held from the composer. Esc returns to the composer without deciding. The diff is the agent's claim. Check **Changes** for what actually landed.
- **Changes.** The strip above the thread shows the branch and, when the folder has changes, an **N changed** button that opens the Git workbench.
- **Settings.** Model, reasoning and mode selectors sit inside the composer, next to **+**, when the agent offers them. The context percentage and sandbox state sit under it.

The pane header works as it does for CLI sessions: Files, Changes, a quick shell (⌘J), quick prompts, activity, addon panels and the task watcher. A `{selection}` quick prompt uses the text selected in the transcript.

When the process stops, the pane offers **Resume** if the agent supports it, **New with recap**, which starts a new conversation with a short recap in the draft, **New conversation** and **Edit command**. Queued messages that were not sent stay listed so you can restore or discard them.

## Templates, schedules and tasks

Templates, schedules and board tasks can use a GUI agent type. The session starts and sends the template prompt, with the system prompt in front, as its first message. A one-shot session closes when that turn ends, and the result goes to the task watcher like a CLI exit. Approvals appear in the pane as usual. The template's model, approval mode, extra CLI flags and remote machine do not apply to GUI agents.

## Phone

A paired phone shows GUI sessions as a conversation. It can send messages and photos, steer a Codex turn, stop a turn, change the model, answer approvals (small proposed edits are shown inline), resume a stopped session and leave review comments on the diff. A clipped request can only be answered on desktop.
