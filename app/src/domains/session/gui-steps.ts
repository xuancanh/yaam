// Pure helpers for the step view in GuiSteps.tsx.
import { createContext } from 'react'
import type { AcpItem } from '../../core/types'

/** The session folder, so steps can show paths relative to it. */
export const StepCwd = createContext('')

/** `text` with the session folder taken off the paths in it. */
export function relative(text: string, cwd: string) {
  const root = cwd.replace(/\/+$/, '')
  return root.length > 1 ? text.split(root + '/').join('') : text
}

export const toolColor = (status?: string) => status === 'failed' ? 'var(--red-soft)' : status === 'completed' ? 'var(--green)' : 'var(--amber)'
export const stepDone = (i: AcpItem) => i.status === 'completed' || i.status === 'failed'

/** "12.4k" */
export function tokens(n: number) {
  return n < 1000 ? String(n) : n < 100_000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : Math.round(n / 1000) + 'k'
}

/** Reads, searches and listings: steps that fold into one "Explored" block. */
export const isExplore = (i: AcpItem) => i.kind === 'tool' && (i.tool === 'read' || i.tool === 'search') && !i.files?.length && !i.children?.length && i.status !== 'failed'

/** What the turn is doing now, from the feed. */
export function liveActivity(feed: AcpItem[]): { heading?: string; step?: string; stepSince?: number; written: number } {
  const start = feed.findLastIndex(i => i.kind === 'user' || (i.kind === 'notice' && i.callId === 'foreground'))
  const turn = feed.slice(start + 1)
  const heading = turn.findLast(i => i.kind === 'thought' && i.title)?.title
  const tool = turn.findLast(i => i.kind === 'tool' && !stepDone(i) && !i.children?.length)
  const step = tool ? tool.text + (tool.progress ? ' · ' + tool.progress : '') : turn.at(-1)?.kind === 'thought' && !heading ? 'Thinking' : undefined
  const written = Math.round(turn.reduce((n, i) => n + (i.kind === 'assistant' || i.kind === 'thought' ? i.text.length : 0), 0) / 4)
  return { heading, step, stepSince: tool?.started, written }
}

/** A thought's text without its opening heading, which its row already shows. */
export function withoutHeading(text: string, title: string) {
  const lines = text.split('\n')
  const first = lines.findIndex(l => l.trim())
  if (first >= 0 && lines[first].replace(/[*#_`:]/g, '').trim() === title) return lines.slice(first + 1).join('\n').trimStart()
  return text
}
