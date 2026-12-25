// Remote filesystem/git for machine sessions: the same operations the local
// `native` adapters expose, but executed on the session's host over SSH (reusing
// `execCommand` as the transport — no new Rust) and parsed here. Selected per
// session by `sessionFs`: local sessions get the native implementations
// unchanged; machine sessions get these. Batch SSH shares the terminal session's
// ControlMaster connection (via the session id) so each call is cheap.
import type { Machine } from '../../core/types'
import {
  createDir, deletePath, execCommand, gitCommit, gitDiff, gitFileDiff, gitFileDiffSide, gitStage, gitStatus, gitUnstage,
  listDir, listFilesRecursive, movePath, readFileB64, readTextFile, searchText, writeTextFile,
} from '../../core/native'
import type { DirEntryInfo, GitStatusResult, SearchMatch, SearchOptions, SearchResult } from '../../core/native'
import { detectRepoDirs, detectRepoDirsVia } from '../../shared/git-repos'
import { shq, sshPrefix } from './remote-machine'

const REMOTE_SEARCH_CAP = 2000
/** Folders a text search skips, as the native search does. */
const SEARCH_SKIP_DIRS = ['.git', 'node_modules', 'target', 'dist', 'build', '.next', '.venv', '__pycache__']
const SEARCH_LINE_CHARS = 240

/** Parse `grep -rn` output (`./path:line:text`) into search matches. */
export function parseGrep(output: string, query: string, opts: SearchOptions, cap: number): SearchResult {
  let re: RegExp | undefined
  try {
    const src = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    re = new RegExp(opts.wholeWord ? `\\b(?:${src})\\b` : src, opts.caseSensitive ? '' : 'i')
  } catch { re = undefined }
  const matches: SearchMatch[] = []
  const files = new Set<string>()
  let truncated = false
  for (const raw of output.split('\n')) {
    const m = /^(?:\.\/)?(.+?):(\d+):(.*)$/.exec(raw)
    if (!m) continue
    if (matches.length >= cap) { truncated = true; break }
    const text = m[3]
    const at = re?.exec(text)?.index ?? 0
    const from = text.length > SEARCH_LINE_CHARS ? Math.max(0, at - Math.floor(SEARCH_LINE_CHARS / 3)) : 0
    const clipped = from || text.length > SEARCH_LINE_CHARS
      ? (from ? '…' : '') + text.slice(from, from + SEARCH_LINE_CHARS) + (from + SEARCH_LINE_CHARS < text.length ? '…' : '')
      : text
    files.add(m[1])
    matches.push({ path: m[1], line: Number(m[2]), col: at - from + 1 + (from ? 1 : 0), text: clipped })
  }
  return { matches, filesScanned: files.size, truncated }
}

// execCommand caps output at ~40 KB; keep binary reads under that (base64 ~4/3)
const REMOTE_B64_CAP = 24_000
const REMOTE_TEXT_CAP = 30_000

export interface SessionFs {
  listDir(path: string): Promise<DirEntryInfo[]>
  readTextFile(path: string): Promise<string>
  writeTextFile(path: string, contents: string): Promise<void>
  readFileB64(path: string): Promise<string>
  /** create a directory (and any missing parents) */
  createDir(path: string): Promise<void>
  /** rename/move a file or directory within the workspace */
  movePath(from: string, to: string): Promise<void>
  /** permanently delete a file or directory tree */
  deletePath(path: string): Promise<void>
  /** every file under a root, relative '/'-separated (quick open). Optional:
   *  adapters without it leave quick open to already-known paths. */
  listFilesRecursive?(root: string): Promise<string[]>
  /** search the text files under a folder, line by line (Search panel) */
  searchText?(root: string, query: string, opts?: SearchOptions): Promise<SearchResult>
  gitStatus(cwd: string): Promise<GitStatusResult>
  gitDiff(cwd: string): Promise<string>
  gitFileDiff(cwd: string, path: string): Promise<string>
  gitFileDiffSide(cwd: string, path: string, staged: boolean): Promise<string>
  gitStage(cwd: string, paths: string[]): Promise<void>
  gitUnstage(cwd: string, paths: string[]): Promise<void>
  gitCommit(cwd: string, message: string): Promise<string>
  /** the repos reachable from cwd: itself, or repo subfolders up to
   *  REPO_SCAN_DEPTH levels down (multi-repo working folders) */
  detectRepos(cwd: string, onStatus?: (status: GitStatusResult) => void): Promise<string[]>
  /** remote hosts can't push fs-change events — callers use manual refresh */
  readonly remote: boolean
}

/** The local (in-process native) adapter — the existing behavior verbatim.
 *  `root` scopes the mutating operations (create/move/delete) the way the
 *  native bridge expects; without one they refuse rather than run unscoped.
 *  Adapters are CACHED per root: several hosts use `sessionFs(undefined, …)`
 *  as a render-time default parameter, and a fresh object each call would
 *  re-fire every `[fs]` effect downstream (an infinite fetch→render loop). */
