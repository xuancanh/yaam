# TUI Output Streaming & Watcher Processing

_How a child process's terminal output travels from the PTY to every client and
into the LLM watchers — protocol, data structures, and algorithms — followed by
an improvement plan focused on the watcher._

Status: reference (2026-07, updated 2026-12 for structured signals, runs and
progress). Scope: `app/src-tauri/src/domains/session.rs`, `remote.rs`,
`remote_ws.rs`, `app/src/core/terminals.ts`, `app/src/domains/session/{use-settle,
prompt-detection,detection-rules,attention,signal-sources,hook-signals,
hook-events,session-flow,runs,run-tracker,session-progress}.ts`,
`app/src/domains/board/{watcher,watcher-runner,watcher-notes}.ts`,
`app/src/domains/master/monitor-runner.ts`.

---

## 0. The one-paragraph version

Rust owns the PTY. A per-session **reader thread** pulls raw bytes and pushes
them through a **bounded channel** to an **emitter thread**, which **coalesces**
bursts and fans each merged chunk out three ways: (1) a **broadcast tap** with a
ring backlog for remote devices, (2) a base64 **Tauri IPC event** to the desktop
webview, and separately (3) the desktop xterm derives signals from it. On the
desktop, a single `session-data` listener writes bytes into a persistent
**xterm.js** instance per session and fires callbacks. Those callbacks feed a
**settle state machine** that decides "streaming", "finished responding", or
"needs input" from *quiet periods* and *rendered-screen heuristics*, and hands
short prose snapshots to two LLM consumers: the global **session monitor**
(follow mode) and the per-task **watcher** (mini-orchestrator). Sessions that
report structured signals (Claude/Kiro hooks, the OpenCode bus, the agent API,
OSC 7501, and every GUI thread) skip the screen heuristics; their hooks and
transcripts also feed a **flow timeline**, a **run ledger** and **progress**
(§5.7). Remote phones get raw bytes over the `/api/ws` WebSocket (or **SSE**)
and render them in their own xterm.

```
                          ┌──────────── child process (CLI/TUI) ───────────┐
                          │        writes ANSI/UTF-8 to the PTY slave        │
                          └───────────────────────┬──────────────────────────┘
                                                  │ raw bytes
                        ┌─────────────────────────▼──────────────────────────┐
   RUST (session.rs)    │ reader thread: read(8192) → sync_channel(cap 256)    │  ← backpressure
                        │ emitter thread: coalesce_output(≤64 KiB)             │
                        └───────┬───────────────────────────┬──────────────────┘
                                │ merged chunk              │ merged chunk
                   tap_push ────▼──────────┐        emit ───▼─────────────────┐
                   ring VecDeque 128 KiB    │       "session-data"{id,b64}     │
                   broadcast::Sender(512)   │       (Tauri IPC)                │
                        │                   │                │
     /api/ws or SSE     │                   │        onSessionData (single listener)
        (mobile xterm)  │                   │                │
                        ▼                   │         term.write(bytes) + callbacks
              phone replays backlog         │           │        │        │
              then live b64 events          │      onActivity onPlainLine onUserSubmit
                                            │           │        │        │
                                            │      bumpSettle appendTail armResponseWatch
                                            │           └────────┴────────┘
                                            │                    │
                                            │         SETTLE STATE MACHINE (use-settle.ts)
                                            │        streaming / settled / needs-input
                                            │                    │ bounded checkpoints + final snapshot
                                            │        ┌───────────┴───────────┐
                                            │   session monitor          task watcher
                                            │   (follow mode, LLM)       (per task, LLM)
                                            └────────────────────────────────────────────
```

---

## 1. Origin: the PTY and the reader/emitter threads (Rust)

File: `app/src-tauri/src/domains/session.rs`.

### 1.1 Spawn
`SessionManager::spawn` opens a PTY via `portable_pty::native_pty_system()` at
`rows×cols` (default 24×80, clamped 1–500 × 2–1000), spawns the child on the
slave, then keeps the master side:

```rust
struct SessionHandle {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,     // keystrokes → child
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<i32>,                  // for SIGTERM→SIGKILL group shutdown
    generation: u64,                   // distinguishes a re-used session id
}
```

`generation` (a monotonic `AtomicU64`) is the concurrency guard: a stop+relaunch
can reuse the same session id while the previous exit-reaper thread is still in
flight; every tap/exit operation checks the generation so a stale thread never
touches the newer session.

### 1.2 Reader thread → bounded channel → emitter thread (backpressure + coalescing)

Two threads and one bounded queue decouple *reading the PTY* from *crossing the
IPC bridge*:

