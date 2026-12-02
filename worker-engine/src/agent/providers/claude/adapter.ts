import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type SDKMessage, type Options as SdkOptions, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import {
  personalProviderCliExitError,
  personalProviderFailureShape,
} from "@/agent/provider-auth/failure-classifier.ts";
import {
  authorizeScriptedTurnSwap,
  scriptedTurnProcessEnv,
  scriptedTurnSandboxCommandAuthority,
} from "@/agent/provider-auth/scripted-turns.ts";
import { RUNTIME_PROXY_SESSION_ID_HEADER } from "@/runtime/runtime-wire.ts";
import { removeSandboxFiles } from "@/sandbox/bridge-transfer.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { withStoredServerProviderKeys } from "@/shared/server-provider-keys.ts";
import { AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED } from "@/shared/types/events.ts";
import type { DetachedCommand, SandboxHandle } from "../../../sandbox/backend.ts";
import { agentProcessEnvForAuth } from "../agent-env.ts";
import { createCliFirstEventMark, withCliFirstEventTiming } from "../cli-first-event-timing.ts";
import { type CliTurnHandle, createCliTurnHandle } from "../cli-turn.ts";
import { appendCliDiagnosticForAuth, customProxyAuth, customProxyClaudeEnv } from "../custom-proxy-env.ts";
import {
  agentFilesystemEnvironment,
  agentFilesystemSpawnCommand,
  agentFilesystemSpawnEnv,
} from "../filesystem-confinement.ts";
import { CLAUDE_AWESOMIC_ATTRIBUTION, gitCredentialEnvironment } from "../git-credential-env.ts";
import {
  createBoundedHostProcessStopper,
  createHostProcessTreeMark,
  HOST_PROCESS_GROUP_SPAWN,
  type HostProcessTreeMark,
  hostTerminationIndeterminate,
  signalHostProcessMarked,
  signalHostProcessTree,
} from "../host-process-lifecycle.ts";
import { withKeychainUnderlay } from "../keychain-underlay.ts";
import type { NormalizedEvent } from "../normalized-event.ts";
import {
  type AgentProvider,
  type AgentReasoningEffort,
  CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV,
  type ProviderRunOpts,
  type ProviderRunResult,
  resolveResumeFallbackPrompt,
} from "../provider.ts";
import {
  ProviderCliExitError,
  ProviderCliRunCollector,
  type ProviderCliRunDiagnostic,
} from "../provider-cli-run-diagnostics.ts";
import { createProviderOutput } from "../provider-output.ts";
import { ensureProviderStateDirectories, resolveProviderStatePaths } from "../provider-state-paths.ts";
import { bridgeInstalledRemoteMcpServers } from "../remote-mcp-bridge.ts";
import { inSandboxMcpServers, serializeClaudeSandboxMcpConfig } from "../sandbox-mcp.ts";
import { createClaudeEventMapState, mapClaudeMessage } from "./event-mapper.ts";
import { supportsClaudeEffortModel } from "./model-policy.ts";
import { sandboxAgentsForClaude } from "./sandbox-agents.ts";
import { buildThinShellCommand, CLAUDE_TOOL_TIME_LIMIT_ENV } from "./thin-core.ts";
import {
  CLAUDE_CONFINED_PERMISSION_HOOKS,
  CLAUDE_NATIVE_QUESTION_TOOL,
  CLAUDE_WRITE_TOOLS,
  createWorkspaceToolGuard,
  mapToolsForClaude,
} from "./tool-allowlist.ts";

export type ClaudeQueryFn = typeof sdkQuery;

const CLAUDE_WORKSPACE_PLANS_DIRECTORY = ".claude/plans";
export const CLAUDE_CODE_SYSTEM_PROMPT_PRESET = {
  type: "preset",
  preset: "claude_code",
} as const;
const CLAUDE_WORKSPACE_SETTINGS = {
  plansDirectory: CLAUDE_WORKSPACE_PLANS_DIRECTORY,
  showThinkingSummaries: true,
  attribution: CLAUDE_AWESOMIC_ATTRIBUTION,
};
// A second wall behind `tools: []` for the text-only talent brief: if a CLI build ever reads an empty tool
// list differently, the file, shell and web tools still stay denied.
const CLAUDE_HUMAN_BRIEFING_DISALLOWED_TOOLS = [
  ...CLAUDE_WRITE_TOOLS,
  "Read",
  "Glob",
  "Grep",
  "Bash",
  "WebFetch",
  "WebSearch",
  "Task",
] as const;

function claudeWorkspaceSettings(
  opts: Pick<ProviderRunOpts, "cwd" | "chatContextRoot" | "filesystemPolicy">,
): typeof CLAUDE_WORKSPACE_SETTINGS {
  const configDir = resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy).claudeConfigDir;
  if (!configDir) return CLAUDE_WORKSPACE_SETTINGS;
  return {
    plansDirectory: relative(opts.cwd, join(configDir, "plans")).split("\\").join("/"),
    showThinkingSummaries: true,
    attribution: CLAUDE_AWESOMIC_ATTRIBUTION,
  };
}

export const CLAUDE_THINKING_BUDGET_BY_EFFORT: Record<AgentReasoningEffort, number> = {
  low: 4_000,
  medium: 10_000,
  high: 16_000,
  xhigh: 32_000,
};

function claudeThinkingForModel(
  model: string,
  effort: AgentReasoningEffort | undefined,
): SdkOptions["thinking"] | undefined {
  if (supportsClaudeEffortModel(model)) return { type: "adaptive", display: "summarized" };
  if (!effort) return undefined;
  return { type: "enabled", budgetTokens: CLAUDE_THINKING_BUDGET_BY_EFFORT[effort], display: "summarized" };
}

