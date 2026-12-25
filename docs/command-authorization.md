# Command authorization architecture

## Purpose and status

The application command layer is the shared use-case boundary for actions that
can be requested by the UI, Master, task watchers, chat agents, addons, or
agent sessions. It is implemented under `app/src/app/commands/` and is
deliberately separate from the Rust IPC boundary. The registry is active, but
migration is incomplete: session, board, and schedule commands use it from the
UI, addons, Master (session commands only), and agent sessions (board commands
only), while watcher and chat tools and Master's board and schedule tools still
use their domain-specific gates.

## Actors and capabilities

Every invocation carries one explicit actor:

| Actor | Identity key | Additional policy |
| --- | --- | --- |
| `user` | `user` | UI confirmation and destructive-action dialogs |
| `master` | `master` | Master tool catalog: Auto, Ask first, Approval, Off |
| `watcher` | `watcher:<taskId>` | task-scoped watcher tools and acceptance workflow |
| `chat` | `chat:<sessionId>` | chat Ask/Auto mode and remembered tool approvals |
| `addon` | `addon:<addonId>` | the addon's granted permission scopes |
| `session` | `session:<sessionId>` | an agent session using the local API (`yaam` CLI or manager MCP); the "Sessions can coordinate each other" setting and the open-workspace check apply upstream |

Capabilities are the same `AddonPermission` vocabulary used by the addon API:
`sessions:send`, `sessions:launch`, `tasks`, `schedules`, `agent`,
`master:prompt`, `ui`, `storage`, `http`, `secrets`, and `exec` (plus
`state:read`). A command declares exactly one required capability.

The default policy allows the user, Master, watcher, chat and session actors at
this layer and checks the enabled addon's live grants for addon actors (a
disabled addon has none). It never returns `ask`; that path exists for custom
policies. This is intentional layering: Master tool policy, chat Ask mode,
task-specific watcher rules, the coordination setting for sessions, and UI
confirmation remain stricter gates where those workflows are defined.

## Command lifecycle

`createCommandRegistry(policy)` owns a map of named command definitions. A
definition contains:

```ts
{
  name: 'send_to_session',
  capability: 'sessions:send',
  validate(input),
  handler(input, context)
}
```

Execution is ordered and side-effect-safe:

1. Look up the name; unknown names fail as `CommandDenied` without an audit
   entry.
2. Validate the input. Validation runs before authorization so malformed input
   never reaches a policy or handler; a validation error is thrown as is.
3. Ask the policy for `allow`, `ask`, or `deny`.
4. For `ask`, consume a matching one-shot approval from the caller's approval
   set. The key is `<actor identity>/<command>`; approvals cannot be reused by
   another actor or command.
5. Record the decision and invoke the handler.

Handlers receive the same actor context and may call domain ports, but command
handlers must not put side effects inside Zustand dispatch updaters. The
registry does not retry handlers and does not turn a denied command into a
partial operation.

## Audit behavior

The registry keeps a bounded in-memory ring of the newest 200 entries. Each
entry records command name, actor, decision (`allow`, `ask-approved`, or
`deny`), timestamp, and an optional denial reason. An optional `onAudit` sink
receives every entry too; `conductor-runtime.ts` forwards them to telemetry
(denials as warnings). The ring is runtime-only and is not persisted as product
history.

Policy denials are recorded. A missing approval is recorded as a denial with
`awaiting approval`; the handler is never called in either case. Unknown
commands and validation failures throw before a decision and are not recorded.

## Current registration map

- `session-commands.ts` (`sessions:send`): `send_to_session`, `stop_session`,
  `answer_permission_prompt`, and `interrupt_turn`. The UI uses send and stop,
  Master uses all four, and addons use send and stop. GUI threads are prompted,
  stopped, and interrupted through their ACP connection; terminals get a line,
  a kill, or Escape. A `send_to_session` from any actor but the user waits
  while the user is typing into that session (`draft-wait.ts`).
- `board-commands.ts` (`tasks`): `add_task`, `move_task`, and `remove_task`,
  used by the UI, addons, and (add and move) agent sessions.
- `schedule-commands.ts` (`schedules`): `toggle_schedule` and
  `remove_schedule`, used by the UI and addons.
- `conductor-runtime.ts` registers these definitions and passes the registry
  into domain action factories, the addon API, Master's session verbs, and the
  local API dispatcher. Addon calls carry their addon id and session calls
  their session id, so the same policy and audit path can tell them apart.

The registry is not a substitute for native validation. Rust still validates
paths, identifiers, sizes, timeouts, and command-specific limits, and the
frontend's domain gate remains responsible for provider credentials, chat
approval promises, and Master integrity checks.

## Extension checklist

When adding a command:

1. Define a typed input and bounded validator in `app/commands/`.
2. Choose the narrowest existing capability; do not invent a broad “admin”
   capability.
3. Register it in `conductor-runtime.ts` and pass the registry to the domain.
4. Route every caller through `execute(name, input, { actor })`.
5. Add allow/deny/ask, malformed-input, approval-consumption, and audit tests.
6. Keep the native command's independent path/size/timeout checks intact.

The migration is complete only when the command parity tests cover every actor
that can reach the use case. Until then, this document's status section and the
security model must continue to call the registry a partial authorization
boundary.
