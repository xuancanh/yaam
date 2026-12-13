import type { AcpItem } from '../../core/types'

type Entry = Pick<AcpItem, 'id' | 'kind' | 'text' | 'retryOf' | 'hadContext' | 'draftLength'>

/** The referenced prompt can have expired from a phone's bounded history. */
export function failedPrompt(items: readonly Entry[]) {
  const last = items.at(-1)
  if (last?.kind !== 'error' || !last.retryOf) return
  const prompt = items.find(i => i.kind === 'user' && i.id === last.retryOf)
  if (!prompt || prompt.draftLength == null) return prompt
  // Attachment names may themselves contain newlines or the label separator.
  const n = prompt.draftLength
  if (!Number.isInteger(n) || n < 1 || n > prompt.text.length) return
  return { ...prompt, text: prompt.text.slice(0, n) }
}