```rust
const OUTPUT_CHANNEL_CAP: usize = 256;          // sync_channel depth
const OUTPUT_COALESCE_MAX_BYTES: usize = 64 * 1024;

// reader thread
let mut buf = [0u8; 8192];
loop {
    match reader.read(&mut buf) {
        Ok(0) | Err(_) => break,
        Ok(n) => if tx.send(buf[..n].to_vec()).is_err() { break }, // blocks when full
    }
}
```

- **Backpressure**: `mpsc::sync_channel(256)`. When the emitter thread can't
  keep up, `tx.send` **blocks the reader**, which stops draining the PTY, which
  throttles the child via OS pipe backpressure, so output can never buffer
  without bound. `emit` itself never blocks (it queues a script eval on the
  event loop), so a slow webview is throttled by the batching window below,
  not by this channel.
- **Coalescing**: the emitter thread `recv()`s one chunk then greedily drains
  everything already queued into a single buffer up to 64 KiB
  (`coalesce_output`, a pure, unit-tested function). While output is streaming
  (the previous event was under ~48 ms ago) it keeps collecting for a
  **12 ms batching window** (`coalesce_until`), so a build or `cat` crosses the
  bridge as a few large events. An idle session's first chunk (a keystroke
  echo) is still sent at once.

### 1.3 Fan-out
For each merged chunk the emitter does, in order:

```rust
tap_push(&id_out, generation, &merged);                       // (1) remote tap
let data = STANDARD.encode(&merged);                          // (2) base64
app_out.emit("session-data", DataEvent { id, data });         //     Tauri IPC
```

### 1.4 Exit
A third thread `child.wait()`s, removes the handle (unless a newer generation
took the id), emits `session-exit { id, code }`, and schedules the tap for
removal **300 s later** so a remote viewer can still read the final screen.

---

## 2. The remote tap: ring backlog + broadcast (Rust)

The tap is the multi-client fan-out primitive. Rust owns it so remote terminals
stay live **even while the desktop webview is busy** (no desktop round-trip).

```rust
const TAP_RING_CAP: usize = 128 * 1024;   // bytes of recent raw output
const TAP_CHANNEL_CAP: usize = 512;       // broadcast backlog depth

struct SessionTap {
    generation: u64,
    ring: VecDeque<u8>,                                  // bounded scrollback
    start_modes: ModeTracker,                            // terminal modes where the ring starts
    tx: tokio::sync::broadcast::Sender<Vec<u8>>,         // live fan-out
}
```

- `tap_push`: append bytes to `ring`, `drain` the front if over 128 KiB
  (feeding the drained bytes to `start_modes`), then `tx.send` only when a
  subscriber exists (generation-checked).
- `tap_subscribe(id) -> (Vec<u8> backlog, broadcast::Receiver)`: snapshot the
  ring **plus** a live receiver, atomically under the lock, so a connecting
  device gets the recent history then every subsequent chunk with no gap. A
  trimmed ring is replayed from its first newline or escape boundary, prefixed
  with the terminal modes in effect there, so it never starts mid-sequence.

Data-structure choice: `VecDeque<u8>` gives O(1) amortized push-back and
front-drain for the ring; `tokio::broadcast` gives lock-free multi-consumer
fan-out with a bounded lag buffer (a subscriber that falls >512 chunks behind
gets a `Lagged` error, which the SSE layer filters out).

---

## 3. Wire protocols

### 3.1 Desktop: Tauri IPC events

| Event | Payload | Meaning |
|---|---|---|
| `session-data` | `{ id: string, data: string }` — `data` is base64 of raw PTY bytes | one coalesced output chunk |
| `session-exit` | `{ id: string, code: Option<i32> }` | child exited |

Base64 is used because the bytes are arbitrary (ANSI escapes, partial UTF-8) and
the Tauri event channel is JSON.

### 3.2 Remote: HTTP, WebSocket and SSE (`remote.rs`, `remote_ws.rs`)

All endpoints are token-authed (URL token `t` + per-device token `d`), served on
the LAN companion server. Relevant to streaming:

| Route | Method | Body / Stream |
|---|---|---|
| `/api/ws?d=` | GET (WebSocket) | the phone's primary transport: multiplexed snapshot deltas, commands, and terminal bytes as binary frames `[0x01][id_len][id][bytes]` (`remote_ws.rs`) |
| `/api/term?id=&d=` | GET (SSE) | fallback when the WebSocket is unavailable: **event 1** = `base64(ring backlog)`, then one event per live chunk = `base64(chunk)` |
| `/api/stream?d=` | GET (SSE) | whole-app **snapshot JSON** re-sent on every publish (a `tokio::watch` → `WatchStream`) |
| `/api/state?d=` | GET | one-shot snapshot JSON |
| `/api/command` | POST | `{ kind, id, agent_id?, text?, ok? }` — `session_input`, `session_key`, `session_focus`, `session_blur`, `session_resume`, … |
| `/api/rpc?id=&d=` | GET | poll for a queued fs/git rpc result (request/response bridge) |

