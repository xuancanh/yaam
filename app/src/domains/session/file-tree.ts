import type { DirEntryInfo } from '../../core/native'

const GIT_COLORS: Record<string, string> = {
  '??': 'var(--green)', A: 'var(--green)', M: 'var(--amber)', AM: 'var(--amber)',
  MM: 'var(--amber)', D: 'var(--red-soft)', R: 'var(--amber)', UU: 'var(--red-soft)',
}

/** Map porcelain git status to a shared gutter/tree color. */
export function gitColor(status: string | undefined): string | null {
  if (!status) return null
  return GIT_COLORS[status] ?? 'var(--amber)'
}

export interface GitInfo {
  root: string
  /** absolute path → porcelain status */
  byPath: Map<string, string>
  /** absolute dir paths containing at least one change */
  dirs: Set<string>
}

/** A refresh request for mounted tree levels: bump `tick` to re-list in place;
 *  `dirs` limits the re-list to those directories (null = every level). */
export interface TreeRefresh { tick: number; dirs: Set<string> | null }

/** Pending inline tree input: a create lands as the first child of `dir`; a
 *  rename replaces the target row's label. */
export type TreeEditing =
  | { kind: 'file' | 'folder'; dir: string }
  | { kind: 'rename'; path: string; isDir: boolean }

/** Explorer CRUD callbacks shared by the tree rows, the context menu, and the
 *  header buttons. Owned by `useTreeOps`. */
export interface TreeCrud {
  editing: TreeEditing | null
  beginCreate(dir: string, kind: 'file' | 'folder'): void
  beginRename(path: string, isDir: boolean): void
  requestDelete(path: string, isDir: boolean): void
  commit(raw: string): void
  cancel(): void
}

export interface DirectoryListing {
  entries: DirEntryInfo[]
  error?: string
}

/** Watch batches include ordinary file writes. Keep the row model intact
 *  unless a name, order, kind, path or error actually changed. */
export function sameListing(a: DirectoryListing | undefined, b: DirectoryListing) {
  return !!a && a.error === b.error && a.entries.length === b.entries.length && a.entries.every((e, i) =>
    e.path === b.entries[i].path && e.name === b.entries[i].name && e.isDir === b.entries[i].isDir)
}

type FileTreeRow = { depth: number; parent: string } & (
  | { kind: 'entry'; entry: DirEntryInfo }
  | { kind: 'notice'; message: string; error?: boolean }
  | { kind: 'input'; name: string; isDir: boolean }
)

/** Walk only reachable, expanded folders. The same order drives keyboard
 *  navigation, reveal and the scroll offsets, even for unmounted rows. */
export function buildFileTree(
  root: string, listings: ReadonlyMap<string, DirectoryListing>, expanded: ReadonlySet<string>,
  showHidden: boolean, editing: TreeEditing | null,
) {
  const rows: FileTreeRow[] = []
  const dirs = new Set<string>()
  const positions = new Map<string, number>()
  let inputIndex = -1
  function visit(parent: string, depth: number) {
    dirs.add(parent)
    const listing = listings.get(parent)
    const start = rows.length
    if (editing && editing.kind !== 'rename' && editing.dir === parent) {
      inputIndex = rows.length
      rows.push({ kind: 'input', depth, parent, name: '', isDir: editing.kind === 'folder' })
    }
    if (!listing || listing.error) {
      rows.push({ kind: 'notice', depth, parent, message: listing?.error ?? 'Loading…', error: !!listing?.error })
      return
    }
    for (const entry of listing.entries) {
      if (entry.name === '.git' || (!showHidden && entry.name.startsWith('.'))) continue
      positions.set(entry.path, rows.length)
      if (editing?.kind === 'rename' && editing.path === entry.path) {
        inputIndex = rows.length
        rows.push({ kind: 'input', depth, parent, name: entry.name, isDir: entry.isDir })
      } else {
        rows.push({ kind: 'entry', depth, parent, entry })
      }
      if (entry.isDir && expanded.has(entry.path)) visit(entry.path, depth + 1)
    }
    if (rows.length === start) rows.push({ kind: 'notice', depth, parent, message: 'Empty folder' })
  }
  visit(root, 0)
  return { rows, dirs, positions, inputIndex }
}