function claudeDisallowedTools(opts: ProviderRunOpts): string[] {
  const tools = new Set(opts.disallowedTools ?? []);
  const profileTools =
    opts.executionProfile === "human_briefing"
      ? CLAUDE_HUMAN_BRIEFING_DISALLOWED_TOOLS
      : opts.permissionMode === "plan"
        ? CLAUDE_WRITE_TOOLS
        : [];
  for (const tool of profileTools) tools.add(tool);
  tools.add(CLAUDE_NATIVE_QUESTION_TOOL);
  return [...tools];
}

type HostChildProcess = Parameters<typeof createBoundedHostProcessStopper>[0];

/** A Node child as the provider-neutral host-process handle the stopper signals and awaits. */
function hostProcessFromChild(child: ChildProcess): HostChildProcess {
  const exited = new Promise<number>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode ?? 1);
    child.once("exit", (code) => resolve(code ?? 1));
    // A failed spawn never runs, so it never exits; any later error is not an exit.
    child.once("error", () => {
      if (child.pid === undefined) resolve(1);
    });
  });
  return {
    exited,
    get pid() {
      return child.pid;
    },
    kill: (signal?: number | NodeJS.Signals) => child.kill(signal),
  } as HostChildProcess;
}

function buildHostQueryOptions(
  opts: ProviderRunOpts,
  abortController: AbortController,
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  onHostSpawn?: (process: HostChildProcess, mark: HostProcessTreeMark) => void,
): SdkOptions {
  const model = opts.model ?? DEFAULT_MODEL_BY_PROVIDER.claude;
  const statePaths = resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy);
  ensureProviderStateDirectories(statePaths, "claude");
  const scriptedTurn = authorizeScriptedTurnSwap(opts.scriptedTurn, "claude");
  const stagingFakeCommand = scriptedTurn?.commandPath;
  const proxyAuth = customProxyAuth(opts.providerAuth);
  const hostProviderAuth = (() => {
    if (opts.providerAuth?.source !== "user_subscription") return opts.providerAuth;
    // The authorized scripted executable itself must prove the private token
    // file. Normal SDK turns still receive the token value at this boundary.
    if (scriptedTurn) return opts.providerAuth;
    const tokenFile = opts.providerAuth.providerEnv[CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV];
    if (!tokenFile) return opts.providerAuth;
    const token = readFileSync(tokenFile, "utf8");
    // Same rule as the sandbox shell: a CLI started without a token says "Not logged in".
    if (!token) throw new Error("Claude subscription auth token file is empty");
    const providerEnv: Record<string, string> = {
      ...opts.providerAuth.providerEnv,
      CLAUDE_CODE_OAUTH_TOKEN: token,
    };
    delete providerEnv[CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV];
    return { ...opts.providerAuth, providerEnv };
  })();
  const disallowedTools = claudeDisallowedTools(opts);
  const bridgedMcp = bridgeInstalledRemoteMcpServers(opts.mcpServers, opts.allowedTools ?? []);
  return {
    cwd: opts.cwd,
    model,
    effort: supportsClaudeEffortModel(model) ? opts.reasoningEffort : undefined,
    thinking: claudeThinkingForModel(model, opts.reasoningEffort),
    // Worker callers stop paused sessions before the adapter; this guard keeps direct/test callers safe.
    ...(typeof opts.maxBudgetUsd === "number" && Number.isFinite(opts.maxBudgetUsd) && opts.maxBudgetUsd > 0
      ? { maxBudgetUsd: opts.maxBudgetUsd }
      : {}),
    resume: opts.providerSessionId ?? undefined,
    systemPrompt: CLAUDE_CODE_SYSTEM_PROMPT_PRESET,
    settingSources: opts.settingSources ?? ["project"],
    settings: claudeWorkspaceSettings(opts),
    permissionMode: opts.permissionMode ?? "acceptEdits",
    allowedTools: mapToolsForClaude(opts.allowedTools),
    // Hard-deny file-mutating tools for a read-only Fusion proposer (plan
    // mode) so it proposes in text instead of building — the workspace
    // canUseTool guard only restricts PATHS, not write intent, so plan mode
    // alone would still let it write inside cwd. Mirrors the in-sandbox CLI
    // `--disallowedTools`, keeping read-only enforcement identical on both
    // runtime paths (no provider/path skew).
    // A talent brief is one text-only turn, so it gets no built-in tool at all. A deny-list missed the
    // tools newer CLIs add (ToolSearch, ExitPlanMode, Skill...), and calling one ended the one-turn
    // brief with no reply for the customer.
    ...(opts.executionProfile === "human_briefing" ? { tools: [] } : {}),
    disallowedTools,
    canUseTool: createWorkspaceToolGuard(opts.cwd),
    // The worker host sits outside the sandbox subnet deny, so installed remote
    // servers go through the pinned stdio proxy rather than a raw URL.
    mcpServers: bridgedMcp.mcpServers ?? {},
    skills: opts.skills,
    agents: opts.agents,
    env: withKeychainUnderlay(
      opts.keychainEnv,
      agentProcessEnvForAuth(sourceEnv, "claude", hostProviderAuth, {
        ...CLAUDE_TOOL_TIME_LIMIT_ENV,
        ...agentFilesystemEnvironment(opts.filesystemPolicy),
        ...gitCredentialEnvironment(opts.gitCredential),
        ...(scriptedTurn ? scriptedTurnProcessEnv(scriptedTurn) : {}),
        // The user's proxy replaces the platform key, which the auth-aware allowlist scrubs.
        ...(proxyAuth ? customProxyClaudeEnv(proxyAuth) : {}),
        ...(statePaths.claudeConfigDir ? { CLAUDE_CONFIG_DIR: statePaths.claudeConfigDir } : {}),
        // The SDK serializes mcpServers into CLI argv, so header values ride the
        // CLI env instead; Claude Code passes its env to stdio MCP children.
        ...Object.assign({}, ...Object.values(bridgedMcp.secretEnvByServer)),
      }),
    ),
    ...(stagingFakeCommand ? { pathToClaudeCodeExecutable: stagingFakeCommand } : {}),
    spawnClaudeCodeProcess(spawnOptions) {
      const runsStagingFake = Boolean(stagingFakeCommand && spawnOptions.command === stagingFakeCommand);
      const [command, ...args] = opts.filesystemPolicy
        ? agentFilesystemSpawnCommand(
            opts.filesystemPolicy,
            runsStagingFake ? process.execPath : spawnOptions.command,
            runsStagingFake ? [stagingFakeCommand as string, ...spawnOptions.args] : spawnOptions.args,
          )
        : [spawnOptions.command, ...spawnOptions.args];
      // Its own process group plus a mark every descendant inherits, so Stop
      // reaches the shells and servers Claude started (each Bash command runs in
      // its own session), not only the CLI. The SDK's forwarded signal (graceful
      // close) signals the tree too, in place of Node's leader-only `spawn({ signal })`.
      const mark = createHostProcessTreeMark();
      const child = spawn(command as string, args, {
        cwd: spawnOptions.cwd,
        env: agentFilesystemSpawnEnv(opts.filesystemPolicy, { ...spawnOptions.env, ...mark.env }),
        stdio: ["pipe", "pipe", "pipe"],
        ...HOST_PROCESS_GROUP_SPAWN,
      });
      const hostProcess = hostProcessFromChild(child);
      const onSignalAbort = () => {
        // The SDK's signal can fire after the CLI was reaped, when its pid may name another process.
        if (child.exitCode !== null || child.signalCode !== null) signalHostProcessMarked(mark);
        else signalHostProcessTree(hostProcess, "SIGTERM", mark);
      };
      if (spawnOptions.signal.aborted) onSignalAbort();
      else spawnOptions.signal.addEventListener("abort", onSignalAbort, { once: true });
      onHostSpawn?.(hostProcess, mark);
      return child;
    },
    includePartialMessages: true,
    abortController,
  };
}