const localFsCache = new Map<string, SessionFs>()

function localFs(root?: string): SessionFs {
  const key = root ?? ''
  const hit = localFsCache.get(key)
  if (hit) return hit
  const needRoot = () => {
    if (!root) throw new Error('file operations need a workspace root')
    return root
  }
  const fs: SessionFs = {
    listDir, readTextFile, readFileB64, gitStatus, gitDiff, gitFileDiff, gitFileDiffSide, gitStage, gitUnstage, gitCommit,
    writeTextFile: (path, contents) => writeTextFile(path, contents),
    createDir: path => createDir(needRoot(), path),
    movePath: (from, to) => movePath(needRoot(), from, to),
    deletePath: path => deletePath(needRoot(), path),
    listFilesRecursive: dir => listFilesRecursive(dir, root),
    searchText: (dir, query, opts) => searchText(dir, query, opts, root),
    detectRepos: detectRepoDirs,
    remote: false,
  }
  localFsCache.set(key, fs)
  return fs
}

/** Parse `git status --porcelain` exactly like the Rust parser (git.rs):
 *  require a space at column 2; status = trimmed XY, index = X, work = Y; take a
 *  rename's destination (after " -> "); strip surrounding quotes git adds to
 *  paths with special characters — so paths match what stage/diff expect. */
export function parsePorcelain(root: string, branch: string, lines: string[]): GitStatusResult {
  const files: GitStatusResult['files'] = []
  for (const line of lines) {
    if (line.length < 4 || line[2] !== ' ') continue
    let path = line.slice(3)
    const arrow = path.indexOf(' -> ')
    if (arrow !== -1) path = path.slice(arrow + 4)
    path = path.replace(/^"+/, '').replace(/"+$/, '')
    files.push({ path, status: line.slice(0, 2).trim(), index: line.slice(0, 1), work: line.slice(1, 2) })
  }
  return { root, branch, files }
}

/** Build the remote adapter for one machine + session (the id shares the SSH
 *  ControlMaster the terminal opened). */
