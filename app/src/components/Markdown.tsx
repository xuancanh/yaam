import { createContext, memo, useContext, useMemo } from 'react'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { Lexer, type Token, type Tokens } from 'marked'
import { highlight, langForFile } from '../core/highlight'
import { openExternal, openPath } from '../infrastructure/native/open'

// GitHub-flavored markdown for chat bubbles and agent replies: headings,
// nested and task lists, tables with alignment, quotes, strikethrough, code
// with highlighting, autolinks. marked tokenizes; every token becomes a React
// element, so raw HTML in a reply shows as text and never runs.

/** Where a link in a reply points. */
export type LinkTarget =
  | { kind: 'url'; url: string }
  | { kind: 'file'; path: string; line?: number }
  | null

/** Web links open in the browser; paths (absolute, ~, relative, file://,
 *  with an optional :line or #L line) open as files. Other schemes are
 *  ignored rather than handed to the OS. */
export function linkTarget(href: string): LinkTarget {
  const h = href.trim()
  if (!h || h.startsWith('#')) return null
  if (/^https?:\/\//i.test(h)) return { kind: 'url', url: h }
  if (/^www\./i.test(h)) return { kind: 'url', url: 'https://' + h }
  let path = h
  if (/^file:/i.test(h)) {
    try { path = decodeURIComponent(new URL(h).pathname) } catch { return null }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(h)) {
    return null // mailto:, vscode:, javascript: and the rest
  } else {
    try { path = decodeURIComponent(h) } catch { /* keep as written */ }
  }
  let line: number | undefined
  const m = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(path)
  if (m && m[1]) { path = m[1]; line = Number(m[2] ?? m[3]) }
  path = path.replace(/[?#].*$/, '')
  return path ? { kind: 'file', path, ...(line && { line }) } : null
}

/** A code span that names a file, like `src/app.ts:42`: shown as a link when
 *  the surrounding view can open files. */
const PATH_SPAN = /^(?:~|\.{1,2})?\/?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][\w]{0,7}(?::\d+(?::\d+)?)?$|^[\w@+-][\w.@+-]*\.(?:tsx?|jsx?|mjs|cjs|rs|py|go|java|kt|swift|rb|php|c|h|cc|cpp|hpp|cs|md|json|toml|ya?ml|css|scss|html|sh|sql|txt)(?::\d+(?::\d+)?)?$/

export interface MarkdownLinkHandler {
  /** Open a file named by a reply. Without it, file links reveal absolute
   *  paths in the file manager on desktop and do nothing elsewhere. */
  file?: (path: string, line?: number) => void
  /** Open a web link. Defaults to the system browser. */
  url?: (url: string) => void
}

/** Provided by the view around a reply (a session pane, the phone) so links
 *  open in the right place: that session's files, on its own machine. */
export const MarkdownLinks = createContext<MarkdownLinkHandler | null>(null)

const linkStyle: CSSProperties = { color: 'var(--accent)', textDecoration: 'underline', cursor: 'pointer', overflowWrap: 'anywhere' }

function Link({ href, title, children }: { href: string; title?: string | null; children: ReactNode }) {
  const handler = useContext(MarkdownLinks)
  const target = linkTarget(href)
  if (!target) return <span title={href}>{children}</span>
  const open = (e: MouseEvent) => {
    // A plain anchor would navigate the app's own webview away.
    e.preventDefault()
    e.stopPropagation()
    if (target.kind === 'url') {
      if (handler?.url) handler.url(target.url)
      else void openExternal(target.url)
    } else if (handler?.file) handler.file(target.path, target.line)
    else if (target.path.startsWith('/') || target.path.startsWith('~')) void openPath(target.path, 'reveal')
  }
  const label = target.kind === 'url' ? target.url : target.path + (target.line ? ':' + target.line : '')
  return <a href={target.kind === 'url' ? target.url : '#'} title={title || label} onClick={open} style={linkStyle}>{children}</a>
}

function CodeSpan({ text }: { text: string }) {
  const handler = useContext(MarkdownLinks)
  const code = <code className="mono" style={{ fontSize: '0.92em', background: 'var(--code-bg)', border: '1px solid var(--line2)', borderRadius: 4, padding: '0 4px', overflowWrap: 'anywhere' }}>{text}</code>
  if (!handler?.file || !PATH_SPAN.test(text)) return code
  return <Link href={text}>{code}</Link>
}

function inlines(tokens: Token[] | undefined, key: string): ReactNode[] {
  return (tokens ?? []).map((t, i) => inlineToken(t, `${key}.${i}`))
}

function inlineToken(t: Token, key: string): ReactNode {
  switch (t.type) {
    case 'strong': return <b key={key} style={{ color: 'var(--text)' }}>{inlines((t as Tokens.Strong).tokens, key)}</b>
    case 'em': return <em key={key}>{inlines((t as Tokens.Em).tokens, key)}</em>
    case 'del': return <s key={key}>{inlines((t as Tokens.Del).tokens, key)}</s>
    case 'codespan': return <CodeSpan key={key} text={(t as Tokens.Codespan).text} />
    case 'br': return <br key={key} />
    case 'link': {
      const l = t as Tokens.Link
      return <Link key={key} href={l.href} title={l.title}>{inlines(l.tokens, key)}</Link>
    }
    // Remote images would load from wherever a reply points; link them instead.
    case 'image': {
      const img = t as Tokens.Image
      return <Link key={key} href={img.href} title={img.title}>{img.text || img.href}</Link>
    }
    case 'text': {
      const tx = t as Tokens.Text
      return tx.tokens?.length ? <span key={key}>{inlines(tx.tokens, key)}</span> : tx.text
    }
    case 'escape': return (t as Tokens.Escape).text
    case 'html': return (t as Tokens.HTML).raw
    case 'checkbox': return null
    default: return 'raw' in t ? (t as { raw: string }).raw : null
  }
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const kind = (lang ?? '').trim().split(/\s/)[0].toLowerCase()
  const pre: CSSProperties = {
    background: 'var(--bg3)', border: '1px solid var(--line)', borderRadius: 8,
    padding: '8px 11px', fontSize: '0.9em', lineHeight: 1.5, overflowX: 'auto', whiteSpace: 'pre', margin: '6px 0',
  }
  if (kind === 'diff' || kind === 'patch') {
    return <pre className="mono" style={pre}>{code.split('\n').map((l, i) => (
      <div key={i} style={{ color: l.startsWith('+') && !l.startsWith('+++') ? 'var(--green)' : l.startsWith('-') && !l.startsWith('---') ? 'var(--red-soft)' : l.startsWith('@@') ? 'var(--accent)' : undefined }}>{l || ' '}</div>
    ))}</pre>
  }
  const hl = kind ? langForFile('x.' + kind) : 'text'
  // highlight() escapes the source before adding its color spans.
  if (hl !== 'text') return <pre className="mono" style={pre} dangerouslySetInnerHTML={{ __html: highlight(code, hl) }} />
  return <pre className="mono" style={pre}>{code}</pre>
}

function ListBlock({ list, k, depth }: { list: Tokens.List; k: string; depth: number }) {
  const start = typeof list.start === 'number' ? list.start : 1
  return (
    <div style={{ margin: depth ? '2px 0 0' : '4px 0', display: 'flex', flexDirection: 'column', gap: 3 }}>
      {list.items.map((item, j) => (
        <div key={j} style={{ display: 'flex', gap: 7 }}>
          <span style={{ color: 'var(--dim)', flexShrink: 0, minWidth: list.ordered ? '1.2em' : undefined, textAlign: 'right' }}>
            {item.task
              ? <input type="checkbox" checked={!!item.checked} readOnly tabIndex={-1} aria-label={item.checked ? 'Done' : 'Not done'} style={{ margin: '0.3em 0 0', accentColor: 'var(--accent)' }} />
              : list.ordered ? `${start + j}.` : depth % 2 ? '◦' : '•'}
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>{blocks(item.tokens.filter(t => t.type !== 'checkbox'), `${k}.${j}`, depth + 1, true)}</div>
        </div>
      ))}
    </div>
  )
}

const HEADING: Record<number, CSSProperties> = {
  1: { fontSize: '1.2em' }, 2: { fontSize: '1.1em' }, 3: { fontSize: '1.02em' },
}

function blocks(tokens: Token[], key: string, depth = 0, tight = false): ReactNode[] {
  return tokens.map((t, i) => {
    const k = `${key}.${i}`
    switch (t.type) {
      case 'space': return null
      case 'code': return <CodeBlock key={k} code={(t as Tokens.Code).text} lang={(t as Tokens.Code).lang} />
      case 'heading': {
        const h = t as Tokens.Heading
        return <div key={k} role="heading" aria-level={h.depth} style={{ fontWeight: 700, color: 'var(--text)', margin: '8px 0 3px', ...HEADING[h.depth] }}>{inlines(h.tokens, k)}</div>
      }
      case 'hr': return <div key={k} style={{ borderTop: '1px solid var(--line2)', margin: '8px 0' }} />
      case 'blockquote':
        return <div key={k} style={{ borderLeft: '3px solid var(--line2)', paddingLeft: 10, margin: '4px 0', color: 'var(--mut)' }}>{blocks((t as Tokens.Blockquote).tokens, k, depth)}</div>
      case 'list': return <ListBlock key={k} list={t as Tokens.List} k={k} depth={depth} />
      case 'table': {
        const tb = t as Tokens.Table
        const align = (j: number) => (tb.align[j] ?? 'left') as CSSProperties['textAlign']
        return (
          <div key={k} style={{ overflowX: 'auto', margin: '6px 0' }}>
            {/* table typography follows Settings → Appearance (size + family) */}
            <table style={{ borderCollapse: 'collapse', fontSize: 'var(--table-font-size)', fontFamily: 'var(--table-font)' }}>
              <thead><tr>{tb.header.map((c, j) => (
                <th key={j} style={{ textAlign: align(j), padding: '4px 10px', borderBottom: '1px solid var(--line2)', color: 'var(--text)', fontWeight: 600 }}>{inlines(c.tokens, `${k}.h${j}`)}</th>
              ))}</tr></thead>
              <tbody>{tb.rows.map((r, ri) => (
                <tr key={ri}>{r.map((c, j) => (
                  <td key={j} style={{ textAlign: align(j), padding: '4px 10px', borderBottom: '1px solid var(--line)', verticalAlign: 'top' }}>{inlines(c.tokens, `${k}.${ri}.${j}`)}</td>
                ))}</tr>
              ))}</tbody>
            </table>
          </div>
        )
      }
      case 'paragraph': return <div key={k} style={{ margin: tight ? 0 : '3px 0' }}>{inlines((t as Tokens.Paragraph).tokens, k)}</div>
      case 'text': {
        const tx = t as Tokens.Text
        return <div key={k}>{tx.tokens ? inlines(tx.tokens, k) : tx.text}</div>
      }
      case 'html': return <div key={k} style={{ margin: '3px 0', whiteSpace: 'pre-wrap' }}>{(t as Tokens.HTML).raw.trimEnd()}</div>
      case 'def': return null
      default: return 'raw' in t ? <div key={k}>{(t as { raw: string }).raw}</div> : null
    }
  })
}

/** Parse markdown into React blocks. Pure, so the component memoizes it: a
 *  re-render from unrelated state doesn't re-parse every bubble. */
function parseMarkdown(text: string): ReactNode[] {
  let tokens: Token[]
  try {
    tokens = Lexer.lex(text, { gfm: true, breaks: true })
  } catch {
    return [<div key="raw" style={{ whiteSpace: 'pre-wrap' }}>{text}</div>]
  }
  return blocks(tokens, 'b')
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const out = useMemo(() => parseMarkdown(text), [text])
  return <div className="selectable" style={{ display: 'contents' }}>{out}</div>
})