/**
 * The in-sandbox claude CLI emits a result event of this exact shape when asked
 * to `--resume` a session it never persisted (e.g. a host-originated session id
 * after `use_sandbox` was flipped mid-chat). The CLI exits 0, so it must be
 * detected from the event — not the exit code — and the turn retried without
 * `--resume`.
 */
export function isResumeNotFoundResult(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as { type?: unknown; subtype?: unknown; errors?: unknown };
  if (m.type !== "result" || m.subtype !== "error_during_execution") return false;
  return (
    Array.isArray(m.errors) &&
    m.errors.some((e) => typeof e === "string" && e.includes("No conversation found with session ID"))
  );
}

const log = createLogger("claude-provider");

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Host-side sink for the in-sandbox claude CLI's stderr/non-JSON output on a
// non-zero exit. The failure reason (auth, an unsupported flag, a settings/prompt
// file the CLI can't open) otherwise dies with the child and the turn surfaces
// only an opaque "exited N" — the exact gap that hid the DO-droplet redirect bug.
// Mirrors the codex/opencode sandbox diagnostic loggers.
let sandboxDiagnosticLogger: (input: { exit_code: number; cwd: string; model: string; diagnostics: string }) => void = (
  input,
) => log.warn("claude CLI sandbox exited with diagnostics", input);

export function setSandboxDiagnosticLoggerForTest(
  logger: ((input: { exit_code: number; cwd: string; model: string; diagnostics: string }) => void) | null,
): void {
  sandboxDiagnosticLogger = logger ?? ((input) => log.warn("claude CLI sandbox exited with diagnostics", input));
}

const CLEAN_EXIT_DIAGNOSTICS_MESSAGE = "claude CLI sandbox produced diagnostics on a clean exit";

// Separate sink from the non-zero one above on purpose: that event means the
// process FAILED, and reusing it would report healthy turns as exits. A clean
// exit is not proof of a clean turn — the ambiguity fence below fires exactly
// when the CLI exited 0 without ever saying how the turn went, and whatever it
// wrote to stderr is then the only surviving explanation. Dropping it is what
// left the production `skill` tool failures with no evidence of what refused.
let sandboxCleanExitDiagnosticLogger: (input: { cwd: string; model: string; diagnostics: string }) => void = (input) =>
  log.warn(CLEAN_EXIT_DIAGNOSTICS_MESSAGE, input);

export function setSandboxCleanExitDiagnosticLoggerForTest(
  logger: ((input: { cwd: string; model: string; diagnostics: string }) => void) | null,
): void {
  sandboxCleanExitDiagnosticLogger = logger ?? ((input) => log.warn(CLEAN_EXIT_DIAGNOSTICS_MESSAGE, input));
}

/** Silent when there is nothing to say: the vast majority of clean turns emit no diagnostics. */
function logSandboxClaudeCleanExitDiagnostics(input: { diagnostics: string; cwd: string; model: string }): void {
  if (!input.diagnostics) return;
  sandboxCleanExitDiagnosticLogger({ cwd: input.cwd, model: input.model, diagnostics: input.diagnostics });
}

/**
 * The CLI's own `result` record is the ONLY thing on this lane that maps to a
 * terminal event (`mapResultMessage` in event-mapper.ts). A clean exit without
 * one means the stream ended before the CLI said how the turn went, so Studio
 * cannot know whether the text above is a finished answer or a truncated one —
 * and a turn that reaches `loop.ts` carrying no terminal event at all settles as
 * `not_settled`, which the worker renders as the ordinary idle end of a turn.
 *
 * Same direction as codex's incomplete-completion fence and cursor's terminal
 * ambiguity fence: never assert a completion the CLI did not author. Recoverable
 * because nothing here says the work failed, only that its outcome is unproven.
 */
export const CLAUDE_TERMINAL_AMBIGUITY_MESSAGE =
  "Claude ended this turn without reporting its own result, so the outcome above cannot be confirmed. The turn can be retried safely.";

