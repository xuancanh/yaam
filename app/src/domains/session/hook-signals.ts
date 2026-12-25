// Pure mapping from a CLI lifecycle-hook payload (Claude Code hook JSON) to a
// session signal. Structured counterpart of prompt-detection: where the regex
// scanner guesses from the rendered screen, these signals come from the CLI
// itself, so consumers may treat them as authoritative for the sessions that
// have hooks wired.

export type HookSignal =
  /** a prompt was submitted; `prompt` is its text when the CLI sends it */
  | { kind: 'turn-start'; prompt?: string }
  /** a tool is about to run (pre) or has finished (post) */
  | { kind: 'activity'; tool?: string; phase?: 'pre' | 'post'; input?: Record<string, unknown>; callId?: string; error?: boolean }
  | { kind: 'needs'; question: string }
  /** the turn finished; `message` is the agent's last reply when the CLI sends it */
  | { kind: 'turn-end'; message?: string }
  | { kind: 'session-end' }

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

/** A tool result that reports failure. Claude sends failures as their own
 *  event; other CLIs mark the result. */
function failed(payload: Record<string, unknown>): boolean {
  if (str(payload.hook_event_name) === 'PostToolUseFailure' || str(payload.error)) return true
  const res = record(payload.tool_response) ?? record(payload.toolResponse)
  return !!res && (res.is_error === true || res.success === false || !!str(res.error))
}

/** The fields of a tool event that describe the call. */
function toolCall(payload: Record<string, unknown>, phase: 'pre' | 'post'): Extract<HookSignal, { kind: 'activity' }> {
  const input = record(payload.tool_input) ?? record(payload.toolInput)
  const callId = str(payload.tool_use_id) ?? str(payload.toolUseId)
  return {
    kind: 'activity', tool: toolNameOf(payload), phase,
    ...(input && { input }), ...(callId && { callId }),
    ...(phase === 'post' && failed(payload) && { error: true }),
  }
}

const toolNameOf = (payload: Record<string, unknown>): string | undefined =>
  str(payload.tool_name) ?? str(payload.toolName)

/** One-line human description of a permission request. */
function permissionQuestion(payload: Record<string, unknown>): string {
  const tool = toolNameOf(payload) ?? 'a tool'
  const input = payload.tool_input as Record<string, unknown> | undefined
  const detail = str(input?.command) ?? str(input?.file_path) ?? str(input?.url)
  return `Permission needed · ${tool}${detail ? ` — ${detail.slice(0, 100)}` : ''}`
}

/** Map one hook payload to a session signal; null = event carries no signal
 *  we act on (unknown events, informational notifications). Field spellings
 *  cover both dialects: Claude Code (`hook_event_name`) and Kiro (`trigger`). */
export function hookSignal(payload: Record<string, unknown>): HookSignal | null {
  switch (str(payload.hook_event_name) ?? str(payload.trigger)) {
    case 'UserPromptSubmit': {
      const prompt = str(payload.prompt) ?? str(payload.userPrompt)
      return { kind: 'turn-start', ...(prompt?.trim() && { prompt }) }
    }
    case 'PreToolUse':
      return toolCall(payload, 'pre')
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return toolCall(payload, 'post')
    case 'PermissionRequest':
      return { kind: 'needs', question: permissionQuestion(payload) }
    case 'Notification': {
      // only notifications that mean "waiting on you" raise the flag; the rest
      // (idle reminders, info) carry no signal
      const text = [str(payload.notification_type), str(payload.message), str(payload.title)]
        .filter(Boolean).join(' ')
      if (/permission|approval|waiting for.*input|needs your/i.test(text)) {
        return { kind: 'needs', question: str(payload.message) ?? 'Waiting for your input' }
      }
      return null
    }
    case 'Stop': {
      const message = str(payload.last_assistant_message)
      return { kind: 'turn-end', ...(message?.trim() && { message }) }
    }
    case 'SessionEnd':
      return { kind: 'session-end' }
    default:
      return null
  }
}
