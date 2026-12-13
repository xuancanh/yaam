// Master's tool surface: definitions + dispatcher. Implementations (exec)
// live in the store, where app state and the PTY layer are reachable.
export interface MasterExec {
  launchSession: (command: string, cwd: string, name?: string, terminal?: boolean, guiAgent?: string) => string
  sendToSession: (sessionId: string, text: string) => Promise<string>
  pressKeys: (sessionId: string, keys: string[]) => Promise<string>
  stopSession: (sessionId: string) => string
  readSession: (sessionId: string, lines?: number) => string
  flagNeedsInput: (sessionId: string, question: string) => string
  answerPrompt: (sessionId: string, choice: string) => string
  interruptSession: (sessionId: string) => string
  renameSession: (sessionId: string, name: string) => string
  updateAgentStatus: (sessionId: string, task?: string, summary?: string, nextAction?: string, actionNeeded?: string) => string
  runAddonTool: (name: string, input: Record<string, unknown>) => Promise<string>
  configureSetting: (key: string, value: string) => string
  setToolPermission: (toolId: string, perm: string) => string
  toggleSchedule: (name: string, on: boolean) => string
  deleteSchedule: (name: string) => string
  createAddon: (name: string, icon: string, html: string, desc?: string, toolsJson?: string, hooksJson?: string, permissionsJson?: string) => string
  removeAddon: (name: string) => string
  createSchedule: (name: string, cron: string, command?: string, cwd?: string, templateName?: string, prompt?: string) => string
  runTemplate: (templateName: string, task?: string) => string
  addTask: (title: string) => string
  /** search the shared multi-file assistant memory */
  memoryLookup: (query: string) => string
  /** append one distilled fact to a named memory file */
  memorySave: (file: string, entry: string) => string
}

