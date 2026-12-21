// Fuzzy matching for the Files pane quick-open overlay (⌘P): an ordered
// subsequence match scored for contiguity, word/basename starts, and early
// position. Pure and dependency-free so it stays unit-testable.

/** Score `query` against a relative '/'-separated `path`. Returns null when
 *  the query is not an ordered subsequence; higher is better. Case-insensitive. */
export function fuzzyScore(query: string, path: string): number | null {
  return scorePath(query.trim().toLowerCase(), path)
}

function scorePath(q: string, path: string) {
  if (!q) return 0
  const p = path.toLowerCase()
  const baseStart = p.lastIndexOf('/') + 1
  let score = 0
  let qi = 0
  let run = 0
  // -2: a first-character match must not count as "contiguous" with a phantom
  let last = -2
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] !== q[qi]) continue
    let s = 1
    // consecutive matches compound — a contiguous hit beats a scattered one
    if (i === last + 1) { run++; s += 3 + run } else run = 0
    // the basename start and word boundaries ('/', '.', '-', '_') are the
    // characters people actually type from
    if (i === baseStart) s += 5
    else if (i === 0 || p[i - 1] === '/' || p[i - 1] === '.' || p[i - 1] === '-' || p[i - 1] === '_') s += 3
    // all else equal, prefer matches anchored earlier in the path
    s -= i * 0.02
    score += s
    last = i
    qi++
  }
  return qi === q.length ? score : null
}

/** Rank `paths` against a fuzzy query: best score first, ties broken by
 *  shorter path then alphabetically, capped at `limit`. An empty query keeps
 *  the input order (the raw index listing). */
export function filterPaths(query: string, paths: string[], limit = 50): string[] {
  const q = query.trim().toLowerCase()
  if (limit <= 0) return []
  if (!q) return paths.slice(0, limit)
  // The picker displays 50 of up to 20,000 names. Keep the best few in
  // order as we go instead of allocating and sorting every fuzzy match.
  const best: { path: string; score: number }[] = []
  for (const path of paths) {
    const score = scorePath(q, path)
    if (score === null) continue
    const compare = (i: number) => best[i].score - score || path.length - best[i].path.length || path.localeCompare(best[i].path)
    if (best.length === limit && compare(limit - 1) >= 0) continue
    let low = 0, high = best.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (compare(mid) < 0) high = mid
      else low = mid + 1
    }
    best.splice(low, 0, { path, score })
    if (best.length > limit) best.pop()
  }
  return best.map(match => match.path)
}
