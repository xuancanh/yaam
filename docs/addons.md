# YAAM Addon Architecture & Authoring Guide

Addons extend YAAM without touching core code. An addon is a package (a
single-file `*.yaam.json`, or a folder with an `addon.yaml` manifest, §2) that
can ship any mix of:

| Capability | What it adds | Runs where |
|---|---|---|
| **view** | A tab in the icon rail | Sandboxed iframe (no privileges) |
| **tools** | New actions in Master's tool list | Opaque-origin handler sandbox + permission-checked RPC |
| **hooks** | Reactions to app lifecycle + Master behavior changes | Opaque-origin handler sandbox + permission-checked RPC |
| **agent** | The addon's own LLM harness (a mini-Master whose tools are the addon's API) | LLM loop over the permission-checked API |
| **contributes** | UI entry points: a panel docked in session panes, palette commands with shortcuts and session-tab menu items, terminal link handlers | The same sandboxed view and handler sandbox |

Built-in features are implemented against the same surface an addon gets —
the kanban board is fully reproducible as an addon
([`registry/packages/kanban-lite.yaam.json`](../registry/packages/kanban-lite.yaam.json)).

---

## 1. Architecture

```
                       ┌──────────────────────────────────────────┐
                       │                 AppState                 │
                       │  addons: Addon[]   addonStorage: {…}     │
                       └──────┬───────────────────────┬───────────┘
                              │                       │
              persisted to conductor-state.json   swapped per nothing
                              │                   (addons are global)
        ┌─────────────────────┼──────────────────────────────┐
        │                     │                              │
   VIEW (iframe)         TOOLS (Master)                 HOOKS (events)
   sandbox=allow-scripts sandboxed iframe + api RPC     sandboxed iframe + api RPC
        │                     │                              │
   postMessage bridge         │  registered as addon_<name>  │  fired on
   yaam:state  (push)         │  in Master's tool list       │  session exit /
   yaam:call   (RPC) ─────┐   │                              │  needs-input
        │                 ▼   ▼                              ▼
        │            ┌─────────────────────────────────────────┐
        └───────────▶│    AddonApi  (permission-enforced)      │
                     │  getState · sendToSession · launch…     │
                     │  focusSession · flash/notify/logEvent   │
                     │  tasks.* · schedules.* · storage.*      │
                     │  http.request (host-allowlisted)        │
                     │  secrets.list (no direct value reads)   │
                     └───────────────────┬─────────────────────┘
                                         │
                              store actions / PTY layer
```

Key properties:

- **One API, four entry points.** Views, tool handlers, hooks, and addon agents
  all end up calling the same `AddonApi` object, built per addon by
  `app/src/app/runtime/addon.ts` and wrapped by
  `enforcePermissions()` so every method checks the addon's granted scopes.
- **Package HTML and JavaScript are untrusted.** The
  iframe has `sandbox="allow-scripts"` plus an injected CSP
  (`default-src 'none'`), so no cookies, no parent DOM, and no outbound
  requests of any kind (fetch/XHR/WebSocket/remote images are all blocked);
  postMessage to the host is the only channel out, and the host only pushes
  state snapshots to views whose addon holds `state:read`. Tool handlers and
  hooks run in that same kind of opaque-origin sandboxed iframe (network denied
  by CSP, no DOM/Tauri access) and reach the app only through correlated `api`
  RPC that the host validates and permission-checks, bounded by the permission
  grants and the API surface. Each addon gets its own handler frame (its own JS
  realm), torn down on disable, removal, or after a minute idle, so one addon
  cannot observe or replay another's calls. Handler execution is time-bounded
  (10 s by default) and results are size-capped (256 KB); a runaway handler is
  terminated by resetting only that addon's frame.
- **Addons are data.** Installing, exporting, and editing an addon is JSON
  manipulation with no core-code change (the optional toolchain in §7 compiles
  to the same data). Packages are
  validated by `parseAddonPackage()` and persisted with the rest of app state.
- **Global across workspaces.** Addons and their storage are app-wide;
  `tasks.*` operates on the *active* workspace's board.

### Source map (for contributors)

