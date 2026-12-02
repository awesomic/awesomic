import { existsSync } from "node:fs";
import { relative } from "node:path";
import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";
import { Codex, type CodexOptions } from "@openai/codex-sdk";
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
import {
  type CodexCliEntrypointResolver,
  defaultCodexCliEntrypoint,
  resolveCodexCliCommand,
} from "@/integrations/codex-cli-command.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { withStoredServerProviderKeys } from "@/shared/server-provider-keys.ts";
import type { DetachedCommand, SandboxHandle } from "../../../sandbox/backend.ts";
import { agentProcessEnv, agentProcessEnvForAuth } from "../agent-env.ts";
import { type CliTurnHandle, createCliTurnHandle } from "../cli-turn.ts";
import {
  appendCliDiagnosticForAuth,
  customProxyAuth,
  customProxyCodexEnv,
  redactCustomProxyDiagnostics,
} from "../custom-proxy-env.ts";
import {
  agentFilesystemEnvironment,
  agentFilesystemSpawnCommand,
  agentFilesystemSpawnEnv,
} from "../filesystem-confinement.ts";
import { gitCredentialEnvironment } from "../git-credential-env.ts";
import {
  createHostProcessTreeMark,
  HOST_PROCESS_GROUP_SPAWN,
  hostExitNotAcknowledgedMessage,
  hostTerminationIndeterminate,
  signalHostProcessGroupRemnants,
  signalHostProcessTree,
  sweepHostProcessMarked,
} from "../host-process-lifecycle.ts";
import { withKeychainUnderlay } from "../keychain-underlay.ts";
import type { NormalizedEvent } from "../normalized-event.ts";
import {
  type AgentProvider,
  type ProviderRunOpts,
  type ProviderRunResult,
  resolveResumeFallbackPrompt,
} from "../provider.ts";
import {
  ProviderCliExitError,
  ProviderCliRunCollector,
  type ProviderCliRunDiagnostic,
} from "../provider-cli-run-diagnostics.ts";
import { createProviderOutput, DetachedLogStreamError } from "../provider-output.ts";
import { ensureProviderStateDirectories, resolveProviderStatePaths } from "../provider-state-paths.ts";
import {
  allowedMcpToolNamesForServer,
  bridgeableRemoteMcpEntry,
  pinnedRemoteMcpStdioEntry,
  remoteMcpHeaderEnv,
  sandboxRemoteMcpEntry,
} from "../remote-mcp-bridge.ts";
import { appendSandboxCliDiagnostic } from "../sandbox-cli-diagnostics.ts";
import {
  INSTALLED_TOOL_MCP_SERVER_KEY_PATTERN,
  type InSandboxMcpOpts,
  inSandboxMcpDelivery,
  type SandboxMcpDrop,
} from "../sandbox-mcp.ts";
import { createCodexCliStdoutLines, reportCodexUnreadStdout } from "./cli-stdout-lines.ts";
import {
  type CodexCliTerminalEvent,
  createCodexCliTerminalState,
  hasCodexCliFinalAssistantMessage,
  observeCodexCliEvent,
} from "./cli-terminal-state.ts";
import { mapCodexJsonEvent } from "./event-mapper.ts";
import { personalCodexHomeLinksCommand, warnOnCodexHomeLinkFailures } from "./personal-sessions.ts";
import {
  hostCodexRolloutScriptRunner,
  readCodexRolloutContextTokens,
  sandboxCodexRolloutScriptRunner,
  withCodexContextObservation,
} from "./rollout-context.ts";
import {
  CODEX_FEATURES_CONFIG,
  CODEX_MCP_HEADER_SHELL_EXCLUDE,
  CODEX_MCP_TOOL_TIMEOUT_SEC,
  CODEX_SKILLS_CONFIG,
  type CodexCliSandboxMode,
  codexCliArgs,
  codexEnvCarriesMcpHeaders,
} from "./tool-config.ts";

type CodexSandboxMode = CodexCliSandboxMode;

const CODEX_SANDBOX_MODES: ReadonlySet<string> = new Set(["read-only", "workspace-write", "danger-full-access"]);
const DEFAULT_CODEX_SANDBOX_MODE: CodexSandboxMode = "workspace-write";
const DOCKER_CODEX_SANDBOX_MODE: CodexSandboxMode = "danger-full-access";
const LOCAL_CLI_INTERRUPT_TERM_GRACE_MS = 1_000;
// Codex 0.144 reads stdin even when the prompt is already a positional argument.
// Vercel detached commands expose stdin as an open non-TTY pipe, so the CLI waits
// after printing "Reading additional input from stdin...". A fixed shell program
// supplies immediate EOF while every dynamic command/argument remains untouched
// in argv (`"$@"`) rather than being interpolated into shell source.
const SANDBOX_CODEX_STDIN_CLOSED_SCRIPT = 'exec "$@" </dev/null';
const SANDBOX_CODEX_STDIN_CLOSED_ARGV0 = "codex-stdin-closed";
// Chars of prior stderr carried forward to detect the resume-not-found marker
// (~27 chars) even if a log chunk splits it. 64 > the marker, so any boundary
// split is caught regardless of the following chunk's size.
const RESUME_MARKER_CARRY_CHARS = 64;
const log = createLogger("codex-provider");

/**
 * The in-sandbox MCP subset Codex receives. Installed remote servers are kept
 * (Codex serves them natively, see `mapMcpServersForCodexSandbox`) unless the
 * turn approved none of their tools: Codex's `enabled_tools` is an allowlist,
 * and a server with nothing approved is withheld rather than trusting an empty
 * list. The loop asks this same function for the prompt's mounted keys.
 */
export function codexSandboxMcpDelivery(
  hostServers: NonNullable<ProviderRunOpts["mcpServers"]> | undefined,
  opts: InSandboxMcpOpts,
  allowedTools: readonly string[] = [],
): { mcpServers: NonNullable<ProviderRunOpts["mcpServers"]>; dropped: readonly SandboxMcpDrop[] } {
  const delivery = inSandboxMcpDelivery(hostServers, opts);
  const mcpServers = { ...delivery.mcpServers };
  const dropped = [...delivery.dropped];
  const mountedKeys = Object.keys(delivery.mcpServers);
  for (const name of mountedKeys) {
    if (!INSTALLED_TOOL_MCP_SERVER_KEY_PATTERN.test(name)) continue;
    if (allowedMcpToolNamesForServer(name, allowedTools, mountedKeys).length > 0) continue;
    delete mcpServers[name];
    dropped.push({ server: name, reason: "no_approved_tools" });
  }
  return { mcpServers, dropped };
}

/**
 * Codex config for a sandbox turn. The microVM has no host-side stdio proxy,
 * but the pinned Codex CLI (`SANDBOX_CODEX_VERSION`) speaks streamable HTTP
 * natively, so an installed remote server — and each host-served first-party
 * server (schedule, ask-user, skills) — becomes a `url` entry inside the VM —
 * the same network boundary, under the Vercel subnet deny, as every other
 * sandboxed provider. Header values ride the CLI env through
 * `env_http_headers` refs, and `enabled_tools` exposes only the turn's approved
 * tools (denied ones never are). Everything else maps as on the host.
 */
