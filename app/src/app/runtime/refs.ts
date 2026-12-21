// The declaration-cycle refs shared across the runtime sub-hooks. Runtimes are
// mutually recursive (Master ↔ monitor ↔ watcher ↔ addon agent), so each sub-hook
// sets its own `*Ref.current` and reads the others through these refs — which lets
// the sub-hooks be built in a plain top-to-bottom order without a cycle.
import type { MutableRefObject } from 'react'

export interface RuntimeRefs {
  masterEventRef: MutableRefObject<(note: string, agentId?: string) => void>
  monitorEventRef: MutableRefObject<(id: string, note: string) => Promise<void> | void>
  fireAddonHookRef: MutableRefObject<(hook: import('../../core/types').AddonHookName, event: Record<string, unknown>) => void>
  runAddonAgentRef: MutableRefObject<(addonId: string, note: string) => Promise<string>>
  runWatcherRef: MutableRefObject<(taskId: string, note: string) => void>
  /** board review verbs (approve merges worktrees) — set once the board
   *  actions exist; addons and addon agents call through this ref */
  taskReviewRef: MutableRefObject<{ approve: (taskId: string) => Promise<string>; reject: (taskId: string, comment: string) => void }>
  /** prompt-answer verbs (escalation cards) — set once the session controller
   *  exists; registry commands call through this ref */
  promptAnswerRef: MutableRefObject<{ answerPrompt: (aid: string, num: number) => void; approve: (aid: string) => void; deny: (aid: string) => void }>
  spawnTaskSessionRef: MutableRefObject<(taskId: string, extraInstructions?: string) => string | null>
  startIntegrationsRef: MutableRefObject<() => void>
  /** sessions the user stopped via ■ — their exit is a STOP, not a completion */
  userStoppedRef: MutableRefObject<Set<string>>
  /** one-shot user approvals for Ask-first Master tools (consumed on use) */
  toolApprovalsRef: MutableRefObject<Set<string>>
  /** fast task→session bindings before React commits agentId */
  taskSessionsRef: MutableRefObject<Map<string, { taskId: string; workspaceId: string }>>
  /** the command registry (set once it exists); agent sessions reach board
   *  commands through it with their own actor */
  execCommandRef: MutableRefObject<(name: string, input: unknown, ctx: import('../commands/types').CommandContext) => Promise<unknown>>
}

/** Plain (non-React) construction of the cycle-ref bundle — plain mutable
 *  `{ current }` cells, since the runtime is created once. */
export function createRuntimeRefs(): RuntimeRefs {
  return {
    masterEventRef: { current: () => {} },
    monitorEventRef: { current: () => {} },
    fireAddonHookRef: { current: () => {} },
    runAddonAgentRef: { current: async () => 'agent not ready' },
    runWatcherRef: { current: () => {} },
    taskReviewRef: { current: { approve: async () => 'board actions not ready', reject: () => {} } },
    promptAnswerRef: { current: { answerPrompt: () => {}, approve: () => {}, deny: () => {} } },
    spawnTaskSessionRef: { current: () => null },
    startIntegrationsRef: { current: () => {} },
    userStoppedRef: { current: new Set() },
    toolApprovalsRef: { current: new Set() },
    execCommandRef: { current: async () => { throw new Error('commands are not ready') } },
    taskSessionsRef: { current: new Map() },
  }
}