export function remoteFs(machine: Machine, id: string): SessionFs {
  const prefix = sshPrefix(machine, { controlId: id })
  // run one remote shell command; the inner command keeps its own quoting and is
  // single-quoted again for the local shell (shq is composable)
  const run = async (remoteCmd: string, timeoutMs = 20_000) => {
    const { code, output } = await execCommand(`${prefix} ${shq(remoteCmd)}`, undefined, timeoutMs)
    return { code, output }
  }
  const ok = (r: { code: number; output: string }) => {
    if (r.code !== 0) throw new Error(r.output.trim() || `remote command failed (${r.code})`)
    return r.output
  }
  const adapter: SessionFs = {
    remote: true,
    async listDir(path) {
      // -1 one per line · -A skip . and .. · -p append / to directories
      const out = ok(await run(`ls -1Ap -- ${shq(path)}`))
      const base = path.replace(/\/+$/, '')
      return out.split('\n')
        .filter(Boolean)
        .map(line => {
          const isDir = line.endsWith('/')
          const name = isDir ? line.slice(0, -1) : line
          return { name, path: `${base}/${name}`, isDir }
        })
        // folders first, then case-insensitive — matches the local listing
        .sort((a, b) => (a.isDir === b.isDir ? a.name.toLowerCase().localeCompare(b.name.toLowerCase()) : a.isDir ? -1 : 1))
    },
    async readTextFile(path) {
      const target = shq(path)
      return ok(await run(
        `size=$(wc -c < ${target}) || exit $?; `
        + `if [ "$size" -gt ${REMOTE_TEXT_CAP} ]; then echo "file too large to edit over SSH ($size bytes; limit ${REMOTE_TEXT_CAP})" >&2; exit 1; fi; `
        + `cat -- ${target}`,
      ))
    },
    async writeTextFile(path, contents) {
      // the content travels base64 inside the command line (like wrapLaunch's
      // inner command) — keep it well under ARG_MAX
      const bytes = new TextEncoder().encode(contents)
      if (bytes.length > 200_000) throw new Error('file too large to save over SSH (200 KB limit)')
      let bin = ''
      for (const b of bytes) bin += String.fromCharCode(b)
      const target = shq(path)
      // Decode beside the destination, then rename. A failed transfer/decode
      // leaves the original intact; copying first preserves an existing mode.
      // mkdir -p first so "new file a/b/c.ts" creates its parents like the
      // native write does.
      ok(await run(
        `mkdir -p -- "$(dirname -- ${target})"; `
        + `tmp=${target}.yaam-tmp-$$; trap 'rm -f -- "$tmp"' EXIT HUP INT TERM; `
        + `if [ -e ${target} ]; then cp -p -- ${target} "$tmp"; else : > "$tmp"; fi; `
        + `printf %s ${btoa(bin)} | base64 -d > "$tmp" && mv -- "$tmp" ${target}`,
      ))
    },
    async createDir(path) {
      ok(await run(`mkdir -p -- ${shq(path)}`))
    },
    async movePath(from, to) {
      // create the destination's parent so renames into nested names work
      ok(await run(`mkdir -p -- "$(dirname -- ${shq(to)})" && mv -- ${shq(from)} ${shq(to)}`))
    },
    async deletePath(path) {
      ok(await run(`rm -rf -- ${shq(path)}`))
    },
    async listFilesRecursive(root) {
      // execCommand caps output (~40 KB), so a huge tree comes back truncated
      // mid-list — acceptable for quick open, which just shows what arrived.
      // head bounds the line count first; stderr (permission-denied noise) is
      // dropped so it can't pollute the path list (exec merges it).
      const out = ok(await run(
        `cd ${shq(root)} && find . -type f -not -path './.git/*' -not -path './node_modules/*' 2>/dev/null | head -n 20000`,
        30_000,
      ))
      return out.split('\n')
        .map(l => l.trim())
        .filter(l => l.startsWith('./') && l.length > 2)
        .map(l => l.slice(2))
    },
    async searchText(root, query, opts = {}) {
      const cap = opts.maxResults ?? REMOTE_SEARCH_CAP
      const flags = ['-rnI', opts.regex ? '-E' : '-F', opts.caseSensitive ? '' : '-i', opts.wholeWord ? '-w' : '']
        .filter(Boolean).join(' ')
      const excludes = SEARCH_SKIP_DIRS.map(d => `--exclude-dir=${shq(d)}`).join(' ')
      // One line past the cap tells a full page from a truncated one. The
      // pipeline's status is head's, so grep's own errors are read from its
      // output (`grep: ...` lines), and only matter when nothing matched.
      const r = await run(`cd ${shq(root)} && grep ${flags} ${excludes} -e ${shq(query)} . 2>&1 | head -n ${cap + 1}`, 30_000)
      const result = parseGrep(r.output, query, opts, cap)
      const err = r.output.split('\n').find(l => l.startsWith('grep:') && !/Permission denied|No such file/.test(l))
      if (!result.matches.length && (err || r.code !== 0)) throw new Error(err?.replace(/^grep:\s*/, '') || r.output.trim() || 'search failed on the remote host')
      return result
    },
    async readFileB64(path) {
      // execCommand caps its output (~40 KB) and base64 inflates ~4/3, so a big
      // file would come back truncated — i.e. a corrupt preview. Refuse it up
      // front with the real size instead (local reads have a size limit too).
      const size = Number(ok(await run(`wc -c < ${shq(path)}`)).trim()) || 0
      if (size > REMOTE_B64_CAP) throw new Error(`file too large to preview over SSH (${size} bytes; limit ${REMOTE_B64_CAP})`)
      // redirection avoids base64's differing file-arg flags across platforms
      return ok(await run(`base64 < ${shq(path)}`)).replace(/\s+/g, '')
    },
    async gitStatus(cwd) {
      const d = shq(cwd)
      const out = ok(await run(
        `printf '%s\\n' "$(git -C ${d} rev-parse --show-toplevel 2>/dev/null)" "$(git -C ${d} branch --show-current 2>/dev/null)"; git -C ${d} status --porcelain`,
      ))
      const lines = out.split('\n')
      const root = (lines[0] ?? '').trim()
      if (!root) throw new Error('not a git repository')
      return parsePorcelain(root, (lines[1] ?? '').trim(), lines.slice(2).filter(Boolean))
    },
    async gitDiff(cwd) {
      return ok(await run(`git -C ${shq(cwd)} diff --no-color HEAD`))
    },
    async gitFileDiff(cwd, path) {
      return ok(await run(`git -C ${shq(cwd)} diff --no-color -U0 HEAD -- ${shq(path)}`))
    },
    async gitFileDiffSide(cwd, path, staged) {
      return ok(await run(`git -C ${shq(cwd)} diff --no-color ${staged ? '--cached ' : ''}-- ${shq(path)}`))
    },
    async gitStage(cwd, paths) {
      ok(await run(`git -C ${shq(cwd)} add -- ${paths.map(shq).join(' ')}`))
    },
    async gitUnstage(cwd, paths) {
      ok(await run(`git -C ${shq(cwd)} restore --staged -- ${paths.map(shq).join(' ')}`))
    },
    async gitCommit(cwd, message) {
      if (!message.trim()) throw new Error('commit message is empty')
      return ok(await run(`git -C ${shq(cwd)} commit -m ${shq(message)}`))
    },
    // reuses this adapter's own gitStatus/listDir, so the multi-repo probe runs
    // on the remote host (cheap: shared ControlMaster connection)
    detectRepos: (cwd, onStatus) => detectRepoDirsVia(adapter, cwd, onStatus),
  }
  return adapter
}

/** Pick the fs/git adapter for a session: its machine's remote adapter, or the
 *  local native one. `root` scopes the local adapter's mutating operations. */
export function sessionFs(machine: Machine | undefined, id: string, root?: string): SessionFs {
  return machine ? remoteFs(machine, id) : localFs(root)
}