export function mapMcpServersForCodexSandbox(
  mcpServers: ClaudeSdkOptions["mcpServers"] | undefined,
  allowedTools: readonly string[] = [],
): { servers: Record<string, Record<string, unknown>> | null; env: Record<string, string> } {
  const local: Record<string, unknown> = {};
  const remote: Record<string, Record<string, unknown>> = {};
  const env: Record<string, string> = {};
  for (const [name, server] of Object.entries(mcpServers ?? {})) {
    const entry = sandboxRemoteMcpEntry(name, server);
    if (!entry) {
      local[name] = server;
      continue;
    }
    const { headerEnv, secretEnv } = remoteMcpHeaderEnv(name, entry.headers ?? {});
    Object.assign(env, secretEnv);
    remote[name] = {
      enabled: true,
      url: entry.url,
      enabled_tools: allowedMcpToolNamesForServer(name, allowedTools, Object.keys(mcpServers ?? {})),
      ...(Object.keys(headerEnv).length > 0 ? { env_http_headers: headerEnv } : {}),
    };
  }
  const mapped = mapMcpServersForCodex(local as ClaudeSdkOptions["mcpServers"], allowedTools);
  const servers = { ...(mapped.servers ?? {}), ...remote };
  return { servers: Object.keys(servers).length > 0 ? servers : null, env: { ...mapped.env, ...env } };
}

export interface CodexSandboxExitDiagnostic {
  exit_code: number;
  cwd: string;
  model: string;
  diagnostics: string;
  terminal_event: CodexCliTerminalEvent | null;
  has_final_assistant_message: boolean;
  resumed: boolean;
}

let sandboxDiagnosticLogger: (input: CodexSandboxExitDiagnostic) => void = (input) =>
  log.warn("codex CLI sandbox exited with diagnostics", { ...input });
let localDiagnosticLogger: (input: { exit_code: number; cwd: string; model: string; diagnostics: string }) => void = (
  input,
) => log.warn("codex CLI local exited with diagnostics", input);

export function setSandboxDiagnosticLoggerForTest(logger: ((input: CodexSandboxExitDiagnostic) => void) | null): void {
  sandboxDiagnosticLogger = logger ?? ((input) => log.warn("codex CLI sandbox exited with diagnostics", { ...input }));
}

export function setLocalDiagnosticLoggerForTest(
  logger: ((input: { exit_code: number; cwd: string; model: string; diagnostics: string }) => void) | null,
): void {
  localDiagnosticLogger = logger ?? ((input) => log.warn("codex CLI local exited with diagnostics", input));
}

/**
 * The in-sandbox codex CLI cannot `resume` a thread it never persisted (e.g. a
 * host-originated session id after use_sandbox was flipped mid-chat). It prints
 * this plain-text error (not a JSON event) and exits 1, so it must be detected
 * from the output text, then the turn retried without `resume`. Verified signal:
 * `Error: thread/resume: thread/resume failed: no rollout found for thread id …`.
 */
export function isCodexResumeNotFound(output: string): boolean {
  return /no rollout found for thread/i.test(output);
}

function finalizeSandboxCodexExit(input: {
  exitCode: number;
  diagnostics: string;
  cwd: string;
  model: string;
  stderrBytes: number;
  stdoutBytes: number;
  cmdId: string | null;
  sandboxName: string | null;
  startedAt: number;
  terminalEvent?: CodexCliTerminalEvent | null;
  hasFinalAssistantMessage?: boolean;
  resumed?: boolean;
  outcome?: "success" | "fail" | "incomplete_completion";
  onCliDiagnostic?: ProviderRunOpts["onCliDiagnostic"];
}): ProviderCliRunDiagnostic {
  const collector = new ProviderCliRunCollector({
    provider: "codex",
    runtime: "sandbox",
    model: input.model,
    sandboxName: input.sandboxName,
    startedAt: input.startedAt,
  });
  collector.stdoutBytes = input.stdoutBytes;
  collector.stderrBytes = input.stderrBytes;
  const terminalEvent = input.terminalEvent ?? "process_exit";
  const outcome = input.outcome ?? "fail";
  const extras = {
    cwd: input.cwd,
    ...(input.terminalEvent !== undefined ? { codex_terminal_event: input.terminalEvent } : {}),
    ...(input.hasFinalAssistantMessage !== undefined
      ? { has_final_assistant_message: input.hasFinalAssistantMessage }
      : {}),
    ...(input.resumed !== undefined ? { resumed: input.resumed } : {}),
  };
  const entry =
    collector.finalizeAndEmit(
      {
        exit_code: input.exitCode,
        outcome,
        terminal_event: typeof terminalEvent === "string" ? terminalEvent : "process_exit",
        diagnostics: input.diagnostics,
        cmd_id: input.cmdId,
        extras,
      },
      input.onCliDiagnostic,
    ) ??
    collector.finalize({
      exit_code: input.exitCode,
      outcome,
      terminal_event: typeof terminalEvent === "string" ? terminalEvent : "process_exit",
      diagnostics: input.diagnostics,
      cmd_id: input.cmdId,
      extras,
    });
  sandboxDiagnosticLogger({
    exit_code: input.exitCode,
    cwd: input.cwd,
    model: input.model,
    diagnostics: input.diagnostics,
    terminal_event: input.terminalEvent ?? null,
    has_final_assistant_message: input.hasFinalAssistantMessage ?? false,
    resumed: input.resumed ?? false,
  });
  return entry;
}

export const CODEX_INCOMPLETE_COMPLETION_MESSAGE =
  "Codex ended this turn without a final response after tool work. The completed tool results are preserved; start a new chat to continue safely.";

function attachSandboxStreamDiagnostics(error: DetachedLogStreamError, diagnostics: string): DetachedLogStreamError {
  if (diagnostics) error.message = `${error.message}\n\nSandbox diagnostics:\n${diagnostics}`;
  return error;
}

export interface CodexProviderOptions {
  codex?: Codex;
  codexOptions?: CodexOptions;
  codexCommand?: string;
  resolveCliEntrypoint?: CodexCliEntrypointResolver;
  forceCli?: boolean;
}

export class CodexProvider implements AgentProvider {
  readonly id = "codex" as const;
  private readonly injectedCodex: Codex | null;
  private readonly codexOptionsInput: CodexOptions | undefined;
  private readonly codexCommandOverride: string | undefined;
  private readonly resolveCliEntrypoint: CodexCliEntrypointResolver;
  private readonly forceCli: boolean;

  constructor(options: CodexProviderOptions = {}) {
    this.injectedCodex = options.codex ?? null;
    this.codexOptionsInput = options.codexOptions;
    this.codexCommandOverride = options.codexCommand ?? process.env.CODEX_COMMAND;
    this.resolveCliEntrypoint = options.resolveCliEntrypoint ?? defaultCodexCliEntrypoint;
    this.forceCli = options.forceCli ?? process.env.CODEX_USE_CLI_FALLBACK === "1";
  }