function finalizeSandboxClaudeExit(input: {
  exitCode: number;
  diagnostics: string;
  cwd: string;
  model: string;
  stderrBytes: number;
  stdoutBytes: number;
  cmdId: string | null;
  sandboxName: string | null;
  startedAt: number;
  /** Set when the CLI's own terminal record arrived before the non-zero exit. */
  terminalOutcome?: "success" | "fail";
  onCliDiagnostic?: ProviderRunOpts["onCliDiagnostic"];
}): ProviderCliRunDiagnostic {
  const collector = new ProviderCliRunCollector({
    provider: "claude",
    runtime: "sandbox",
    model: input.model,
    sandboxName: input.sandboxName,
    startedAt: input.startedAt,
  });
  collector.stdoutBytes = input.stdoutBytes;
  collector.stderrBytes = input.stderrBytes;
  const entry =
    collector.finalizeAndEmit(
      {
        exit_code: input.exitCode,
        outcome: input.terminalOutcome ?? "fail",
        terminal_event: input.terminalOutcome ? "result" : "process_exit",
        diagnostics: input.diagnostics,
        cmd_id: input.cmdId,
        extras: { cwd: input.cwd },
      },
      input.onCliDiagnostic,
    ) ??
    collector.finalize({
      exit_code: input.exitCode,
      outcome: "fail",
      terminal_event: "process_exit",
      diagnostics: input.diagnostics,
      cmd_id: input.cmdId,
      extras: { cwd: input.cwd },
    });
  if (input.diagnostics) {
    sandboxDiagnosticLogger({
      exit_code: input.exitCode,
      cwd: input.cwd,
      model: input.model,
      diagnostics: input.diagnostics,
    });
  }
  return entry;
}

/**
 * Whether the sandbox CLI's own text deltas can reach the chat. Studio-funded
 * text already streams from the Anthropic broker (CLI deltas would repeat it
 * late), and a personal login's deltas are dropped by design
 * (`sanitizePersonalProviderEvent`), so only a team's own proxy, which no
 * broker taps, gains anything from them.
 */
export function sandboxCliTextDeltasReachChat(auth: ProviderRunOpts["providerAuth"]): boolean {
  return auth?.source === "custom_proxy";
}

export class ClaudeProvider implements AgentProvider {
  readonly id = "claude" as const;

  constructor(private readonly queryFn: ClaudeQueryFn = sdkQuery) {}

  run(opts: ProviderRunOpts): ProviderRunResult {
    // Sandboxed runs execute the Claude PROCESS inside the microVM (like codex),
    // reaching Anthropic only through the host /proxy/anthropic. The host SDK
    // path is for non-isolated runs.
    if (opts.sandbox) return this.runInSandbox(opts, opts.sandbox);
    return this.runOnHost(opts);
  }

  private runInSandbox(opts: ProviderRunOpts, sandbox: SandboxHandle): ProviderRunResult {
    const abortController = new AbortController();
    // The pending -> active detached handoff and the one bounded terminate live
    // in `cli-turn.ts`; this adapter keeps only what is claude-specific. One
    // handle per spawn attempt: the resume self-heal starts a fresh command, and
    // the previous one is always retired before the loop continues.
    let cliTurn: CliTurnHandle | null = null;
    // The spawn promise the handle's thunk produced, held here so the log loop
    // can stream from the command it resolves to. Nulled once it settles, so the
    // cleanup below can still tell "spawn in flight" from "nothing running".
    let pendingSpawn: Promise<DetachedCommand> | null = null;
    const abort = () => {
      // Aborting the controller is what reaches the handle: it listens on this
      // signal and runs its own bounded terminate.
      abortController.abort();
    };
    if (opts.abortSignal.aborted) abort();
    else opts.abortSignal.addEventListener("abort", abort, { once: true });

    const model = opts.model ?? DEFAULT_MODEL_BY_PROVIDER.claude;
    const disallowedTools = claudeDisallowedTools(opts);
    const cfg = loadConfigSafe();
    const baseUrl = `${cfg.sandboxProxyPublicBaseUrl ?? ""}/proxy/anthropic`;
    // The prompt / settings / agents / mcp temp files live INSIDE the workspace
    // cwd as ignored dotfiles and are referenced by a RELATIVE name, never an
    // absolute /tmp path. The DigitalOcean runner daemon re-roots absolute
    // writeFile paths under its own /workspace (`confined()`) but runs the CLI
    // with cwd=opts.cwd and does NOT confine argv, so a `/tmp/...` file written on
    // one side and read literally on the other diverge: the shell then can't open
    // the stdin redirect and dash exits 2 before claude ever starts (Vercel's
    // passthrough writeFile hid this — same absolute path both sides). A relative
    // name resolves against the command cwd on BOTH runtimes, exactly as the file
    // bridge does (file-bridge.ts). The dotfile prefix keeps them out of the pull
    // bridge and the host artifact tree (dotfiles are ignored there).
    const statePaths = resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy);
    const runtimeRoot = opts.chatContextRoot ?? opts.cwd;
    const runtimeName = (name: string) => relative(opts.cwd, join(runtimeRoot, name)).split("\\").join("/");
    const promptName = runtimeName(`.somic-claude-prompt-${crypto.randomUUID()}`);
    const settingsName = runtimeName(`.somic-claude-settings-${crypto.randomUUID()}.json`);
    const agentsName = runtimeName(`.somic-claude-agents-${crypto.randomUUID()}.json`);
    const promptPath = join(opts.cwd, promptName);
    const settingsPath = join(opts.cwd, settingsName);
    const agentsPath = join(opts.cwd, agentsName);
    // browser/quality/imagegen run in-sandbox (baked bundles); host-only MCPs
    // dropped. imagegen reaches OpenRouter through the host /proxy/openrouter
    // broker, so it needs the per-sandbox token + proxy base.
    const mcpServers = inSandboxMcpServers(opts.mcpServers, {
      cwd: opts.cwd,
      proxyToken: opts.sandboxProxyToken,
      proxyTokens: opts.sandboxProxyTokens,
      proxyBaseUrl: cfg.sandboxProxyPublicBaseUrl,
    });
    const sandboxAgents = sandboxAgentsForClaude(opts.agents, mcpServers);
    const mcpConfigName = runtimeName(`.somic-claude-mcp-${crypto.randomUUID()}.json`);
    const mcpConfigPath = join(opts.cwd, mcpConfigName);