export const TOOLS = [
  {
    name: 'launch_session',
    description: 'Launch a CLI command, a GUI coding agent, or a plain terminal as a new live session. Set terminal=true to use the configured Terminal shell directly. Returns the new session id.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'full command line, e.g. "claude -p"; ignored when terminal=true' },
        cwd: { type: 'string', description: 'working directory (optional)' },
        name: { type: 'string', description: 'display name (optional)' },
        gui_agent: { type: 'string', enum: ['codex-app-server','opencode-acp','claude-acp','gemini-acp','agy-acp','kiro-acp','dsh-acp'],
          description: 'Only when the user wants a YAAM GUI session. Requires an absolute local cwd. Ignores command. Wait for ready before sending.' },
        terminal: { type: 'boolean', description: 'launch the configured Terminal shell directly instead of parsing command' },
      },
    },
  },
  {
    name: 'send_to_session',
    description: 'Type a message into a session and press Enter. Returns the session\'s screen ~1.5s later so you can see the effect. For answering TUI dialogs/menus use press_keys instead — text input does not drive menus.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['session_id', 'text'],
    },
  },
  {
    name: 'press_keys',
    description: 'Send keystrokes to a session — the way to drive TUI dialogs and selection menus. keys is a sequence of: "enter", "esc", "up", "down", "left", "right", "tab", "space", "backspace", "ctrl+c", or a single literal character (e.g. "1", "y"). Keys are pressed in order with realistic gaps; returns the screen afterwards so you can verify.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        keys: { type: 'array', items: { type: 'string' } },
      },
      required: ['session_id', 'keys'],
    },
  },
  {
    name: 'read_session',
    description: 'Read the most recent terminal output of a session (ANSI-stripped). Use this to check what an agent is doing or whether it finished.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        lines: { type: 'number', description: 'how many lines from the end (default 40, max 120)' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'configure_setting',
    description: 'Change an app setting. Keys: autoRoute, approveDestructive, followMode (true/false), shell (zsh/bash/…), defaultCwd (path), masterModel (model id). API keys and provider cannot be changed from chat.',
    input_schema: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key', 'value'],
    },
  },
  {
    name: 'set_tool_permission',
    description: 'Set the permission of one of your global tools in the Tools registry. perm: Off | Ask first | Auto | Approval. You cannot GRANT Auto (raising a tool to Auto is refused — only the user can do that in Settings → Tools); lowering permissions is always allowed.',
    input_schema: {
      type: 'object',
      properties: { tool_id: { type: 'string' }, perm: { type: 'string' } },
      required: ['tool_id', 'perm'],
    },
  },
  {
    name: 'toggle_schedule',
    description: 'Enable or disable a schedule by name.',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string' }, on: { type: 'boolean' } },
      required: ['name', 'on'],
    },
  },
  {
    name: 'delete_schedule',
    description: 'Delete a schedule by name.',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  {
    name: 'create_addon',
    description: `Create (or replace, by name) an addon: a custom tab in the app's icon rail rendering a self-contained HTML document in a sandboxed iframe. Use this when the user asks for a new panel/view/feature — addons can fully replicate built-in views (the kanban board, usage charts, …).
The view gets live state AND can call the app over postMessage RPC:
- state push: window.addEventListener('message', e => { if (e.data.type === 'yaam:state') render(e.data.state) }) — pushed on load and every ~3s. state = { workspace, sessions:[{id,name,status,task,summary,nextAction,actionNeeded,cwd,cost,used}], tasks:[{id,title,col,agentId,watcherNote,watcherNext}], crons, events, totals }
- calls: const pend = {}; function yaam(method, ...args){ return new Promise((res, rej) => { const id = Math.random().toString(36).slice(2); pend[id] = { res, rej }; parent.postMessage({ type: 'yaam:call', callId: id, method, args }, '*') }) }; window.addEventListener('message', e => { const d = e.data; if (d.type === 'yaam:result' && pend[d.callId]) { d.error ? pend[d.callId].rej(new Error(d.error)) : pend[d.callId].res(d.result); delete pend[d.callId] } })
- methods (each needs its permission granted): getState, sessions.readOutput(id, lines), templates.list() [state:read] · sendToSession(id, text), sessions.stop(id) [sessions:send] · launchSession(cmd, cwd, name), templates.run(idOrName, task) [sessions:launch] · focusSession(id), focusTask(taskId), flash(t), notify(title, detail), logEvent(t) [ui] · tasks.add(title, col, {description, criteria[], cwd, typeId, templateId})/tasks.update(id, patch)/tasks.rename/tasks.move(id, col)/tasks.remove(id)/tasks.start(id)/tasks.restart(id)/tasks.chat(id, text) [tasks] (cols: backlog|progress|review|done|failed; started tasks get a watcher-driven one-shot; tasks.chat talks to the task's watcher) · schedules.add({name, schedule|at, cmd|task})/schedules.toggle(name, on)/schedules.remove(name) [schedules] · agent.wake(note) → reply [agent] (the addon's own LLM agent, declared via an "agent": {system, on: [hooks]} field) · storage.get(key)/storage.set(key, value) [storage]
- hooks available: onSessionExit {sessionId, name, code} · onNeedsInput {sessionId, name, question} · onTaskMoved {taskId, title, col, from} · onCronFired {name, kind} · masterPromptAppend (plain text)
- declare needed scopes in the package: "permissions": ["state:read", "tasks", "ui", ...] — request only what you use.
Style to match the app: dark background #0A0B0F, text #E7E9F0, muted #8B93A1, accent #F5C451, mono font 'JetBrains Mono', sans 'IBM Plex Sans', panel #0D0F14, border #23272F. No external network calls.`,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        icon: { type: 'string', description: 'single character or emoji for the rail tab' },
        html: { type: 'string', description: 'complete HTML document (<!DOCTYPE html>…) with inline CSS/JS. Optional if the addon only adds tools/hooks.' },
        desc: { type: 'string' },
        tools_json: { type: 'string', description: 'optional JSON array of tools: [{name, description, input_schema, handler}] — handler is a JS function body (input, api) => string. api = { getState(), sendToSession(id,text), launchSession(cmd,cwd,name), focusSession(id), flash(t), logEvent(t), notify(title,detail), tasks.{add,rename,move,remove,start}, storage.{get,set} } — every call checks the addon\'s granted permissions' },
        permissions_json: { type: 'string', description: 'JSON array of permission scopes the addon needs: state:read, sessions:send, sessions:launch, tasks, ui, storage. Request only what it uses.' },
        hooks_json: { type: 'string', description: 'optional JSON object: { onSessionExit?, onNeedsInput?: JS body (event, api) => void, masterPromptAppend?: string appended to your system prompt }' },
      },
      required: ['name', 'icon'],
    },
  },
  {
    name: 'remove_addon',
    description: 'Remove an addon tab by name.',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  {
    name: 'update_agent_status',
    description: 'Update a session\'s synthesized Task / Now / Next brief and what the user must do, if anything (action_needed; empty string clears it). Never paste raw terminal output into these fields.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        task: { type: 'string' },
        summary: { type: 'string' },
        next: { type: 'string' },
        action_needed: { type: 'string' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'rename_session',
    description: 'Rename a session (its display name in tabs, panes, and lists).',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        name: { type: 'string' },
      },
      required: ['session_id', 'name'],
    },
  },
  {
    name: 'flag_needs_input',
    description: 'Mark a session as waiting for the user: shows a Needs-action banner, sends a notification, and puts an approve/deny card in chat. Call this when a session\'s output shows it is blocked on user input or permission.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        question: { type: 'string', description: 'what the session is asking, quoted or paraphrased' },
      },
      required: ['session_id', 'question'],
    },
  },
  {
    name: 'answer_prompt',
    description: 'Answer a session\'s pending permission/menu prompt: choice is "approve", "deny", or an option number from the escalation card (e.g. "2"). Prefer this over press_keys for prompts — it steers terminal menus AND answers protocol (ACP) permission requests correctly. Only valid while the session status is needs.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        choice: { type: 'string', description: '"approve", "deny", or an option number' },
      },
      required: ['session_id', 'choice'],
    },
  },
  {
    name: 'interrupt_session',
    description: 'Interrupt a session\'s current turn without killing it (Escape for terminal TUIs, a protocol cancel for ACP sessions). Use when a session is running down the wrong path and needs redirecting.',
    input_schema: {
      type: 'object',
      properties: { session_id: { type: 'string' } },
      required: ['session_id'],
    },
  },
  {
    name: 'stop_session',
    description: 'Stop (kill) a running session.',
    input_schema: {
      type: 'object',
      properties: { session_id: { type: 'string' } },
      required: ['session_id'],
    },
  },
  {
    name: 'create_schedule',
    description: 'Create a recurring schedule (5-field cron). If command is set, each run launches it as a live session. Pass template (an agent template name) instead of command to fire that template; prompt is the task text handed to it.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        cron: { type: 'string', description: 'e.g. "0 3 * * *"' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        template: { type: 'string', description: 'agent template name to launch on fire (instead of command)' },
        prompt: { type: 'string', description: 'task text for the template' },
      },
      required: ['name', 'cron'],
    },
  },
  {
    name: 'run_template',
    description: 'Launch a session from an agent template right now. Ephemeral templates run one task and exit by themselves; interactive ones stay open. task is substituted into the template prompt.',
    input_schema: {
      type: 'object',
      properties: {
        template: { type: 'string', description: 'template name' },
        task: { type: 'string', description: 'what it should do (optional if the template has a full prompt)' },
      },
      required: ['template'],
    },
  },
  {
    name: 'add_task',
    description: 'Add a task card to the board backlog.',
    input_schema: {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    },
  },
  {
    name: 'memory_lookup',
    description: 'Search the assistants\' shared memory files (approvals, preferences, patterns, corrections, notes) for how the user handled similar situations before. Use it before deciding how to route, escalate, or answer on the user\'s behalf.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    name: 'memory_save',
    description: 'Save one distilled, durable fact to a shared memory file so every assistant (monitors, watchers, chat) benefits. file: approvals | preferences | patterns | corrections | notes. Save decisions the user made, corrections they gave you, and stable preferences — never transient state.',
    input_schema: {
      type: 'object',
      properties: {
        file: { type: 'string', enum: ['approvals', 'preferences', 'patterns', 'corrections', 'notes'] },
        entry: { type: 'string', description: 'one concise sentence' },
      },
      required: ['file', 'entry'],
    },
  },
]

