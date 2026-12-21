import type { AcpDecision } from '../core/types'

export type Changes = NonNullable<AcpDecision['proposal']>
type Line = { op: ' ' | '+' | '-'; text: string }

/** Line diff: trim the shared head and tail, then LCS over the middle.
 * Falls back to remove-all/add-all when the middle is too large to compare. */
export function lineDiff(before: string, after: string): Line[] {
  const a = before ? before.split('\n') : []
  const b = after ? after.split('\n') : []
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const x = a.slice(head, a.length - tail)
  const y = b.slice(head, b.length - tail)
  const keep = (lines: string[]) => lines.map(text => ({ op: ' ' as const, text }))
  let middle: Line[]
  if (x.length * y.length > 400_000) {
    middle = [...x.map(text => ({ op: '-' as const, text })), ...y.map(text => ({ op: '+' as const, text }))]
  } else {
    const w = y.length + 1
    const t = new Uint32Array((x.length + 1) * w)
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
      t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
    }
    middle = []
    let i = 0, j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { middle.push({ op: ' ', text: x[i] }); i++; j++ }
      else if (i < x.length && (j === y.length || t[(i + 1) * w + j] >= t[i * w + j + 1])) middle.push({ op: '-', text: x[i++] })
      else middle.push({ op: '+', text: y[j++] })
    }
  }
  return [...keep(a.slice(0, head)), ...middle, ...keep(a.slice(a.length - tail))]
}

/** Keep 2 lines of context around changes and fold the rest. */
function fold(lines: Line[]): (Line | number)[] {
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).some(l => l.op !== ' '))
  const out: (Line | number)[] = []
  lines.forEach((line, i) => {
    if (near[i]) out.push(line)
    else if (typeof out.at(-1) === 'number') (out[out.length - 1] as number)++
    else out.push(1)
  })
  return out
}

const color = { '+': 'var(--green)', '-': 'var(--red-soft)', ' ': 'var(--mut)' }
const bg = { '+': 'rgba(62,175,120,.10)', '-': 'rgba(219,78,85,.10)', ' ': 'transparent' }

function Diff({ lines }: { lines: Line[] }) {
  return <pre className="mono" style={{ margin: '4px 0 0', fontSize: 12, lineHeight: 1.5, background: 'var(--bg)', borderRadius: 6, padding: '6px 0', overflowX: 'auto' }}>
    {fold(lines).map((l, i) => typeof l === 'number'
      ? <div key={i} style={{ padding: '0 10px', color: 'var(--dim)' }}>⋯ {l} unchanged</div>
      : <div key={i} style={{ padding: '0 10px', color: color[l.op], background: bg[l.op], whiteSpace: 'pre' }}>{l.op} {l.text}</div>)}
  </pre>
}

function patchLines(patch: string): Line[] {
  return patch.split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ )/.test(l)).map(l =>
    l.startsWith('+') ? { op: '+', text: l.slice(1) } : l.startsWith('-') ? { op: '-', text: l.slice(1) } : { op: ' ', text: l.replace(/^ /, '') })
}

export function ProposedChanges({ changes }: { changes: Changes }) {
  return <div role="region" aria-label="Proposed edits" tabIndex={0} style={{ maxHeight: '32vh', overflow: 'auto', marginBlock: 8, minWidth: 0 }}>
    {changes.map((change, index) => <div key={index} style={{ marginBottom: 8 }}>
      <div className="mono" style={{ fontSize: 12, color: 'var(--text2)' }}>
        {change.path}{change.patch == null && change.before == null ? ' · new file' : ''}
      </div>
      <Diff lines={change.patch != null ? patchLines(change.patch) : lineDiff(change.before ?? '', change.after ?? '')} />
    </div>)}
  </div>
}
