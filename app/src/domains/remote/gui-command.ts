import type { ConductorActions } from '../../app/actions'
import { checkedGitFile, phoneGitStatus } from './git-review'
import { checkAttachments } from '../session/gui-context'
import type { AppState, GuiAttachment, GuiPromptContext } from '../../core/types'
import { commentRow, reviewPrompt } from '../session/review-comments'
import { remoteAttachment, acpCancel, acpSteer, acpModel, gitFileDiffSide } from '../../core/native'
import { useAppStore } from '../../core/store'
import { interruptGui, patchGui, submitAcpAnswer } from '../session/acp-events'
import { guiSnapshot, type GuiCommand } from './gui-snapshot'

interface GuiActions {
  sendPrompt: ConductorActions['sendPrompt']
  resume: (id: string) => void
}

/** Recheck the actual session at dispatch. A push alert or a suspended phone
 * can be several requests, turns or even agent processes behind. */
export async function applyGuiCommand(s: AppState, cmd: GuiCommand, actions: GuiActions) {
  if (cmd && typeof cmd === 'object' && 'photos' in cmd && cmd.photos != null) {
    const photos = cmd.photos
    if (!['send', 'steer'].includes(cmd.action) || !Array.isArray(photos) || !photos.length || photos.length > 4 ||
      photos.some(p => typeof p !== 'string' || p.length > 2048) || new Set(photos).size !== photos.length) {
      throw new Error('Choose up to four photos.')
    }
    const source = s.agents.find(a => a.id === cmd.id)
    if (!s.settings.remoteEnabled || !source?.acpLive?.images || source.acpLive.connection !== cmd.connection ||
      source.acpLive.turnId !== cmd.turnId || s.activeWorkspace !== cmd.workspace || source.archived || !source.acp ||
      (source.workspaceId ?? s.activeWorkspace) !== cmd.workspace || s.detachedWorkspaces?.includes(cmd.workspace)) {
      throw new Error('The session changed or no longer accepts photos.')
    }
    const context: GuiPromptContext = { excerpts: [], images: [] }
    const items: GuiAttachment[] = []
    for (const path of photos) {
      const image = await remoteAttachment(path)
      context.images.push(image)
      items.push({ kind: 'image', id: crypto.randomUUID(), label: 'Phone photo ' + String(items.length + 1), ...image })
      checkAttachments(items, true)
    }
    const now = useAppStore.getState()
    const current = now.agents.find(a => a.id === cmd.id)
    if (!now.settings.remoteEnabled || !current?.acpLive?.images || current.cwd !== source.cwd ||
      current.acpLive.model?.current !== source.acpLive.model?.current ||
      current.acpLive.changingModel) throw new Error('Session changed while loading photos.')
    return deliver(now, cmd, actions, { items, context })
  }
  return deliver(s, cmd, actions)
}