| File | Role |
|---|---|
| `app/src/core/addons.ts` | Package parsing/validation/export, `AddonApi` type, permission tables, RPC dispatch, snapshot builder, tool/hook entry points |
| `app/src/core/addon-contributes.ts` | `contributes` validation, shortcut normalization, link matching |
| `app/src/core/addon-sdk-compat.ts` | Typecheck gate that keeps the SDK mirror in step with `AddonApi` |
| `app/src/app/runtime/addon.ts` | Per-addon API construction, permission wrapping, agents, hook fan-out, editor/package runtime |
| `app/src/domains/addons/addon-api.ts` | Raw implementations behind the permission wrapper |
| `app/src/domains/addons/sandbox.ts` | Per-addon opaque-origin handler/hook sandbox and host RPC bridge |
| `app/src/domains/addons/AddonFrame.tsx`, `view-csp.ts` | View iframe host (state/context push, RPC bridge) and its injected CSP |
| `app/src/domains/addons/contributions.ts` | Runs palette commands, shortcuts, menu items, and link handlers |
| `app/src/domains/addons/agent-runtime.ts`, `addon-agent.ts` | Addon agent turn queue/cancellation and its tool harness |
| `app/src/domains/addons/dev-watch.ts` | Dev-install folder watcher (hot reinstall) |
| `app/src/domains/addons/actions.ts` | Install/export/toggle/grant/remove and view RPC actions |
| `app/src/domains/addons/AddonView.tsx` | Tab shell (View / Source / Customize / Settings) |
| `app/src/domains/addons/AddonSource.tsx` | Source mode: manifest form + code-editor blocks |
| `app/src/domains/master/tools.ts` | `create_addon` / `remove_addon` tool definitions |
| `app/src/domains/addons/addon-editor.ts` | Per-addon Customize chat harness (`update_addon` tool) |
| `app/src/domains/addons/addon-gen.ts` | Addon generator and author-facing API/package instructions |
| `registry/` | Seed registry: `index.json`, editable sources in `src/`, generated `packages/` |
| `sdk/` | Toolchain: `@yaam/addon-sdk`, the `yaam-addon` CLI, `create-yaam-addon` |
| `toolkit/` | No-build author kit: view SDK (`sdk.js`), UI kit (`ui.css`), starter template, UX guidelines |

To **extend the API surface**: add the method to `AddonApi` and the
`enforcePermissions()` wrapper, implement it in `domains/addons/addon-api.ts`,
add its scope to `METHOD_PERMISSION` (and, if new, to `ALL_PERMISSIONS`),
whitelist it in `ADDON_RPC_METHODS` if views may call it, and document it in
the `create_addon` description (`domains/master/tools.ts`), `addon-editor.ts`,
and `addon-gen.ts` so the LLMs generate against it. Then mirror it in
`sdk/addon-sdk/src/types.ts` and `permissions.ts`: `core/addon-sdk-compat.ts`
fails the app typecheck until both sides agree.

---

## 2. Package formats

### 2.1 Folder format (manifest 3 — recommended)

Embedding HTML and JS inside JSON strings is hard to read and debug. The
folder format keeps every part in its natural file type, referenced from a
small manifest (`addon.yaml`, `addon.yml`, or `addon.json` — same shape):

```
my-addon/
  addon.yaml
  view.html            # the view, as a real HTML file
  tools/audit.js       # each tool handler, as a real JS file
  hooks/onTaskMoved.js
  prompts/agent.md     # agent system prompt / masterPromptAppend text
```

```yaml
manifest: 3
name: my-addon
version: 1.0.0
icon: 🧩
description: what it does
permissions:
  - state:read
  - tasks
hosts:                             # http.request allowlist (https only) — omit if no network
  - api.github.com
  - "*.example.com"                # wildcard also matches example.com itself
secrets:                           # keychain slots; user fills values in the Addons view
  - name: GITHUB_TOKEN
    label: personal access token (repo read)
view: view.html                    # file ref → becomes "html"
tools:
  - name: audit_task
    description: Audit a board task.
    input:                         # shorthand → JSON schema
      task_id: string! · id of the task     # ! = required, text after · = description
      limit: number · optional cap
    handler: tools/audit.js        # .js ref → file content (or inline JS string)
hooks:
  onTaskMoved: hooks/onTaskMoved.js
  masterPromptAppend: prompts/master.md   # .md/.txt refs load as text
agent:
  system: prompts/agent.md
  on:
    - onSessionExit
  every: "*/30 * * * *"            # optional: cron that wakes the agent (mini monitor)
```

At pack time, views may pull in the shared toolkit with `@include` markers —
`/* @include ../../toolkit/ui.css */` inside `<style>`,
`/* @include ../../toolkit/sdk.js */` inside `<script>`, or
`<!-- @include file -->` in markup — replaced with the file's contents at
install/pack time (see [`toolkit/README.md`](../toolkit/README.md)). In-app
folder installation canonically confines references to the selected folder;
parent toolkit references are supported by the developer pack command, which
produces a self-contained `.yaam.json` before distribution.

Install via **Addons view → Install folder…** (or **Dev install…** to watch
the folder and hot-reinstall on change). The manifest YAML is a
strict subset: `key: value` maps, `- item` lists (incl. lists of maps),
2-space indentation, `#` comments, plain or quoted scalars — anything fancier
fails with a line number. Values like `state:read` or URLs are safe (mappings
require a space after the colon). Full `input_schema` is accepted anywhere
the shorthand isn't enough.

