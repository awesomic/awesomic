# Provider Capability Formats

Phase 0 smoke scripts exercise these formats under Bun.

Verification status:

- Claude: verify by running `bun run smoke:claude`.
- Codex SDK API path: verify with `OPENAI_API_KEY` for provider session
  start, JSONL events, workspace write/read, resume, and a successful smoke MCP
  echo `tool_result`.
- Codex CLI fallback path: verify by running `bun run smoke:codex` under Bun
  when no Codex API key is present for cwd write/read, JSONL event mapping,
  resume, and a successful smoke MCP echo `tool_result`.

- Claude SDK package: `@anthropic-ai/claude-agent-sdk`, pinned in `worker-engine/package.json`.
- Claude runtime cwd: task workspace.
- Claude setting source: `settingSources: ["project"]`.
- Claude agents: canonical definitions from `src/agent/capabilities/agents/*.yaml`
  go through the SDK `agents` option on the host and the CLI `--agents` flag in a
  sandbox, given the path of a Studio dotfile that holds the JSON (in the chat
  context root, or the task workspace for a task-mode chat). The pinned CLI reads
  a file path under `-p`; a roster passed as argument text would hit Linux's
  128 KiB per-argument limit. Classic core only; the thin core builds its flags in
  `providers/claude/thin-core.ts` without `--agents`. Sandbox definitions are
  filtered to the per-run MCP config and rewrite host-only deploy output
  contracts to workspace writes. `.claude/agents/*.md`
  is not generated for the v2 runtime.
- Claude skills: `<capability-root>/.claude/skills/<name>/SKILL.md`; classic runtime
  config ships the full skill set on every turn.
- Claude MCP registration: host SDK `mcpServers`; sandbox CLI
  `--mcp-config --strict-mcp-config` with only runnable in-sandbox bundles.
- Codex SDK package: `@openai/codex-sdk`, pinned in `worker-engine/package.json`.
- Codex runtime cwd: `startThread({ workingDirectory, skipGitRepoCheck: true })`.
- Codex resume: `resumeThread(threadId, { workingDirectory, skipGitRepoCheck: true })`.
- Codex sandbox: `sandboxMode` resolves from `CODEX_SANDBOX_MODE`, defaults to
  `workspace-write` locally, and defaults to `danger-full-access` in Docker
  workers to avoid nested bubblewrap failures. `approvalPolicy: "never"`,
  `networkAccessEnabled: true`.
- Codex SDK config isolation: API-key runs set `CODEX_HOME` to the `codexHome` from `resolveProviderStatePaths` (`providers/provider-state-paths.ts`)
  so global user MCP servers/config do not leak into worker smokes or benchmarks.
- Codex MCP registration: SDK constructor `config.mcp_servers.<name>` because thread options do not expose an MCP field.
- Codex CLI command: `codex --cd <cwd> --sandbox <resolved-mode> --ask-for-approval never exec --json --ignore-user-config --ignore-rules --skip-git-repo-check ...`.
- Codex CLI resume: `codex ... exec resume ... <providerSessionId> <prompt>`.
- Codex CLI MCP registration: repeated `-c mcp_servers.<name>.*=...` overrides.
- Codex agents: `<capability-root>/.codex/agents/<name>.toml`, generated from the same
  canonical YAML as Claude's programmatic agents. Each file is a Codex agent role
  (`name`, `description`, `developer_instructions`, and `model` only for a deliberate
  pin). Codex (pinned `@openai/codex` 0.160) discovers roles only as `*.toml` in the
  `agents/` folder of a loaded config layer; in a project chat the capability root's
  `.codex` is CODEX_HOME (a personal-subscription turn swaps in a per-turn login
  home whose `agents/` and `sessions/` link back to it), so the files are the user
  layer's `agents/`, and
  `--ignore-user-config` empties that layer's `config.toml` but keeps its folder. The
  roles reach the model in the `spawn_agent` tool's `agent_type` list (a deferred
  multi-agent tool found through `tool_search`). Legacy task chats keep CODEX_HOME at
  `.somic-provider-state/codex`, so their `.codex/agents` sits in an untrusted
  project layer and does not load.
- Cursor agents: the pinned cursor-agent (`SANDBOX_CURSOR_AGENT_VERSION`) loads
  subagents only from the project's own `.cursor/agents/` and `.claude/agents/`
  (`*.md` with frontmatter), never from `.codex/agents/` or a home directory.
  Studio does not write into the user's project tree, so the Cursor root prompt
  carries the roster (`cursor-specialist-roster.ts`) and names each Codex role file
  as the specialist's brief.
- OpenCode agents: none; OpenCode receives no Studio specialist roster.
- Codex skills: `<capability-root>/.codex/skills/<name>/SKILL.md`; root prompts on every
  core (thin included) list the skill paths relative to the agent's cwd
  (`providerSkillPathFromCwd`), and generated Codex subagent files name their handbooks
  as `${SOMIC_AGENT_CAPABILITY_ROOT:-.}/.codex/skills/<name>/SKILL.md`. Neither form is a
  bare `./.codex/skills/...`, which does not open from a project folder.

`<capability-root>` is the chat context root when present, else the task workspace
(`sandbox/capabilities-seed.ts`). Canonical source lives under `worker-engine/src/agent/capabilities/`.
Regenerate provider trees with:

```bash
cd worker-engine
bun src/agent/subagents/bootstrap.ts
```

The classic runtime ships the full roster and skill set on every turn; MCP
servers attach per server-owned authorization, provider, and runtime delivery
(`runtime-config.ts`, `providers/sandbox-mcp.ts`). The model decides what to
invoke; thin Claude/Codex turns on Vercel skip this classic seed. There is no prompt classifier and the
capability context carries no prompt-derived input (see
`capabilities/__tests__/runtime-config.test.ts`).

The checked-in provider trees are kept for Codex parity, smoke testing, and
no-drift review.

Acceptance scripts:

```bash
cd worker-engine
bun run smoke:claude
bun run smoke:codex
```

Both scripts create a temporary task workspace, copy provider trees into it, register a stdio MCP echo server, require a real provider turn to write `index.html`, then resume the provider session/thread and edit that file again. They intentionally fail if the model does not create the file or if the MCP echo tool result is missing/erroring; there is no fallback marker write. The smoke echo tool is annotated read-only/idempotent so non-interactive Codex can execute it under `approvalPolicy: "never"`. `smoke:codex` uses the SDK API path when `CODEX_API_KEY` or `OPENAI_API_KEY` is present; otherwise it explicitly forces the local CLI fallback and prints that fact.