```rust
// stream_term: backlog once, then live — the exact same bytes the desktop sees
let first = tokio_stream::once(Ok(Event::default().data(B64.encode(backlog))));
let live  = BroadcastStream::new(rx).filter_map(|r| r.ok())
             .map(|bytes| Ok(Event::default().data(B64.encode(bytes))));
Sse::new(first.chain(live)).keep_alive(KeepAlive::default())
```

The **snapshot** carried by `/api/stream` and `/api/state` includes a serialized
terminal buffer per session (`serializeScreen`, §4.2) as a *fallback* renderer
for phones that can't hold a live terminal stream open. Without the WebSocket,
two independent SSE streams drive a phone: `/api/stream` (structured app state,
incl. the serialized buffer) and `/api/term` (raw live bytes).

---

## 4. Client rendering

### 4.1 Desktop (`core/terminals.ts`)

One `xterm.js` `Terminal` per session, kept alive across pane mounts (scrollback
survives tab switches). A **single** `onSessionData` listener routes bytes:

```ts
onSessionData(e => {
  const entry = entries.get(e.id); if (!entry) return
  entry.term.write(e.bytes)          // paint
  entry.onActivity?.()               // every chunk → settle bump
  if (entry.onPlainLine) {           // derive plain lines for the log
    entry.pending += entry.decoder.decode(e.bytes, { stream: true })
    const parts = entry.pending.split(/\r\n|\n|\r/)
    entry.pending = parts.pop() ?? ''
    for (const raw of parts) {
      const line = raw.replace(ANSI_RE, '').trimEnd()  // strip escapes
      if (line) entry.onPlainLine(line)
    }
  }
})
```

Key per-session state (`Entry`): a streaming `TextDecoder` (partial UTF-8 must
not mix across PTYs), a `pending` line buffer, an optional lazily-loaded
`SerializeAddon`, and callbacks. Keystrokes go the other way via
`term.onData → writeSession(id, data)`. A bounded `TerminalInputBuffer`
best-effort reconstructs only user-originated input (including cursor edits and
bracketed paste); Enter triggers `onUserSubmit(text)` before it is written to
the PTY. Programmatic session writes never pass through this tracker. OSC
7501 and 7577 handlers registered on each terminal consume status and resume
reports the program prints, so they are never drawn (§5.7,
[agent-api.md](agent-api.md)).

### 4.2 Signal extraction functions
- `readScreen(id, maxRows=30)`: the currently *rendered* visible rows
  (`buffer.active`, last `term.rows`), each `translateToString(true).trimEnd()`,
  non-empty only. This is the watcher/monitor's window into a TUI. **Scrollback
  is not included.**
- `isAltScreen(id)`: `buffer.active.type === 'alternate'` — is this a
  full-screen TUI?
- `serializeScreen(id, scrollback=80)`: full ANSI serialization (colors +
  layout + bounded scrollback) so the phone's xterm can replay pixel-faithfully.

### 4.3 Mobile (`app/src/mobile/TerminalView.tsx`)
Own xterm. Prefers **live** bytes: binary frames on `/api/ws`, or the
`/api/term` SSE (raw b64 bytes, first event replays the ring) when the
WebSocket is unavailable; on error falls back to replaying the **serialized
buffer** from the state snapshot, wrapped in DEC 2026 synchronized-update marks
to avoid flicker. Manual touch-scroll (drag → `scrollLines`) and a WebGL
renderer for smoothness.

---

## 5. Signal extraction → the settle state machine (`use-settle.ts`)

This is where raw activity becomes semantic events. The wiring
(`hydrate-effect.ts`, `launch-runtime.ts`, `actions.ts`) attaches:

```
onPlainLine  → appendTail(id, line) + bufferOutput(id, line)
onUserInput  → clearNeeds(id)
onActivity   → bumpSettle(id)            // EVERY raw chunk
onUserSubmit → recordTerminalSubmit(id,text) // history + watcher/monitor + arm
```

### 5.1 The log (`attention.ts`)
`appendTail` buffers lines in `pendingTail` and flushes on a **100 ms timer**
(`flushTail`) so PTY-speed output never dictates render frequency. On flush it
appends `{ t:'out', x: line }` to `agent.log` and **caps the log at 200
entries** (`log.splice(0, log.length-200)`); it also updates token/cost
estimates. So the frontend's memory of plain output is **≤200 ANSI-stripped
non-empty lines**.

### 5.2 Timers & state (`createSessionSettle`)
Per-session maps/sets:

| Structure | Purpose |
|---|---|
| `armed: Map<id,{snapshot,at,continuation?}>` | screen/tail captured when a response is expected; relay only once content changes and the TUI isn't busy |
| `settle: Map<id,{since,timer}>` | the pending quiet-period timer |
| `streaming: Set<id>` | drives the `responding` flag; touched only on false→true / true→false edges |
| `lastFlagged: Map<id,string>` | dedup of the last question already surfaced |
| `dismissed: Map<id,string>` | a question the user dismissed; not raised again until it leaves the screen |
| `armTimers: Map<id,Disposable>` | the forced settle check `armResponseWatch` schedules |
| `outputBuffers: Map<id,string[]>` | bounded decoded output awaiting checkpoint/final delivery |
| `outputTimers: Map<id,Disposable>` | one progress-checkpoint timer per streaming session |
| `checkpointDelay` / `lastCheckpointKey` | checkpoint backoff and the significance key of the last fired checkpoint |
| `lastOutputKey` / `lastFinalKey` | suppress unchanged checkpoint/final snapshots |

Constants: `bumpSettle` quiet window **3000 ms**; `onSettle` re-check when
still busy/unchanged **3500 ms**; `armResponseWatch` forced check **4000 ms**;
`scanTui` interval **4000 ms**; armed **expiry 15 min**. Output checkpoints
start at **8000 ms** and back off (8 s, 16 s, 32 s, ...) up to **2 min** while
the session keeps streaming; a settle or a fresh arm resets the schedule.

### 5.3 `bumpSettle` (runs at PTY speed, per chunk)
1. Cancel the previous settle timer. Return early for GUI threads (their
   protocol turn end calls `finishGuiTurn`, which runs `onSettle` directly)
   and for sessions of a spun-out workspace (its satellite owns them).
2. If the agent is `running`: `setResponding(true)`. The card's visible
   status is written only by the monitor/watcher, never from raw screen text.
3. (Re)arm a **3000 ms** timer → `onSettle`, and schedule an output
   checkpoint if none is pending.

So a settle "fires" only after **3 s of PTY silence**.

### 5.4 `onSettle` (the core algorithm)
```
authoritative = acp or fresh structured signals (§5.7)
if not authoritative: setResponding(false)   // structured sessions keep theirs
if status ∉ {running,needs}: return
content = alt ? readScreen(id) : agent.log[since:].tail(14)
{busy, promptDetected, question} = authoritative
    ? {busy: agent.responding, promptDetected: false}   // prompts arrive as events
    : detectPrompt(content, alt)
explainState(id, source/rule + matched line)   // "Status · why"

if promptDetected:
    if not already-flagged(question) and not dismissed(question):
        setNeedsInput(id, question, extractOptions(content))   // status → 'needs'
        if follow-mode LLM: masterEvent(...)                   // tell Master
        if task session:    runWatcher(taskId, "waiting at this prompt: …")
    return

if status == 'needs' and the scanner raised it: clear it → 'running'

if armed:
    if (busy or unchanged) and not expired:
        reschedule onSettle in 3500 ms; return                  // wait for real change
    armed.delete(id)
    if not watching:
        update card attention only
        if fresh arm: notify(done, "finished · 3/7", outcome + result line)
    if still running: re-arm as {continuation:true}             // keep tracking

flushOutput(id, final=true, content)  // watcher for task sessions; monitor otherwise
```

Notes:
- **TUIs are judged by the rendered screen** (`readScreen`, stable) because they
  redraw constantly with no newlines; plain sessions use a bounded decoded-line
  buffer. Each watcher/monitor note carries at most the last 40 lines / 12 KiB,
  wrapped in an untrusted-output block.
- **Long streams checkpoint with backoff** (8 s doubling to 2 min). A
  checkpoint whose content differs from the last fired one only in its bottom
  3 lines (scrolling build output) is skipped. Settle cancels the timer and
  emits one final snapshot; the in-memory source buffer is capped at 80 lines /
  16 KiB and cleared after delivery.
- The **`busy` rule** (`esc to interrupt|ctrl\+c to interrupt`, alternate
  screen only) suppresses false completions and false prompts while a known
  TUI is still generating.
- **Needs-flag ownership** (`needs-provenance.ts`): the scanner clears only
  flags it raised itself; a hook-raised flag clears when the next tool runs;
  monitor/watcher flags survive a regex non-match.
- **Finished alerts carry progress.** The title gets the plan count
  (`finished · 3/7`) and the detail says how far the plan got (`all 7 steps
  done`, `stopped at 3/7: ...`) plus the run's result line (`finishedLine` in
  `runs.ts`). A GUI turn that ended in an error notifies "needs attention".
- **Change detection compares `stableScreenKey`** of the current content with
  the armed snapshot's key, so spinner and decoration redraws do not count.
- **Re-arm/continuation**: a still-running session is re-armed with the just
  reported screen as the new baseline, so long autonomous runs keep refreshing
  their card — but `continuation` suppresses re-pinging the user at every quiet
  point.