  /**
   * Normalized per read, not at boot: without an injected env the key comes from the
   * worker env plus a key saved in Settings, so a key saved after boot runs the next turn.
   */
  private get codexOptions(): CodexOptions {
    return normalizeCodexOptions(this.codexOptionsInput);
  }

  run(opts: ProviderRunOpts): ProviderRunResult {
    const model = opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex;
    if (opts.executionProfile === "human_briefing" && opts.sandbox) {
      throw new Error("RESTRICTED_EXECUTION_PROFILE_UNAVAILABLE: sandboxed Codex cannot nest a read-only sandbox");
    }
    if (opts.sandbox) {
      return this.runCli({ ...opts, model });
    }
    const testCliFallback = this.forceCli; // can't reach root cause because: this is the explicit adapter test seam.
    if (
      testCliFallback ||
      opts.providerAuth?.source === "user_subscription" ||
      opts.providerAuth?.source === "custom_proxy" ||
      opts.filesystemPolicy
    ) {
      // Personal Codex auth is file-backed and unsupported by the API-key SDK path;
      // a custom proxy is a CLI model-provider block, likewise SDK-unsupported.
      // Policy-bearing host turns require the CLI spawn seam so the trusted
      // native confinement launcher is the exact process boundary.
      return this.runCli({ ...opts, model });
    }
    const codexOptions = this.codexOptions;
    if (!hasCodexApiKey(codexOptions)) throw new Error(codexAccessErrorMessage());

    const abortController = new AbortController();
    if (opts.abortSignal.aborted) abortController.abort();
    opts.abortSignal.addEventListener("abort", () => abortController.abort(), { once: true });

    const sandboxMode = resolveCodexSandboxMode(opts.sandboxMode, codexOptions.env);
    const threadOptions = {
      workingDirectory: opts.cwd,
      skipGitRepoCheck: true,
      sandboxMode,
      approvalPolicy: "never" as const,
      model,
      modelReasoningEffort: opts.reasoningEffort,
      networkAccessEnabled: opts.executionProfile !== "human_briefing",
    };
    const codex =
      this.injectedCodex ??
      this.createCodex(opts.mcpServers, opts.allowedTools ?? [], opts.cwd, opts.chatContextRoot, opts.filesystemPolicy);
    const thread = opts.providerSessionId
      ? codex.resumeThread(opts.providerSessionId, threadOptions)
      : codex.startThread(threadOptions);

    async function* events(): AsyncGenerator<NormalizedEvent> {
      if (opts.providerSessionId) {
        yield { type: "session.started", provider: "codex", providerSessionId: opts.providerSessionId };
      }
      const turn = await thread.runStreamed(opts.prompt, { signal: abortController.signal });
      const terminalState = createCodexCliTerminalState();
      try {
        for await (const event of turn.events) {
          observeCodexCliEvent(terminalState, event);
          for (const mapped of mapCodexJsonEvent(event, { cwdPath: opts.cwd, model })) yield mapped;
        }
      } catch (error) {
        // The SDK throws when the CLI exits non-zero, even after `turn.completed`.
        // The turn's own terminal event decides it; the exit is only recorded.
        if (terminalState.terminalEvent === null || abortController.signal.aborted) throw error;
        log.info("codex SDK stream failed after its terminal event", {
          codex_terminal_event: terminalState.terminalEvent,
          error_name: error instanceof Error ? error.name : typeof error,
        });
      }
    }

    return {
      events: withCodexContextObservation(events(), (threadId) =>
        abortController.signal.aborted ? Promise.resolve(null) : readHostCodexContextTokens(opts, threadId),
      ),
      async interrupt() {
        abortController.abort();
      },
    };
  }

  private createCodex(
    mcpServers: ProviderRunOpts["mcpServers"],
    allowedTools: readonly string[],
    cwd: string,
    chatContextRoot?: string | null,
    filesystemPolicy?: ProviderRunOpts["filesystemPolicy"],
  ): Codex {
    const mappedMcp = mapMcpServersForCodex(mcpServers, allowedTools);
    const codexOptions = this.codexOptions;
    const workspaceOptions = codexOptionsForWorkspace(codexOptions, cwd, chatContextRoot, filesystemPolicy);
    return new Codex({
      ...workspaceOptions,
      env: {
        ...(workspaceOptions.env ?? {}),
        ...mappedMcp.env,
      },
      config: mergeCodexConfigFromMapped(codexOptions.config, mappedMcp),
    });
  }

  private runCli(opts: ProviderRunOpts): ProviderRunResult {
    if (opts.sandbox) {
      return this.runCliInSandbox(opts);
    }
    return this.runCliLocal(opts);
  }

  private runCliInSandbox(opts: ProviderRunOpts): ProviderRunResult {
    const sandbox = opts.sandbox;
    if (!sandbox) throw new Error("sandbox is required for sandboxed codex CLI execution");
    const sandboxHandle: SandboxHandle = sandbox;
    const abortController = new AbortController();
    // The pending -> active detached handoff and the one bounded terminate live
    // in `cli-turn.ts`; this adapter keeps only what is codex-specific. One
    // handle per spawn attempt: the self-heal retry starts a fresh command, and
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

    const scriptedTurn = authorizeScriptedTurnSwap(opts.scriptedTurn, "codex");
    const stagingFakeCommand = scriptedTurn?.commandPath;
    const command = stagingFakeCommand ? "bun" : (this.codexCommandOverride ?? "codex");
    const config = loadConfigSafe();
    const proxyBaseUrl = config.sandboxProxyPublicBaseUrl ?? "";
    const openaiBaseUrl = `${proxyBaseUrl}/proxy/openai`;
    // browser/quality/imagegen run in-sandbox (baked bundles); host-only MCPs
    // dropped. imagegen reaches OpenRouter through the host /proxy/openrouter
    // broker, so it needs the per-sandbox token + proxy base.
    const sandboxMcp = codexSandboxMcpDelivery(
      opts.mcpServers,
      {
        cwd: opts.cwd,
        proxyToken: opts.sandboxProxyToken,
        proxyTokens: opts.sandboxProxyTokens,
        proxyBaseUrl: config.sandboxProxyPublicBaseUrl,
      },
      opts.allowedTools ?? [],
    );
    if (sandboxMcp.dropped.length > 0) {
      log.warn("Codex sandbox omitted MCP servers", {
        session_id: opts.providerSessionId,
        dropped: sandboxMcp.dropped,
      });
    }
    const cliMcpServers = mapMcpServersForCodexSandbox(sandboxMcp.mcpServers, opts.allowedTools ?? []);
    const statePaths = resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy);
    // Keep Codex state out of the per-turn HOME for both workspace modes. The
    // CLI refuses to create its PATH helper aliases below a temporary root;
    // project chats already resolve to their durable external context, while
    // legacy task chats resolve to the task-owned `.codex-home`.
    const sandboxCodexHome = relative(opts.cwd, statePaths.codexHome).split("\\").join("/");

