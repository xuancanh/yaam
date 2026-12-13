# Desktop coding tools and phone handoff

12 December 2026 · Follow-up to the [desktop UX study](desktop-coding-ux.md) · [Current YAAM behavior](../desktop-coding.md)

**Recommendation. Make it easy to verify a change and give the right agent a correction.** Start with an editable prompt that carries evidence from a file, diff, failed check or screenshot. Next, make the available tools and permissions clear for that session. Then add preview verification and pull request checks. A developer should be able to leave the desk during a run, answer a specific question on the phone, and come back to the same review draft.

## Scope and method

I compared the published workflows and interface examples with YAAM's session, Git, preview and companion code. The earlier study covers visual hierarchy and launch design. This pass follows a concrete task through tool selection, interruption, verification, review and handoff. Product capabilities below come from first-party material. The UX implications and priorities are my assessment. I did not operate all the competing apps or time their workflows. Product layouts, permissions and availability vary by version, account, host and provider.

## What a developer can actually do

| Surface | Interaction worth learning from | Implication for YAAM |
| --- | --- | --- |
| Claude Desktop · Code | [The prompt box](https://code.claude.com/docs/en/desktop#use-the-prompt-box) accepts a correction while a tool runs. The next opportunity to act on it comes after the current action. The add menu collects attachments, skills, connectors and plugins. [Permission modes](https://code.claude.com/docs/en/desktop#choose-a-permission-mode) make the execution policy visible. | A user typing “stop changing the schema” needs to know *when* the correction takes effect. Label **Queue**, **Steer** and **Stop turn** separately. Only offer steering when the agent confirms support. |
| Claude Desktop · verification | [Preview](https://code.claude.com/docs/en/desktop#preview-your-app) covers server startup, logs, API checks and browser inspection. [Review and PR monitoring](https://code.claude.com/docs/en/desktop#monitor-pull-request-status) extend to review comments, CI fixes and opt-in merge. [Panes](https://claude.com/resources/articles/claude-code-desktop-redesign) keep work visible while switching tasks. | Keep the preview or diff next to the conversation. Show the exact test, result, revision and time. Make each remote write a distinct choice. A finished turn alone gives no evidence that the app works. |
| ChatGPT Desktop · Codex | [Review](https://learn.chatgpt.com/docs/code-review?surface=app) groups PRs by assignment, combines discussions and checks, and lets the user prepare a prompt from a failing check before sending it. [Browser](https://learn.chatgpt.com/docs/browser?surface=app) supports visual comments and takeover in supported environments. [Desktop migration](https://help.openai.com/en/articles/20001276-moving-to-the-new-chatgpt-desktop-app) explains the product surfaces. | Bring a failed check into the composer with a clear repository and commit. Distinguish a private suggestion, a message sent to a local agent and a published review. |
| T3 Code | The [composer](https://t3.codes/docs/composer) combines attachments, thread and PR references, steering and queues. [Line comments](https://t3.codes/docs/diffs) and [browser selections and recordings](https://t3.codes/docs/browser) become inspectable context. [Tools](https://t3.codes/docs/tools) can be configured on the environment and reach supported providers. | One editable draft reduces copying between panes. Keep the path, line range, origin and revision on each attachment. Make a stale selection easy to locate and repair. |
| T3 Code · integration | [ACP providers](https://t3.codes/docs/providers-acp) include managed installs and v2 negotiation with v1 fallback. [Codex](https://t3.codes/docs/providers-codex) has a distinct connection. [Delegation](https://t3.codes/docs/subagents) distinguishes provider children from work delegated by the host. | Track capabilities per live connection. A process starting successfully says little about steering, tools or resuming. Label the owner of each child and its permissions. |
| DeepSeek Harness | The [web profile](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/web-app/README.md) exposes presets, a team tree and shared tasks. The [ACP profile](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/acp-app/README.md) exposes model and reasoning choices, MCP declarations and resume without replay. | Preserve YAAM's transcript on resume. A provider's own team UI does not imply a client can inspect every child through ACP. Link known children to Board tasks only when their identity is explicit. |
| Zed | [Parallel agents](https://zed.dev/docs/ai/parallel-agents) group threads and worktrees under projects. The [agent panel](https://zed.dev/docs/ai/agent-panel) puts isolation next to the active thread. | Show which sessions touch the same checkout before the second writer starts. Preserve the grouping after switching to an isolated worktree. |

## The phone changes the design

[Claude Remote Control](https://code.claude.com/docs/en/remote-control) keeps local execution on the host and synchronizes the conversation and child progress. [Codex Remote](https://help.openai.com/en/articles/6825453-chatgpt-release-notes) describes device-to-host QR pairing, starting and continuing work, and approvals. [T3 remote access](https://t3.codes/docs/remote-access) connects the client to the environment. Its [browser](https://t3.codes/docs/browser) can stream a host browser to mobile. These are different levels of access. Authorizing a prompt is a smaller operation than exposing a browser with a signed-in site.

For YAAM the first mobile job is **unblock a run with enough context to make a sound decision**. The lock screen should identify the session without revealing the command. The tap should open the current conversation with the working folder, requested operation and one-time choices. A prior notification can be stale. If someone acted on desktop, the host must reject a late response. The second job is **inspect and respond**. Keep Files and Changes close to the conversation, preserve a local draft during a network loss and never silently replay a permission.

## Gap analysis and recommended order

The existing [GUI pane](../../app/src/domains/session/GuiPane.tsx) covers the initial conversation. The desktop app also has Master, Chat, Board, schedules, addons and MCP settings. An installed integration in one of those surfaces does not automatically become a tool in a separate coding process.

| Priority | At the initial audit | Proposed deliverable and proof |
| --- | --- | --- |
| P0 · Mobile continuity | This pass adds watched conversation history, plan and tool status, current one-time permissions, follow-up, interrupt, resume and existing read-only file and change views. CLI keeps Terminal and Flow. | Test real iOS and Android sleep, reconnect, two devices and long approvals. A late answer changes nothing. A failed send keeps its draft. A GUI session never requests a terminal resize. |
| P1 · Context and feedback | Desktop file references are text. Review comments already validate lines. Phone photos are uploaded path references. | Add a shared draft with removable context items from files, ranges, screenshots, test output and other threads. Show what will be sent and which agent receives it. Check stale ranges and block unavailable attachments. Preserve the draft when switching devices through an explicit handoff. |
| P1 · Agent controls and tools | YAAM can pick advertised models, queue follow-ups and cancel. ACP v1 launches with the agent's own tools. YAAM does not forward its MCP configuration. | Show active model, reasoning effort, permission mode, sandbox and available tools separately. Start with advertised configuration and explicit per-project MCP opt-in. Keep credentials on the host. Test unsupported capabilities, revoked grants, resume and failures during a turn. |
| P2 · Verify the result | [Preview](../../app/src-tauri/src/domains/preview.rs) opens an existing loopback server. The user still starts it and describes visual problems by hand. | Add named run targets, explicit start and stop, logs, status and viewport presets. Attach a selected region or sanitized screenshot to a draft. Show which worktree owns the server. Keep preview content isolated from desktop privileges. Phone gets a redacted still on request first. |
| P2 · Review through CI | [Git workbench](../../app/src/domains/session/GitPanel.tsx) covers local changes and Git actions. The Board already coordinates task review. | Link a PR and read checks against its head SHA. Prepare feedback from selected failures. Recheck the SHA before sending. Keep posting, pushing and merging behind separate explicit actions. |
| P3 · Parallel work and recovery | Work has groups, isolated worktrees, an attention jump and return path. Provider support varies for child activity, discovery and resume. | Add a project view of blocked, running and reviewable sessions with the last verified result. Show real child lifecycles. Extend protocol support against conformance fixtures. Offer phone launch only from preapproved project and agent combinations. |

## Implementation follow-up

The [usage and verification guide](../desktop-coding.md) describes the implemented workflows. The observations above capture the starting point.

| Area | Available in the working tree | Remaining validation or follow-up |
| --- | --- | --- |
| Continuity | Watched conversation, exclusive one-time decisions confirmed after the native write, stop, resume, offline draft recovery, agent commands and explicit text handoff | Exercise sleep and notification delivery on paired physical devices. |
| Context | Project file search and drops, inspectable ranges, local skill attachments, tool output, peer messages, screenshot crop and redaction, and selected CI failures | Encrypted desktop copies are opt-in. Check restart recovery with the OS keychain and physical phone photos. |
| Controls | Direct Codex steering, capability-driven settings, reported context usage and [agent command discovery](https://agentclientprotocol.com/protocol/v1/slash-commands). ACP uses [configuration options](https://agentclientprotocol.com/protocol/v1/session-config-options), advertised [image input](https://agentclientprotocol.com/protocol/v1/content) and explicit MCP declarations at [session setup](https://agentclientprotocol.com/protocol/v1/session-setup). | A requested MCP server is not evidence that its tools loaded. Test provider-specific tool availability and additional adapters. |
| Verification | npm targets, live logs, isolated browser inspection, opt-in sharing, checks and confirmed GitHub publication | Hosted CI reads passed. Test publication with an authorized repository. Check preview bandwidth and revocation on physical devices. |
| Parallel work | Project grouping, child tool activity, command evidence, conversation branches, conflict checks and one-time or limited phone launches | A command exit alone cannot certify the checkout. Broader protocol and child lifecycle coverage need provider fixtures. |

The priorities below describe the sequence that informed the implementation.

## Original implementation priorities

1. **Finish reliability checks.** Run a packaged desktop and a paired physical phone through a real edit, approval, sleep, reconnect and resume. Validate native drops on a scaled display. Complete authenticated provider checks and verify sandbox enforcement in a spawned agent.
2. **Show tool availability.** Distinguish configured MCP servers, servers requested for the session and tools the provider has confirmed. Cover authentication failures, revocation and resume. Keep host credentials out of mobile snapshots.
3. **Make browser feedback actionable.** Start with capture and annotated selection inside the isolated preview. Keep the resulting attachment editable. Scope console and network inspection separately from permission to operate the page.
4. **Improve change attribution.** Capture a per-turn baseline, flag overlapping edits and tie test results to the revision tested. Establish provenance before adding rollback.
5. **Extend parallel and mobile review.** Track delegated work through completion and link it to Board acceptance criteria. Add phone line comments and review of verification results before considering live browser access.

## How to compare the next build

Use a disposable repository, the same agent version and the same seeded task in each product. Record unsupported operations separately. Compare on the same network and host. Report completion, wrong-target actions, taps, time and lost drafts for each trial. No comparative scores have been measured yet.

1. Ask an agent to fix a narrow-screen layout. Redirect it during a test run. Record when the correction takes effect and whether the running command is interrupted.
2. Attach a failed assertion and a selected UI region. Reopen the draft after reviewing another session. Check that both attachments still identify the right checkout.
3. Leave a line comment in session A. Answer session B on the phone while a second device resolves B first. Return to A. Check for duplicate grants, a lost draft or feedback sent to changed code.
4. Sleep the phone, resume after the connection drops and try a multiline reply. Verify the conversation and host agree on exactly one accepted prompt. Separately test an ambiguous timeout where the host may have received it.
5. Associate a failing PR check with a fix. Change the branch head before review. Check whether the UI warns that the evidence is stale and prevents accidental publication.
