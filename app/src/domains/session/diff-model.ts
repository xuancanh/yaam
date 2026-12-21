import { pairRows, splitUnifiedDiff, unifiedRows } from './diff-split'
import type { UnifiedRow, SplitRow } from './diff-split'
import type { ReviewDraft } from './review-comments'

/** Eager sections come from a worktree/turn snapshot. Per-file Git reads are
 *  deferred until the section is close to the viewport. */
export interface DiffSource {
  key: string
  path: string
  baseline?: ReviewDraft['baseline']
  diff?: string
  error?: string
  load?: () => Promise<string>
}

/** Native Git can return the tail of a large patch. Keep the warning and
 *  partial first file visible, even when no complete file headers survived.
 *  Without a reliable path that section is read-only. */
export function snapshotSources(diff: string, prefix = '', fork = false): DiffSource[] {
  const files: DiffSource[] = splitUnifiedDiff(diff).map(file => ({
    key: (fork ? 'wt:' : '') + prefix + file.path,
    path: prefix + file.path,
    baseline: fork ? 'fork' : undefined,
    diff: file.diff,
  }))
  const start = diff.search(/^diff --git /m)
  const preamble = start < 0 ? diff : diff.slice(0, start)
  if (preamble.trim()) files.unshift({ key: 'partial:' + prefix, path: prefix + 'Partial diff', diff: preamble })
  return files
}

export interface Patch {
  /** Original Git output for copying, including file headers and markers. */
  raw?: string
  lines: UnifiedRow[]
  additions: number
  deletions: number
  error?: string
}

export function parsePatch(diff: string): Patch {
  let additions = 0, deletions = 0
  const lines = unifiedRows(diff).filter(row => {
    if (row.kind === 'add') additions++
    if (row.kind === 'del') deletions++
    // The sticky file header already names both sides. Retain meaningful
    // metadata (renames, mode changes, binary files, truncation warnings).
    return row.kind !== 'meta' || (row.text && !/^(diff --git |index |--- |\+\+\+ )/.test(row.text))
  })
  return { lines, additions, deletions, raw: diff }
}

export interface DiffBlock {
  key: string
  header: number
  file: DiffSource
  patch?: Patch
  rows: (UnifiedRow | SplitRow)[]
}

const GROUP = 16
export const HEADER_HEIGHT = 32
export const LINE_HEIGHT = 20

/** Measure small runs instead of one observer per line. Begin a run at each
 *  hunk so jumps stay exact even when lines wrap above it. */
export function diffBlocks(files: DiffSource[], patches: Map<DiffSource, Patch>, split: boolean) {
  const blocks: DiffBlock[] = []
  const headers = new Map<string, number>()
  const hunks = new Map<string, number[]>()
  for (const file of files) {
    const header = blocks.length
    headers.set(file.key, header)
    const patch = patches.get(file)
    blocks.push({ key: `file:${file.key}`, header, file, patch, rows: [] })
    const rows = !patch ? [] : split ? pairRows(patch.lines) : patch.lines
    const jumps: number[] = []
    hunks.set(file.key, jumps)
    const isHunk = (i: number) => {
      const row = rows[i]
      return ('left' in row ? row.left.kind : row.kind) === 'hunk'
    }
    let start = 0
    do {
      if (rows.length && isHunk(start)) jumps.push(blocks.length)
      let end = start + 1
      while (end < rows.length && end - start < GROUP && !isHunk(end)) end++
      blocks.push({ key: `${!patch ? 'pending' : split ? 's' : 'u'}:${start}:${file.key}`, header, file, patch, rows: rows.slice(start, end) })
      start = end
    } while (start < rows.length)
  }
  return { blocks, headers, hunks }
}
