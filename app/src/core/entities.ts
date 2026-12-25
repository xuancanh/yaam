// Entity and record types for every domain. This is the shared type hub with
// no imports from domain folders, so domain state slices can import entities
// here without a cycle. core/types re-exports everything below as a barrel and
// composes the domain slices into AppState.

export type LogKind = 'sys' | 'you' | 'run' | 'out' | 'think' | 'edit' | 'warn' | 'err'

export interface LogLine {
  t: LogKind
  x: string
}

export type AgentStatus = 'running' | 'idle' | 'needs' | 'error'

export type Perm = 'Off' | 'Ask first' | 'Auto' | 'Approval'

export interface MemorySource {
  id: string
  label: string
  detail: string
  tokens: number
  on: boolean
}

export interface AgentTool {
  id: string
  name: string
  on: boolean
  perm: Perm
}

export type HunkKind = 'add' | 'del' | 'ctx' | 'meta'

export interface DiffHunk {
  t: HunkKind
  x: string
}

export interface DiffFile {
  file: string
  add: number
  del: number
  hunks: DiffHunk[]
}

export interface Snapshot {
  label: string
  time: string
}

export interface ChatAttachmentRecord {
  name: string
  kind: 'text' | 'image'
  text?: string
  mediaType?: string
  path?: string
}

export interface ChatToolEvent {
  id: string
  at: number
  name: string
  input: string
  result: string
  status: 'completed' | 'failed' | 'denied' | 'truncated'
}

export interface ChatTurn {
  id: string
  at: number
  startedAt: number
  completedAt?: number
  status: 'running' | 'complete' | 'stopped' | 'failed'
  model: string
  input: {
    text: string
    attachments: ChatAttachmentRecord[]
    skill?: string
  }
  assistantText?: string
  error?: string
  tools: ChatToolEvent[]
  usage?: {
    inputTokens: number
    outputTokens: number
  }
  promotedTaskId?: string
}

export interface ChatQueuedMessage {
  id: string
  at: number
  text: string
  attachments: ChatAttachmentRecord[]
}

export interface ChatComposerState {
  draft: string
  attachments: ChatAttachmentRecord[]
  queue: ChatQueuedMessage[]
  mode?: 'replace' | 'fork'
  sourceTurnId?: string
}

/** Transient per-session runtime state — NOT persisted. Hydration re-derives it
 *  (restored sessions always start idle). Split out from the durable SessionRecord
 *  so the persistence boundary is explicit and type-enforced rather than an ad-hoc
 *  field list. Live process handles and callbacks stay outside the store. */
export interface SessionRuntimeState {
  status: AgentStatus
  /** transient escalation reason shown while a session waits on the user */
  escReason?: string
  /** transient: the PTY is actively streaming output right now (drives the tab's
   *  blinking "responding" indicator). Cleared once output goes quiet. */
  responding?: boolean
  /** transient: the monitor's proposed next actions — chips the user can click
   *  to send straight to the session. Cleared on click/dismiss/new turn. */
  suggestions?: SuggestedAction[]
  /** transient: what the chat agent's current tool call is doing right now
   *  (live activity line under the transcript while a tool runs) */
  chatActivity?: string
  /** UI snapshot only. The Rust peer owns pending RPCs and validates reply tokens. */
  acpLive?: {
    connection?: string
    ready?: boolean
    busy?: boolean
    pending?: AcpDecision[]
    error?: string
    turnId?: number
    protocol?: string
    delivery?: 'queued' | 'written' | 'responding'
    cancelling?: boolean
    changingModel?: boolean
    model?: GuiOption
    controls?: GuiOption[]
    commands?: GuiCommandInfo[]
    usage?: { used: number; size: number; lastRequest: boolean }
    /** Plan and rate limits the agent reported (Claude quota, Codex rate limits). */
    limits?: GuiMeter[]
    /** What the agent says it is doing beyond its steps: compacting,
     *  reconnecting, waiting on a background terminal, running a hook. */
    status?: { text: string; detail?: string }
    /** The name the agent gave the conversation. */
    title?: string
    /** Background shells, monitors and tasks the agent reported (Claude Code). */
    tasks?: GuiTask[]
    /** template settings applied when the agent connects, then cleared */
    bootModel?: string
    bootApproval?: 'safe' | 'edits' | 'full'
    /** Questions the agent is waiting on (Claude's AskUserQuestion, Codex request_user_input). */
    questions?: GuiQuestion[]
    /** Codex goal mode: the objective it works toward across turns. */
    goal?: { objective: string; status: string; tokensUsed: number; tokenBudget?: number | null; timeUsedSeconds: number }
    images?: boolean
    /** The agent takes a message during a turn and reads it at its next step
     *  (Codex turn/steer, Claude's _session/steering). */
    steering?: boolean
    /** Send the queue head as soon as the cancelled turn ends. */
    interruptSend?: boolean
    mcp?: string[]
    context?: GuiAttachment[]
    queue?: (string | GuiDraft)[]
    interruptedQueue?: { text: string; hadContext: boolean; uncertain: boolean }[]
    sendingQueued?: boolean
    queuePaused?: boolean
    scroll?: number
    /** first prompt, sent once the agent is ready (templates and board tasks) */
    boot?: string
    /** the message that woke a sleeping thread, sent once it has resumed */
    wake?: string
    /** a one-shot session ended its turn and is closing; the exit is its outcome */
    finished?: 'ok' | 'failed'
    /** Subagents the agent ran, by child session (or Codex thread) id. */
    children?: Record<string, GuiChild>
    /** The next message the agent predicts (Claude's prompt suggestion). */
    suggestion?: string
  }
}

/** A subagent: a child session (Claude, OpenCode) or child thread (Codex)
 *  with its own conversation. Runtime only; bounded per thread. */
export interface GuiChild {
  id: string
  /** another child's id, or undefined for a child of the thread itself */
  parentId?: string
  name: string
  role?: string
  description?: string
  model?: string
  status: string
  canStop?: boolean
  source: 'acp' | 'codex' | 'opencode'
  prompt?: string
  report?: string
  usage?: { used?: number; total?: number; size?: number }
  /** epoch ms: first seen running, and when it stopped running */
  startedAt: number
  endedAt?: number
  feed: AcpItem[]
}

/** One usage limit: how much is used and when it resets. */
export interface GuiMeter {
  id: string
  label: string
  /** percent, 0 to 100 */
  used?: number
  /** epoch ms */
  resetsAt?: number
  status?: 'ok' | 'warning' | 'exceeded'
}

export interface GuiCommandInfo {
  name: string
  description: string
  hint?: string
}

export interface GuiOption {
  boolean?: boolean
  reasoning?: boolean
  id: string
  label?: string
  current: string
  options: { value: string; name: string; recommended?: boolean }[]
}

export type GuiAttachment = { id: string; label: string } & (
  | { kind: 'file'; path: string; start: number; end: number; total: number; text: string; whole: boolean }
  | { kind: 'skill'; skillId: string; text: string }
  | { kind: 'image'; mime: string; data: string }
  | { kind: 'output' | 'thread'; text: string; source: string; item: string }
)