    async function* events(): AsyncGenerator<NormalizedEvent> {
      try {
        // The agent's workspace is the task `cwd_path` — the SAME absolute path on
        // the host and inside the sandbox (the file bridge mirrors it both ways).
        // codex runs with --cd there so its output lands where the bridge pulls it.
        // mkdir first: the bridge seeds it, but guard the empty-seed case so codex
        // never fails to chdir into a missing directory.
        await sandboxHandle.mkdir(opts.cwd).catch(() => {});
        await sandboxHandle.mkdir(statePaths.codexHome).catch(() => {});
        const model = opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex;
        // The in-sandbox codex can only `resume` a thread it persisted itself. A
        // host-originated session id (use_sandbox flipped mid-chat) makes it print
        // "no rollout found for thread" and exit 1 — caught from the output text and
        // retried once WITHOUT resume (a fresh in-sandbox thread).
        let useResume = Boolean(opts.providerSessionId);
        for (let attempt = 1; attempt <= 2; attempt++) {
          // On the self-heal retry the resume was dropped, so this is a FRESH thread
          // with none of the prior conversation. The minimal "continue under the rules
          // established earlier" prompt would then reference context that does not
          // exist — use the full standalone prompt so the fresh thread is complete.
          const selfHealingFresh = Boolean(opts.providerSessionId) && !useResume;
          const prompt = selfHealingFresh ? await resolveResumeFallbackPrompt(opts) : opts.prompt;
          const personalAuth = opts.providerAuth?.source === "user_subscription";
          const proxyAuth = customProxyAuth(opts.providerAuth);
          // One diagnostics seam per lane: proxy-token redaction lives in the append itself.
          const appendDiagnostic = (current: string, chunk: string) =>
            appendCliDiagnosticForAuth(current, chunk, opts.providerAuth);
          const args = codexCliArgs({
            // No `--cd`: argv crosses the runner boundary untranslated, so a host
            // path would make codex chdir to a directory that does not exist on a
            // DigitalOcean droplet (exit 1, "No such file or directory"). The
            // workspace location rides exclusively on the spawn cwd below, which
            // each backend resolves for its own runtime (runner-daemon `confined()`
            // on DO, microVM passthrough on Vercel) — same contract as OpenCode.
            cwd: null,
            // The Vercel microVM is itself the isolation boundary, so codex must NOT
            // nest its own bubblewrap/landlock sandbox inside it — that fails with
            // "No permissions to create a new namespace", exactly as it does inside
            // Docker (AGENTS.md § Conditional gotchas).
            sandboxMode: "danger-full-access",
            openaiBaseUrl: personalAuth || proxyAuth ? undefined : openaiBaseUrl,
            runtimeSessionId: personalAuth || proxyAuth ? undefined : opts.sandboxProxyTokens?.sessionId,
            customProxy: proxyAuth ? { baseUrl: proxyAuth.baseUrl } : undefined,
            prompt,
            providerSessionId: useResume ? opts.providerSessionId : null,
            model,
            reasoningEffort: opts.reasoningEffort,
            mcpServers: cliMcpServers.servers,
            mcpEnv: cliMcpServers.env,
          });
          const cliSpawnStartedAt = Date.now();
          // argv and env stay adapter-supplied — the handle only owns WHEN the
          // spawn happens and how it is terminated, never what it runs. It is
          // also the ONE abort gate for the spawn: a duplicate check here would
          // make the handle's refusal below unreachable dead code.
          const spawner = opts.providerProcessGeneration ?? sandboxHandle;
          const commandAuthority = scriptedTurnSandboxCommandAuthority(scriptedTurn, opts.filesystemPolicy);
          const output = createProviderOutput({
            sandbox: sandboxHandle,
            filesystemPolicy: opts.filesystemPolicy,
            authority: commandAuthority,
            cwd: opts.cwd,
            provider: "codex",
          });
          const turn = createCliTurnHandle({
            spawn: () => {
              const started = spawner.runCommandDetached(
                "sh",
                [
                  "-c",
                  output.command(
                    // Only a launch that runs as the chat links; a scripted turn runs on the root lane.
                    personalAuth && !scriptedTurn
                      ? `${personalCodexHomeLinksCommand(sandboxCodexHome)}\n${SANDBOX_CODEX_STDIN_CLOSED_SCRIPT}`
                      : SANDBOX_CODEX_STDIN_CLOSED_SCRIPT,
                  ),
                  SANDBOX_CODEX_STDIN_CLOSED_ARGV0,
                  command,
                  ...(stagingFakeCommand ? [stagingFakeCommand] : []),
                  ...args,
                ],
                {
                  cwd: opts.cwd,
                  ...commandAuthority,
                  env: withKeychainUnderlay(
                    opts.keychainEnv,
                    agentProcessEnvForAuth({}, "codex", opts.providerAuth, {
                      ...agentFilesystemEnvironment(opts.filesystemPolicy),
                      ...gitCredentialEnvironment(opts.gitCredential),
                      ...(scriptedTurn ? scriptedTurnProcessEnv(scriptedTurn) : {}),
                      // A custom proxy is addressed by the CLI provider block; only its token is env.
                      ...(proxyAuth
                        ? customProxyCodexEnv(proxyAuth)
                        : !personalAuth
                          ? {
                              OPENAI_BASE_URL: openaiBaseUrl,
                              OPENAI_API_KEY: opts.sandboxProxyTokens?.llmOpenai ?? opts.sandboxProxyToken ?? "",
                            }
                          : {}),
                      // Unrelated Studio browser/image tools keep their scoped broker.
                      SOMIC_PROXY_TOKEN: opts.sandboxProxyToken ?? "",
                      CODEX_HOME: sandboxCodexHome,
                      // Installed-app header values, referenced by `env_http_headers`.
                      ...cliMcpServers.env,
                    }),
                  ),
                },
              );
              pendingSpawn = started;
              return started;
            },
            signal: abortController.signal,
          });
          cliTurn = turn;
          // The handle refuses to spawn an already-stopped turn — including a
          // Stop that landed while the retry prompt above was being resolved —
          // so the thunk never ran and the CLI never started.
          const started = pendingSpawn;
          if (!started) return;
          const detached = await started;
          pendingSpawn = null;
          if (abortController.signal.aborted) {
            await turn.interrupt();
            return;
          }

          let buffer = "";
          let yielded = false;
          let resumeNotFound = false;
          let diagnostics = "";
          let streamDiagnostics = "";
          let stderrBytes = 0;
          let stdoutBytes = 0;
          const terminalState = createCodexCliTerminalState();
          const stdoutLines = createCodexCliStdoutLines();
          // Raw (unredacted, no `\n`-join) carry of the last stderr chars, used ONLY
          // to detect the resume-not-found marker even if it straddles log chunks.
          // `diagnostics` can't serve this: it trims+`\n`-joins each chunk, splitting
          // the marker. We test `carry + chunk` per chunk (not a sliced tail) so a
          // split is caught regardless of how large the following chunk is.
          let resumeStderrCarry = "";
          const drain = function* (line: string): Generator<NormalizedEvent> {
            const trimmed = line.trim();
            if (!trimmed) return;
            // Detect resume-not-found regardless of ordering (the marker is unambiguous
            // and only appears on a failed resume). The RETRY is still gated on
            // !yielded below, so we never re-run after real output streamed.
            if (useResume && isCodexResumeNotFound(trimmed)) {
              resumeNotFound = true;
              diagnostics = appendDiagnostic(diagnostics, trimmed);
              return;
            }
            const read = stdoutLines.read(trimmed);
            if (read.kind === "event") {
              observeCodexCliEvent(terminalState, read.raw);
              for (const event of mapCodexJsonEvent(read.raw, { cwdPath: opts.cwd, model })) {
                yielded = true;
                yield event;
              }
              return;
            }
            // A cut record carries project paths: it is only counted. Plain text
            // stays in the redacted failure diagnostics, as before.
            if (read.kind === "text") diagnostics = appendDiagnostic(diagnostics, trimmed);
          };

          const detachedStream = output.follow(detached, { abortSignal: abortController.signal });
          try {
            for await (const chunk of detachedStream.logs()) {
              if (abortController.signal.aborted) {
                // The abort listener already started the terminate. Awaiting it
                // HERE as well as at the fence below would run two full bounded
                // sequences against the same command for one Stop, so the wait
                // lives at the fence alone.
                break;
              }
              if (chunk.stream !== "stdout") {
                // codex prints the resume-not-found error to STDERR with an EMPTY stdout
                // (verified: `Error: thread/resume … no rollout found for thread id …`),
                // so the self-heal MUST detect it here — `drain` only sees stdout, which
                // is why a stale resume previously threw "exited 1" instead of retrying.
                // Test the new chunk joined to a small carry from the prior chunk, so a
                // marker split across the boundary is caught no matter the chunk sizes.
                stderrBytes += Buffer.byteLength(chunk.data, "utf8");
                if (personalAuth) {
                  warnOnCodexHomeLinkFailures(chunk.data, log.warn, { session_id: opts.providerSessionId });
                }
                if (useResume) {
                  const joined = resumeStderrCarry + chunk.data;
                  if (isCodexResumeNotFound(joined)) resumeNotFound = true;
                  resumeStderrCarry = joined.slice(-RESUME_MARKER_CARRY_CHARS);
                }
                diagnostics = appendDiagnostic(diagnostics, chunk.data);
                streamDiagnostics = appendDiagnostic(streamDiagnostics, chunk.data);
                continue;
              }
              stdoutBytes += Buffer.byteLength(chunk.data, "utf8");
              buffer += chunk.data;
              let newline = buffer.indexOf("\n");
              while (newline >= 0) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                yield* drain(line);
                newline = buffer.indexOf("\n");
              }
            }
            yield* drain(buffer.trim());

            // A Stop whose terminate could NOT confirm the exit leaves the
            // command on the handle, and the exit disposition below would then
            // await an exit code that never arrives.
            //
            // `current()` only carries that meaning once `interrupt()` has
            // RESOLVED. The abort listener starts the terminate asynchronously,
            // so reading it unawaited is a latency race against the kill RPC,
            // not a state test: a healthy command that confirms a moment later
            // would skip the whole disposition below — including the
            // incomplete-completion `session.error` a Stop at the very end of a
            // turn must still emit.
            if (abortController.signal.aborted) {
              await turn.interrupt();
              if (turn.current()) return;
            }
            // The join is how this turn observes the command's own exit. When it
            // THROWS — a vanished sandbox is the live case, and its 410-shaped
            // error is what `queue/sandbox-stream-recovery.ts` matches on — the
            // command must still leave the handle, or the outer cleanup runs a
            // fresh four-stage terminate against a sandbox that just reported
            // itself gone: two signals into a dead sandbox and ~2s of delay
            // before the error envelope reaches the recovery classifier.
            //
            // Explicit, not `finally`: only a confirmed exit retires the command.
            let exitCode: number;
            try {
              ({ exitCode } = await detachedStream.wait());
            } catch (joinError) {
              turn.retire(detached);
              throw joinError;
            }
            turn.retire(detached);
            reportCodexUnreadStdout(stdoutLines, {
              core: "classic",
              runtime: "sandbox",
              exit_code: exitCode,
              model,
              codex_terminal_event: terminalState.terminalEvent,
            });
            const hasFinalAssistantMessage = hasCodexCliFinalAssistantMessage(terminalState);
            const completedWithoutTerminalEvent = exitCode === 0 && terminalState.terminalEvent === null;
            const completedWithoutFinalAssistantMessage =
              terminalState.terminalEvent === "completed" && !hasFinalAssistantMessage;
            // codex emits nothing before the resume error, so !yielded holds — retry
            // once without resume. Guard on abort too (mirrors the throw below): if the
            // turn was cancelled mid-stderr, never spawn a second sandbox command that
            // would burn proxy-token/OpenAI quota on an already-dead turn.
            if (
              exitCode !== 0 &&
              !abortController.signal.aborted &&
              useResume &&
              !yielded &&
              resumeNotFound &&
              attempt === 1
            ) {
              useResume = false;
              continue;
            }
            if (exitCode !== 0 && !abortController.signal.aborted) {
              // A protocol terminal event can arrive before the outer CLI
              // process exits. `turn.completed` protects a delivered final
              // answer, while `turn.failed` already carries the provider's
              // structured failure. In either case, do not replace that
              // terminal event with a generic process-exit error or re-run a
              // turn whose tools may already have side effects.
              //
              // This is checked before the personal-auth exit below so a
              // personally funded turn keeps that structured failure too: its
              // funding decides how the exit may be REPORTED, never whether
              // the provider's own terminal event survives.
              if (terminalState.terminalEvent !== null) {
                if (personalAuth) {
                  // Never the text — see personalProviderFailureShape. The
                  // terminal event is a protocol enum ("completed"/"failed"),
                  // not provider prose, so recording it leaks nothing.
                  log.warn("personal provider CLI exited after a terminal event", {
                    exit_code: exitCode,
                    model,
                    codex_terminal_event: terminalState.terminalEvent,
                    has_final_assistant_message: hasFinalAssistantMessage,
                    resumed: useResume,
                    ...personalProviderFailureShape(diagnostics),
                  });
                } else {
                  finalizeSandboxCodexExit({
                    exitCode,
                    diagnostics,
                    cwd: opts.cwd,
                    model,
                    stderrBytes,
                    stdoutBytes,
                    cmdId: detached.cmdId ?? null,
                    sandboxName: sandboxHandle.name ?? null,
                    startedAt: cliSpawnStartedAt,
                    terminalEvent: terminalState.terminalEvent,
                    hasFinalAssistantMessage,
                    resumed: useResume,
                    // Same outcome as the thin core: the terminal event decides it.
                    outcome: terminalState.terminalEvent === "completed" ? "success" : "fail",
                    onCliDiagnostic: opts.onCliDiagnostic,
                  });
                }
                return;
              }
              if (personalAuth) {
                // Never the text — see personalProviderFailureShape.
                log.warn("personal provider CLI exited", {
                  exit_code: exitCode,
                  model,
                  ...personalProviderFailureShape(diagnostics),
                });
                throw personalProviderCliExitError(diagnostics, "codex");
              }
              const diag = finalizeSandboxCodexExit({
                exitCode,
                diagnostics,
                cwd: opts.cwd,
                model,
                stderrBytes,
                stdoutBytes,
                cmdId: detached.cmdId ?? null,
                sandboxName: sandboxHandle.name ?? null,
                startedAt: cliSpawnStartedAt,
                terminalEvent: terminalState.terminalEvent,
                hasFinalAssistantMessage,
                resumed: useResume,
                onCliDiagnostic: opts.onCliDiagnostic,
              });
              throw new ProviderCliExitError("codex CLI (sandbox)", diag);
            }
            if (completedWithoutTerminalEvent) {
              finalizeSandboxCodexExit({
                exitCode,
                diagnostics,
                cwd: opts.cwd,
                model,
                stderrBytes,
                stdoutBytes,
                cmdId: detached.cmdId ?? null,
                sandboxName: sandboxHandle.name ?? null,
                startedAt: cliSpawnStartedAt,
                terminalEvent: terminalState.terminalEvent,
                hasFinalAssistantMessage,
                resumed: useResume,
                outcome: "incomplete_completion",
                onCliDiagnostic: opts.onCliDiagnostic,
              });
              yield {
                type: "session.error",
                message: CODEX_INCOMPLETE_COMPLETION_MESSAGE,
                recoverable: true,
                model,
              };
              return;
            }
            // `turn.completed` is the CLI saying the turn is done; a turn that
            // ends on tool work without a closing sentence is still finished.
            if (completedWithoutFinalAssistantMessage) {
              log.info("codex CLI completed without a final assistant message", {
                cwd: opts.cwd,
                model,
                resumed: useResume,
              });
            }
            return;
          } catch (error) {
            if (!(error instanceof DetachedLogStreamError)) throw error;
            throw personalAuth ? error : attachSandboxStreamDiagnostics(error, streamDiagnostics);
          }
        }
      } finally {
        if (cliTurn?.current() || pendingSpawn) {
          abortController.abort();
          await cliTurn?.interrupt();
        }
        pendingSpawn = null;
      }
    }

    return {
      events: withCodexContextObservation(events(), (threadId) =>
        abortController.signal.aborted
          ? Promise.resolve(null)
          : readCodexRolloutContextTokens({
              run: sandboxCodexRolloutScriptRunner(sandboxHandle, {
                cwd: opts.cwd,
                filesystemPolicy: opts.filesystemPolicy,
              }),
              codexHome: statePaths.codexHome,
              threadId,
            }),
      ),
      async interrupt() {
        abortController.abort();
        await cliTurn?.interrupt();
      },
    };
  }

  private runCliLocal(opts: ProviderRunOpts): ProviderRunResult {
    const abortController = new AbortController();
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    let procExit: Promise<number> | null = null;
    let procExited = false;
    let terminationPromise: Promise<void> | null = null;

    const observeProcessExit = (process: ReturnType<typeof Bun.spawn>): Promise<number> => {
      procExit ??= process.exited.then((exitCode) => {
        procExited = true;
        return exitCode;
      });
      return procExit;
    };
    // Marks every process this Codex spawn starts, so Stop finds the ones that left its group.
    const processTreeMark = createHostProcessTreeMark();
    // An unconfirmed sweep is indeterminate: a marked process may still be writing.
    const sweepCodexProcessTree = async (): Promise<void> => {
      if (await sweepHostProcessMarked(processTreeMark)) return;
      throw hostTerminationIndeterminate(new Error(hostExitNotAcknowledgedMessage("Codex")));
    };
    const terminateLocalProcess = (): Promise<void> => {
      if (terminationPromise) return terminationPromise;
      const process = proc;
      if (!process) return Promise.resolve();
      if (procExited) {
        // Codex is gone, but a command it backgrounded may not be. Its reaped
        // pid may name another process now, so only its mark is trusted.
        terminationPromise = sweepCodexProcessTree();
        return terminationPromise;
      }
      terminationPromise = (async () => {
        const exit = observeProcessExit(process);
        // The whole process tree: the shells and servers Codex started stop with it.
        // The exit barrier below remains authoritative when TERM races a process
        // that has already exited or the local process handle rejects.
        signalHostProcessTree(process, "SIGTERM", processTreeMark);
        if (!procExited) {
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              exit.then(
                () => undefined,
                () => undefined,
              ),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, LOCAL_CLI_INTERRUPT_TERM_GRACE_MS);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (!procExited) {
          // The bounded wait below stays authoritative for an unusable handle.
          signalHostProcessTree(process, "SIGKILL", processTreeMark);
        }
        // Bounded, like every stage above it. SIGKILL is uncatchable, so the
        // process itself will go — but `exited` is a handle promise, and an
        // unraced await on it let a broken handle pin a Stop open forever, which
        // is the very failure this sequence exists to prevent.
        if (!procExited) {
          let killTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              exit.then(
                () => undefined,
                () => undefined,
              ),
              new Promise<void>((resolve) => {
                killTimer = setTimeout(resolve, LOCAL_CLI_INTERRUPT_TERM_GRACE_MS);
                killTimer.unref?.();
              }),
            ]);
          } finally {
            if (killTimer) clearTimeout(killTimer);
          }
        }
        // Whatever it started that outlived Codex (a backgrounded command) goes too.
        if (procExited) {
          signalHostProcessGroupRemnants(process, processTreeMark);
          await sweepCodexProcessTree();
        }
      })();
      return terminationPromise;
    };
    const abort = () => abortController.abort();
    abortController.signal.addEventListener(
      "abort",
      () => {
        void terminateLocalProcess().catch(() => undefined);
      },
      { once: true },
    );
    if (opts.abortSignal.aborted) abort();
    else opts.abortSignal.addEventListener("abort", abort, { once: true });

    const scriptedTurn = authorizeScriptedTurnSwap(opts.scriptedTurn, "codex");
    const stagingFakeCommand = scriptedTurn?.commandPath;
    const command = stagingFakeCommand
      ? ["bun", stagingFakeCommand]
      : resolveCodexCliCommand(this.codexCommandOverride, this.resolveCliEntrypoint);
    const cliMcp = mapMcpServersForCodex(opts.mcpServers, opts.allowedTools ?? []);
    const codexOptions = this.codexOptions;
    const sandboxMode = resolveCodexSandboxMode(opts.sandboxMode, codexOptions.env);
    const workspaceCliEnv =
      codexOptionsForWorkspace(codexOptions, opts.cwd, opts.chatContextRoot, opts.filesystemPolicy).env ?? {};
    const proxyAuth = customProxyAuth(opts.providerAuth);
    const studioApiKeyEnv =
      opts.providerAuth?.source === "user_subscription" || proxyAuth || !codexOptions.apiKey
        ? {}
        : { CODEX_API_KEY: codexOptions.apiKey };
    const baseCliEnv = agentProcessEnvForAuth({ ...workspaceCliEnv, ...studioApiKeyEnv }, "codex", opts.providerAuth, {
      ...agentFilesystemEnvironment(opts.filesystemPolicy),
      // The proxy token rides only in env; the platform key is scrubbed by the auth-aware allowlist.
      ...(proxyAuth ? customProxyCodexEnv(proxyAuth) : {}),
      ...gitCredentialEnvironment(opts.gitCredential),
    });
    const cliEnv = withKeychainUnderlay(opts.keychainEnv, {
      ...baseCliEnv,
      ...(scriptedTurn ? scriptedTurnProcessEnv(scriptedTurn) : {}),
      // Generated by the typed MCP mapper; these variables carry the encoded
      // MCP configuration and must survive the provider-env allowlist.
      ...cliMcp.env,
    });

    async function* events(): AsyncGenerator<NormalizedEvent> {
      try {
        const args = codexCliArgs({
          cwd: opts.cwd,
          sandboxMode,
          prompt: opts.prompt,
          providerSessionId: opts.providerSessionId,
          model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
          reasoningEffort: opts.reasoningEffort,
          mcpServers: cliMcp.servers,
          mcpEnv: cliMcp.env,
          customProxy: proxyAuth ? { baseUrl: proxyAuth.baseUrl } : undefined,
        });
        proc = Bun.spawn(
          agentFilesystemSpawnCommand(opts.filesystemPolicy, command[0] as string, [...command.slice(1), ...args]),
          {
            stdout: "pipe",
            stderr: "pipe",
            stdin: "ignore",
            env: agentFilesystemSpawnEnv(opts.filesystemPolicy, { ...cliEnv, ...processTreeMark.env }),
            ...HOST_PROCESS_GROUP_SPAWN,
          },
        );
        procExit = proc.exited.then((exitCode) => {
          procExited = true;
          return exitCode;
        });
        const stdout = toReadableStream(proc.stdout, "stdout");
        const stderr = proc.stderr instanceof ReadableStream ? collectText(proc.stderr) : Promise.resolve("");
        if (abortController.signal.aborted) {
          await terminateLocalProcess();
          return;
        }

        const decoder = new TextDecoder();
        let buffer = "";
        const reader = stdout.getReader();
        const terminalState = createCodexCliTerminalState();
        const stdoutLines = createCodexCliStdoutLines();
        async function* mapLine(line: string): AsyncGenerator<NormalizedEvent> {
          if (!line) return;
          const read = stdoutLines.read(line);
          if (read.kind !== "event") return;
          observeCodexCliEvent(terminalState, read.raw);
          for (const mapped of mapCodexJsonEvent(read.raw, {
            cwdPath: opts.cwd,
            model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
          }))
            yield mapped;
        }
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let newline = buffer.indexOf("\n");
            while (newline >= 0) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              for await (const event of mapLine(line)) yield event;
              if (abortController.signal.aborted) return;
              newline = buffer.indexOf("\n");
            }
          }
        } finally {
          reader.releaseLock();
        }
        if (abortController.signal.aborted) return;
        for await (const event of mapLine(buffer.trim())) yield event;
        if (abortController.signal.aborted) return;
        const exitCode = await observeProcessExit(proc);
        reportCodexUnreadStdout(stdoutLines, {
          core: "classic",
          runtime: "local",
          exit_code: exitCode,
          model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
          codex_terminal_event: terminalState.terminalEvent,
        });
        const rawStderrText = await stderr;
        const stderrText = proxyAuth ? redactCustomProxyDiagnostics(rawStderrText, proxyAuth) : rawStderrText;
        // The CLI's own terminal event decides the turn; a non-zero exit after
        // it is only recorded.
        if (exitCode !== 0 && terminalState.terminalEvent !== null) {
          log.info("codex CLI exited non-zero after its terminal event", {
            exit_code: exitCode,
            codex_terminal_event: terminalState.terminalEvent,
          });
        } else if (exitCode !== 0) {
          const personalAuth = opts.providerAuth?.source === "user_subscription";
          const diagnostics = appendSandboxCliDiagnostic("", stderrText);
          if (!personalAuth && diagnostics) {
            localDiagnosticLogger({
              exit_code: exitCode,
              cwd: opts.cwd,
              model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
              diagnostics,
            });
          }
          throw personalAuth
            ? personalProviderCliExitError(stderrText, "codex")
            : new Error(`codex CLI exited ${exitCode}${stderrText ? `: ${stderrText}` : ""}`);
        }
        // Exit 0 without the CLI's own terminal record — a cut `turn.completed`
        // included — is the sandbox lane's incomplete completion: never a silent
        // idle end that drops the reply, and never a completion the CLI did not author.
        if (terminalState.terminalEvent === null && !abortController.signal.aborted) {
          log.warn("codex CLI local exited without its terminal event", {
            exit_code: exitCode,
            model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
          });
          yield {
            type: "session.error",
            message: CODEX_INCOMPLETE_COMPLETION_MESSAGE,
            recoverable: true,
            model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.codex,
          };
        }
      } finally {
        if (proc && abortController.signal.aborted) {
          // A stopped turn settles only once Codex and everything it started are
          // confirmed gone; an unconfirmed stop surfaces as indeterminate.
          await terminateLocalProcess();
        } else if (proc && !procExited) {
          abortController.abort();
          await terminateLocalProcess().catch(() => undefined);
        }
      }
    }

    return {
      events: withCodexContextObservation(events(), (threadId) =>
        abortController.signal.aborted ? Promise.resolve(null) : readHostCodexContextTokens(opts, threadId),
      ),
      async interrupt() {
        abortController.abort();
        await terminateLocalProcess();
      },
    };
  }
}

