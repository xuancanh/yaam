# Coding in Work

Work has two kinds of session:

- **Thread** (YAAM GUI, **⌘T** or **New thread**) runs a local coding agent over a structured protocol and shows the conversation as a chat pane, with tool calls, plans, approvals and proposed diffs. It runs in a local folder or, from **Run on** on a new thread, on a saved machine over SSH.
- **Terminal session** (Native CLI, **⌘⇧T** or the terminal icon) runs the agent's own terminal UI in a PTY, locally or over SSH. Use it for templates, detached sessions and anything that depends on the agent's TUI. Its dialog's **YAAM GUI** choice opens a thread in the chosen folder instead.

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
| Oh My Pi | `omp acp` | ACP, built into omp |
| Pi | `pi-acp` | ACP via the [pi-acp adapter](https://www.npmjs.com/package/pi-acp); needs `pi` installed |
| DeepSeek Harness | `dsh --profile acp` | ACP |
| Custom ACP | your command | ACP over stdio |

A thread warns when the agent's executable is not on the login shell's PATH. For the Claude, Codex and Pi adapters it also offers **Install**, which runs `npm install -g` for that one package in the login shell (Node.js required); a stopped session whose adapter is missing offers the same button. YAAM never installs anything without that click. Sign in with the agent's own CLI first. Session records store the command, so keep credentials out of it.

**Worktree** and **Sandbox** on a new thread isolate it in a git worktree or under the OS write sandbox; ACP agents also list MCP servers to pass along. Codex has its own sandbox. If the two conflict, Codex asks before retrying outside its sandbox.

## The pane

A new thread opens as a draft: a blank page with the composer in the middle and chips for the **agent** and **folder** (recent folders, a typed path, or Choose folder…), **Worktree** and **Sandbox**. Nothing runs yet. Enter starts the agent with your message as its opening prompt, which shows at once while the agent connects. If the agent can't start (not installed, not signed in), the thread returns to the draft with your text and the error, so the fix is one Enter away. Closing an empty draft discards it.

The pane header shows the folder, the git branch and, when the folder has changes, an **N changed** button that opens the review panel.

- **Transcript.** Each stretch of tool calls and thinking folds into one recap line, such as `Ran 2 commands · 1 edit · Read 3 files`, with failures counted in red. While the agent works, the line shows its current step. Click it for every call. Replies, plans, subagents, approvals and errors always stay visible. A finished turn ends with **Worked for 1m 12s** and, when it edited files, **Review changes**. Under the composer, **Summary / All steps / Answers only** sets how much tool work shows; Ctrl+O cycles it. **Latest** appears when you scroll up. Long threads keep their whole history: the newest items stay in memory and older ones move to a history file beside the session (`sessions/<id>.history.jsonl`, without thinking or tool output, like the session file). Scrolling to the top pages them back in, or click **Show earlier messages**. Deleting the thread deletes its history.
- **Status.** Tabs, the pane header and the run list share one reading: Draft, Starting, Working (pulsing blue), Needs you (pulsing amber), Done (pulsing green until you look), Ready, Ended and Failed.
- **Tasks.** Every session, terminal or thread, keeps a ledger of what it was asked and how each ask ended. Threads record one entry per turn. Terminal sessions record one per working stretch: Claude Code and Codex sessions are named by the prompt in their transcript, and other CLIs by the line you typed. Each entry has the ask, start time and duration, steps and failed steps, the files it changed (from a working-tree snapshot when local, else the agent's edits), cost when the agent reports it, and the agent's last reply. The pane header shows the current step while it works (`Running npm test`, `Editing auth.ts`) and the last result after. Click it for **Tasks & activity → Tasks**: the full list, newest first, with the result, files that open in Files, and **Show in thread** for threads. Hovering a tab shows Task, Now and Last plus earlier asks, Control Center cards show the same, and **Recent work** there lists the latest asks across sessions. None of this needs a Master Brain; with one, the written summaries still take priority. A run interrupted by quitting YAAM shows as Stopped.
- **Composer.** Enter sends and Shift+Enter inserts a newline. ↑ in an empty composer recalls your last message. While a turn runs, Enter sends your message into it when the agent supports that (Claude Code through its ACP adapter, and Codex): the agent reads it at its next step, right after the current tool call, without stopping. It shows in the thread marked as sent during the turn. Other agents queue it for after the turn, up to five follow-ups you can edit or remove. **Interrupt** (⌘Enter) stops the turn and sends the message as soon as it has stopped. Messages from Master, quick prompts, suggestions and addons join the queue. A failed or cancelled turn pauses the queue. The round button sends; while a turn runs it becomes **Stop**. Esc also stops. If the agent has not confirmed after ten seconds, **End process** appears.
- **Slash commands.** `/` lists the agent's own commands first. ACP agents advertise theirs (Claude Code includes `/compact`, `/review` and your custom commands). Direct Codex gets `/review` (uncommitted changes, or `/review <focus>`), `/compact`, `/init` and your enabled Codex skills, run through its app server. YAAM adds `/new` (a new thread with the same agent and folder), `/diff` (the changes panel) and `/model` (the model picker), which run at once; the agent's own command wins when a name is taken.
- **Session rail.** Beside the thread: the agent, model and folder with worktree, sandbox and MCP badges; the live plan as a checklist with progress; running subagents; `+N −M` and the changed files, which open the review panel; and a context meter that suggests `/compact` or `/new` past 80%. Hide it with › and bring it back with the icon at the top right. It hides itself in narrow panes. While it shows, plans in the transcript fold to one line.
- **Theme per tab.** Right-click any tab, terminal or thread, for **Theme for this tab**: a palette just for that tab, or Default to follow Settings. In a thread, **Aa → This thread** does the same.
- **Appearance.** **Aa** under the composer sets the thread's theme (match the app, or Dark, Midnight, Forest, Light, Paper, Sakura), font (Sans, Serif, System, Mono), text size and line width. The theme only changes threads, like the terminal theme; it is also in Settings → Appearance → Thread theme.
- **Context.** Type `@` to attach a project file, or `/` for agent commands and saved skills. Drop project files on the composer or paste an image. **+** opens the file and image pickers and lists recent tool output and replies from other GUI sessions. Click an attached file to narrow its line range. YAAM rechecks attachments before sending, and refuses one that changed since you attached it.
- **Approvals.** A permission request appears above the composer with the command or path and, for edits, a line diff of what the agent proposes. Number keys pick an option (1 is the first button). Enter never answers, since it may still be held from the composer. Esc returns to the composer without deciding. The diff is the agent's claim. Check **Changes** for what actually landed.
- **Last turn.** YAAM snapshots the working tree when a turn starts and ends (through a scratch index, so your staging is untouched), so Changes can show **Last turn** next to **All changes**: exactly what one turn did, shell edits included. The last turn's divider offers **Review N changed files**. When a turn edits files, Changes opens on it by itself, unless you opened or closed Changes during that turn; closing an auto-opened panel stops it for that thread. Turn it off in Settings → Appearance → Open Changes after a turn.
- **Pull request.** The rail shows the branch's pull request through your `gh` CLI: state, checks and review. **Fix failing checks** and **Address the review** hand the details to the agent. **Watch and fix automatically** reads the PR every two minutes and wakes the agent once for each new set of failed checks or request for changes, then stops when the PR merges or closes. On a feature branch with no PR, **Push and open pull request** pushes to origin and runs `gh pr create --fill` after you confirm.
- **Preview.** When the agent starts a local server during a turn (`http://localhost:5173` in its output), the page opens once beside the thread in a sandboxed frame. The rail lists every server it mentioned with a live dot and **Open**. Type a port or a localhost URL in the address bar; other addresses open in your browser. Closing the preview stops it opening by itself for that thread.
- **Background work.** Subagents show as one line in the transcript with their current step; click for every call they made. The rail's **Background** card lists running subagents, background shells and monitors that Claude Code reports (YAAM advertises the async-task extension), with **Output** and **Stop**, and Codex commands still running after a turn. Codex command output streams while it runs.
- **Agent questions.** When the agent asks you something mid-turn (Claude's multiple-choice questions, Codex's request for input, or any ACP agent's form), it appears as a card above the composer with pickers. One single-choice question answers on click or its number key; several fields answer with **Answer**. **Skip** declines.
- **Edit an earlier message.** Hover one of your messages and choose **Edit** (Claude and Codex). Sending drops that message and everything after it from the agent's conversation, then sends the new text. Files on disk stay as they are. Claude cannot rewind before its first message.
- **Past conversations.** `/resume` or **Past conversations** in the rail lists the agent's stored conversations (Claude, Codex, Antigravity and other agents that support listing), for this folder or all. Choosing one continues it in this thread; the agent replays its history.
- **Goals (Codex).** `/goal <objective>` sets a goal; Codex starts working at once and keeps going in turns of its own until it marks the goal complete, hits its budget, or needs you. Those turns show like any other. The rail's **Goal** card shows the objective, status, tokens and time, with **Pause**, **Resume** and **Clear** (also `/goal pause`, `/goal resume`, `/goal clear`). Antigravity has its own `/goal` command.
- **Usage.** Claude reports the session's cost and Codex its total tokens; the rail and the usage summary show the real figures instead of estimates.
- **Remote machines.** **Run on** on a new thread picks a saved machine (Settings → Machines). The agent runs there through a plain `ssh` pipe in the remote login shell, so it must be installed and signed in on that machine. Files and Changes browse the remote folder; worktrees, the sandbox, MCP servers, last-turn snapshots, previews and pull requests are local only.
- **Reopen on launch.** Threads that were connected when YAAM quit reconnect on the next launch and reload their conversation where the agent supports it. Threads you stopped stay stopped. Turn it off in Settings → Appearance.
- **Find.** ⌘F, or **More → Find in thread**, highlights every match; Enter and Shift+Enter step through them, opening folded work that holds one.
- **Side questions.** `/side` or **Ask on the side** opens a draft thread beside this one with the same agent and folder and a recap of this thread, for questions that shouldn't interrupt it. Nothing is written back to the main thread.
- **Changes.** **N changed** in the header opens the Git workbench. Click a diff line's gutter to leave a comment; **Send N comments to agent** delivers them as one message.
- **Settings.** Model, reasoning and mode selectors sit inside the composer, next to **+**, when the agent offers them. The context percentage and sandbox state sit under it.

The pane header works as it does for CLI sessions: Files, Changes, a quick shell (⌘J), quick prompts, the flow timeline (built from the thread's own history), tasks and activity, addon panels and the task watcher. A `{selection}` quick prompt uses the text selected in the transcript.

When the process stops, the pane offers **Resume** if the agent supports it, **New with recap**, which starts a new conversation with a short recap in the draft, **New conversation** and **Edit command**. Queued messages that were not sent stay listed so you can restore or discard them.

## Templates, schedules and tasks

Templates, schedules and board tasks can use a GUI agent type. The session starts and sends the template prompt, with the system prompt in front, as its first message. A one-shot session closes when that turn ends, and the result goes to the task watcher like a CLI exit. Approvals appear in the pane as usual. The template's model, approval mode, extra CLI flags and remote machine do not apply to GUI agents.

For a GUI agent, a template's **model** is matched against the agent's own model list and its **approval** level against the agent's mode (Ask, Accept edits, Bypass) once it connects, before the first message. Codex threads start with the matching policy: safe is read-only, full never asks.


## Phone

A paired phone shows GUI sessions as a conversation. It can send messages and photos, steer a Codex turn, stop a turn, change the model, answer approvals (small proposed edits are shown inline), resume a stopped session and leave review comments on the diff. A clipped request can only be answered on desktop.