export interface GuiDraft {
  text: string
  attachments: GuiAttachment[]
}

export interface GuiPromptContext {
  /** UTF-16 length of the editable text before appending attachment names. */
  draftLength?: number
  excerpts: string[]
  images: { mime: string; data: string }[]
}

export interface AcpDecision {
  requestId: unknown
  /** Only while this decision is pending. null denotes an incomplete or oversized proposal. */
  proposal?: { path: string; before?: string; after?: string; patch?: string }[] | null
  detail?: string
  question: string
  sending?: boolean
  options: { num: number; optionId: string; label: string; kind: string }[]
  /** the subagent asking, when it is not the thread's own agent */
  from?: string
}

export interface AcpItem {
  draftLength?: number
  hadContext?: boolean
  authRequired?: boolean
  /** Local user entry eligible to copy into an empty draft, never automatically sent. */
  retryOf?: string
  id: string
  /** `event`: something that happened during a turn (compaction, a hook, a
   *  retry, an agent notice). Unlike `notice` it does not end the turn. */
  kind: 'user' | 'correction' | 'assistant' | 'thought' | 'tool' | 'plan' | 'decision' | 'notice' | 'error' | 'event'
  text: string
  callId?: string
  children?: { id: string; name: string; status: string; tools?: { name: string; status: string }[]; steps?: number; prompt?: string; report?: string }[]
  /** thought: its heading, which the status line shows while it is the newest */
  title?: string
  /** tool: the command it ran, when the title says what it did instead */
  command?: string
  /** tool: files it read or touched; they open at the line */
  locations?: { path: string; line?: number }[]
  /** tool: what an exploring command did (reads, searches, listings) */
  actions?: { type: string; name?: string; path?: string; query?: string }[]
  /** tool: files an edit changed, with line counts (kept in history) */
  files?: { path: string; add: number; del: number; kind?: string; line?: number }[]
  /** tool: the changed lines per file (live only, like `detail`) */
  diffs?: { path: string; patch: string }[]
  /** tool: how long it ran, and when it started (epoch ms) */
  ms?: number
  started?: number
  /** tool: the latest progress message of a long call */
  progress?: string
  /** assistant: commentary between steps (Codex), not the answer */
  phase?: 'commentary'
  /** turn end: what the turn used */
  usage?: { input?: number; output?: number; cached?: number; reasoning?: number; total?: number }
  cost?: number
  /** event: a link it carries, such as an MCP sign-in page */
  url?: string
  severity?: 'info' | 'warning'
  /** plan: the agent's note on why the plan changed; markdown plans keep their text */
  explanation?: string
  markdown?: boolean
  exitCode?: number
  status?: string
  detail?: string
  /** ACP tool kind: read, edit, delete, move, search, execute, think, fetch, other */
  tool?: string
  /** Epoch ms for user messages and turn ends, so a finished turn can say how long it took. */
  at?: number
  /** The subagent task call this tool call ran inside. */
  parent?: string
  /** For a user message: the agent's point to rewind to before it (Claude
   *  cursor or Codex turn id), when the agent supports rewinding. */
  rewind?: string
}

/** A question an agent asked mid-turn, in one shape for every protocol. */
export interface QuestionOption { value: string; label: string; description?: string }
export interface QuestionField {
  id: string
  title: string
  description?: string
  kind: 'single' | 'multi' | 'text' | 'boolean' | 'number'
  options?: QuestionOption[]
  required: boolean
  /** Codex: an "Other" free-text answer is allowed */
  other?: boolean
  secret?: boolean
}
export interface GuiQuestion {
  requestId: number
  source: 'acp' | 'codex' | 'url'
  message: string
  fields: QuestionField[]
  /** url: the page an MCP server asks you to open (sign-in, consent) */
  url?: string
  /** the MCP server asking */
  server?: string
  /** the subagent asking */
  from?: string
}
/** One piece of background work an agent reported. */
export interface GuiTask {
  id: string
  name: string
  type?: string
  description?: string
  state: string
  summary?: string
  lastTool?: string
  outputFile?: string
  toolCallId?: string
  canStop?: boolean
  /** how to stop it: an async task (Claude AIR), or a listed ACP v2 item */
  stop?: { toolCallId?: string; terminalId?: string; sessionId?: string }
  at: number
}

/** One concrete next action an assistant proposes for a session: clicking it
 *  types `send` into the session's terminal. */
export interface SuggestedAction {
  id: string
  /** short button label, e.g. "Retry with --force" */
  label: string
  /** the exact text sent to the session when clicked */
  send: string
}

/** The durable configuration + history of a session: everything that is
 *  persisted (see `selectSession`). Combined with SessionRuntimeState to form the
 *  working `Agent` type used across the app. */