/** Validate and dispatch one Master tool call onto the store-owned execution surface. */
export async function runTool(name: string, input: Record<string, unknown>, exec: MasterExec): Promise<string> {
  // Read a string argument without trusting model-generated input types.
  const str = (k: string) => typeof input[k] === 'string' ? input[k] as string : ''
  switch (name) {
    case 'launch_session': return exec.launchSession(str('command'), str('cwd'), str('name') || undefined, input.terminal === true, str('gui_agent') || undefined)
    case 'send_to_session': return exec.sendToSession(str('session_id'), str('text'))
    case 'press_keys': return exec.pressKeys(str('session_id'), Array.isArray(input.keys) ? (input.keys as unknown[]).filter((k): k is string => typeof k === 'string') : [])
    case 'stop_session': return exec.stopSession(str('session_id'))
    case 'read_session': return exec.readSession(str('session_id'), typeof input.lines === 'number' ? input.lines : undefined)
    case 'flag_needs_input': return exec.flagNeedsInput(str('session_id'), str('question'))
    case 'answer_prompt': return exec.answerPrompt(str('session_id'), str('choice'))
    case 'interrupt_session': return exec.interruptSession(str('session_id'))
    case 'rename_session': return exec.renameSession(str('session_id'), str('name'))
    case 'configure_setting': return exec.configureSetting(str('key'), str('value'))
    case 'set_tool_permission': return exec.setToolPermission(str('tool_id'), str('perm'))
    case 'toggle_schedule': return exec.toggleSchedule(str('name'), input.on === true)
    case 'delete_schedule': return exec.deleteSchedule(str('name'))
    case 'create_addon': return exec.createAddon(str('name'), str('icon'), str('html'), str('desc') || undefined, str('tools_json') || undefined, str('hooks_json') || undefined, str('permissions_json') || undefined)
    case 'remove_addon': return exec.removeAddon(str('name'))
    case 'update_agent_status': return exec.updateAgentStatus(
      str('session_id'),
      typeof input.task === 'string' ? input.task : undefined,
      typeof input.summary === 'string' ? input.summary : undefined,
      typeof input.next === 'string' ? input.next : undefined,
      typeof input.action_needed === 'string' ? input.action_needed : undefined,
    )
    case 'create_schedule': return exec.createSchedule(str('name'), str('cron'), str('command') || undefined, str('cwd') || undefined, str('template') || undefined, str('prompt') || undefined)
    case 'run_template': return exec.runTemplate(str('template'), str('task') || undefined)
    case 'add_task': return exec.addTask(str('title'))
    case 'memory_lookup': return exec.memoryLookup(str('query'))
    case 'memory_save': return exec.memorySave(str('file'), str('entry'))
    default: return `unknown tool ${name}`
  }
}
