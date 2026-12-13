import { describe, expect, it } from 'vitest'
import { templateLaunch } from './template-command'
import type { AgentTemplate, AgentType } from '../../core/types'

const tpl: AgentTemplate = {
  id: 't', name: 'Fix', typeId: 'codex-app-server', mode: 'ephemeral', prompt: 'Do {task}', systemPrompt: 'Be brief',
  model: 'o3', approval: 'full', cwd: '', extraArgs: '--verbose', autoArchive: false,
}

describe('templateLaunch', () => {
  it('starts a GUI agent with its own command and sends the prompt as the first message', () => {
    const type = { id: 'codex-app-server', name: 'Codex', model: 'codex app-server', acp: true, enabled: true } as AgentType
    expect(templateLaunch(tpl, type, 'the build', 'Criteria: green')).toEqual({
      command: 'codex app-server',
      guiPrompt: 'Be brief\n\nDo the build\n\nCriteria: green',
      guiModel: 'o3',
      guiApproval: 'full',
    })
  })

  it('keeps the CLI command for terminal agents', () => {
    const type = { id: 'codex', name: 'Codex', model: 'codex', enabled: true } as AgentType
    const launch = templateLaunch({ ...tpl, typeId: 'codex' }, type, 'the build')
    expect(launch.guiPrompt).toBeUndefined()
    expect(launch.command).toMatch(/^codex exec/)
  })
})
