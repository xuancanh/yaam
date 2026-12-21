// Turn a unified diff into paired side-by-side rows: deletions on the left,
// additions on the right, paired up within each hunk run so a changed line
// reads across. Pure — the DiffView renders the rows.

export type SplitKind = 'ctx' | 'add' | 'del' | 'empty' | 'hunk' | 'meta'

export interface SplitCell {
  /** 1-based line number in that side's file; absent for empty/hunk/meta */
  n?: number
  text: string
  kind: SplitKind
}

export interface SplitRow {
  left: SplitCell
  right: SplitCell
}

const EMPTY: SplitCell = { text: '', kind: 'empty' }

/** Pair a hunk's pending deletions/additions into rows (leftovers pad with
 *  empty cells) and append them. */
function flushRun(rows: SplitRow[], dels: SplitCell[], adds: SplitCell[]): void {
  const n = Math.max(dels.length, adds.length)
  for (let i = 0; i < n; i++) rows.push({ left: dels[i] ?? EMPTY, right: adds[i] ?? EMPTY })
  dels.length = 0
  adds.length = 0
}

/** Source coordinates in a unified patch. Git's +/- marker is separate
 *  from the code so e.g. an added "++counter" is not a file header. */
export interface UnifiedRow {
  kind: Exclude<SplitKind, 'empty'>
  text: string
  old?: number
  next?: number
}

export function unifiedRows(diff: string): UnifiedRow[] {
  let old = 0, next = 0
  return diff.split('\n').map((line): UnifiedRow => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[2])
      return { kind: 'hunk', text: line }
    }
    if (line.startsWith('diff ') || line.startsWith('index ')) old = next = 0
    if (old || next) {
      if (line.startsWith('-')) return { kind: 'del', text: line.slice(1), old: old++ }
      if (line.startsWith('+')) return { kind: 'add', text: line.slice(1), next: next++ }
      if (line.startsWith(' ')) return { kind: 'ctx', text: line.slice(1), old: old++, next: next++ }
    }
    return { kind: 'meta', text: line }
  })
}

export function pairRows(lines: UnifiedRow[]): SplitRow[] {
  const rows: SplitRow[] = []
  const dels: SplitCell[] = []
  const adds: SplitCell[] = []
  for (const { kind, text, old, next } of lines) {
    if (kind === 'del') dels.push({ n: old, text, kind })
    else if (kind === 'add') adds.push({ n: next, text, kind })
    else {
      flushRun(rows, dels, adds)
      if (kind === 'ctx') {
        rows.push({ left: { n: old, text, kind }, right: { n: next, text, kind } })
      } else if (text && !/^(--- |\+\+\+ |index )/.test(text)) {
        const cell: SplitCell = { text, kind }
        rows.push({ left: cell, right: cell })
      }
    }
  }
  flushRun(rows, dels, adds)
  return rows
}

/** Parse one unified diff (optionally multi-hunk) into side-by-side rows. */
export function splitDiffRows(diff: string): SplitRow[] {
  return pairRows(unifiedRows(diff))
}

/** split one unified diff into per-file chunks (for the all-files sections) */
export function splitUnifiedDiff(diff: string): { path: string; diff: string }[] {
  // Slice at header offsets so copying one file preserves its final newline.
  const headers = [...diff.matchAll(/^diff --git (.+)$/gm)]
  return headers.map((header, i) => ({
    path: header[1].match(/ b\/(.+)$/)?.[1] ?? header[1],
    diff: diff.slice(header.index, headers[i + 1]?.index),
  }))
}