async function deliver(s: AppState, cmd: GuiCommand, actions: GuiActions, photos?: { items: GuiAttachment[]; context: GuiPromptContext }) {
  const agent = s.agents.find(a => a.id === cmd?.id)
  if (!agent?.acp || agent.kind === 'chat' || agent.archived || s.activeWorkspace !== cmd.workspace
    || (agent.workspaceId ?? s.activeWorkspace) !== s.activeWorkspace
    || (s.detachedWorkspaces ?? []).includes(s.activeWorkspace)) {
    throw new Error('Session unavailable in the active workspace.')
  }
  const gui = guiSnapshot(agent, true)
  const stale = new Error('The session changed. Check the latest conversation.')
  if (cmd.connection !== gui.connection || cmd.turnId !== gui.turnId) throw stale
  if (cmd.action === 'resume' && gui.canResume) return actions.resume(agent.id)
  if (!gui.ready || gui.cancelling) throw stale
  switch (cmd.action) {
    case 'configure': {
      const option = gui.settings?.find(o => o.id === cmd.option)
      if (!gui.canSend || !option || option.current !== cmd.previous || gui.model !== cmd.model ||
          !option.options.some(v => v.value === cmd.value) || cmd.value === cmd.previous) throw stale
      patchGui(agent.id, { changingModel: true })
      try {
        await acpModel(agent.id, option.id, cmd.value)
      } catch (err) {
        if (useAppStore.getState().agents.find(a => a.id === agent.id)?.acpLive?.connection === cmd.connection) {
          patchGui(agent.id, { changingModel: false })
        }
        throw err
      }
      return
    }
    case 'review': {
      if (!gui.canSend || !agent.cwd || typeof cmd.path !== 'string' || !cmd.path || cmd.path.length > 2048 ||
          typeof cmd.staged !== 'boolean' || typeof cmd.code !== 'string' || cmd.code.length > 4000 ||
          typeof cmd.text !== 'string' || !cmd.text.trim() || cmd.text.length > 2000 ||
          (cmd.side !== 'old' && cmd.side !== 'new') || !Number.isSafeInteger(cmd.line) || cmd.line < 1) throw stale
      if (!cmd.root || typeof cmd.root !== 'string') throw stale
      const { status, prefix } = await phoneGitStatus(agent.cwd, agent.cwd, cmd.root)
      if (!checkedGitFile(status.files, cmd.path, cmd.staged)) throw stale
      const fresh = await gitFileDiffSide(status.root, cmd.path, cmd.staged)
      const comment = { id: 'phone', path: cmd.path, side: cmd.side, line: cmd.line, code: cmd.code, text: cmd.text }
      if (commentRow(fresh, comment) < 0) throw new Error('This line changed. Refresh the diff and review it again.')
      const now = useAppStore.getState()
      const current = now.agents.find(a => a.id === agent.id)
      if (!current || current.archived || current.cwd !== agent.cwd || now.activeWorkspace !== cmd.workspace ||
          (current.workspaceId ?? now.activeWorkspace) !== cmd.workspace || now.detachedWorkspaces?.includes(cmd.workspace) ||
          current.acpLive?.connection !== cmd.connection || current.acpLive?.turnId !== cmd.turnId ||
          !guiSnapshot(current, true).canSend || !now.settings.remoteEnabled) throw stale
      if (!await actions.sendPrompt(agent.id, (cmd.staged ? 'Staged changes' : 'Working tree changes') + '\n' + reviewPrompt([{ ...comment, path: prefix + comment.path }]), 'Sent a review from the phone')) {
        throw new Error('Check the conversation before retrying this review.')
      }
      return
    }
    case 'steer':
      if (!gui.canSteer || gui.turnId == null || typeof cmd.text !== 'string' || !cmd.text.trim()) throw stale
      try {
        return await (photos ? acpSteer(agent.id, gui.turnId, cmd.text, photos.context) : acpSteer(agent.id, gui.turnId, cmd.text))
      } catch (err) {
        // the turn ended as the message went out: it starts the next turn
        if (!String(err).includes('turn-ended')) throw err
        if (!await (photos ? actions.sendPrompt(agent.id, cmd.text, 'Sent photos from the phone', photos.context)
          : actions.sendPrompt(agent.id, cmd.text, 'Sent a prompt from the phone'))) throw stale
        return
      }
    case 'send':
      if (!gui.canSend || typeof cmd.text !== 'string' || !cmd.text.trim()) throw stale
      if (!await (photos ? actions.sendPrompt(agent.id, cmd.text, 'Sent photos from the phone', photos.context)
        : actions.sendPrompt(agent.id, cmd.text, 'Sent a prompt from the phone'))) {
        throw new Error('The agent did not confirm delivery. Check the conversation before retrying.')
      }
      return
    case 'interrupt':
      if (!gui.busy || gui.turnId == null || typeof cmd.text !== 'string' || !cmd.text.trim()) throw stale
      return interruptGui(agent.id, cmd.text)
    case 'cancel':
      if (!gui.busy || gui.turnId == null) throw stale
      return acpCancel(agent.id, gui.turnId)
    case 'answer': {
      if (gui.sending || gui.requestId == null || cmd.requestId !== gui.requestId) throw stale
      if (cmd.choice !== 'deny' && !gui.decision?.options.some(o => o.num === cmd.choice)) throw stale
      const result = submitAcpAnswer(agent.id, cmd.choice, cmd.requestId)
      if (!result) throw stale
      return result
    }
    default: throw stale
  }
}
