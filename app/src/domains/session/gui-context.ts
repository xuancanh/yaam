import type { AcpItem, Agent, AppState, GuiAttachment, GuiDraft, GuiPromptContext, Skill } from '../../core/types'
import { readFileB64, readTextRange } from '../../core/native'
import { mkId } from '../../shared/id'

export const maxAttachments = 8
export const maxLines = 400
const maxText = 32_000

export function checkAttachments(items: GuiAttachment[], images: boolean) {
  if (items.length > maxAttachments) throw new Error('Attach up to eight items per prompt.')
  let size = 0
  let chars = 0
  for (const item of items) {
    if (item.kind === 'image') {
      if (!images) throw new Error('The selected agent or model does not support image input.')
      size += item.data.length
    } else {
      chars += item.text.length + item.label.length + 64
    }
  }
  if (size > 5_590_408) throw new Error('Keep screenshots under 4 MiB combined.')
  if (chars > maxText) throw new Error('Choose smaller excerpts. The context limit is 32,000 characters.')
}

function projectPath(root: string, path: string) {
  const prefix = root.replace(/\/+$/, '') + '/'
  const relative = path.slice(prefix.length)
  if (!root || !path.startsWith(prefix) || !relative || relative.split('/').includes('..')) {
    throw new Error('Choose a file inside this session’s folder.')
  }
  return relative
}

export async function fileAttachment(root: string, path: string, start = 1, end?: number): Promise<GuiAttachment> {
  const relative = projectPath(root, path)
  if (!Number.isSafeInteger(start) || start < 1 || (end != null && (!Number.isSafeInteger(end) || end < start || end - start >= maxLines))) {
    throw new Error('Choose a valid range of up to 400 lines.')
  }
  // Rust canonicalizes the path against the session root on both reads.
  const page = await readTextRange(path, start, end == null ? maxLines : end - start + 1, root)
  let last = start + page.lines.length - 1
  if (page.start !== start || !page.lines.length || (end != null && last !== end)) throw new Error('That line range is unavailable.')
  // Keep the initial preview editable even if the first 400 lines exceed the budget.
  let count = page.lines.length
  if (end == null) {
    let remaining = maxText - relative.length - 100
    count = 0
    for (const line of page.lines) {
      remaining -= line.length + 1
      if (remaining < 0) break
      count++
    }
    if (!count) throw new Error('The first line is too large to attach.')
    last = start + count - 1
  }
  const text = page.lines.slice(0, count).join('\n')
  if (text.includes('\0')) throw new Error('Choose a text file.')
  const whole = end == null && start === 1 && last === page.total
  return { id: mkId('ctx'), kind: 'file', label: relative + (whole ? '' : '#' + start + '–' + last),
    path, start, end: last, total: page.total, text, whole }
}

export function excerptAttachment(source: Agent, item: AcpItem): Extract<GuiAttachment, { kind: 'output' | 'thread' }> {
  const output = item.kind === 'tool' && item.detail
  if (!output && item.kind !== 'assistant' && item.kind !== 'user') throw new Error('No public excerpt available.')
  return {
    id: mkId('ctx'), kind: output ? 'output' : 'thread', source: source.id, item: item.id,
    label: output ? item.text.slice(0, 90) + (item.exitCode != null ? ' · exit ' + item.exitCode : '') : source.name + ' · ' + item.kind,
    text: output || item.text,
  }
}

export async function screenshotAttachment(file: File): Promise<GuiAttachment> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 4 * 1024 * 1024) {
    throw new Error('Choose a PNG, JPEG or WebP image up to 4 MiB.')
  }
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read the screenshot.'))
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(file)
  })
  return { id: mkId('ctx'), kind: 'image', label: file.name || 'Screenshot', mime: file.type, data }
}

export function skillAttachment(skill: Skill): GuiAttachment {
  if (!skill.body.trim()) throw new Error('This skill has no instructions.')
  return { id: mkId('ctx'), kind: 'skill', skillId: skill.id, label: 'Skill · ' + skill.name, text: skill.body }
}

export async function projectAttachment(root: string, path: string, images: boolean): Promise<GuiAttachment> {
  const ext = path.split('.').at(-1)?.toLowerCase()
  if (ext !== 'jpg' && ext !== 'jpeg' && ext !== 'png' && ext !== 'webp') return fileAttachment(root, path)
  if (!images) throw new Error('The selected agent or model does not support image input.')
  projectPath(root, path)
  const data = await readFileB64(path, root, 4 * 1024 * 1024)
  if (!data) throw new Error('The image is empty.')
  return { id: mkId('ctx'), kind: 'image', label: path.split('/').at(-1)!, data, mime: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }
}

export function draftLabel(draft: GuiDraft) {
  const context = draft.attachments.map(a => a.label).join(' · ')
  return [draft.text.trim(), context && 'Attached · ' + context].filter(Boolean).join('\n\n')
}

export async function prepareGuiPrompt(agent: Agent, draft: GuiDraft, current: () => AppState) {
  const context: GuiPromptContext = { excerpts: [], images: [], draftLength: draft.text.trim().length }
  checkAttachments(draft.attachments, !!agent.acpLive?.images)
  for (const item of draft.attachments) {
    if (item.kind === 'image') {
      context.images.push({ mime: item.mime, data: item.data })
      continue
    }
    const stale = new Error(item.label + ' changed or is unavailable. Review the attachment before sending.')
    if (item.kind === 'file') {
      const fresh = await fileAttachment(agent.cwd ?? '', item.path, item.start, item.whole ? undefined : item.end)
      if (fresh.kind !== 'file' || fresh.text !== item.text || fresh.whole !== item.whole) throw stale
    } else if (item.kind === 'skill') {
      const skill = (current().skills ?? []).find(s => s.id === item.skillId)
      if (!skill || skill.body !== item.text || 'Skill · ' + skill.name !== item.label) throw stale
    } else {
      const state = current()
      const source = state.agents.find(a => a.id === item.source && !a.archived && a.acp &&
        (a.workspaceId ?? state.activeWorkspace) === (agent.workspaceId ?? state.activeWorkspace))
      const entry = source?.acpFeed?.find(i => i.id === item.item)
      if (!entry || !source || excerptAttachment(source, entry).text !== item.text) throw stale
    }
    context.excerpts.push('\n\nReference material · ' + item.label + '\n' + item.text)
  }
  const target = current().agents.find(a => a.id === agent.id)
  if (!target?.acp || target.archived || target.cwd !== agent.cwd || target.acpLive?.connection !== agent.acpLive?.connection
    || target.acpLive?.turnId !== agent.acpLive?.turnId || target.acpLive?.model?.current !== agent.acpLive?.model?.current) {
    throw new Error('The session changed. Review the draft again.')
  }
  return { text: draftLabel(draft), context }
}