For URL/registry distribution, pack a folder into a single file:
`node scripts/pack-addon.mjs registry/packages/my-addon` → `my-addon.yaam.json`.

### 2.2 Single-file format (manifest 2)

```jsonc
{
  "manifest": 2,
  "name": "my-addon",             // required; unique — installs replace by name
  "version": "1.0.0",             // bump on changes (Customize chat does this)
  "minAppVersion": "0.6.1",        // optional dotted version floor
  "icon": "🧩",                   // 1-2 chars, shown in the icon rail
  "description": "what it does",  // shown in Settings and the tab header
  "author": "you",
  "permissions": ["state:read", "tasks", "ui"],   // scopes you actually use
  "html": "<!DOCTYPE html>…",     // optional view
  "tools": [ … ],                 // optional Master tools
  "hooks": { … }                  // optional hooks
}
```

Validation rules (`parseAddonPackage`):

- `name` is required; a package must contain at least one of `html`, `tools`,
  `hooks`, `agent`.
- `minAppVersion`, when present, is a dotted numeric version. YAAM rejects the
  package before installation when the running app is older than that floor;
  use it when an addon depends on a newer API surface.
- `hosts` entries must look like hostnames (`api.x.com` or `*.x.com`);
  `secrets` names are `[A-Za-z0-9_]`; `agent.every` must be a 5-field cron.
- Tool names are normalized to `[a-z0-9_]`; tools without a `handler` are
  dropped.
- An absent `permissions` array means *request everything* (legacy
  compatibility) — still individually revocable by the user.
- Invalid packages are rejected at install/update time with a readable reason
  (the Customize chat feeds rejections back to the model so it self-corrects).

---

## 3. Permission model

Packages **declare** scopes; users **grant** them. Grants are stored per addon
(`granted`), shown as clickable chips in the addon's detail pane in the
**Addons view** (also its **Settings** tab; green = granted, struck-through =
revoked), and enforced at the API boundary for every entry point.