export interface SessionRecord {
  id: string
  name: string
  short: string
  color: string
  repo: string
  branch: string
  model: string
  /** 'real' = PTY or ACP process · 'chat' = in-app LLM chat agent (Claude-Desktop-style) */
  kind?: 'sim' | 'real' | 'chat'
  cmd?: string
  cwd?: string
  /** executable used for a plain terminal; bypasses the generic /bin/sh command wrapper */
  terminalShell?: string
  memory: MemorySource[]
  tools: AgentTool[]
  log: LogLine[]
  used: number
  cost: number
  budget: number
  /** Usage counters use printable terminal characters, not the legacy line-count heuristic. */
  usageVersion?: 1
  snaps: Snapshot[]
  diff: DiffFile[]
  /** Newest-first activity timeline: user actions and decisions plus the
   *  session's task changes, progress, file evidence, and outcome. */
  history?: HistoryEntry[]
  /** the CLI's own session/conversation id, captured after launch for resume */
  cliSessionId?: string
  /** the command the agent reported for resuming this conversation (OSC 7577,
   *  `yaam report --resume`); preferred over the agent type's resume command */
  reportedResume?: string
  /** the user chose to ignore needs-action alerts from this session: a
   *  detected prompt no longer flags it, notifies or escalates (a GUI thread's
   *  approval still shows in the thread, quietly) */
  ignoreNeeds?: boolean
  /** a GUI thread put to sleep while idle: its agent stopped, the next message wakes it */
  acpHibernated?: { at: number }
  /** the session's task_done report: once per board task */
  workerDone?: { taskId?: string; result: 'ok' | 'failed'; summary: string; artifacts?: string[]; at: number }
  /** ACP sessions have a native conversation pane and no PTY. */
  acp?: boolean
  acpFeed?: AcpItem[]
  /** A GUI thread that has not started: agent, folder and these choices stay
   *  editable, and the process spawns on the first message. */
  guiDraft?: { isolate?: boolean; sandbox?: boolean; mcp?: string[] }
  /** What the last finished GUI turn changed on disk, from git snapshots
   *  taken at its start and end. */
  acpTurnDiff?: { at: number; diff: string; files: number }
  /** What this session was asked to do and how each ask ended, oldest first. */
  runs?: SessionRun[]
  /** Watch this session's pull request and wake the agent on failed checks
   *  or requested changes. */
  prWatch?: boolean
  /** A GUI thread connected when YAAM last saved: reconnected on the next launch. */
  acpWasOpen?: boolean
  /** This tab's own palette, for its terminal or GUI thread; unset follows Settings. */
  paneTheme?: Exclude<GuiThemeName, 'auto'>
  acpHistoryClipped?: boolean
  acpCanResume?: boolean
  acpDraft?: string
  /** token usage extracted from the structured transcript at exit */
  runUsage?: { inputTokens: number; outputTokens: number; assistantTurns?: number }
  launchedAt?: number
  /** archived sessions are hidden from tabs/overview but kept for history */
  archived?: boolean
  /** agent type used to launch this session (env + resume behavior) */
  typeId?: string
  /** unseen event: finished its job / needs action — flashes in tabs and overview until viewed */
  attention?: boolean
  /** owning workspace */
  workspaceId?: string
  /** Master-maintained: what this agent is working on */
  task?: string
  /** Master-maintained: latest 1-2 sentence state summary */
  summary?: string
  /** Monitor/watcher-maintained: the session's next planned step */
  nextAction?: string
  /** Master-maintained: what the user must do, if anything */
  actionNeeded?: string
  summaryAt?: string
  /** one-shot run (claude -p / codex exec): exits by itself when done */
  ephemeral?: boolean
  /** archive automatically after a successful ephemeral run */
  autoArchive?: boolean
  /** template this session was launched from */
  templateId?: string
  /** chat-mode conversation (kind === 'chat') */
  chatLog?: ChatMsg[]
  /** durable structured work records; legacy chats populate this on their next turn */
  chatTurns?: ChatTurn[]
  /** durable unsent work so navigation and restarts do not discard it */
  chatComposer?: ChatComposerState
  /** bounded extractive context for turns older than the provider history window */
  chatContextSummary?: string
  /** visible messages at or before this epoch are represented by the compacted summary */
  chatCompactedAt?: number
  /** name was never chosen by the user — safe to auto-title from the conversation */
  nameIsDefault?: boolean
  /** which ChatAgentType powers this chat session */
  chatTypeId?: string
  /** the durable agent this conversation belongs to (chat sessions) */
  durableAgentId?: string
  /** epoch ms of the last reflection distilled from this conversation */
  reflectedAt?: number
  /** model chosen for this session (from the type's models list) */
  chatModel?: string
  /** extended-thinking effort for this session; absent = off (only sent to
   *  models that support it — see supportsThinking in llm/client) */
  chatEffort?: 'low' | 'medium' | 'high'
  /** ratings/notes given since the agent's last turn — surfaced to the model
   *  on its next reply (it acknowledges the adjustment), then cleared */
  chatPendingFeedback?: string[]
  /** skill sources for this chat: 'local' and/or SkillRegistry ids */
  skillSourceIds?: string[]
  /** chat tool safety: 'ask' permits reads and pauses mutations/external actions;
   *  'auto' runs every enabled tool without prompting */
  permMode?: 'ask' | 'auto'
  /** exact tool+preview approvals remembered for this chat */
  approvedToolCalls?: string[]
  /** whole tools granted blanket approval in this chat ("Always allow tool") —
   *  earned autonomy; self-modification tools are never eligible */
  approvedTools?: string[]
  chatPinned?: boolean
  chatTags?: string[]
  /** provider-reported total-token ceiling; zero disables the limit */
  chatTokenBudget?: number
  /** git-worktree isolation this session runs in (cwd === workdir) */
  worktree?: { root: string; base: string; workdir: string }
  /** the PTY lives in a detached host process that outlives the app; the
   *  session command is an attach client (resume = reconnect) */
  detached?: boolean
  /** runs on a saved remote machine over SSH + tmux; `cmd` is the original agent
   *  command (the ssh/tmux wrap is rebuilt on launch/resume), `cwd` is the remote
   *  working dir. Persistence is the remote tmux session, not a CLI resume id. */
  machineId?: string
  /** connection snapshot taken at launch, so the session keeps resuming/stopping
   *  and browsing Files/Git even if the saved machine is later edited or removed */
  machine?: Machine
  /** OS write-sandbox this session runs in (presence = enabled); re-applied on
   *  resume. sandbox-exec locally on macOS, bwrap on remote Linux machines. */
  sandbox?: SandboxConfig
}

/** Session/template sandbox policy. Presence enables the sandbox: file writes
 *  are limited to the session cwd, temp, and built-in agent state dirs; the fields are
 *  additive knobs on top of that baseline. */
export interface SandboxConfig {
  /** additionally deny all network access */
  denyNetwork?: boolean
  /** extra absolute paths made writable (advanced) */
  extraPaths?: string[]
}

/** A session as the app works with it: durable record plus live runtime state.
 *  Remains the single working type across the UI and actions; the record/runtime
 *  split is the persistence and domain boundary, not a call-site concern. */
export type Agent = SessionRecord & SessionRuntimeState

/** The runtime-only keys, as a value — the single source of truth persistence
 *  uses to strip transient fields. Typed as keyof SessionRuntimeState so it stays
 *  in sync if the runtime shape changes. */
export const SESSION_RUNTIME_KEYS: ReadonlyArray<keyof SessionRuntimeState> = ['status', 'escReason', 'responding', 'suggestions', 'chatActivity', 'acpLive']

/** one message in a chat-mode session */
export interface ChatMsg {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'thinking'
  text: string
  at: number
  /** set on tool-approval prompts (ask mode): awaiting → user decided */
  approval?: 'pending' | 'approved' | 'denied'
  /** structured turn that produced this visible transcript entry */
  turnId?: string
  /** assistant-proposed quick replies — clicking one sends it as the user */
  suggestions?: string[]
  /** user's rating of this assistant reply (👍/👎) — durable agents turn the
   *  rating + note into a lesson their future turns apply */
  feedback?: 'up' | 'down'
}

export interface RouteEntry {
  name: string
  color: string
  repo: string
  task: string
  action: string
}

export interface EscOption {
  num: number
  label: string
}

export interface Escalation {
  guiRequest?: number
  name: string
  color: string
  repo: string
  reason: string
  resolved: boolean
  decision: 'approved' | 'denied' | null
  /** numbered options extracted from the dialog, when it is a menu */
  options?: EscOption[]
  /** option number the ❯ cursor was on when detected */
  cursorNum?: number
  /** label of the option the user picked */
  choice?: string
}

export interface BuildResult {
  kind: 'tool' | 'cron'
  title: string
  detail: string
  view: View
}

export interface BuildUI {
  title: string
  stage: number
  done: boolean
  bars: number[]
}

export interface Message {
  id: string
  role: 'you' | 'master'
  kind: 'text' | 'route' | 'escalate' | 'build' | 'buildui'
  text?: string
  routes?: RouteEntry[]
  esc?: Escalation
  escFor?: string
  build?: BuildResult
  buildUI?: BuildUI
  /** Only GUI handoffs need explicit recovery if Master never replies. */
  guiDelegation?: { session: string; task: string; state: 'pending' | 'interrupted' | 'answered' }
  /** Master's collapsed tool-use / reasoning trace */
  thinking?: string
}

