// Local dev servers an agent started, read from what it printed. Most tools
// announce themselves ("Local: http://localhost:5173/"), so the URL is enough.
import type { AcpItem } from '../../core/types'

const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d{2,5}))\b[^\s'"`)\]>]*/g

/** Loopback origins mentioned in recent tool output and replies, newest first. */
export function detectServers(feed: AcpItem[], scan = 40): string[] {
  const seen = new Set<string>()
  for (const item of feed.slice(-scan).reverse()) {
    if (item.kind !== 'tool' && item.kind !== 'assistant') continue
    for (const text of [item.detail ?? '', item.kind === 'assistant' ? item.text : '']) {
      for (const m of text.matchAll(URL_RE)) {
        const port = Number(m[1])
        if (port < 1024 || port > 65535) continue
        seen.add('http://localhost:' + port)
      }
    }
  }
  return [...seen].slice(0, 5)
}