| Scope | Grants access to |
|---|---|
| `state:read` | `getState()`, `sessions.readOutput`, `templates.list`, `tasks.get` |
| `sessions:send` | `sendToSession(id, text)`, `sessions.stop(id)` |
| `sessions:launch` | `launchSession(cmd, cwd?, name?)`, `templates.run` |
| `tasks` | `tasks.add/update/rename/move/remove/start/restart/chat/approve/reject` |
| `schedules` | `schedules.add/toggle/remove` |
| `agent` | `agent.wake` (runs the addon's own LLM agent — spends API tokens) |
| `master:prompt` | lets `masterPromptAppend` inject into Master's system prompt |
| `ui` | `flash`, `notify`, `logEvent`, `focusSession`, `focusTask`; also required for `contributes` |
| `storage` | `storage.get/set/list/remove` |
| `http` | `http.request` against the manifest's `hosts` allowlist (https only) |
| `secrets` | `secrets.list` + `{{secret:NAME}}` templating inside `http.request` |
| `exec` | `exec(cmd, cwd?)` — run shell commands on this machine (translated Claude plugin hooks) |

Scopes split into **low-risk** (`state:read`, `ui`, `storage`) and **dangerous**
— those that act on the machine, reach the network, or steer LLMs
(`sessions:send`, `sessions:launch`, `tasks`, `schedules`, `agent`,
`master:prompt`, `http`, `secrets`, `exec`).

Grant lifecycle:

- **Fresh install** (file/URL/registry): only the low-risk scopes are
  auto-granted; dangerous scopes start **off** and must be enabled per-addon in
  the Addons view. The install toast names what was withheld.
- **Upgrade** (same name): the user's existing grant choices are kept
  (intersected with the new request set) — an update can't silently gain
  scopes the user revoked.
- **Master-built** (`create_addon`): granted as declared — the user asked
  Master to build it (still intersected with the declared scope list on edit).
- **Legacy** (pre-permission packages): treated as requesting every scope, but
  the same fresh-install rule applies — dangerous scopes stay off until granted.

Before committing a file, URL, folder, or registry install, the Addons view
shows a permission preview with the package metadata, requested scopes, and the
scopes that will remain withheld. The user can cancel that preview. Dev-folder
installs keep the edit loop fast but still enforce `minAppVersion`; upgrades
preserve the existing grants intersected with the new request set.

`masterPromptAppend` only takes effect while the addon holds `master:prompt`;
state snapshots are pushed to a view only while its addon holds `state:read`;
and a disabled addon has an empty grant set (no RPC, tools, or hooks run).

An ungranted call throws / RPC-rejects with:
`permission "<scope>" not granted to this addon (Settings → Addons)`.

### 3.1 HTTP + secrets

`http.request(method, url, { headers?, body? })` is the only network path an
addon has (the sandbox CSP blocks everything else), and it is double-gated:

- the URL's host must match the manifest's `hosts` allowlist (exact or
  `*.suffix`; https only, plain http allowed just for localhost);
- header and body values may embed `{{secret:NAME}}` for a secret declared in
  the manifest — the value is read from the **OS keychain** and substituted
  host-side and is not exposed through a read API. The allowlisted destination
  does receive it, and its response is returned to the addon, so grant `http`
  + `secrets` only when you trust both the package and that destination.
  Secrets are refused in URLs (query strings leak into logs), and redirects
  are not followed. `secrets.list()` returns only names + whether a value is
  stored.

Users fill secret values per addon in the **Addons view → Secrets** (rows show
set/unset); uninstalling the addon deletes its keychain entries. Responses are
truncated to ~200 KB.

---

## 4. Views

`html` is a **complete, self-contained document**: inline CSS/JS, no external
resources (the sandbox has no network). It renders in the addon's tab and
communicates over `postMessage`.

### 4.1 State push

```js
window.addEventListener('message', e => {
  if (e.data.type === 'yaam:state') render(e.data.state)
})
parent.postMessage({ type: 'yaam:getState' }, '*')  // request once at boot
```

Pushed on iframe load and every ~3 s while the window is visible. Without
`state:read` the push carries `state: null` and `denied: 'state:read'`. Shape:

```ts
{
  workspace: string,                        // active workspace name
  sessions: { id, name, status, ephemeral,  // running | idle | needs | error
              repo, task, summary, nextAction, actionNeeded,
              cwd, cost, used,
              machineId, isolated }[],      // remote machine · git-worktree flag
  tasks:    { id, title, col, agentId,      // col: backlog|progress|review|done|failed
              description, criteria, watcherNote, watcherNext, awaitingUser,
              cwd, templateId, typeId,
              machineId, isolate, sessionMode, scheduleAt,
              chatTail }[],                 // last 5 watcher-chat messages
  templates:{ id, name, mode, typeId }[],
  machines: { id, label }[],                // saved remote machines (for tasks.add machineId)
  crons:    { name, schedule, at, on, last, action,     // action: task|template|command|log
              runs: { at, note, ok, taskId, agentId }[] }[], // last 5 firings
  events:   { time, type, text }[],         // latest 10
  totals:   { cost, used, running }
}
```

### 4.2 RPC (calling the app)

Protocol: send `{ type: 'yaam:call', callId, method, args }` to the parent;
receive `{ type: 'yaam:result', callId, result }` or
`{ …, callId, error }`. Copy-paste helper:

```js
const pend = {}
function yaam(method, ...args) {
  return new Promise((res, rej) => {
    const id = Math.random().toString(36).slice(2)
    pend[id] = { res, rej }
    parent.postMessage({ type: 'yaam:call', callId: id, method, args }, '*')
  })
}
window.addEventListener('message', e => {
  const d = e.data
  if (d.type === 'yaam:result' && pend[d.callId]) {
    d.error ? pend[d.callId].rej(new Error(d.error)) : pend[d.callId].res(d.result)
    delete pend[d.callId]
  }
})
```

Method reference (permission in brackets):

| Call | Returns | Notes |
|---|---|---|
| `yaam('getState')` | state snapshot | [state:read] |
| `yaam('sendToSession', id, text)` | — | [sessions:send] types text, presses Enter separately (TUI-safe) |
| `yaam('launchSession', cmd, cwd?, name?)` | session id \| null | [sessions:launch] spawns in the active workspace |
| `yaam('focusSession', id)` | — | [ui] brings the session's pane into view |
| `yaam('focusTask', id)` | — | [ui] opens the board with this task's detail |
| `yaam('flash', text)` | — | [ui] toast |
| `yaam('notify', title, detail)` | — | [ui] bell notification |
| `yaam('logEvent', text)` | — | [ui] Activity-timeline entry, prefixed `[addon]` |
| `yaam('sessions.readOutput', id, lines?)` | string | [state:read] rendered screen for TUIs, log tail otherwise |
| `yaam('sessions.stop', id)` | — | [sessions:send] kills the session's process |
| `yaam('tasks.add', title, col?, spec?)` | new task id | [tasks] spec = `{ description, criteria, cwd, typeId, templateId, machineId, isolate, sessionMode: 'oneshot'\|'interactive', scheduleAt: epochMs }` |
| `yaam('tasks.update', id, patch)` | — | [tasks] patch any spec field + title |
| `yaam('tasks.rename', id, title)` | — | [tasks] |
| `yaam('tasks.move', id, col)` | — | [tasks] fires `onTaskMoved` |
| `yaam('tasks.remove', id)` | — | [tasks] |
| `yaam('tasks.start', id)` | — | [tasks] watcher-driven one-shot with the full task spec + goal contract |
| `yaam('tasks.restart', id)` | — | [tasks] detach a dead session, spawn a fresh one-shot |
| `yaam('tasks.chat', id, text)` | — | [tasks] posts into the task's watcher chat; the watcher reacts |
| `yaam('tasks.get', id)` | full task detail \| null | [state:read] spec, watcher note, sessions, 20-message chat tail |
| `yaam('tasks.approve', id)` | status string | [tasks] approve a review task; merges its isolated worktree |
| `yaam('tasks.reject', id, feedback)` | — | [tasks] send a review task back; the watcher relaunches with the feedback |
| `yaam('templates.list')` | `{id,name,mode,typeId}[]` | [state:read] |
| `yaam('templates.run', idOrName, task?)` | session id \| null | [sessions:launch] |
| `yaam('schedules.add', spec)` | status string | [schedules] `{ name, schedule?/at?, cmd?, cwd?, task? }`; task specs (`title` plus the task spec, optional `startNow`) land on the board |
| `yaam('schedules.toggle', name, on?)` | — | [schedules] |
| `yaam('schedules.remove', name)` | — | [schedules] |
| `yaam('agent.wake', note)` | agent's reply | [agent] chat with / poke the addon's own agent |
| `yaam('storage.get', key)` | stored value | [storage] |
| `yaam('storage.set', key, value)` | — | [storage] persists across restarts, namespaced per addon; ≤256 KB per value and ≤1 MB total |
| `yaam('storage.list')` | key names | [storage] |
| `yaam('storage.remove', key)` | — | [storage] |
| `yaam('http.request', method, url, {headers?, body?})` | `{status, contentType, text}` | [http] host must match the manifest `hosts`; `{{secret:NAME}}` allowed in headers/body (§3.1) |
| `yaam('secrets.list')` | `{name, label, set}[]` | [secrets] names/set-state only; values are only substituted into allowed HTTP headers/bodies |
| `yaam('exec', cmd, cwd?)` | `{code, output}` | [exec] runs a shell command on this machine; used by imported Claude plugin hooks |

### 4.3 Theme & the toolkit

Use the addon palette (the dark tokens in `toolkit/ui.css` and
`sdk/addon-sdk/ui.css`, close to the app's dark theme): background `#0A0B0F`,
panel `#12151C`, panel-2 `#0D0F14`, border `#23272F`, text `#E7E9F0`, muted
`#8B93A1`, dim `#5a6170`, accent `#F5C451`, green `#3DDC97`, amber `#FFB020`,
red `#FF5C5C`. Fonts: `'IBM Plex Sans'` (UI) and `'JetBrains Mono'`
(code/numbers) are loaded in the host but **not** inside the iframe, so declare
fallbacks:
`font-family:'IBM Plex Sans',system-ui,sans-serif`.

Don't hand-roll this: **[`toolkit/`](../toolkit)** ships `ui.css` (these tokens
as CSS variables plus card/button/chip/pill/dot/banner components) and `sdk.js`
(the RPC bridge as `yaam.call`/`yaam.api`, `yaam.onState` subscriptions, a
`yaam.guard` error banner for permission denials, `esc`/`ago`/`el`/`confirm`
helpers). Folder-format views pull both in with `@include` markers (§2.1);
single-file packages paste them. Start new addons from
[`toolkit/template/`](../toolkit/template); UX guidelines (ungranted-state
design, checklist onboarding, no modals, escaping, liveness, empty states) are
in [`toolkit/README.md`](../toolkit/README.md).

### 4.4 Minimal complete view

```json
{
  "manifest": 2,
  "name": "hello-sessions",
  "version": "1.0.0",
  "icon": "👋",
  "permissions": ["state:read", "ui"],
  "html": "<!DOCTYPE html><html><body style=\"margin:0;background:#0A0B0F;color:#E7E9F0;font-family:'IBM Plex Sans',system-ui,sans-serif;padding:20px\"><h3>Sessions</h3><ul id=l></ul><script>window.addEventListener('message',e=>{if(e.data.type==='yaam:state')document.getElementById('l').innerHTML=e.data.state.sessions.map(s=>`<li>${s.name} — ${s.status}</li>`).join('')});parent.postMessage({type:'yaam:getState'},'*')</script></body></html>"
}
```

---

### 4.5 Contributions: panels, commands, shortcuts, links

A view normally lives in its icon-rail tab. `contributes` puts the addon where
the user is already working. It needs the `ui` grant (auto-granted, low risk);
a `run` tool still goes through the addon's own permission-checked API.

```yaml
contributes:
  panel:
    title: Pull request          # docks the view inside every session pane
  commands:
    - id: explain
      title: Explain selection
      run: explain               # one of this addon's tools; gets the context as input
      key: mod+alt+e             # mod = ⌘ on macOS, Ctrl elsewhere
      context: session           # also in the session tab's right-click menu
    - id: open
      title: Open PR panel
      open: panel                # popup | panel | tab
  links:
    - pattern: "^https://github\.com/[^/]+/[^/]+/pull/\d+"
      open: panel                # ⌘/Ctrl-click such a link in a terminal
```

- **panel**: the addon appears under PANELS in the session pane's More (⋯)
  menu. The panel docks left, right or bottom like Files and Git (or shows as a
  side-rail view), and is bound to that session.
- **commands** (at most 12) appear in the command palette (⌘K). Each needs
  `run` (one of this addon's tools) or `open` (`popup`, `panel` or `tab`; any
  `open` needs a view). `key` must be `mod+alt+<key>` or `mod+shift+<key>`, and
  cannot take a shortcut the app already uses. Install fails with a precise
  message otherwise.
- **links** (at most 8, patterns up to 300 characters) are regexes tested
  against URLs ⌘/Ctrl-clicked in a terminal; a link can `run` a tool or `open`
  a popup or panel (not a tab). The first matching enabled addon claims the
  link. Holding ⌥/Alt as well always
  opens the browser instead. The YAML parser keeps backslashes as written
  (write `\.` as above); in JSON (`addon.json`, `addon.config.ts`) escape them
  as usual (`"\\."`).
- Every action carries a **context** `{ placement, sessionId?, cwd?, url?,
  selection?, commandId? }`. `selection` is the terminal's selected text. A
  `run` tool receives it as `input`; its string result is flashed. A view
  receives it as a `yaam:context` message (request it with
  `parent.postMessage({ type: 'yaam:getContext' }, '*')`), or through
  `yaam.onContext(cb)` (toolkit), `client.onContext(cb)` or
  `useViewContext()` (SDK).
- `open: panel` falls back to a popup when there is no session to dock beside.

## 5. Master tools

Tools are injected into Master's tool list on its next turn, namespaced
`addon_<name>` and described as `[addon: <package>] <description>`.

```jsonc
"tools": [{
  "name": "ping_all_sessions",
  "description": "Send a short status-request message to every running session.",
  "input_schema": {
    "type": "object",
    "properties": { "message": { "type": "string" } }
  },
  "handler": "const s = api.getState(); let n = 0; for (const x of s.sessions) { if (x.status === 'running') { await api.sendToSession(x.id, input.message || 'status?'); n++ } } return `pinged ${n}`;"
}]
```

Handler contract:

- `handler` is an **async function body**, run inside an opaque-origin
  `sandbox="allow-scripts"` iframe under a network-denying CSP — never in the
  main webview. It has no ambient `fetch`, DOM, or Tauri access; the app is
  reachable only through `api`.
- Signature `(input, api) => Promise<string>` — `input` is the model-provided
  arguments object (validate it yourself), `api` is the permission-checked
  `AddonApi` reached over correlated RPC.
- **The api is async.** `api.getState()` is synchronous (an immutable snapshot),
  but every other method returns a `Promise` — `await` it.
- The return value (stringified if not a string) becomes the tool result the
  model reads. Thrown errors are caught and returned as
  `addon tool error: <message>` — Master sees them and can react.
- Gate check: the whole tool errors if a called method's scope isn't granted;
  design handlers so a partial grant degrades gracefully if you can.

## 6. Hooks

```jsonc
"hooks": {
  "onSessionExit":  "await api.notify(`${input.name} exited`, input.code === 0 ? 'clean' : `code ${input.code}`)",
  "onNeedsInput":   "await api.flash(`${input.name} is waiting: ${String(input.question).slice(0, 40)}`)",
  "masterPromptAppend": "The user prefers terse, bullet-point replies."
}
```

- `onSessionExit` — fired when any session's process exits.
  `input = { sessionId, name, code }`.
- `onNeedsInput` — fired when a session is detected waiting on the user
  (dialog/menu/prompt). `input = { sessionId, name, question }`.
- `onTaskMoved` — fired when a board task changes column (drag, watcher, or
  addon). `input = { taskId, title, col, from }`.
- `onCronFired` — fired when a schedule fires.
  `input = { name, kind: 'task' | 'command' | 'log' | 'agent' }`.
- All are async JS function bodies `(input, api) => Promise<void>` run in the
  same sandboxed iframe as tool handlers (`await` api calls). Hooks are
  serialized per addon so storage-backed state machines can safely perform
  read/modify/write transitions; different addons remain independent. Failures
  are contained (logged to the Activity feed as `addon "<name>" <hook> failed: …`).
- `masterPromptAppend` — plain text appended to Master's system prompt under
  an `ADDON DIRECTIVES` section while the addon is enabled **and holds the
  `master:prompt` scope**. This is the sanctioned way to change Master's
  behavior (tone, policies, extra duties); because it can steer Master into
  invoking session/shell tools, it is gated behind its own dangerous scope.

---

## 6b. Addon agents — your own mini-Master

An addon can declare an `agent`: a persistent LLM conversation (same brain as
Master/monitors, configured in Settings) whose **tools are the addon's
permission-scoped API** — `get_state`, `read_output`, `launch_session`,
`add_task` (full spec incl. isolate/session-mode/machine/schedule, optionally
auto-started), `get_task`, `move_task`, `restart_task`, `approve_task`,
`reject_task`, `task_chat` (talks to a task's watcher!), `run_template`,
`add_schedule`, `storage` (get/set/list/remove), `http_request` (allowlisted;
secrets templated host-side), `notify_user`, `send_to_session`,
`stop_session`. Denied scopes fail loudly as tool errors, so the agent works
within exactly what the user granted.

```jsonc
"agent": {
  "system": "You are the QA officer… (persona + duties)",
  "on": ["onSessionExit"],    // hook events that wake it (optional)
  "every": "*/30 * * * *"     // cron that wakes it periodically (optional)
}
```

- **Waking**: hook events listed in `on` wake it with the event JSON; a 5-field
  `every` cron wakes it on matching minutes (the *customizable mini monitor*
  pattern — its `system` policy is user-editable via the Customize chat); views
  and tool handlers wake it with `agent.wake(note)` — the promise resolves to
  its reply, so a view can render a real chat UI around it (see QA Gate,
  Dev Kitchen Sink).
- **Brain**: it uses the monitor LLM config (`buildMonitorCfg`), so it runs on
  the local provider when Settings → Master Brain → Monitor provider is Local.
- **Memory**: per-addon private history (in-memory, capped), like a watcher's.
- **Cost**: each wake is an LLM turn, which is why `agent` is its own
  permission. One turn runs at a time per addon; wakes that arrive mid-turn are
  queued (up to 8) and handled together in one follow-up turn.
- **Layering**: Master orchestrates the app, each task's watcher owns one
  task, and an addon agent owns its addon's domain — they interact through
  the same surfaces you do (board, chats, sessions).

---

## 7. Writing an addon — four workflows

0. **The toolchain** (recommended for anything non-trivial): scaffold a
   normal Vite + TypeScript (optionally React) project and let
   `yaam-addon build` compile it into the sandbox format — typed API +
   snapshot, npm packages, HMR dev server against a host stub, build-time
   permission linting, and a **Dev install** in the app that hot-reloads on
   every rebuild. The full walkthrough is
   [`addons-tutorial.md`](addons-tutorial.md); the SDK lives in
   [`sdk/`](../sdk).
1. **Ask Master** (fastest): *"build me a tab that shows cost per session as
   bars"* → Master calls `create_addon`; the tab opens immediately. Master
   knows the full bridge/permission docs from its tool description.
2. **Customize chat** (iterate): every addon tab has **View / Source /
   Customize / Settings** (View only when the addon has a view). Customize is a dedicated LLM chat that knows only that
   package and edits it via a validated `update_addon` tool (full-package
   replacement, auto version bump, iframe reload). *"make the bars green"*,
   *"add a tool that restarts idle sessions"*.
3. **By hand, no build step**: write a folder-format addon (section 2.1) and
   install via **Addons view → Install folder…**, or write the JSON and
   use **Install file…**. Iterate by re-installing (same name
   replaces, grants preserved) or by editing in Customize. Use the **Source**
   tab (manifest form + code-editor blocks with copy buttons) to inspect any
   installed addon.

Debugging notes: view JS errors are visible via right-click → Inspect Element
inside the tab (dev builds); RPC failures surface as rejected promises with
the reason string; tool/hook failures land in the Activity feed and in
Master's tool results.

---

## 8. Distribution & the registry

Everything lives in the **Addons view** (icon rail → Addons) — a
marketplace-style manager: search, installed list with grants, per-registry
package browsing, and **✦ Generate** (describe an addon in plain language;
an LLM with the complete authoring context builds, validates, and installs
it — see `app/src/domains/addons/addon-gen.ts`).

- **Export**: the addon's detail pane writes the shareable
  `<name>.yaam.json` (includes permissions).
- **Install**: from a registry, a file, a folder (section 2.1), or a pasted
  URL. **Dev install…** installs a folder and watches it, reinstalling on every
  change (`Addon.devPath`, `domains/addons/dev-watch.ts`).
- **Registries** — configure any number in the Addons view sidebar. Each is
  an index of the shape below, served over http(s) **or a local folder /
  index.json path** (package `url`s may then be relative to the index —
  handy for developing addons against a local checkout):

```json
{
  "registry": 1,
  "packages": [
    {
      "name": "kanban-lite",
      "version": "1.0.0",
      "icon": "🗂",
      "description": "The built-in kanban board as a pure addon.",
      "url": "https://…/kanban-lite.yaam.json"
    }
  ]
}
```

Hosting your own registry is just static file hosting — a gist, a GitHub repo
(raw URLs), or any web server. This repo's [`registry/`](../registry) is the
seed.

## 9. Security model

- **Views**: hard-sandboxed (`allow-scripts` plus a `default-src 'none'` CSP
  injected into the srcdoc, blocking fetch/XHR/WebSockets and all remote
  resources). Worst case, a malicious view can call whatever scopes you
  granted it over the postMessage bridge — nothing else; it cannot phone
  home from inside the iframe. State snapshots are only pushed to views
  whose addon has been granted `state:read`.
- **Install-time grants**: fresh installs auto-grant only the low-risk scopes
  (`state:read`, `ui`, `storage`). Scopes that act on the machine or steer
  LLMs or the network (`sessions:send`, `sessions:launch`, `tasks`,
  `schedules`, `agent`, `master:prompt`, `http`, `secrets`, `exec`) start
  **off** and must be enabled per-addon in the Addons view. Appending to Master's system
  prompt requires the dedicated `master:prompt` scope.
- **Network & secrets**: `http.request` can only reach hosts the package
  declares, over https, without following redirects. Secret values live in the
  OS keychain and are injected host-side via `{{secret:NAME}}` in headers/body
  (refused in URLs). They have no direct read API, but the destination receives
  them and can echo them in its response. Uninstall deletes keychain entries.
- **Tools/hooks**: run in a per-addon opaque-origin, network-denied iframe,
  not the main webview. Their only app authority is the permission-checked API.
  Treat grants like browser-extension permissions: read the Source tab and
  revoke scopes you are not comfortable with.
- **Grants are yours**: requested ≠ granted. The grant chips in the Addons
  view are the source of truth; upgrades can't re-acquire revoked scopes.

## 10. Examples (in [`registry/packages/`](../registry/packages))

| Package | Demonstrates |
|---|---|
| `kanban-lite` | Full parity with a built-in feature: board rendering from state push, drag & drop, task CRUD over RPC, `tasks.start` spawning sessions, `focusSession` navigation |
| `cost-pulse` | Minimal read-only view (state push only, one permission) |
| `session-bell` | Hooks + a Master tool + `masterPromptAppend`, no view |
| `qa-gate` | Review gate (folder format): `onTaskMoved` spawning auditor sessions, `onSessionExit` verdict parsing, watcher-chat reporting, auto bounce-back, Master tools, schedules, storage history, dashboard view, chatable QA-officer agent |
| `workflows` | **State machines over tasks**: drag-and-drop step editor, on-done/on-fail transitions with visit-capped loops, cron triggers via `wf-<id>` schedules, `onTaskMoved` advancing runs, per-run path history |
| `github-issues` | **External integration**: `hosts`-allowlisted `http.request`, keychain `secrets` (`{{secret:GITHUB_TOKEN}}`), scheduled sync via `onCronFired`, review queue in storage, agent-driven auto-triage with a user-customizable policy |
| `usage-limit-rescheduler` | **Event-driven monitor agent**: `on: [onTaskMoved]` wake, failure diagnosis via `get_task`/`read_output`, one-time `at:` schedules, `tasks.restart` on `onCronFired`, attempt caps |
| `github-link-preview` | **`contributes` links + panel**: claims GitHub PR/issue URLs ⌘/Ctrl-clicked in a terminal and previews them in a session panel over allowlisted `http.request` with an optional token secret |
| `phone-alerts` | **Hooks + external push**: `onNeedsInput`/`onSessionExit` sending ntfy.sh or Telegram alerts, palette commands (`run` tool and `open: popup`), settings in storage |
| `dev-kitchen-sink` | **The whole surface, live** — one section per capability (state, sessions, tasks incl. review verbs, templates, schedules + run history, storage, HTTP + secrets, agent chat, UI calls, hook log) |

All of these are built from toolchain source projects in
[`registry/src/`](../registry/src) — `registry/packages/` is **generated**
(`node scripts/build-addons.mjs`); edit the sources, not the artifacts.