/** One recorded firing of a schedule: when, what happened, and where the
 *  result lives (session / board task) so the user can jump to it. */
export interface CronRun {
  at: number
  /** short outcome line, e.g. `launched: npm test` / `added task “…”` */
  note: string
  ok: boolean
  /** session the firing launched, when the action was a command */
  agentId?: string
  /** board task the firing created, for task/template schedules */
  taskId?: string
}

export interface Cron {
  id: string
  name: string
  schedule: string
  human: string
  target: string
  agent: string
  color: string
  on: boolean
  built: boolean
  last: string
  /** command to launch as a real session when the schedule fires */
  cmd?: string
  cwd?: string
  /** one-time run at this epoch ms (instead of a recurring cron expression) */
  at?: number
  /** when set, firing adds this task to the kanban board instead of launching.
   *  Carries the full task spec (same shape the board's New-task dialog produces);
   *  startNow spawns its watcher-driven session immediately on fire. */
  boardTask?: {
    title: string
    description?: string
    criteria?: string[]
    templateId?: string
    typeId?: string
    cwd?: string
    machineId?: string
    isolate?: boolean
    sessionMode?: 'oneshot' | 'interactive'
    startNow?: boolean
  }
  lastFiredMinute?: string
  /** newest-first log of the last firings and what each produced */
  runs?: CronRun[]
  /** when set, firing sends `agentPrompt` to this durable agent's scheduled
   *  conversation (its recurring loop) instead of launching anything */
  durableAgentId?: string
  agentPrompt?: string
  /** agent template launched on fire (overrides cmd) */
  templateId?: string
  /** task text passed to the template */
  prompt?: string
}

export interface CatalogTool {
  id: string
  name: string
  desc: string
  perm: Perm
  agents: number
  built?: boolean
}

export type EventType = 'route' | 'edit' | 'test' | 'escalate' | 'cron' | 'build' | 'done'

export interface EventItem {
  id: string
  type: EventType
  agentId: string | null
  text: string
  time: string
}

export type NotifKind = 'escalate' | 'done' | 'cron'

export interface Notification {
  id: string
  kind: NotifKind
  title: string
  detail: string
  time: string
  read: boolean
  agentId: string | null
}

export interface AgentType {
  id: string
  name: string
  color: string
  /** command line used to launch this agent type as a session */
  model: string
  tools: number
  desc: string
  enabled: boolean
  /** environment variables, one KEY=value per line, applied when launching */
  env?: string
  managedRelease?: { registryId: string; spec: string; command: string }
  /** user-created type (deletable) */
  custom?: boolean
  /** command used to resume a previous CLI session; {id} is replaced with the captured session id */
  resumeCmd?: string
  /** resume command when no session id was captured (e.g. claude --continue) */
  resumeFallbackCmd?: string
  /** which capability adapter (core/agent-adapters) drives this CLI: session-id
   *  capture, headless flags, and structured-state integration */
  probe?: 'claude' | 'codex' | 'opencode' | 'gemini' | 'omp'
  /** the command speaks the Agent Client Protocol over stdio (no PTY): YAAM
   *  drives it via session/prompt and answers its permission requests */
  acp?: boolean
}

/** an MCP server chat agents can call tools on — streamable HTTP or a local
 *  stdio process (the transport most published servers use) */
export interface McpServer {
  id: string
  name: string
  /** http(s) endpoint implementing MCP streamable HTTP (http transport) */
  url: string
  /** A redacted value must be resolved before reconnecting or sharing with ACP. */
  storedHeaders?: boolean
  storedEnv?: boolean
  /** extra request headers, one "KEY: value" per line (auth tokens etc.) */
  headers?: string
  /** transport; absent = 'http' (pre-stdio servers) */
  transport?: 'http' | 'stdio'
  /** stdio: executable to spawn (npx, uvx, node, a binary…) */
  command?: string
  /** stdio: arguments */
  args?: string[]
  /** stdio: environment, one "KEY=value" per line */
  env?: string
  /** stdio: working directory (e.g. an unpacked .mcpb bundle dir) */
  cwd?: string
  enabled: boolean
  /** last successful connection's tool count */
  toolCount?: number
  /** last connection error, if any */
  lastError?: string
}

/** a configurable chat-agent type: provider + model + credentials */
export interface ChatAgentType {
  id: string
  name: string
  desc?: string
  /** provider id from llm/client PROVIDERS (anthropic, openai, deepseek, kimi, gemini, glm, bedrock, custom, anthropic-compat) */
  provider: string
  /** default model (first of `models`) */
  model: string
  /** predefined model list for this agent — pickable per session */
  models?: string[]
  /** empty = share the Master Brain credentials when the provider matches */
  apiKey?: string
  /** endpoint for the custom / anthropic-compat providers */
  baseUrl?: string
  /** extra persona appended to the chat agent's system prompt */
  systemPrompt?: string
  enabled: boolean
}

/** A durable agent: a persistent chat identity that outlives conversations.
 *  Its brain lives as files in `homeDir` (LESSONS.md, JOURNAL.md, knowledge/)
 *  which it maintains with its own file tools; the charter is the stable,
 *  user-written job description. Conversations are chat sessions carrying
 *  `durableAgentId`; the built-in generic agent handles everything else. */
export interface DurableAgent {
  id: string
  name: string
  color: string
  /** one-line role, shown under the name */
  role?: string
  /** the job description: scope, standards, and rules — stable, user-owned */
  charter: string
  /** the agent's home folder: working dir + brain files; empty = defaultCwd
   *  (no persistent file brain — the built-in assistant works this way) */
  homeDir?: string
  /** defaults for new conversations */
  chatTypeId?: string
  model?: string
  skillSourceIds?: string[]
  /** the seeded generic assistant — not deletable, homeDir optional */
  builtin?: boolean
  archived?: boolean
  createdAt: number
  /** the agent-maintained home-page dashboard (markdown, update_dashboard tool) */
  dashboard?: string
  /** epoch ms of the last dashboard update */
  dashboardAt?: number
  /** self-built mini apps (save_app tool), rendered sandboxed on the home page */
  apps?: AgentApp[]
}

/** A mini app a durable agent built for its own home page: one self-contained
 *  HTML document, rendered in a sandboxed iframe (same trust model as chat
 *  artifacts — opaque origin, no network). */
export interface AgentApp {
  id: string
  name: string
  description?: string
  html: string
  updatedAt: number
}

/** a remote or local source of skills (e.g. Anthropic's github skills repo) */
export interface SkillRegistry {
  id: string
  name: string
  /** github tree URL (https://github.com/o/r/tree/branch/path) or a local folder of skill dirs with SKILL.md */
  url: string
  enabled: boolean
  /** last successful fetch's skill count */
  skillCount?: number
  lastError?: string
}

/** a reusable instruction pack chat agents can load on demand */
export interface Skill {
  id: string
  name: string
  description: string
  /** the instructions injected when the skill is loaded */
  body: string
}

/** Settings → Appearance: theme, scale, density, and typography. All optional —
 *  absent fields fall back to APPEARANCE_DEFAULTS (dark / 100% / normal). */
