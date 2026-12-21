// Keep the terminal detection rules current: use the cached set if it is newer
// than the built-in one, then check the registry once per launch. A download
// only replaces the rules when it is valid and newer; failures keep what works.
import type { AppState } from '../../core/types'
import { httpGetText } from '../../core/native'
import { adoptRules } from './detection-rules'

/** `.../index.json` → `.../detection-rules.json` next to it. */
export function rulesUrl(registryUrl: string): string | undefined {
  if (!/^https:\/\//.test(registryUrl) || !registryUrl.endsWith('/index.json')) return
  return registryUrl.slice(0, -'index.json'.length) + 'detection-rules.json'
}

export async function refreshDetectionRules(
  get: () => AppState,
  save: (rules: NonNullable<AppState['settings']['detectionRules']>) => void,
  fetchText: (url: string) => Promise<string> = httpGetText,
): Promise<boolean> {
  const cached = get().settings?.detectionRules
  if (cached) adoptRules(cached)
  const url = rulesUrl(get().settings?.registryUrl ?? '')
  if (!url) return false
  try {
    const raw = JSON.parse(await fetchText(url))
    if (!adoptRules(raw)) return false
    save(raw)
    return true
  } catch {
    return false
  }
}
