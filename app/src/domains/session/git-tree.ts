export interface FileRow {
  /** display path — repo-prefixed when the folder holds several repos */
  path: string
  status: string
  staged: boolean
  /** owning repo root (absent only in tests that exercise buildTree alone) */
  root?: string
  /** path relative to `root` — what the git commands take */
  rel?: string
}

/** paths → nested tree rows (dirs expanded, depth-indented) for one section */
export interface TreeRow {
  key: string
  label: string
  depth: number
  isDir: boolean
  file?: FileRow
}

export function buildTree(files: FileRow[], collapsed?: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = []
  const seenDirs = new Set<string>()
  filesLoop: for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = f.path.split('/')
    for (let i = 0; i < parts.length - 1; i++) {
      const dir = parts.slice(0, i + 1).join('/')
      const key = `${f.staged}:d:${dir}`
      if (!seenDirs.has(dir)) {
        seenDirs.add(dir)
        rows.push({ key, label: parts[i], depth: i, isDir: true })
      }
      if (collapsed?.has(key)) continue filesLoop
    }
    rows.push({ key: `${f.staged}:f:${f.path}`, label: parts[parts.length - 1], depth: parts.length - 1, isDir: false, file: f })
  }
  return rows
}