export interface AppearanceSettings {
  theme?: 'dark' | 'light' | 'paper' | 'midnight' | 'forest' | 'sakura' | 'system'
  /** syntax palette for the file viewer / code editor; 'auto' follows the theme */
  viewerTheme?: 'auto' | 'ocean' | 'violet' | 'ember'
  /** custom accent color (hex) — overrides the theme's accent everywhere,
   *  including the terminal cursor/selection; empty = theme default */
  accent?: string
  /** wash the theme's surfaces (backgrounds, panels, lines) with the accent's
   *  hue — a whole look derived from one color */
  accentTint?: boolean
  /** terminal palette, independent of the app theme — terminals default to
   *  dark (light terminal chrome reads wrong); 'auto' follows the app */
  terminalTheme?: 'dark' | 'auto' | 'midnight' | 'light' | 'paper' | 'forest' | 'sakura'
  /** whole-UI scale in percent (80–140) */
  uiScale?: number
  density?: 'compact' | 'normal' | 'comfortable'
  uiFont?: 'plex' | 'system' | 'grotesk'
  monoFont?: 'jetbrains' | 'system'
  /** markdown table font size, px */
  tableFontSize?: number
  tableFont?: 'sans' | 'mono'
  /** GUI thread palette, independent of the app theme; 'auto' follows the app */
  guiTheme?: GuiThemeName
  /** GUI thread reading font */
  guiFont?: 'sans' | 'serif' | 'system' | 'mono'
  /** GUI thread text size, px */
  guiTextSize?: number
  /** GUI thread line width */
  guiWidth?: 'narrow' | 'normal' | 'wide'
}

export type GuiThemeName = 'auto' | 'dark' | 'midnight' | 'forest' | 'light' | 'paper' | 'sakura'

/** A saved remote machine agents can run on over SSH (inside tmux for
 *  durability). Auth is keys/ssh-agent only — `identityFile` is a path, never
 *  key contents, and there is deliberately no password field. */
export interface Machine {
  id: string
  /** display name in the machine picker */
  label: string
  host: string
  user: string
  /** ssh port; defaults to 22 */
  port?: number
  /** path to a private key passed as `ssh -i`; empty = ssh-agent/default keys */
  identityFile?: string
  /** default working directory on the host (prefilled cwd / fs+git root) */
  remoteDir?: string
  /** extra raw `ssh -o` options for advanced setups (space-separated) */
  options?: string
}

/** A named snapshot of the Master Brain connection settings — lets the user
 *  keep several provider/model/credential setups and switch between them.
 *  Applying a profile copies these fields onto the live settings, so
 *  everything downstream keeps reading the flat settings object. */
export interface BrainProfile {
  id: string
  name: string
  provider: string
  masterModel: string
  monitorModel: string
  /** absent on profiles saved before local monitors existed; applying one of
   *  those keeps the live monitor provider */
  monitorProvider?: string
  monitorBaseUrl?: string
  /** keychain-backed like the live settings key (see store/secrets) */
  apiKey: string
  baseUrl: string
  awsRegion: string
  awsProfile: string
  awsRefreshCmd: string
  credCmd: string
}

export interface OrchestrationSettings {
  autoRoute: boolean
  approveDestructive: boolean
  followMode: boolean
  /** shell used for plain terminal sessions */
  shell: string
  /** default working directory prefilled in the new-session dialog */
  defaultCwd: string
  /** recently launched working folders, newest first (new-session dialog);
   *  machineId set for folders on a saved remote machine */
  recentCwds?: { path: string; machineId?: string; at: number }[]
  /** launches per agent type id ('shell' = plain terminal); orders the
   *  new-session dialog's type picker */
  agentTypeUsage?: Record<string, { n: number; at: number }>
  /** Master brain: when enabled with an API key, Master is an LLM with tools */
  masterEnabled: boolean
  masterModel: string
  /** model for per-session monitor LLMs; empty = same as masterModel */
  monitorModel: string
  /** saved prompts for the Quick prompts panel/palette; absent = defaults */
  quickPrompts?: QuickPrompt[]
  /** let agent sessions list, read, prompt, wait on and spawn the other
   *  sessions of their workspace over YAAM's MCP server (off by default) */
  peerTools?: boolean
  /** provider for monitors/watchers: '' = same as Master, 'local' = an
   *  OpenAI-compatible server on this machine (Master stays remote) */
  monitorProvider?: string
  /** endpoint for a local monitor provider; empty = the provider default */
  monitorBaseUrl?: string
  apiKey: string
  /** LLM provider: anthropic | openai | deepseek | kimi | custom */
  provider: string
  /** legacy single addon-registry URL (superseded by `registries`) */
  registryUrl: string
  /** addon registries: http(s) index URLs or local folder/index.json paths */
  registries?: { name: string; url: string }[]
  /** experimental: GUI threads (local ACP agents) keep working while YAAM quits or updates */
  guiKeepRunning?: boolean
  /** minutes a GUI thread may sit idle before its agent sleeps; 0 = never (default 30) */
  guiHibernateMinutes?: number
  /** Claude predicts your next message after each turn (one small request per turn); default on */
  guiPromptSuggestions?: boolean
  /** terminal detection rules downloaded from the registry (newer than the
   *  built-in set); see domains/session/detection-rules.ts */
  detectionRules?: { version: number; rules: { id: string; kind: string; pattern: string; flags?: string; note?: string }[] }
  /** Claude plugin marketplaces (repos with .claude-plugin/marketplace.json);
   *  installing a plugin imports its skills/commands + MCP servers for chat */
  pluginRegistries?: { name: string; url: string }[]
  /** base URL for the custom provider (OpenAI-compatible) */
  baseUrl: string
  /** AWS region for the bedrock provider */
  awsRegion: string
  /** AWS profile for the bedrock provider; empty = default credential chain */
  awsProfile: string
  /** shell command run to refresh AWS credentials when Bedrock rejects them */
  awsRefreshCmd: string
  /** shell command that prints the API credential (raw key or JSON);
   *  re-run automatically on expiry or when the API rejects it */
  credCmd: string
  /** saved Master Brain setups; applying one copies its fields onto settings */
  brainProfiles?: BrainProfile[]
  /** the last-applied profile (highlights it; edits can be saved back) */
  brainProfileId?: string
  /** Settings → Appearance: theme, scale, density, typography */
  appearance?: AppearanceSettings
  /** native desktop notifications for escalations/finished work when the app
   *  is unfocused (default on) */
  osNotifications?: boolean
  /** hold a system idle-sleep assertion so a locked/dark screen doesn't pause
   *  running sessions. 'sessions' asserts only while one is running; the
   *  display still sleeps/locks, and a closed lid still sleeps the machine. */
  keepAwake?: 'off' | 'sessions' | 'always'
  /** Mission Control (beta): the full-screen command deck view. Off by default
   *  while the UX bakes — the flag gates every entry point. */
  missionControlBeta?: boolean
  /** GitHub personal access token for registry/marketplace fetches (lifts the
   *  unauthenticated 60 req/h API limit; keychain-backed like API keys) */
  githubToken?: string
  /** Master chat panel width (px, drag-resizable) */
  sidebarWidth?: number
  /** Master chat panel collapsed to a slim rail */
  sidebarHidden?: boolean
  /** Navigation icon rail collapsed to a slim strip (⌘⇧B) */
  railHidden?: boolean
  /** Workspaces listed in a sidebar on the left instead of the title-bar menu */
  workspaceSidebar?: boolean
  /** Width of the workspace sidebar (px, drag-resizable) */
  workspaceSidebarWidth?: number
  /** Chat view conversation-list width (px, drag-resizable) */
  chatListWidth?: number
  /** Work view mode: tab groups & split panes, or the runs triage rail */
  workMode?: 'tabs' | 'runs'
  /** Width of the Sidebar layout's run list (px, drag-resizable) */
  runListWidth?: number
  /** Where a session's panels (Files, Changes, Terminal, ...) open: docked
   *  beside the session (default), or as views in the pane's side rail that
   *  replace the session's content while selected */
  paneViews?: 'dock' | 'rail'
  /** How much of a GUI turn's tool work to show: folded recaps (default), every step, or none. */
  guiSteps?: 'summary' | 'all' | 'hidden'
  /** Show the session details rail beside GUI threads (hidden in narrow panes) */
  guiRail?: boolean
  /** Open Changes on the last turn after a GUI turn that edited files */
  guiAutoReview?: boolean
  /** Reconnect GUI threads that were open when YAAM quit (default on) */
  guiRestore?: boolean
  /** Developer mode: in-app debug log (HTTP failures, console errors) and the
   *  Web Inspector button in Settings → General */
  devMode?: boolean
  /** Runs rail density: compact rows auto-open only when user action is needed */
  runListMode?: 'compact' | 'full'
  /** Runs rail grouping: triage status buckets, or by working folder (each
   *  folder can expand its archived sessions for restore) */
  runGroupMode?: 'status' | 'folder'
  /** auto-compact a chat once one turn's input reaches this many tokens:
   *  the API context is distilled into a summary (the visible transcript is
   *  untouched). undefined = default (80k) · 0 = off */
  chatCompactTokens?: number
  /** user instructions appended to each assistant role's default system prompt */
  assistantPrompts?: {
    monitor?: string
    watcher?: string
    master?: string
    chat?: string
  }
  /** phone remote companion: LAN server for fleet status + approvals */
  remoteEnabled?: boolean
  /** devices that completed the pairing handshake (token minted on explicit
   *  desktop approval); re-hydrated into the server on every start */
  remoteDevices?: { id: string; name: string; token: string; at: number }[]
  /** optional public base URL (Cloudflare Tunnel, Tailscale MagicDNS, …) shown
   *  as the connect link instead of the raw interface IPs */
  remotePublicUrl?: string
  /** persisted URL token — connect links survive restarts; editable */
  remoteToken?: string
  /** when the current URL token was minted (epoch ms) — drives auto-rotation */
  remoteTokenAt?: number
  /** auto-rotate the URL token after `remoteTokenRotateHours` */
  remoteTokenRotate?: boolean
  /** rotation period in hours (default 24) */
  remoteTokenRotateHours?: number
  /** saved remote machines agents can run on over SSH + tmux */
  machines?: Machine[]
}