export function mergeCodexConfig(
  config: CodexOptions["config"] | undefined,
  mcpServers: ProviderRunOpts["mcpServers"],
  allowedTools: readonly string[] = [],
): CodexOptions["config"] | undefined {
  return mergeCodexConfigFromMapped(config, mapMcpServersForCodex(mcpServers, allowedTools));
}

function mergeCodexConfigFromMapped(
  config: CodexOptions["config"] | undefined,
  { servers: mapped, env: mcpEnv }: ReturnType<typeof mapMcpServersForCodex>,
): CodexOptions["config"] | undefined {
  const base = (config ?? {}) as Record<string, unknown>;
  const existingFeatures = isRecord(base.features) ? base.features : {};
  // Studio owns the skill/MCP surface; keep Codex's plugin marketplace off on
  // the host path exactly as the sandbox argv does (tool-config.ts).
  const features = { ...CODEX_FEATURES_CONFIG, ...existingFeatures };
  // Codex's bundled skills stay off on the host path too (tool-config.ts).
  const skills = { ...CODEX_SKILLS_CONFIG, ...(isRecord(base.skills) ? base.skills : {}) };
  const existingShellPolicy = isRecord(base.shell_environment_policy) ? base.shell_environment_policy : {};
  const existingExclude = Array.isArray(existingShellPolicy.exclude) ? existingShellPolicy.exclude : [];
  const withFeatures = codexEnvCarriesMcpHeaders(mcpEnv)
    ? {
        ...base,
        // The same pair as the CLI argv (tool-config.ts), forced over operator
        // config: the snapshot would replay the header env the exclude removes.
        // Login-profile env (nvm/asdf) may be absent on this keyed turn only.
        features: { ...features, shell_snapshot: false },
        skills,
        shell_environment_policy: {
          ...existingShellPolicy,
          exclude: [...existingExclude, ...CODEX_MCP_HEADER_SHELL_EXCLUDE],
        },
      }
    : { ...base, features, skills };
  if (!mapped) return withFeatures as CodexOptions["config"];
  const existing = isRecord(base.mcp_servers) ? base.mcp_servers : {};
  return {
    ...withFeatures,
    mcp_servers: {
      ...existing,
      ...mapped,
    },
  } as CodexOptions["config"];
}