### 5.5 Stable screen identity and `detectPrompt` (`prompt-detection.ts`)
- `stableScreenKey(content)` removes spinner/decorative noise only for redraw
  deduplication. Terminal lines are never promoted directly into the visible
  Task / Now / Next brief; that brief is synthesized by the monitor/watcher.
- `detectPrompt` matches named rules from `detection-rules.ts` (data, updatable
  from the registry; see [agent-api.md](agent-api.md)): `busy` and
  `tui-prompt` rules on the alternate screen, `plain-prompt` rules on a plain
  session's last line; `question` = the first `question-line` match.
- `extractOptions`: parse numbered menu rows (`OPTION_RE`, `❯` cursor) into
  `EscOption[]` (needs ≥2 to count as a menu).

### 5.6 `scanTui` (safety net, 4 s interval)
Independently scans every running **alt-screen** session without structured
coverage for approval dialogs (`tui-prompt` rules) regardless of settle timing,
deduped by `lastFlagged` and `dismissed`. Catches dialogs that appear without a
trailing quiet period, and wakes the task's watcher (or the session monitor)
itself, because it often wins the race against the settle check.

### 5.7 Structured signals, flow, runs and progress

Screen heuristics are the fallback. Where the agent says what it is doing,
YAAM listens instead:

- **Signals** (`hook-signals.ts`, `hook-events.ts`). Claude Code and Kiro hook
  posts map to `turn-start` (with the submitted prompt), `activity` (tool
  name, input, call id, pre/post, failure), `needs` (permission requests and
  "waiting for input" notifications), `turn-end` (with the last assistant
  message) and `session-end`. They drive `responding` and needs-input through
  the same attention actions the scanner uses. The OpenCode event bus, the
  agent API (`report_state`, `task_done`) and OSC 7501 feed the same path.
- **Coverage** (`signal-sources.ts`). Any structured event marks the session
  covered for 10 minutes; GUI threads always are. Covered sessions skip
  `detectPrompt` and `scanTui`, and quiet output does not clear their
  `responding` flag. If events stop, the scanner takes over again.
- **Flow** (`session-flow.ts`). A runtime ring (400 steps per session, never
  persisted) of prompts, tool calls and replies from the tailed Claude/Codex
  transcript and from hooks. A step seen by both is kept once: by call id, or
  by text within 3 minutes for prompts and replies.
- **Runs** (`runs.ts`, `run-tracker.ts`). A persisted ledger of the last 100
  asks per session (ask up to 600 characters, result up to 1,500). GUI
  threads: one run per protocol turn. Hooked terminal sessions: a run opens on
  the prompt hook and closes on `Stop` with its last reply; if `Stop` never
  comes, 120 s of quiet closes it, and tool activity cancels that close.
  Sessions without hooks: a run spans one responding stretch and closes after
  8 s of quiet, named from the transcript prompt or the typed line, and resumes
  instead of starting a new one if work picks up within 60 s. A process exit
  closes the open run as done, stopped or failed.
- **Progress** (`session-progress.ts`, `plan.ts`). Plan done/total and the
  active item come from a GUI thread's plan item or a terminal agent's
  `TodoWrite` / `update_plan` call in the flow; a root OSC 7501 `progress=`
  percent (runtime only, ignored once the run ends); the live step; and running
  subagents. Tabs, Sidebar rows and notifications read it.
- **Attention gates** (`attention.ts`, `prompt-actions.ts`). `setNeedsInput`
  is the single gate for flags. A session with `ignoreNeeds` (persisted,
  "Ignore needs action") raises no flag, escalation card, notification or
  `onNeedsInput` hook; a GUI thread still shows Waiting, quietly. The settle
  and scan paths skip their Master and monitor notes for it too; only a board
  task's watcher still gets the prompt note, since it can unblock the task
  itself. Dismiss clears a flag without answering and suppresses that
  question until it leaves the screen. A needs-input notification appends
  where the plan stands (`3/7 done · <active item>`).

---

## 6. Watcher & monitor processing

Two LLM consumers receive settle notes. Both are per-key serialized loops
(`busy` set + `queue`), re-reading live state each turn.

### 6.1 Session monitor (`monitor-runner.ts`, follow mode, per session)
- Triggers: submitted user terminal input, bounded output checkpoints/final
  snapshots, and `scanTui` dialogs for non-task sessions.
- **Queue policy: bounded accumulation** (`enqueueMonitorNote`). While a turn
  runs, up to eight notes and 24,000 characters are retained (oldest dropped)
  and joined for the next turn, so a user submission is not overwritten by its
  output checkpoint. A new rendered-screen checkpoint replaces the previous
  undelivered one, since each is the whole screen.
- Tools: `update_status`, `flag_needs_input`, `suggest_actions`,
  `memory_lookup`, `report_to_master`.
- `update_status` writes the complete synthesized `task`, `summary` (Now),
  `next`, and `action_needed` contract. Each incoming input/output checkpoint
  is reassessed; the monitor calls it when the brief changed.

