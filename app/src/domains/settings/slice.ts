// Settings domain AppState slice. Imports only entity types (never core/types).
import type {
  OrchestrationSettings, AgentType, ChatAgentType, McpServer, Skill, SkillRegistry, CatalogTool,
} from '../../core/entities'

/** Configuration: orchestration policy, agent/chat types, MCP, skills, tools. */
export interface SettingsSlice {
  settings: OrchestrationSettings
  agentTypes: AgentType[]
  chatAgentTypes: ChatAgentType[]
  mcpServers: McpServer[]
  skills: Skill[]
  skillRegistries: SkillRegistry[]
  toolsCatalog: CatalogTool[]
}

/** Initial settings slice: default providers, agent/chat types, starter skills,
 *  the anthropic skill registry, and Master's tool catalog. */
export function freshSettingsSlice(): SettingsSlice {
  return {
    agentTypes: [
      { id: 'claude', name: 'Claude Code', color: '#E8A87C', model: 'claude', tools: 6, desc: 'Anthropic CLI — deep multi-file edits, tests, and refactors.', enabled: true, resumeCmd: 'claude --resume {id}', resumeFallbackCmd: 'claude --continue', probe: 'claude' },
      { id: 'codex', name: 'Codex', color: '#34D399', model: 'codex', tools: 6, desc: 'OpenAI CLI — fast fixes, typechecking, and e2e.', enabled: true, resumeCmd: 'codex resume {id}', resumeFallbackCmd: 'codex resume --last', probe: 'codex' },
      { id: 'opencode', name: 'OpenCode', color: '#7FD1FF', model: 'opencode', tools: 6, desc: 'Open-source terminal agent — bring your own models.', enabled: true, resumeCmd: 'opencode --session {id}', resumeFallbackCmd: 'opencode --continue', probe: 'opencode' },
      { id: 'kiro', name: 'Kiro', color: '#A78BFA', model: 'kiro-cli chat', tools: 6, desc: 'AWS Kiro CLI — spec-driven agent (subscription).', enabled: false, resumeFallbackCmd: 'kiro-cli chat --resume' },
      // ACP sessions run the agent over stdio (no TUI): structured events,
      // permission cards and conversations in the YAAM GUI pane
      { id: 'kiro-acp', name: 'Kiro (ACP)', color: '#A78BFA', model: 'kiro-cli acp', tools: 6, desc: 'Kiro over the Agent Client Protocol — structured events and approvals.', enabled: false, acp: true },
      { id: 'gemini-acp', name: 'Gemini (ACP)', color: '#7FD1FF', model: 'gemini --acp', tools: 6, desc: 'Gemini CLI over the Agent Client Protocol.', enabled: false, acp: true },
      { id: 'claude-acp', name: 'Claude (ACP)', color: '#E8A87C', model: 'npx @agentclientprotocol/claude-agent-acp', tools: 6, desc: 'Claude Code over the Agent Client Protocol.', enabled: false, acp: true },
      { id: 'gemini', name: 'Gemini CLI', color: '#6C8EF5', model: 'gemini', tools: 5, desc: 'Google CLI — very large-context refactors.', enabled: true, resumeCmd: 'gemini --resume {id}', resumeFallbackCmd: 'gemini --resume latest', probe: 'gemini' },
      { id: 'agy', name: 'Antigravity', color: '#4285F4', model: 'agy', tools: 6, desc: 'Google Antigravity CLI (agy). Sign in once by running agy.', enabled: true, resumeCmd: 'agy --conversation {id}', resumeFallbackCmd: 'agy --continue' },
      { id: 'omp', name: 'Oh My Pi', color: '#F472B6', model: 'omp', tools: 6, desc: 'Oh My Pi (omp): multi-provider terminal agent, bring your own models.', enabled: true, resumeCmd: 'omp --resume {id}', resumeFallbackCmd: 'omp --continue', probe: 'omp' },
      { id: 'pi', name: 'Pi', color: '#A78BFA', model: 'pi', tools: 6, desc: 'Pi coding agent: a minimal terminal harness for any model. GUI threads use the pi-acp adapter.', enabled: true, resumeFallbackCmd: 'pi --continue' },
      // DeepSeek's official coding-agent path is Claude Code against DeepSeek's
      // Anthropic-compatible endpoint (api-docs.deepseek.com, Claude Code
      // integration). The token reads DEEPSEEK_API_KEY from the login shell
      // unless the user pastes a key in place of the reference.
      {
        id: 'deepseek', name: 'DeepSeek', color: '#4D6BFE', model: 'claude', tools: 6,
        desc: 'Claude Code on DeepSeek models. Set DEEPSEEK_API_KEY in your shell profile, or paste the key into this type\'s env.',
        enabled: true, resumeCmd: 'claude --resume {id}', resumeFallbackCmd: 'claude --continue', probe: 'claude',
        env: [
          'ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic',
          'ANTHROPIC_AUTH_TOKEN=$DEEPSEEK_API_KEY',
          'ANTHROPIC_MODEL=deepseek-flash[1m]',
          'ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-flash[1m]',
          'ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-flash[1m]',
          'ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-flash',
          'CLAUDE_CODE_SUBAGENT_MODEL=deepseek-flash',
          'CLAUDE_CODE_AUTO_COMPACT_WINDOW=786432',
        ].join('\n'),
      },
      { id: 'aider', name: 'Aider', color: '#C77DFF', model: 'aider', tools: 6, desc: 'Pair-programming CLI — git-native diffs.', enabled: true, resumeCmd: 'aider --restore-chat-history' },
      { id: 'cursor', name: 'Cursor Agent', color: 'var(--mut2)', model: 'cursor-agent', tools: 4, desc: 'Background agent — repo-wide autonomous tasks.', enabled: false },
    ],
    mcpServers: [],
    skillRegistries: [
      { id: 'sr-anthropic', name: 'anthropic', url: 'https://github.com/anthropics/skills/tree/main/skills', enabled: true },
    ],
    chatAgentTypes: [
      { id: 'chat-claude', name: 'Claude', provider: 'anthropic', model: 'claude-sonnet-5', models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-8'], enabled: true, desc: 'Shares the Master Brain credentials unless a key is set.' },
      { id: 'chat-gpt', name: 'GPT', provider: 'openai', model: 'gpt-4o', models: ['gpt-4o', 'gpt-4o-mini', 'o4-mini'], enabled: false, desc: 'Needs an OpenAI API key.' },
      { id: 'chat-deepseek', name: 'DeepSeek', provider: 'deepseek', model: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-reasoner'], enabled: false, desc: 'Needs a DeepSeek API key.' },
      { id: 'chat-gemini', name: 'Gemini', provider: 'gemini', model: 'gemini-2.5-flash', models: ['gemini-2.5-flash', 'gemini-2.5-pro'], enabled: false, desc: 'Needs a Google AI Studio key.' },
    ],
    skills: [
      {
        id: 'skill-deep-research',
        name: 'deep-research',
        description: 'Multi-source research with fact-checking: search, read several sources, cross-check claims, cite everything.',
        body: 'Research the question in stages. 1) web_search 2-4 differently-phrased queries; collect candidate sources. 2) fetch_url the 3-6 most credible/diverse sources (primary sources > news > blogs; check dates). 3) Cross-check: a claim counts as established only when 2+ independent sources agree; note disagreements explicitly instead of averaging them away. 4) Answer with a short conclusion first, then the evidence, then a Sources list of the URLs actually used. Say clearly when something could not be verified.',
      },
      {
        id: 'skill-commit-style',
        name: 'clean-commits',
        description: 'House rules for writing commit messages and splitting commits.',
        body: 'When committing: imperative mood subject under 65 chars; body explains WHY, wrapped at 72; one logical change per commit — split refactors from behavior changes; never commit commented-out code or debug prints.',
      },
    ],
    settings: {
      autoRoute: true, approveDestructive: true, followMode: true,
      shell: 'zsh', defaultCwd: '',
      masterEnabled: false, masterModel: 'claude-sonnet-5', monitorModel: 'claude-haiku-4-5-20251001', apiKey: '',
      provider: 'anthropic', baseUrl: '',
      awsRegion: 'us-east-1', awsProfile: '', awsRefreshCmd: '', credCmd: '',
      runListMode: 'compact',
      registryUrl: 'https://raw.githubusercontent.com/xuancanh/yaam/main/registry/index.json',
      registries: [{ name: 'yaam', url: 'https://raw.githubusercontent.com/xuancanh/yaam/main/registry/index.json' }],
      pluginRegistries: [{ name: 'claude-plugins-official', url: 'https://github.com/anthropics/claude-plugins-official' }],
    },
    // Master's global tools — permissions here gate its tool executor.
    // Auto: act freely · Ask first: confirm in chat first · Approval/Off: blocked.
    toolsCatalog: [
      { id: 'launch_session', name: 'Launch session', desc: 'Master may spawn new CLI sessions.', perm: 'Auto', agents: 0 },
      { id: 'send_to_session', name: 'Send input', desc: 'Master may write to a session\'s terminal (per-session override in the session panel).', perm: 'Auto', agents: 0 },
      { id: 'stop_session', name: 'Stop session', desc: 'Master may kill running sessions.', perm: 'Ask first', agents: 0 },
      { id: 'answer_prompt', name: 'Answer prompts', desc: 'Master may answer a session\'s pending permission/menu prompt.', perm: 'Ask first', agents: 0 },
      { id: 'interrupt_session', name: 'Interrupt turn', desc: 'Master may interrupt a session\'s current turn without killing it.', perm: 'Ask first', agents: 0 },
      { id: 'create_schedule', name: 'Create schedule', desc: 'Master may add recurring cron schedules.', perm: 'Auto', agents: 0 },
      { id: 'add_task', name: 'Add board task', desc: 'Master may add cards to the task board.', perm: 'Auto', agents: 0 },
      { id: 'configure_setting', name: 'Change settings', desc: 'Master may change app settings from chat (never API keys).', perm: 'Auto', agents: 0 },
      { id: 'set_tool_permission', name: 'Change permissions', desc: 'Master may change its own tool permissions (but never grant Auto).', perm: 'Ask first', agents: 0 },
      { id: 'create_addon', name: 'Build addons', desc: 'Master may create custom tabs (sandboxed HTML addons).', perm: 'Auto', agents: 0 },
    ],
  }
}