export type BoardCol = 'backlog' | 'progress' | 'review' | 'done' | 'failed'

export type TemplateMode = 'ephemeral' | 'interactive'
/** safe = read-only / ask for everything · edits = auto-approve file edits · full = no approvals or sandbox */
export type TemplateApproval = 'safe' | 'edits' | 'full'

export interface AgentTemplate {
  id: string
  name: string
  /** base agent type: binary, env vars, resume behavior */
  typeId: string
  /** ephemeral one-shot (claude -p / codex exec, exits by itself) vs long-running interactive */
  mode: TemplateMode
  /** default task prompt; {task} is replaced when launched with a task */
  prompt: string
  /** appended system prompt (claude --append-system-prompt; prepended to the prompt for CLIs without the flag) */
  systemPrompt: string
  /** model flag; empty = CLI default */
  model: string
  approval: TemplateApproval
  /** working directory; empty = session default */
  cwd: string
  /** extra CLI flags appended verbatim */
  extraArgs: string
  /** archive the session automatically after a successful ephemeral run */
  autoArchive: boolean
  /** run on a saved remote machine (SSH + tmux) instead of locally; empty = local */
  machineId?: string
  /** OS write-sandbox sessions launched from this template run in (presence = enabled) */
  sandbox?: SandboxConfig
}

/** one message in a task's watcher chat */
export interface TaskChatMsg {
  id: string
  role: 'user' | 'watcher' | 'system'
  text: string
  at: number
  /** watcher-proposed next actions — chips that send text to the task's session */
  suggestions?: SuggestedAction[]
}

export interface BoardTask {
  id: string
  title: string
  col: BoardCol
  /** most recent session working this task (primary, shown on the card) */
  agentId: string | null
  /** every session the watcher spawned for this task, in spawn order */
  agentIds?: string[]
  /** what needs to be done, in enough detail for a one-shot agent */
  description?: string
  /** acceptance criteria the watcher verifies before moving to done */
  criteria?: string[]
  /** chat with this task's watcher (mini master) */
  chat?: TaskChatMsg[]
  /** Newest-first activity timeline for the task and every attached session. */
  history?: HistoryEntry[]
  /** watcher's one-line status shown on the card */
  watcherNote?: string
  /** watcher's concise next planned step for the task */
  watcherNext?: string
  /** the watcher flagged a question and is waiting on the user */
  awaitingUser?: boolean
  /** epoch ms — a session is spawned for the task at this time */
  scheduleAt?: number
  /** template used when the task spawns its session */
  templateId?: string
  /** agent type used when no template is set; empty = first enabled type */
  typeId?: string
  /** working directory for the spawned session (overrides template/default) */
  cwd?: string
  /** run the task's sessions on a saved remote machine (SSH + tmux); empty =
   *  local. Ignored when the task uses a template that already sets a machine. */
  machineId?: string
  /** run the task's sessions in an isolated git worktree (reviewed via the queue) */
  isolate?: boolean
  /** how the task's sessions run: one-shot (default — run the task and exit,
   *  giving the watcher a clean exit to assess) or interactive (stays open;
   *  the watcher assesses whenever the session eventually exits) */
  sessionMode?: 'oneshot' | 'interactive'
  /** archived tasks leave the board but stay recoverable; deletion only
   *  happens from the Archived viewer */
  archived?: boolean
  /** durable agent that filed this as a capability request (request_capability)
   *  — surfaced as a pending request on that agent's home page */
  requestedBy?: string
}

export interface AddonTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
  /** JS function body: (input, api) => string | Promise<string> */
  handler: string
}