export function mapMcpServersForCodex(
  mcpServers: ClaudeSdkOptions["mcpServers"] | undefined,
  allowedTools: readonly string[] = [],
): {
  servers: Record<string, Record<string, unknown>> | null;
  env: Record<string, string>;
} {
  if (!mcpServers) return { servers: null, env: {} };
  const out: Record<string, Record<string, unknown>> = {};
  const env: Record<string, string> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (!server || typeof server !== "object") continue;
    if ("command" in server && typeof server.command === "string") {
      out[name] = {
        enabled: true,
        command: server.command,
        args: Array.isArray(server.args) ? server.args : [],
        env: server.env ?? {},
        tool_timeout_sec: CODEX_MCP_TOOL_TIMEOUT_SEC,
      };
    } else if ("url" in server) {
      const remote = bridgeableRemoteMcpEntry(name, server);
      if (!remote) {
        log.warn("Codex withheld a remote MCP server it cannot pin", { server: name });
        continue;
      }
      const bridged = pinnedRemoteMcpStdioEntry(name, remote, allowedTools, Object.keys(mcpServers));
      Object.assign(env, bridged.secretEnv);
      // Codex 0.153.4 starts stdio MCP servers with only a default allowlist, the
      // entry `env`, and `env_vars` — not its own process env (verified on Linux).
      // Name the header vars so their values reach the proxy without entering argv.
      const envVars = Object.keys(bridged.secretEnv);
      out[name] = {
        enabled: true,
        ...bridged.entry,
        ...(envVars.length > 0 ? { env_vars: envVars } : {}),
        tool_timeout_sec: CODEX_MCP_TOOL_TIMEOUT_SEC,
      };
    }
  }
  return { servers: Object.keys(out).length > 0 ? out : null, env };
}