### 6.2 Task watcher (`watcher.ts` + `watcher-runner.ts`, per task — the mini-orchestrator)
- Triggers (all funnel to `runWatcher(taskId, note)`):
  - `onSettle` prompt → "waiting at this prompt: <14 lines>"
  - continuing output → bounded progress checkpoint (8 s, backing off to 2 min)
  - `onSettle` stable output → final bounded output/screen snapshot
  - submitted user terminal input → bounded user intent (credential values
    are redacted before persistence or LLM delivery)
  - **`session-exit`** (`exit-handler.ts`) → "exited with code N. Final
    output: <12 lines>", a first-class event carrying the exit code, the final
    tail and transcript token usage, with instructions to assess against
    criteria and move the card. A one-shot GUI run closes after its turn and
    reports the same way.
  - a worker's `task_done` / `task_ask` over the agent API
    ([agent-api.md](agent-api.md)), so verification starts on the report
  - `scanTui` dialog path
  - user messages / review actions
- **Queue policy: progress collapses, events accumulate**
  (`enqueueWatcherNote`, `watcher-notes.ts`). A `[progress]` note replaces any
  undelivered progress note; prompts, exits and user messages are kept in
  order. The queue holds at most 12 notes (newest kept), joined with `\n\n` for
  the next turn.
- Turn: `runWatcherTurn` → `runToolLoop` (`maxRounds 5`, `sequential`), system
  prompt `watcherSystem` (task spec + live worker list + ground-truth rules),
  tools: `move_task`, `update_note`, `spawn_session`, `send_to_session`,
  `ask_user`, `suggest_actions`, `memory_lookup`, `check_session`.
- **Ground-truth rule**: a session is done only when its **process exits**; the
  watcher must call `check_session` before claiming completion. `check_session`
  reads, for each of the 4 newest attached sessions,
  `isAltScreen ? readScreen : log.slice(-20)`, then `tail = lines.slice(-12)`,
  i.e. **≤12 lines** each, wrapped as untrusted output. A worker's `task_done`
  report also wakes the watcher, which is told to verify it against the
  acceptance criteria.
- Streaming reply: `makeStreamingCall` streams tokens into
  `taskStreams[taskId]` (throttled ~80–90 ms) so the task chat shows text as it
  generates; the final prose is posted to the task chat.
- History hygiene: `sanitizeToolHistory` before, `capToolHistory(history, 20)`
  after.
- `update_note` writes both `watcherNote` (Now) and `watcherNext` (Next), and
  mirrors them to the current worker. Every submitted user input and buffered or
  settled output wakes the watcher; it refreshes both fields when meaning changes.

### 6.3 What the watcher actually "sees" of the output
The watcher receives bounded decoded-output checkpoints (last 40 lines / 12 KiB)
and a final settle snapshot. Alternate-screen sessions supply the rendered
screen instead. `check_session` remains an independent ground-truth read capped
at 12 lines. The watcher never receives full scrollback, raw bytes, or colors.
It also receives user input only on submission, so it can correlate each
terminal decision with the output that follows.

---

## 7. Data-structure & constant reference

| Layer | Structure | Bound |
|---|---|---|
| PTY read | stack buffer | 8 192 B / read |
| reader→emitter | `sync_channel<Vec<u8>>` | 256 chunks (backpressure) |
| coalesce | merged `Vec<u8>` | ≤64 KiB/event |
| emitter batch | window while streaming | 12 ms |
| tap ring | `VecDeque<u8>` | 128 KiB |
| tap live | `broadcast::Sender` | 512 chunks lag |
| tap retention post-exit | timer | 300 s |
| desktop term | `xterm.Terminal` | 5 000 lines scrollback |
| plain-line log | `agent.log[]` | 200 entries, flushed every 100 ms |
| readScreen | rendered rows | `term.rows`, ≤30 returned |
| settle quiet window | timer | 3 000 ms (3 500 re-check, 4 000 forced) |
| scanTui | interval | 4 000 ms |
| armed snapshot | expiry | 15 min |
| output source buffer | queue | last **80** lines / **16 KiB** |
| output checkpoint | timer | **8 s** doubling to **2 min** while streaming |
| watcher/monitor output note | slice | last **40** lines / **12 KiB** |
| submitted terminal input | buffer | **4 000** codepoints; **2 000** sent to LLM |
| check_session window | slice | last **12** lines |
| watcher tool loop | rounds | 5 |
| watcher history | cap | 20 messages |
| monitor note queue | notes | 8 notes / 24 000 chars |
| watcher note queue | notes | 12 notes, progress collapsed |
| structured coverage | freshness | 10 min since the last event |
| flow ring | steps | 400 per session, runtime only |
| run ledger | runs | 100 per session (ask 600, result 1 500 chars) |
| run close | quiet | 8 s without hooks; `Stop` or 120 s with hooks |