export interface AddonHooks {
  /** JS body: (event = { sessionId, name, code }, api) => void — runs when a session exits */
  onSessionExit?: string
  /** JS body: (event = { sessionId, name, question }, api) => void — runs when a session needs input */
  onNeedsInput?: string
  /** JS body: (event = { taskId, title, col, from }, api) => void — runs when a board task changes column */
  onTaskMoved?: string
  /** JS body: (event = { name, kind: 'command'|'task'|'log' }, api) => void — runs when a schedule fires */
  onCronFired?: string
  /** appended to Master's system prompt while the addon is enabled — changes its behavior */
  masterPromptAppend?: string
}

export type AddonHookName = 'onSessionExit' | 'onNeedsInput' | 'onTaskMoved' | 'onCronFired'

/** An addon's own LLM harness (like Master / task watchers): a persistent
 *  conversation whose tools are the addon's permission-scoped API. */
export interface AddonAgent {
  /** persona + instructions (system prompt) */
  system: string
  /** hook events that wake the agent with the event as its note */
  on?: AddonHookName[]
  /** 5-field cron: the scheduler wakes the agent on matching minutes — the
   *  addon's own periodic "mini monitor" loop (requires the agent scope) */
  every?: string
}

/** A named secret slot an addon declares. The VALUE lives only in the OS
 *  keychain (set by the user in the Addons view) and is never exposed to addon
 *  code — it is injected host-side into http.request via {{secret:NAME}}. */
export interface AddonSecretDecl {
  /** UPPER_SNAKE name referenced as {{secret:NAME}} */
  name: string
  /** what to put in it, shown next to the input */
  label?: string
}

export type AddonPermission = 'state:read' | 'sessions:send' | 'sessions:launch' | 'tasks' | 'schedules' | 'agent' | 'master:prompt' | 'ui' | 'storage' | 'http' | 'secrets' | 'exec'

export interface Addon {
  id: string
  name: string
  version: string
  /** minimum app version this addon needs; install is blocked on older builds */
  minAppVersion?: string
  /** single char / emoji shown in the icon rail */
  icon: string
  desc?: string
  author?: string
  /** self-contained HTML document rendered in a sandboxed iframe (optional tab) */
  html?: string
  tools?: AddonTool[]
  hooks?: AddonHooks
  /** optional dedicated LLM harness for this addon */
  agent?: AddonAgent
  /** exact hosts (or *.suffix wildcards) http.request may reach; no list = no network */
  hosts?: string[]
  /** secret slots the addon uses; values live in the OS keychain, never in state */
  secrets?: AddonSecretDecl[]
  /** capability scopes the package requests */
  permissions: AddonPermission[]
  /** scopes the user has granted (enforced at the API boundary) */
  granted: AddonPermission[]
  enabled: boolean
  source: 'master' | 'file' | 'url' | 'registry'
  createdAt: string
  /** dev install: source folder that is watched and hot-reinstalled on change */
  devPath?: string
  /** UI entry points beyond the icon-rail tab (needs the `ui` grant) */
  contributes?: AddonContributes
}

/** A saved prompt one click away in a session pane (herdr-plus "quick
 *  actions", native). `{selection}` takes the terminal selection. */
export interface QuickPrompt {
  id: string
  label: string
  text: string
  /** only offered for sessions under this folder; absent = everywhere */
  folder?: string
}

/** Where an addon's UI shows up besides its own tab: a panel docked in each
 *  session pane (bound to that session), palette commands with optional
 *  shortcuts, and handlers for links clicked in a terminal. */
export interface AddonContributes {
  /** the view can dock inside a session pane; it receives that session as context */
  panel?: { title: string }
  commands?: AddonCommand[]
  links?: AddonLinkHandler[]
}

/** What a contribution does when triggered: run one of the addon's tools with
 *  the context as input (its text result is flashed), and/or open the view. */
export interface AddonAction {
  /** tool name from the addon's own `tools` */
  run?: string
  /** open the view: a modal popup, the session's docked panel, or its tab */
  open?: 'popup' | 'panel' | 'tab'
}

export interface AddonCommand extends AddonAction {
  id: string
  title: string
  /** shortcut such as "mod+alt+g" (mod = ⌘ on macOS, Ctrl elsewhere) */
  key?: string
  /** 'session' also lists it in a session tab's right-click menu */
  context?: 'global' | 'session'
}

export interface AddonLinkHandler extends AddonAction {
  /** regex tested against the full URL ⌘/Ctrl-clicked in a terminal */
  pattern: string
}

/** Pushed to a view as `yaam:context`: where it is shown and why. */
export interface AddonViewContext {
  placement: 'tab' | 'panel' | 'popup'
  sessionId?: string
  /** the session's folder, when bound to one */
  cwd?: string
  url?: string
  selection?: string
  commandId?: string
}

export type View =
  | 'workspace'
  | 'mission'
  | 'overview'
  | 'board'
  | 'timeline'
  | 'crons'
  | 'templates'
  | 'tools'
  | 'settings'
  | 'addon'
  | 'addons'
  | 'chat'
  | 'archived-workspaces'

export interface Panel {
  agentId: string
  tab: 'memory' | 'tools'
}

export interface Drawer {
  kind: 'agent' | 'diff'
  agentId: string
}

/** One named file in the assistants' shared memory store (per workspace).
 *  Monitors/watchers/Master/chat read these via memory tools and prompt
 *  digests; user responses to their suggestions are distilled back in. */
export interface MemoryFile {
  id: string
  /** short kebab name, e.g. approvals · preferences · patterns · corrections */
  name: string
  content: string
  updatedAt: number
}

export type HarnessRole = 'monitor' | 'watcher' | 'master' | 'chat'

export type HistoryActor = 'user' | 'session' | 'monitor' | 'watcher' | 'system'

/** One ask in a session and how it ended. Built from structured signals (GUI
 *  protocol events, CLI transcripts, hooks and terminal input), never from an
 *  LLM summary, so it works with no Master Brain configured. */
export interface SessionRun {
  id: string
  /** what was asked; empty until the prompt is known */
  ask: string
  startedAt: number
  endedAt?: number
  status: 'running' | 'done' | 'stopped' | 'failed'
  /** tool calls and the ones that failed */
  steps?: number
  errors?: number
  /** what the run changed on disk */
  files?: { path: string; add?: number; del?: number }[]
  /** the agent's last reply in the run, clipped */
  result?: string
  /** spend during the run, when the agent reports cost */
  cost?: number
  /** GUI threads: the prompt's feed item, to jump back to it */
  item?: string
}

export interface HistoryFileChange {
  /** Repository-relative path. Multi-repo folders prefix it with repo/. */
  path: string
  change: 'added' | 'modified' | 'deleted' | 'renamed' | 'binary'
  additions?: number
  deletions?: number
  /** Rename source when `change` is `renamed`. */
  from?: string
}

/** One durable event in a session or task activity timeline. Newest first.
 *  Entries are deliberately evidence-sized: a concise explanation plus an
 *  optional structured file snapshot, not raw terminal output. Legacy entries
 *  from 0.6.1 may omit actor and linkage; the UI treats those as user events. */