export function normalizeCodexOptions(options: CodexOptions | undefined): CodexOptions {
  const env = agentProcessEnv(options?.env ?? withStoredServerProviderKeys(), "codex");
  return {
    ...options,
    env,
    apiKey: options?.apiKey ?? env.CODEX_API_KEY ?? env.OPENAI_API_KEY,
  };
}

export function codexSandboxModeFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string> | undefined,
  isDockerRuntime = detectDockerRuntime(),
): CodexSandboxMode {
  const raw = env?.CODEX_SANDBOX_MODE?.trim();
  if (raw && CODEX_SANDBOX_MODES.has(raw)) return raw as CodexSandboxMode;
  return isDockerRuntime ? DOCKER_CODEX_SANDBOX_MODE : DEFAULT_CODEX_SANDBOX_MODE;
}

/**
 * Reconciles a per-run requested sandbox mode (e.g. an Agent Fusion child asking
 * for "read-only") with runtime constraints, replacing a bare
 * `opts.sandboxMode ?? codexSandboxModeFromEnv(...)`:
 *  - An explicit operator `CODEX_SANDBOX_MODE` always wins (AGENTS.md § Conditional gotchas:
 *    "keep explicit CODEX_SANDBOX_MODE overrides honored").
 *  - Inside the Docker worker container Codex cannot nest its own
 *    bubblewrap/landlock sandbox, so any non-`danger-full-access` request is
 *    escalated to `danger-full-access` (§4 #15: a nested sandbox fails with
 *    "No permissions to create a new namespace"). The read-only INTENT is still
 *    enforced upstream by the caller's allowedTools + permissionMode, not the OS
 *    sandbox.
 *  - Otherwise the requested mode is honored; with no request, fall back to the
 *    env/Docker default.
 * Note: when the run carries a Vercel `sandbox` handle the in-sandbox CLI path
 * already hardcodes `danger-full-access` and never reaches this resolver.
 */