    let cliSpawnStartedAt: number | null = null;
    // Observed at parse time, before a resume's init prelude is held back.
    const firstEvent = createCliFirstEventMark(opts);
    async function* events(): AsyncGenerator<NormalizedEvent> {
      // Issued together, so a runner sends each group as one batched round trip
      // (`RunnerRpcClient`) instead of one per call; the folders exist first.
      await Promise.all([
        sandbox.mkdir(opts.cwd).catch(() => {}),
        ...(opts.chatContextRoot ? [sandbox.mkdir(opts.chatContextRoot).catch(() => {})] : []),
      ]);
      const hasAgents = Boolean(sandboxAgents && Object.keys(sandboxAgents).length > 0);
      const hasMcp = Object.keys(mcpServers).length > 0;
      await Promise.all([
        // The prompt is fed via stdin from a temp dotfile (inside cwd, ignored by
        // the pull bridge) to avoid ARG_MAX on large seed prompts. Only the fixed
        // flags reach the shell — never the model-controlled prompt text.
        sandbox.writeFile(promptPath, Buffer.from(opts.prompt)),
        sandbox.writeFile(
          settingsPath,
          Buffer.from(JSON.stringify({ ...claudeWorkspaceSettings(opts), hooks: CLAUDE_CONFINED_PERMISSION_HOOKS })),
        ),
        ...(hasAgents ? [sandbox.writeFile(agentsPath, Buffer.from(JSON.stringify(sandboxAgents)))] : []),
        // Configure the in-sandbox MCP servers (if requested) via a temp config
        // file; --strict-mcp-config so only these are loaded.
        ...(hasMcp ? [sandbox.writeFile(mcpConfigPath, Buffer.from(serializeClaudeSandboxMcpConfig(mcpServers)))] : []),
      ]);

      try {
        // The in-sandbox CLI can only --resume a session it persisted itself. A
        // host-originated session id (use_sandbox flipped mid-chat) makes it emit a
        // "No conversation found" result and do nothing — at exit 0, so it must be
        // caught from the event, not the exit. Retry once WITHOUT --resume (the
        // buffering below makes this robust to whether init precedes the error).
        let useResume = Boolean(opts.providerSessionId);
        for (let attempt = 1; attempt <= 2; attempt++) {
          const eventMapState = createClaudeEventMapState();
          const flags = [
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--model",
            model,
            "--thinking-display",
            "summarized",
            // Relative name (not settingsPath): the CLI resolves it against its
            // cwd (=opts.cwd), matching where writeFile actually landed on both
            // the Vercel passthrough and the DO confined-cwd runtimes.
            "--settings",
            settingsName,
            // The microVM is the confinement boundary, so the agent runs fully
            // autonomously inside it — no interactive permission prompts.
            "--dangerously-skip-permissions",
          ];
          if (supportsClaudeEffortModel(model) && opts.reasoningEffort) flags.push("--effort", opts.reasoningEffort);
          if (sandboxCliTextDeltasReachChat(opts.providerAuth)) flags.push("--include-partial-messages");
          // Read-only Fusion proposers (the runner sets permissionMode `plan`)
          // must not write the shared artifact even though the run is autonomous.
          // `--disallowedTools` hard-denies the file-mutating tools under
          // skip-permissions, so the child proposes in text instead of
          // duplicating the full build the parent synthesizer writes — matching
          // the host SDK path's read-only restriction (§ Agent Fusion Pattern A).
          // A talent brief disables every built-in tool, like `tools: []` on the host SDK path. The flags
          // become one shell line, so the empty list has to be quoted to survive.
          if (opts.executionProfile === "human_briefing") flags.push("--tools", shellQuote(""));
          flags.push("--disallowedTools", disallowedTools.join(","));
          if (useResume && opts.providerSessionId) flags.push("--resume", opts.providerSessionId);
          if (hasMcp) flags.push("--mcp-config", mcpConfigName, "--strict-mcp-config");
          // Unlike the host SDK, the CLI does not receive programmatic agent
          // definitions through an options object. Pass the same definitions
          // explicitly so capability names such as `presenter` resolve inside
          // sandboxed production turns. With `-p` the pinned CLI
          // (SANDBOX_CLAUDE_VERSION 2.1.322, rechecked) reads `--agents` from a
          // file path (`claude --help`: "or with --print the path to a file that
          // ..."; recheck it before moving the pin), so the roster never becomes
          // an argument:
          // Linux refuses to start a program whose single argument reaches
          // 128 KiB, and a full roster is past that. The RELATIVE name resolves
          // against cwd=opts.cwd, like `--settings`, matching where writeFile
          // landed on the DO confined-cwd runtime (not an absolute /tmp path the
          // runner would re-root away).
          if (hasAgents) flags.push("--agents", agentsName);
          // Redirect stdin from the RELATIVE prompt name so the shell opens it in
          // the command cwd — an absolute /tmp path would be re-rooted away from
          // the file the runner actually wrote on a DO droplet (dash exit 2).
          const scriptedTurn = authorizeScriptedTurnSwap(opts.scriptedTurn, "claude");
          const stagingFakeCommand = scriptedTurn?.commandPath;
          const providerCommand = stagingFakeCommand ? `bun ${shellQuote(stagingFakeCommand)}` : "claude";
          const claudeTokenFile =
            opts.providerAuth?.source === "user_subscription"
              ? opts.providerAuth.providerEnv[CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV]
              : undefined;
          if (opts.providerAuth?.source === "user_subscription" && !claudeTokenFile) {
            throw new Error("Claude subscription auth token file is unavailable");
          }
          const providerInvocation = `${providerCommand} ${flags.join(" ")} < ${promptName}`;
          // `exec` so Stop's kill reaches the CLI, not a forked parent shell.
          const spawner = opts.providerProcessGeneration ?? sandbox;
          const commandAuthority = scriptedTurnSandboxCommandAuthority(scriptedTurn, opts.filesystemPolicy);
          const output = createProviderOutput({
            sandbox,
            filesystemPolicy: opts.filesystemPolicy,
            authority: commandAuthority,
            cwd: opts.cwd,
            provider: "claude",
          });
          const shellCmd = output.command(buildThinShellCommand(providerInvocation, claudeTokenFile));

          cliSpawnStartedAt ??= Date.now();
          const personalAuth = opts.providerAuth?.source === "user_subscription";
          const proxyAuth = customProxyAuth(opts.providerAuth);
          // One diagnostics seam per lane: proxy-token redaction lives in the append itself.
          const appendDiagnostic = (current: string, chunk: string) =>
            appendCliDiagnosticForAuth(current, chunk, opts.providerAuth);
          if (abortController.signal.aborted) return;
          // argv and env stay adapter-supplied — the handle only owns WHEN the
          // spawn happens and how it is terminated, never what it runs.
          const turn = createCliTurnHandle({
            spawn: () => {
              firstEvent.spawned();
              const started = spawner.runCommandDetached("sh", ["-lc", shellCmd], {
                cwd: opts.cwd,
                ...commandAuthority,
                env: withKeychainUnderlay(
                  opts.keychainEnv,
                  agentProcessEnvForAuth({}, "claude", opts.providerAuth, {
                    ...CLAUDE_TOOL_TIME_LIMIT_ENV,
                    ...agentFilesystemEnvironment(opts.filesystemPolicy),
                    ...gitCredentialEnvironment(opts.gitCredential),
                    ...(scriptedTurn ? scriptedTurnProcessEnv(scriptedTurn) : {}),
                    // A custom proxy takes the user's own base URL + bearer, with no
                    // Somic broker token and no runtime-session header.
                    ...(proxyAuth
                      ? customProxyClaudeEnv(proxyAuth)
                      : !personalAuth
                        ? {
                            ANTHROPIC_BASE_URL: baseUrl,
                            // The proxy token rides as a bearer auth token; the host
                            // swaps it for the platform key.
                            ANTHROPIC_AUTH_TOKEN: opts.sandboxProxyTokens?.llmAnthropic ?? opts.sandboxProxyToken ?? "",
                            ...(opts.sandboxProxyTokens?.sessionId
                              ? {
                                  ANTHROPIC_CUSTOM_HEADERS: `${RUNTIME_PROXY_SESSION_ID_HEADER}: ${opts.sandboxProxyTokens.sessionId}`,
                                }
                              : {}),
                          }
                        : {}),
                    // The native Vercel lane runs this command with `sudo: true`, so the
                    // CLI is root. Claude Code refuses `--dangerously-skip-permissions`
                    // under root/sudo unless the process declares it is already
                    // confined, and without that every sandbox turn dies ~1s in with
                    // exit 1, empty stdout, and only the refusal on stderr. The
                    // microVM/droplet IS the confinement boundary (see the flag above),
                    // so declare it here — this weakens nothing and gates nothing; it
                    // states the fact the CLI is asking about. It rides the explicit
                    // call-site allowlist, never a host `process.env` passthrough, so a
                    // host value can never decide it (and the host SDK lane, which is
                    // not confined, never receives it).
                    IS_SANDBOX: "1",
                    // Suppress non-inference egress (telemetry/update/error-reporting) — it
                    // would be refused by the deny-by-default firewall anyway.
                    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
                    // Claude Code disables Tool Search by default behind a custom
                    // ANTHROPIC_BASE_URL. The broker forwards tool_reference blocks,
                    // so opt in through the public switch instead of impersonating a
                    // first-party Anthropic base URL.
                    ENABLE_TOOL_SEARCH: "true",
                    DISABLE_TELEMETRY: "1",
                    DISABLE_AUTOUPDATER: "1",
                    DISABLE_ERROR_REPORTING: "1",
                    DISABLE_BUG_COMMAND: "1",
                    ...(statePaths.claudeConfigDir
                      ? {
                          CLAUDE_CONFIG_DIR: relative(opts.cwd, statePaths.claudeConfigDir).split("\\").join("/"),
                        }
                      : {}),
                  }),
                ),
              });
              pendingSpawn = started;
              return started;
            },
            signal: abortController.signal,
          });
          cliTurn = turn;
          const started = pendingSpawn;
          // The handle refuses to spawn an already-stopped turn, so a null here
          // means the CLI never ran.
          if (!started) return;
          const detached = await started;
          pendingSpawn = null;
          if (abortController.signal.aborted) {
            await turn.interrupt();
            return;
          }

          let buffer = "";
          let resumeNotFound = false;
          // Whether this attempt saw the CLI's own terminal record. Per attempt:
          // the resume self-heal starts a fresh command whose outcome is its own.
          let sawTerminal = false;
          let terminalFailed = false;
          // Bounded, redacted capture of the CLI's stderr + any non-JSON stdout,
          // logged host-side so the real failure (auth, an unsupported flag, a
          // settings/prompt file it can't open) is diagnosable instead of an
          // opaque "exited N" — or, on a clean exit, instead of nothing at all.
          let diagnostics = "";
          let stderrBytes = 0;
          let stdoutBytes = 0;
          // On the resume attempt the stale session may surface a "No conversation
          // found" result either alone OR after a leading system/init
          // (session.started). So we BUFFER prelude events (session.started /
          // progress) instead of yielding them: if the resume-not-found result then
          // arrives we discard the buffer and retry; the first real (non-prelude)
          // event proves the resume took, so we flush the buffer and stream live.
          // This makes the self-heal independent of CLI event ordering.
          let buffering = useResume;
          const buffered: NormalizedEvent[] = [];
          const isPrelude = (ev: NormalizedEvent): boolean => ev.type === "session.started" || ev.type === "progress";
          const drain = function* (line: string): Generator<NormalizedEvent> {
            const trimmed = line.trim();
            if (!trimmed) return;
            if (!trimmed.startsWith("{")) {
              // Non-JSON stdout (a CLI banner or a plain-text error) is not an
              // event — keep it as diagnostics rather than dropping it silently.
              diagnostics = appendDiagnostic(diagnostics, trimmed);
              return;
            }
            let raw: SDKMessage;
            try {
              raw = JSON.parse(trimmed) as SDKMessage;
            } catch {
              // A stray `{`-prefixed line that isn't valid JSON must not abort an
              // otherwise-successful turn — keep it as diagnostics.
              diagnostics = appendDiagnostic(diagnostics, trimmed);
              return;
            }
            if (buffering && isResumeNotFoundResult(raw)) {
              resumeNotFound = true;
              return;
            }
            for (const ev of mapClaudeMessage(raw, eventMapState)) {
              firstEvent.observe();
              if (buffering) {
                if (isPrelude(ev)) {
                  buffered.push(ev);
                  continue;
                }
                // A real event: the resume took — flush the prelude, stream live.
                buffering = false;
                yield* buffered.splice(0);
              }
              if (
                ev.type === "session.completed" ||
                ev.type === "session.error" ||
                ev.type === "session.budget_exceeded"
              ) {
                sawTerminal = true;
                terminalFailed = ev.type !== "session.completed";
              }
              yield ev;
            }
          };

          const detachedStream = output.follow(detached, { abortSignal: abortController.signal });
          for await (const chunk of detachedStream.logs()) {
            if (abortController.signal.aborted) {
              // The abort listener already started the terminate. Awaiting it
              // HERE as well as at the fence below would run two full bounded
              // sequences against the same command for one Stop, so the wait
              // lives at the fence alone.
              break;
            }
            if (chunk.stream !== "stdout") {
              // The CLI's real failure reason prints to STDERR (dropped by the old
              // `continue`). Capture it so a non-zero exit is diagnosable.
              stderrBytes += Buffer.byteLength(chunk.data, "utf8");
              diagnostics = appendDiagnostic(diagnostics, chunk.data);
              continue;
            }
            stdoutBytes += Buffer.byteLength(chunk.data, "utf8");
            buffer += chunk.data;
            let newline = buffer.indexOf("\n");
            while (newline >= 0) {
              const line = buffer.slice(0, newline);
              buffer = buffer.slice(newline + 1);
              yield* drain(line);
              newline = buffer.indexOf("\n");
            }
          }
          yield* drain(buffer);

          // Same fence for a stopped turn: a Stop whose terminate could not
          // confirm the exit leaves the command on the handle, and the exit
          // disposition below reads an exit code that will never arrive.
          //
          // `current()` only carries that meaning once `interrupt()` has
          // RESOLVED. The abort listener starts the terminate asynchronously, so
          // reading it unawaited is a latency race against the kill RPC, not a
          // state test: a Stop landing after log EOF but before the join reads a
          // normal exit would skip the whole disposition below and hide a
          // non-zero CLI failure that confirms a moment later.
          if (abortController.signal.aborted) {
            await turn.interrupt();
            if (turn.current()) return;
          }
          // The join is how this turn observes the command's own exit. When it
          // THROWS — a vanished sandbox is the live case, and its 410-shaped
          // error is what `queue/sandbox-stream-recovery.ts` matches on — the
          // command must still leave the handle, or the cleanup below runs a
          // fresh four-stage terminate against a sandbox that just reported
          // itself gone, delaying that envelope by the length of the sequence.
          //
          // Explicit, not `finally`: only a confirmed exit retires the command,
          // so an unconfirmed Stop still leaves it for the cleanup to re-terminate.
          let exitCode: number;
          try {
            ({ exitCode } = await detachedStream.wait());
          } catch (joinError) {
            turn.retire(detached);
            throw joinError;
          }
          turn.retire(detached);
          // Self-heal a stale-session resume by retrying once without it. The
          // failed resume only ever buffered prelude events (discarded here), so
          // there is no double output. Guard on abort (mirrors the throw below) so a
          // cancelled turn never spawns a second in-sandbox claude process.
          if (resumeNotFound && attempt === 1 && !abortController.signal.aborted) {
            buffered.length = 0;
            useResume = false;
            // The retry is a FRESH thread, so the minimal "continue" prompt would
            // reference context it lacks — rewrite the stdin prompt file with the
            // full standalone prompt (see ProviderRunOpts.loadResumeFallbackPrompt).
            await sandbox.writeFile(promptPath, Buffer.from(await resolveResumeFallbackPrompt(opts)));
            yield {
              type: "session.status",
              status: "running",
              event: AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED,
            };
            continue;
          }
          // Resume took (or no resume): flush any prelude still held back.
          yield* buffered.splice(0);
          // The CLI's own terminal record decides the turn; a non-zero exit
          // after it is only recorded.
          if (exitCode !== 0 && sawTerminal) {
            finalizeSandboxClaudeExit({
              exitCode,
              // Never a personal turn's text: its stderr can carry the user's own credentials.
              diagnostics: personalAuth ? "" : diagnostics,
              cwd: opts.cwd,
              model,
              stderrBytes,
              stdoutBytes,
              cmdId: detached.cmdId ?? null,
              sandboxName: sandbox.name ?? null,
              startedAt: cliSpawnStartedAt ?? Date.now(),
              terminalOutcome: terminalFailed ? "fail" : "success",
              onCliDiagnostic: opts.onCliDiagnostic,
            });
          } else if (exitCode !== 0 && !abortController.signal.aborted) {
            if (personalAuth) {
              // Never the text — a personal turn's stderr can carry the user's own
              // credentials in shapes the sandbox redactor does not know.
              log.warn("personal provider CLI exited", {
                exit_code: exitCode,
                model,
                ...personalProviderFailureShape(diagnostics),
              });
              throw personalProviderCliExitError(diagnostics, "claude");
            }
            const diag = finalizeSandboxClaudeExit({
              exitCode,
              diagnostics,
              cwd: opts.cwd,
              model,
              stderrBytes,
              stdoutBytes,
              cmdId: detached.cmdId ?? null,
              sandboxName: sandbox.name ?? null,
              startedAt: cliSpawnStartedAt ?? Date.now(),
              onCliDiagnostic: opts.onCliDiagnostic,
            });
            throw new ProviderCliExitError("claude CLI (sandbox)", diag);
          }
          // Exit 0 says the PROCESS ended cleanly, nothing about the TURN. Retain
          // whatever it wrote on the way out (this used to be dropped here), then
          // refuse to end a turn the CLI never reported on: with no terminal event
          // the loop settles `not_settled`, the worker writes the ordinary idle
          // status, and `agent-turn-execution.ts` never commits the deferred
          // assistant reply — the user is left with a turn that silently ends and
          // an answer that disappears on reload.
          if (personalAuth) {
            // Never the text, exactly as the non-zero branch above: a personal
            // turn's stderr can carry the user's own credentials in shapes the
            // sandbox redactor does not know. The shape still names what refused.
            if (diagnostics) {
              log.warn("personal provider CLI produced diagnostics on a clean exit", {
                model,
                ...personalProviderFailureShape(diagnostics),
              });
            }
          } else {
            logSandboxClaudeCleanExitDiagnostics({ diagnostics, cwd: opts.cwd, model });
          }
          if (!sawTerminal && !abortController.signal.aborted) {
            yield { type: "session.error", message: CLAUDE_TERMINAL_AMBIGUITY_MESSAGE, recoverable: true, model };
          }
          return;
        }
      } finally {
        if (cliTurn?.current() || pendingSpawn) {
          abortController.abort();
          await cliTurn?.interrupt();
        }
        pendingSpawn = null;
        await removeSandboxFiles(sandbox, [
          promptPath,
          settingsPath,
          ...(hasAgents ? [agentsPath] : []),
          ...(hasMcp ? [mcpConfigPath] : []),
        ]);
      }
    }