export interface HistoryEntry {
  id: string
  at: number
  category: 'action' | 'decision' | 'work' | 'lifecycle'
  /** Who caused the event. Optional only for compatibility with 0.6.1 data. */
  actor?: HistoryActor
  /** stable slug identifying what happened */
  kind: HistoryEventKind
  /** one-line summary shown in the history list */
  text: string
  /** Optional explanation, instruction preview, result, or failure context. */
  detail?: string
  /** Cross-links let a session show every task it worked and let a task show
   *  what each attached session did. Names are snapshots so history survives
   *  later rename/archive/delete operations. */
  sessionId?: string
  sessionName?: string
  taskId?: string
  taskTitle?: string
  /** Concrete working-tree evidence captured at a stable milestone/exit. */
  changes?: HistoryFileChange[]
}

/** Stable event vocabulary shared by session and task activity timelines. */
export type HistoryEventKind =
  // decisions — judgment calls between alternatives
  | 'approve'   // approved a prompt / tool call / diff / review
  | 'deny'      // denied / cancelled / requested changes
  | 'choose'    // picked one of several options (escalation menu / suggestion)
  | 'dismiss'   // dismissed / cleared suggestions
  | 'feedback'  // rated a reply or left a review comment
  // actions — things the user did
  | 'send'      // typed/sent text (terminal, chat, or task chat)
  | 'launch'    // started / restarted a session or task
  | 'stop'      // stopped / interrupted
  | 'create'    // created (a task)
  | 'move'      // moved a task between columns
  | 'archive'   // archived
  | 'restore'   // restored
  | 'delete'    // deleted
  | 'edit'      // edited config / spec / name
  | 'schedule'  // scheduled / unscheduled
  // work + lifecycle — what a session/watcher actually did
  | 'task'      // began or changed the task being worked
  | 'progress'  // evidence-backed status milestone
  | 'changes'   // structured working-tree snapshot
  | 'complete'  // process/task completed successfully
  | 'fail'      // process/task failed

/** One recorded assistant decision + the user's implicit feedback — the online
 *  eval signal (acceptance/dismissal/override rates) behind the scorecard and
 *  the calibration notes injected into each role's prompt. */
export interface HarnessDecision {
  id: string
  at: number
  role: HarnessRole
  /** what was proposed: a needs-input flag, action suggestions, or a quick reply */
  kind: 'needs_input' | 'suggestion' | 'reply'
  agentId?: string
  taskId?: string
  /** what was shown (question text / suggestion labels) */
  text: string
  /** how the user responded; unset while pending */
  outcome?: 'accepted' | 'dismissed' | 'overridden'
  /** the option/suggestion the user actually picked */
  choice?: string
}

export interface PersistedState {
  /** schema revision of this snapshot; absent in pre-versioning saves */
  schemaVersion?: number
  tasks: BoardTask[]
  crons: Cron[]
  settings: OrchestrationSettings
  toolsCatalog: CatalogTool[]
  agentTypes: AgentType[]
  templates?: AgentTemplate[]
  mcpServers?: McpServer[]
  skills?: Skill[]
  skillRegistries?: SkillRegistry[]
  chatAgentTypes?: ChatAgentType[]
  workspaces?: Workspace[]
  activeWorkspace?: string
  workspaceData?: Record<string, WorkspaceData>
  /** workspaces the user closed (archived); restorable or permanently deletable */
  archivedWorkspaces?: ArchivedWorkspace[]
  addonStorage?: Record<string, Record<string, unknown>>
  chatMemory?: Record<string, string>
  /** persistent chat identities that outlive conversations */
  durableAgents?: DurableAgent[]
  /** multi-file assistant memory, keyed by workspace id */
  assistantMemory?: Record<string, MemoryFile[]>
  /** recent assistant decisions + user responses (implicit-feedback eval log) */
  harnessLog?: HarnessDecision[]
  /** session definitions + output tails; restored as paused sessions */
  agents?: Agent[]
  groups?: TabGroup[]
  activeGroup?: string | null
  /** legacy (pre-groups) pane state, migrated on load */
  focusedIds?: (string | null)[]
  activePane?: number
  soloId?: string | null
  paneStacked?: boolean
  paneSplits?: { row: number; cols: number[] }
  maximizedPane?: number | null
  minimizedIds?: string[]
  addons?: Addon[]
  messages?: Message[]
  events?: EventItem[]
  notifications?: Notification[]
}

/** Low-churn on-disk partition: everything durable except the agents/sessions. */
export type MainPartition = Omit<PersistedState, 'agents'>

/** High-churn on-disk partition: session definitions and their output tails. */
export type SessionsPartition = Pick<PersistedState, 'schemaVersion' | 'agents'>

export interface Workspace {
  id: string
  name: string
  /** accent color (hex) for this workspace — tints the app logo and the
   *  switcher dot. Absent = the default yellow accent. */
  color?: string
}

/** A workspace closed by the user: its full state (board, chats, schedules, and
 *  the session records) is preserved here so it can be restored later or deleted
 *  for good. The live processes are killed at archive time; the stored agents are
 *  paused snapshots that resume on restore. */
export interface ArchivedWorkspace {
  workspace: Workspace
  data: WorkspaceData
  /** the workspace's session records, snapshotted as paused (processes killed) */
  agents: Agent[]
  archivedAt: number
}

/** A Chrome-style tab group: one or more pane slots with their own layout.
 *  Single-slot groups render as plain tabs; multi-slot groups as merged tabs. */
export interface TabGroup {
  id: string
  /** border accent (hex) for this group's tab pill — absent = theme default */
  color?: string
  /** pane slots: length = chosen layout (1–6), null = empty slot awaiting assignment */
  slots: (string | null)[]
  /** legacy 2-pane orientation flag (pre-`rows`): stacked top/bottom */
  stacked: boolean
  /** panes per visual row, top to bottom (e.g. [2,1] = 2 top + 1 bottom).
   *  Must sum to slots.length; absent → derived from slots.length + stacked. */
  rows?: number[]
  activePane: number
  /** index into slots of the pane currently maximized, or null */
  maximizedPane: number | null
  /** divider ratios: row = first row height fraction, cols = first pane width fraction per row */
  splits: { row: number; cols: number[] }
}

/** Per-workspace slice. The ACTIVE workspace's copy lives flat on AppState;
 *  inactive workspaces are stashed here and swapped in on switch. */
export interface WorkspaceData {
  groups?: TabGroup[]
  activeGroup?: string | null
  /** legacy (pre-groups) pane state, migrated when the slice is applied */
  focusedIds?: (string | null)[]
  activePane?: number
  soloId?: string | null
  paneStacked?: boolean
  paneSplits?: { row: number; cols: number[] }
  maximizedPane?: number | null
  minimizedIds: string[]
  messages: Message[]
  crons: Cron[]
  tasks: BoardTask[]
  events: EventItem[]
  notifications: Notification[]
  /** Master events that arrived while the workspace was in the background */
  pendingMasterNotes: string[]
}

/** Runtime restoration lifecycle: load+apply the persisted snapshot, rebuild
 *  terminals/resolve secrets, then mark ready so dependent runtimes may start. */
export type BootStatus = 'loading' | 'restoring-runtime' | 'ready' | 'failed'