export function resolveCodexSandboxMode(
  requested: CodexSandboxMode | undefined,
  env: NodeJS.ProcessEnv | Record<string, string> | undefined,
  isDockerRuntime = detectDockerRuntime(),
): CodexSandboxMode {
  const explicit = env?.CODEX_SANDBOX_MODE?.trim();
  if (explicit && CODEX_SANDBOX_MODES.has(explicit)) return explicit as CodexSandboxMode;
  if (requested) {
    if (isDockerRuntime && requested !== "danger-full-access") return DOCKER_CODEX_SANDBOX_MODE;
    return requested;
  }
  return isDockerRuntime ? DOCKER_CODEX_SANDBOX_MODE : DEFAULT_CODEX_SANDBOX_MODE;
}

function detectDockerRuntime(): boolean {
  return existsSync("/.dockerenv");
}

/** A host Codex thread's latest request size, read from the rollout under its CODEX_HOME. */
function readHostCodexContextTokens(opts: ProviderRunOpts, threadId: string | null): Promise<number | null> {
  return readCodexRolloutContextTokens({
    run: hostCodexRolloutScriptRunner,
    codexHome: resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy).codexHome,
    threadId,
  });
}

export function codexOptionsForWorkspace(
  options: CodexOptions,
  cwd: string,
  chatContextRoot?: string | null,
  filesystemPolicy?: ProviderRunOpts["filesystemPolicy"],
): CodexOptions {
  const statePaths = resolveProviderStatePaths(cwd, chatContextRoot, filesystemPolicy);
  ensureProviderStateDirectories(statePaths, "codex");
  const codexHome = statePaths.codexHome;
  const env: Record<string, string> = {
    ...agentProcessEnv(options.env ?? withStoredServerProviderKeys(), "codex"),
    CODEX_HOME: codexHome,
  };
  return {
    ...options,
    env,
    apiKey: options.apiKey ?? env.CODEX_API_KEY ?? env.OPENAI_API_KEY,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasCodexApiKey(options: CodexOptions): boolean {
  return Boolean(options.apiKey || options.env?.CODEX_API_KEY || options.env?.OPENAI_API_KEY);
}

export function codexAccessErrorMessage(): string {
  return "Codex provider requires CODEX_API_KEY or OPENAI_API_KEY. Set CODEX_USE_CLI_FALLBACK=1, or pass forceCli: true, to use the local codex CLI fallback explicitly.";
}

async function collectText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  out += decoder.decode();
  return out.trim();
}

function toReadableStream(
  stream: number | ReadableStream<Uint8Array> | undefined,
  name: string,
): ReadableStream<Uint8Array> {
  if (stream instanceof ReadableStream) return stream;
  throw new Error(`codex CLI ${name} pipe was not readable`);
}