    return {
      events: events(),
      async interrupt() {
        abortController.abort();
        await cliTurn?.interrupt();
      },
    };
  }

  private runOnHost(opts: ProviderRunOpts): ProviderRunResult {
    const abortController = new AbortController();
    // Stop ends every Claude CLI this turn spawned with its whole process group:
    // SIGTERM, bounded wait, SIGKILL, then whatever of the group outlived it.
    const hostStoppers: Array<() => Promise<void>> = [];
    // Each stopper is memoized, so a repeat call only adds CLIs spawned since.
    const stopHostProcesses = async () => {
      try {
        await Promise.all(hostStoppers.map((stop) => stop()));
      } catch (error) {
        throw hostTerminationIndeterminate(error);
      }
    };
    abortController.signal.addEventListener("abort", () => void stopHostProcesses().catch(() => undefined), {
      once: true,
    });
    if (opts.abortSignal.aborted) abortController.abort();
    opts.abortSignal.addEventListener("abort", () => abortController.abort(), { once: true });

    // The Claude Agent SDK spawns its native binary with `cwd` and only chdir's
    // into it — it never creates the directory. Re-assert it synchronously right
    // before the spawn (no-op when it already exists).
    mkdirSync(opts.cwd, { recursive: true });

    const cliSpawnStartedAt = Date.now();
    const stream = this.queryFn({
      prompt: opts.prompt,
      // A key saved in Settings rides the same allowlist and auth scrubs as the env key.
      options: buildHostQueryOptions(opts, abortController, withStoredServerProviderKeys(), (hostProcess, mark) => {
        const stop = createBoundedHostProcessStopper(hostProcess, "Claude", { mark });
        hostStoppers.push(stop);
        // Spawned after Stop (a resume retry): it goes the moment it exists.
        if (abortController.signal.aborted) void stop().catch(() => undefined);
      }),
    });

    async function* events() {
      const eventMapState = createClaudeEventMapState();
      let sawResult = false;
      try {
        for await (const msg of stream as AsyncIterable<SDKMessage>) {
          if (msg.type === "result") sawResult = true;
          for (const ev of mapClaudeMessage(msg, eventMapState)) yield ev;
        }
      } catch (error) {
        // A delivered `result` decides the turn; an SDK error after it (the
        // native process exiting non-zero on the way out) is only recorded.
        if (!sawResult || abortController.signal.aborted) throw error;
        // The shape only: SDK error text can quote provider stderr.
        log.info("claude SDK stream failed after its result", {
          error_name: error instanceof Error ? error.name : typeof error,
        });
      } finally {
        // A stopped turn settles only after its process group is confirmed
        // gone; an unconfirmed kill surfaces as indeterminate, not interrupted.
        if (abortController.signal.aborted) await stopHostProcesses();
      }
    }

    return {
      events: withCliFirstEventTiming(events(), opts, () => cliSpawnStartedAt),
      async interrupt() {
        abortController.abort();
        await stream.interrupt?.().catch(() => undefined);
        // Settle only once the CLI and everything it started are confirmed gone.
        await stopHostProcesses();
      },
    };
  }
}