---

## 8. Does scrolling corrupt the data? (no)

A recurring worry: for a TUI, does scrolling up/down mess up the captured or
streamed output? The data path is **append-only** (child → tap ring → IPC/SSE →
xterm buffer → `agent.log`); moving the viewport writes nothing back into any of
those. The deciding detail is `readScreen` — the only window the settle engine,
monitor, and watcher have into a live session:

```ts
const start = Math.max(0, buf.length - entry.term.rows)   // absolute tail
for (let y = start; y < buf.length; y++) { … }            // never uses viewportY
```

It reads the buffer's tail **by absolute index**, never the scroll position.
Consequences:

- **Plain (main-buffer) sessions** keep 5 000 lines of scrollback. Scrolling up
  moves `viewportY`, but `buf.length` still grows at the bottom, so the watcher
  always reads the true latest rows. Scrolling cannot feed it stale data.
- **A literal "skip settle while scrolled up" guard would be a placebo** — there
  is no path that reads viewport-relative content, so guarding on `viewportY`
  changes nothing.
- **The one genuine stale case** is *app-internal* history navigation inside an
  **alternate-screen** TUI (the alt buffer has no scrollback; the app redraws to
  show older content). `readScreen` faithfully returns whatever is currently
  drawn — which may be history the user scrolled to. **xterm cannot detect this**
  (it's the application's scroll, not the terminal's), so there is no reliable
  signal to guard on. Mitigation is indirect: settle only fires after 3 s of
  quiet and the busy-marker suppresses mid-generation reads, so this needs the
  user to *park* on a scrolled-back TUI view for 3 s — uncommon for the one-shot
  coding sessions the watcher actually owns.
- **Input side-effect (not data):** desktop mouse-wheel over an alt-screen with
  no mouse-tracking emits arrow keys to the app (xterm alternate-scroll), which
  can move a menu selection. The settle layer correctly ignores these (`\x1b[`
  prefix ⇒ no false `onUserSubmit`), but the app state does change.

## 9. Improvement plan

Ordered by value/effort. The theme: the watcher runs an **expensive LLM turn on
a lossy, overlapping, tail-only view of the output, on almost every quiet
period**, with an accumulating queue that concatenates near-duplicate snapshots.

> **Implemented (2026-07).** P0 queue-collapse, a progress-report dedup
> (P1-lite), and P2 normalized change-detection have landed:
> `board/watcher-notes.ts` (`enqueueWatcherNote` — progress notes are
> latest-wins, events accumulate), `prompt-detection.ts::stableScreenKey`
> (spinner/noise-insensitive screen identity), and `use-settle.ts` (arm
> comparison + stable output/final keys so an unchanged settled screen no longer
> wakes the task watcher).
>
> **Implemented (2026-12).** Checkpoints back off from 8 s to 2 min and skip
> tail-only changes (part of P1), and sessions with structured signals (hooks,
> OpenCode bus, agent API, OSC 7501, GUI threads) get explicit turn boundaries
> instead of the quiet timer (part of P3, §5.7). The remaining items below
> (deltas, on-demand `read_output`, adaptive settle for unstructured sessions,
> structured payloads, widened exit output) are still open.

### P0 — Stop feeding the watcher overlapping duplicates (cheap, high value) — ✅ done
**Problem.** The watcher's queue *accumulates* every "stable output" note and
joins them with `\n\n`. Each note is the last 14 lines of an evolving screen, so
a burst of settles enqueues several **overlapping** tails that are concatenated
into one giant, redundant user message. The session monitor instead keeps a
small bounded event queue so submitted input is not lost behind later output.

**Fix.**
- Collapse consecutive same-kind "stable output" notes in the queue to the
  **latest** per session (keep distinct *events* — prompt, exit, user message —
  but never stack routine progress). Minimal change in `runWatcherLoop`:
  replace `concat` with a dedup/merge that keeps at most one progress note per
  session id plus any event notes.
- Tag notes with a `kind` (`progress|prompt|error|exit|user`) at the call sites
  in `use-settle.ts` so the queue can reason about them instead of parsing
  prose.

### P0 — Send bounded checkpoints, then evolve them into exact deltas (partly done)
**Problem.** `content.slice(-14)` is an arbitrary, overlapping window; the
watcher can't tell what is *new* since it last looked, and long/one-shot output
that prints >14 lines at the end is truncated.

**Current state.** Plain output is now collected between deliveries and sent in
bounded checkpoints (8 s, backing off to 2 min) plus a final settle snapshot. This removes the
old 14-line settle bottleneck and gives long-running commands periodic evidence.
Stable keys suppress identical snapshots, but log offsets/typed delta metadata
are not yet persisted across deliveries.

**Fix.** Track a per-(task,session) **reported offset** into `agent.log` (and a
last-serialized-screen hash for alt-screen). On settle, compute the **new lines
since the last report** and send those (bounded, e.g. ≤60 lines with a
"…N earlier lines omitted" marker), plus a one-line rolling summary. Data: add
`lastReportedLogLen: Map<string, number>` alongside `armed`. This both shrinks
tokens and makes "what changed" explicit.

### P1 — Reduce LLM turns without degrading synthesized status
**Problem.** Every stable-output settle can wake the LLM watcher, even for
routine progress whose Task / Now / Next meaning has not changed.

**Constraint.** Do not restore an extractive last-terminal-line status path.
Visible Task / Now / Next text must remain watcher/monitor-authored.

**Possible follow-up.** Add a deterministic wake-up pre-filter that only decides
whether evidence is materially different (prompt, error signature, process
exit, criteria keyword, or a minimum heartbeat). It may skip an LLM turn, but it
must not write visible status text. The checkpoint backoff and tail-only skip
(§5.4) are a first step; a per-task `lastWatcherRunAt` and a broader
significant-change test are still open.

### P1 — Widen the exit note and protect it from the progress queue
**Current state.** `session-exit` is **already** a first-class watcher trigger
(`exit-handler.ts` → `runWatcher` with the exit code and a `slice(-12)` final
tail). Two weaknesses remain:
1. The final output is still only **12 lines** — for one-shot CLIs that dump
   everything at the end (the common case), the evidence the watcher most needs
   is the part most likely truncated.
2. The exit note lands in the **same queue** as routine progress notes. P0
   collapses progress to the newest note, but an exit queued during a turn is
   still delivered behind that stale snapshot rather than treated as the
   authoritative terminal event.

**Fix.** Carry the exit's `finalOutput` from the **tap ring** (see P2), not a
12-line slice, and tag it `{kind:'exit', code}` so the queue collapse (P0)
drops superseded progress notes and prioritizes the exit. The ground-truth rule
then fires with full evidence exactly when the truth is known.

### P2 — Give the watcher on-demand access to more than the tail
**Problem.** Both the settle payload and `check_session` are tail-limited
(≤14/≤12 lines); the 200 KiB tap ring already holds far more, but the watcher
can't reach it.

**Fix.** Expose a bounded **`read_output(session, lines?, grep?)`** watcher tool
backed by the tap ring / xterm scrollback (`serializeScreen` or
`buffer` full length). Let the watcher pull a larger or filtered window when it
needs evidence (e.g. grep for "PASS/FAIL", test summaries) instead of guessing
from 12 lines. Keep it read-only and size-capped.

### P2 — Normalize before change detection (robustness) — ✅ done
**Problem.** Settle change detection is raw string equality of joined lines;
spinner frames, cursor moves, and timestamps count as "changed" (re-arming
churn), while a meaningful change hidden by a redraw can be missed.

**Fix.** Normalize the compared content (drop spinner/`NOISE_LINE_RE` lines,
collapse whitespace, strip volatile timestamps) before the `unchanged` compare
and before hashing the alt-screen. Reduces re-arm churn and false "new output".

### P3: Adaptive settle window & explicit turn boundaries (partly done)
**Current state.** Sessions with structured signals already get turn
boundaries from the agent (§5.7). The rest of this item applies to sessions
judged from the screen.

**Problem.** A fixed 3 s quiet window mislabels a model that pauses >3 s
mid-thought as "finished responding", triggering a watcher turn on incomplete
output. The `busy` marker only covers CLIs that print a known interrupt hint.

**Fix.**
- Learn a per-session/per-CLI quiet threshold, or extend the window when the
  last line looks mid-sentence / lacks a shell prompt.
- Where the CLI supports it, detect an explicit **turn-complete sentinel** (many
  agents print a stable prompt/box) and prefer that over the timer.

### P4 — Structured event payloads instead of prose
**Problem.** Settle hands the watcher English ("The task's session produced
stable output. New output: …"); the LLM re-parses it every turn.

**Fix.** Pass a small structured record (`kind`, `isAltScreen`, `busy`,
`newLineCount`, `errorSignature?`, `promptOptions?`, `exitCode?`) plus the delta
text. The watcher system prompt can then branch cheaply and the model spends its
budget on judgement, not parsing.

### Summary of the target watcher loop
```
settle/exit → typed event {kind, delta, meta}
            → dedup/collapse in queue (P0)
            → deterministic pre-filter (P1): update note w/o LLM for routine progress
            → wake LLM only on transition (prompt/error/exit/criteria/heartbeat)
            → watcher turn sees: rolling summary + NEW lines (P0) + on-demand read_output (P2)
            → exit is authoritative, carries final full output (P1)
```

The net effect: far fewer LLM turns, each with a smaller, non-overlapping,
higher-signal payload, and a completion signal grounded in the actual process
exit rather than a 3-second silence.
