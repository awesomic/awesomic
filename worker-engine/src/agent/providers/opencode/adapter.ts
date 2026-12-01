import { createHash } from "node:crypto";
import { relative } from "node:path";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { RestrictedExecutionProfileUnavailableError } from "@/agent/execution-profile.ts";
import { OPENCODE_KIMI_K3_MODEL_ID } from "@/agent/model-ids.ts";
import {
  authorizeScriptedTurnSwap,
  scriptedTurnProcessEnv,
  scriptedTurnSandboxCommandAuthority,
} from "@/agent/provider-auth/scripted-turns.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
} from "@/runtime/runtime-wire.ts";
import { issueSandboxToken, revokeSandboxToken } from "@/sandbox/proxy/tokens.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import type { DetachedCommand, SandboxHandle } from "../../../sandbox/backend.ts";
import { agentProcessEnv } from "../agent-env.ts";
import { type CliTurnHandle, createCliTurnHandle } from "../cli-turn.ts";
import {
  agentFilesystemEnvironment,
  agentFilesystemSpawnCommand,
  agentFilesystemSpawnEnv,
} from "../filesystem-confinement.ts";
import { gitCredentialEnvironment } from "../git-credential-env.ts";
import {
  createBoundedHostProcessStopper,
  createHostProcessTreeMark,
  HOST_PROCESS_GROUP_SPAWN,
  hostTerminationIndeterminate,
} from "../host-process-lifecycle.ts";
import { withKeychainUnderlay } from "../keychain-underlay.ts";
import type { NormalizedEvent } from "../normalized-event.ts";
import {
  type AgentProvider,
  type AgentReasoningEffort,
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
import { appendSandboxCliDiagnostic } from "../sandbox-cli-diagnostics.ts";
import { inSandboxMcpServers } from "../sandbox-mcp.ts";
import { mapOpenCodeJsonEvent, type OpenCodeEventMapperState, sessionIdFromOpenCodeEvent } from "./event-mapper.ts";
import { openCodeHostBrokerEnv, openCodeSandboxEnv, openrouterModelId } from "./sandbox-env.ts";

// Chars of prior stderr carried forward so the session-not-found marker (~18
// chars) is still detected when a log chunk splits it (same scheme as the codex
// adapter's resume-marker carry).
const SESSION_MARKER_CARRY_CHARS = 64;
const log = createLogger("opencode-provider");

let sandboxDiagnosticLogger: (input: { exit_code: number; cwd: string; model: string; diagnostics: string }) => void = (
  input,
) => log.warn("opencode CLI sandbox exited with diagnostics", input);

export function setOpenCodeSandboxDiagnosticLoggerForTest(
  logger: ((input: { exit_code: number; cwd: string; model: string; diagnostics: string }) => void) | null,
): void {
  sandboxDiagnosticLogger = logger ?? ((input) => log.warn("opencode CLI sandbox exited with diagnostics", input));
}

const CLEAN_EXIT_DIAGNOSTICS_MESSAGE = "opencode CLI sandbox produced diagnostics on a clean exit";

let sandboxCleanExitDiagnosticLogger: (input: { cwd: string; model: string; diagnostics: string }) => void = (input) =>
  log.warn(CLEAN_EXIT_DIAGNOSTICS_MESSAGE, input);

export function setOpenCodeSandboxCleanExitDiagnosticLoggerForTest(
  logger: ((input: { cwd: string; model: string; diagnostics: string }) => void) | null,
): void {
  sandboxCleanExitDiagnosticLogger = logger ?? ((input) => log.warn(CLEAN_EXIT_DIAGNOSTICS_MESSAGE, input));
}

/**
 * The in-sandbox opencode CLI cannot resume a `--session` id it never persisted
 * (a host-originated or foreign-provider id, or a cold-started VM whose snapshot
 * expired). Verified against the pinned CLI: it prints
 * `NotFoundError … Session not found: <id>` to STDERR and exits 0 with an EMPTY
 * stdout — so detection must key on the stderr marker (never the exit code),
 * and must run before the "no terminal event → synthetic completion" fallback,
 * or a stale resume becomes a silent empty turn.
 */
export function isOpenCodeSessionNotFound(output: string): boolean {
  return /Session not found/i.test(output);
}

/**
 * A runtime provisioned before OpenCode support (stale Vercel base snapshot or
 * a DigitalOcean droplet bootstrapped at runner-cloud-init-v3 or older) has no
 * `opencode` binary. Surface that as an actionable operator error instead of a
 * bare non-zero exit.
 */
export function isOpenCodeCliMissing(exitCode: number, diagnostics: string): boolean {
  return (
    exitCode === 127 || /command not found|No such file or directory|Executable not found|ENOENT/i.test(diagnostics)
  );
}

/**
 * What counts as this turn having delivered something to the user.
 *
 * Deliberately an allowlist rather than "any mapped event". `session.started`
 * announces an id before the model has done anything, and `usage.delta` is token
 * accounting the CLI emits from a `step_finish` even when nothing was produced —
 * counting either recreates the empty-transcript success the guard below exists
 * to prevent. A new event type must be classified here on purpose, and the cost
 * of forgetting is a turn reported as failed, never a silent false success.
 */
const OPENCODE_DELIVERED_RESULT_EVENT_TYPES = new Set<NormalizedEvent["type"]>([
  "message",
  "thinking",
  "tool_use",
  "tool_result",
]);

/** True when the event is something the user actually received. */
export function opencodeEventDeliversResult(event: NormalizedEvent): boolean {
  return OPENCODE_DELIVERED_RESULT_EVENT_TYPES.has(event.type);
}

/**
 * The pinned CLI (`opencode-ai@1.3.2`) emits NO terminal record in
 * `run --format json`: a capture of a real turn through production argv and the
 * production sandbox env yields only `step_start`, `text`, `step_finish`. So the
 * `session.completed` this adapter reaches on a clean exit is always Studio's
 * own assertion, never the CLI's, and asserting it unconditionally told the user
 * a turn that streamed nothing at all "Finished".
 *
 * This is what it says instead. The same direction as the codex sandbox lane's
 * no-terminal-event exit (CODEX_INCOMPLETE_COMPLETION_MESSAGE) and cursor's
 * no-progress fence — the two siblings that already refuse to manufacture a
 * result they cannot support.
 */
/** Ceiling on how long stdout cleanup waits for a cancel to be acknowledged. */
const READER_CANCEL_ACK_MS = 250;

export const OPENCODE_EMPTY_TURN_MESSAGE =
  "OpenCode ended this turn without producing any output. Nothing was written, so the turn can be retried safely.";

const OPENCODE_CLI_MISSING_MESSAGE =
  "OpenCode is not installed in this isolated runtime yet — its image predates OpenCode support. " +
  "Rebuild the sandbox base snapshot (`bun run sandbox:build`, then update SANDBOX_BASE_SNAPSHOT_ID) or re-provision " +
  "the runtime server, or switch this chat to a Claude or Codex model.";

const OPENCODE_BROKER_UNAVAILABLE_MESSAGE =
  "OpenCode can't reach the isolated runtime's model broker (missing per-sandbox token or proxy base URL). " +
  "Switch this chat to a Claude or Codex model, or detach the isolated runtime for this project.";

export interface OpenCodeProviderOptions {
  command?: string;
  env?: Record<string, string | undefined>;
}

export interface OpenCodeCliArgsOptions {
  /** Host runs only. Sandbox turns must omit this: the DO runner daemon
   *  translates the spawn cwd into the droplet workspace (runner-daemon
   *  `confined()`), but argv crosses untranslated — a host `--dir` aborts the
   *  CLI with "Failed to change directory" before the turn starts. */
  cwd?: string | null;
  prompt: string;
  model?: string;
  providerSessionId?: string | null;
  reasoningEffort?: AgentReasoningEffort;
}

export class OpenCodeProvider implements AgentProvider {
  readonly id = "opencode" as const;
  private readonly command: string;
  private readonly env: Record<string, string>;

  constructor(options: OpenCodeProviderOptions = {}) {
    this.command = options.command ?? process.env.OPENCODE_COMMAND ?? "opencode";
    this.env = opencodeProcessEnv(options.env ?? process.env);
  }

  run(opts: ProviderRunOpts): ProviderRunResult {
    if (opts.executionProfile === "human_briefing") {
      throw new RestrictedExecutionProfileUnavailableError("opencode");
    }
    // Isolated runs execute the OpenCode PROCESS inside the microVM/droplet
    // (like codex/claude), reaching OpenRouter only through the host
    // /proxy/openrouter broker. The direct-spawn path below is for
    // non-isolated (host) runs.
    if (opts.sandbox) return this.runInSandbox(opts, opts.sandbox);
    const abortController = new AbortController();
    if (opts.abortSignal.aborted) abortController.abort();
    opts.abortSignal.addEventListener("abort", () => abortController.abort(), { once: true });

    let proc: ReturnType<typeof Bun.spawn> | null = null;
    // One bounded, single-flight shutdown shared by abort and an explicit Stop —
    // the same helper cursor's host lane uses.
    let stopHostProcess: (() => Promise<void>) | null = null;
    /**
     * Await the single-flight stop and translate a failure into the typed
     * indeterminate outcome. Never swallow it: a child that outlived SIGKILL may
     * still be writing to `opts.cwd`, and reporting that as a clean stop lets
     * the next turn spawn a second writer into the same tree.
     *
     * Declared out here, not inside the turn body, so the abandonment fence
     * below can reach it.
     */
    const confirmHostChildDead = async (): Promise<void> => {
      if (!stopHostProcess) return;
      try {
        await stopHostProcess();
      } catch (error) {
        throw hostTerminationIndeterminate(error);
      }
    };
    const scriptedTurn = authorizeScriptedTurnSwap(opts.scriptedTurn, "opencode");
    const command = scriptedTurn ? "bun" : this.command;
    const model = opts.model ?? DEFAULT_MODEL_BY_PROVIDER.opencode;
    const brokerIdentity = `opencode-host-${createHash("sha256").update(opts.cwd).digest("hex").slice(0, 24)}`;
    const llmToken = issueSandboxToken(
      brokerIdentity,
      opts.providerSessionId ?? "",
      RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
    );
    const imageToken = issueSandboxToken(
      brokerIdentity,
      opts.providerSessionId ?? "",
      RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
    );
    const statePaths = resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy);
    ensureProviderStateDirectories(statePaths, "opencode");
    const env = withOpenCodeStateEnv(
      withKeychainUnderlay(opts.keychainEnv, {
        ...openCodeHostBrokerEnv({
          baseEnv: this.env,
          model,
          reasoningEffort: opts.reasoningEffort,
          brokerBaseUrl: `http://127.0.0.1:${loadConfigSafe().port}`,
          llmToken,
          imageToken,
          mcpServers: opts.mcpServers,
          allowedTools: opts.allowedTools ?? [],
          conversationId: opts.providerSessionId,
        }),
        ...agentFilesystemEnvironment(opts.filesystemPolicy),
        ...gitCredentialEnvironment(opts.gitCredential),
        ...(scriptedTurn ? scriptedTurnProcessEnv(scriptedTurn) : {}),
      }),
      opts.cwd,
      statePaths,
      false,
    );
    let tokensRevoked = false;
    const revokeBrokerTokens = () => {
      if (tokensRevoked) return;
      tokensRevoked = true;
      revokeSandboxToken(llmToken);
      revokeSandboxToken(imageToken);
    };

    /**
     * The turn body. Wrapped by `events()` below — never iterated directly.
     */
    async function* runTurn(): AsyncGenerator<NormalizedEvent> {
      let sawTerminal = false;
      // Not set by `session.started` (this lane announces one before the CLI has
      // written a byte) nor by `usage.delta` — see the allowlist above.
      let deliveredResult = false;
      // The CLI emits no session-typed event in `run --format json`; the id of a
      // session it creates only appears on part events. Announce each newly seen
      // id so the loop persists it and the next turn actually resumes (parity
      // with codex `thread.started` capture).
      let announcedSessionId: string | null = opts.providerSessionId ?? null;
      const mapperState: OpenCodeEventMapperState = {
        emittedToolUseIds: new Set(),
        emittedReasoningKeys: new Set(),
      };
      const mcpServerNames = Object.keys(opts.mcpServers ?? {});
      // Marks every process this spawn starts, so Stop finds the ones that left its group.
      const processTreeMark = createHostProcessTreeMark();
      proc = Bun.spawn(
        agentFilesystemSpawnCommand(opts.filesystemPolicy, command, [
          ...(scriptedTurn ? [scriptedTurn.commandPath] : []),
          ...opencodeCliArgs({ ...opts, model }),
        ]),
        {
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
          env: agentFilesystemSpawnEnv(opts.filesystemPolicy, { ...env, ...processTreeMark.env }),
          ...HOST_PROCESS_GROUP_SPAWN,
        },
      );
      stopHostProcess = createBoundedHostProcessStopper(proc, "OpenCode", { mark: processTreeMark });
      /**
       * Rejects the instant a stop fails to confirm.
       *
       * Necessary because the confirmations below sit after a stdout read or
       * EOF, and the failure case produces NEITHER: a child that survives
       * SIGKILL and then goes silent leaves `reader.read()` pending forever, so
       * the fence would be unreachable exactly when it matters. Racing it
       * against every read abandons the pending read and fails the turn closed.
       */
      let failTermination: ((error: unknown) => void) | null = null;
      const terminationFence = new Promise<never>((_resolve, reject) => {
        failTermination = reject;
      });
      // Nothing observes this until the race below; keep the rejection quiet.
      terminationFence.catch(() => undefined);
      const stopOnAbort = () => {
        void stopHostProcess?.().catch((error) => failTermination?.(hostTerminationIndeterminate(error)));
      };
      if (abortController.signal.aborted) stopOnAbort();
      abortController.signal.addEventListener("abort", stopOnAbort, { once: true });

      yield { type: "session.started", provider: "opencode", providerSessionId: opts.providerSessionId, model };

      const stdout = toReadableStream(proc.stdout, "stdout");
      const stderr = proc.stderr instanceof ReadableStream ? collectText(proc.stderr) : Promise.resolve("");
      const decoder = new TextDecoder();
      const reader = stdout.getReader();
      let buffer = "";

      async function* mapLine(line: string): AsyncGenerator<NormalizedEvent> {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          // A stray non-JSON line that happens to start with `{` (CLI logging or a
          // partial flush) must not abort an otherwise-successful turn — skip it.
          return;
        }
        const sessionId = sessionIdFromOpenCodeEvent(raw);
        if (sessionId && sessionId !== announcedSessionId) {
          announcedSessionId = sessionId;
          yield { type: "session.started", provider: "opencode", providerSessionId: sessionId, model };
        }
        for (const event of mapOpenCodeJsonEvent(raw, { model, state: mapperState, mcpServerNames })) {
          if (event.type === "session.completed" || event.type === "session.error") sawTerminal = true;
          if (opencodeEventDeliversResult(event)) deliveredResult = true;
          yield event;
        }
      }

      try {
        while (true) {
          const { value, done } = await Promise.race([reader.read(), terminationFence]);
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line.startsWith("{")) {
              yield* mapLine(line);
              if (abortController.signal.aborted) {
                await confirmHostChildDead();
                return;
              }
            }
            newline = buffer.indexOf("\n");
          }
        }
      } finally {
        // When the fence wins the race above, the losing `reader.read()` is
        // still outstanding. A reader cannot release its lock with a pending
        // read: depending on the stream implementation that either throws a
        // TypeError here or rejects the pending read — and a throw inside this
        // `finally` would REPLACE the typed indeterminate error with a
        // TypeError, which `loop.ts` does not fence on. That would settle the
        // Stop as clean and reopen the concurrent-writer hole this whole path
        // exists to close. Settle the read first, and never let cleanup throw.
        // Bounded, like every other await on this path. `cancel()` is a stream
        // call: a source that never settles it would hang cleanup forever,
        // which is the same class of failure this whole path exists to remove.
        await Promise.race([reader.cancel().catch(() => undefined), Bun.sleep(READER_CANCEL_ACK_MS)]);
        try {
          reader.releaseLock();
        } catch {
          // Already released, or released by the cancel above.
        }
      }

      const tail = buffer.trim();
      if (tail.startsWith("{")) {
        yield* mapLine(tail);
        if (abortController.signal.aborted) {
          await confirmHostChildDead();
          return;
        }
      }

      // Bounded like the read loop. After EOF the fence is the only thing left
      // that can settle this turn: a child that closed stdout and then outlived
      // SIGKILL never resolves `exited`, and a Stop would otherwise reject into
      // a void while we park here forever. `stderr` needs it too — a grandchild
      // holding the pipe reproduces the identical hang one line later.
      const exitCode = await Promise.race([proc.exited, terminationFence]);
      const stderrText = await Promise.race([stderr, terminationFence]);
      // The CLI's own terminal record decides the turn; a non-zero exit after
      // it is only recorded.
      if (exitCode !== 0 && sawTerminal) {
        log.info("opencode CLI exited non-zero after its terminal record", { exit_code: exitCode, model });
      } else if (exitCode !== 0) {
        throw new Error(`opencode CLI exited ${exitCode}${stderrText ? `: ${stderrText}` : ""}`);
      }
      if (!sawTerminal) {
        yield deliveredResult
          ? { type: "session.completed", model }
          : { type: "session.error", message: OPENCODE_EMPTY_TURN_MESSAGE, recoverable: true, model };
      }
    }

    /**
     * The one exit every abandonment must pass through.
     *
     * `loop.ts` does not drain this generator on a Stop — it `break`s out of its
     * `for await` (`:1396`, `:1488`), which calls `.return()` on us while we are
     * parked at a yield. That skips every confirmation inside the body, the
     * generator completes with no error, and the loop settles the turn as a
     * clean interruption while the child may still be writing to `opts.cwd`.
     *
     * A throw from this `finally` does reach the consumer: when a `for await`
     * exits via `break`, IteratorClose propagates a rejection from `return()`.
     * That is what carries the typed indeterminate error to `loop.ts:1545-1551`,
     * which is the only branch that refuses to settle an aborted turn as clean.
     */
    async function* events(): AsyncGenerator<NormalizedEvent> {
      try {
        yield* runTurn();
      } finally {
        // Only on abort: a normal completion has already confirmed the exit, and
        // the stopper is single-flight so this is a settled no-op when it has.
        if (abortController.signal.aborted) await confirmHostChildDead();
      }
    }

    return {
      events: withProviderCleanup(events(), revokeBrokerTokens),
      async interrupt() {
        abortController.abort();
        try {
          // Propagate, matching cursor's host lane. `loop.ts` currently swallows
          // an `interrupt()` rejection for every provider, so the generator's
          // own `confirmHostChildDead` above is what actually fences the turn —
          // but this must not lie to its caller either.
          await stopHostProcess?.();
        } finally {
          revokeBrokerTokens();
        }
      },
    };
  }

  private runInSandbox(opts: ProviderRunOpts, sandbox: SandboxHandle): ProviderRunResult {
    const abortController = new AbortController();
    // The pending -> active detached handoff and the one bounded terminate live
    // in `cli-turn.ts`; this adapter keeps only what is opencode-specific. One
    // handle per spawn attempt: the session self-heal retry starts a fresh
    // command, and the previous one is retired before the loop continues.
    //
    // The terminate that handle runs is BOUNDED. OpenCode's own copy ended in a
    // bare `await command.wait()`, and `wait()` takes no timeout — a backend that
    // never reported an exit pinned Stop open forever.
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

    const scriptedTurn = authorizeScriptedTurnSwap(opts.scriptedTurn, "opencode");
    const command = scriptedTurn ? "bun" : this.command;
    const model = opts.model ?? DEFAULT_MODEL_BY_PROVIDER.opencode;
    const config = loadConfigSafe();
    // browser/quality/imagegen/templates run in-sandbox (baked bundles);
    // host-only MCPs are dropped — same subset the codex/claude sandbox paths use.
    const statePaths = resolveProviderStatePaths(opts.cwd, opts.chatContextRoot, opts.filesystemPolicy);
    const env = openCodeSandboxEnv({
      baseEnv: this.env,
      model,
      reasoningEffort: opts.reasoningEffort,
      proxyBaseUrl: config.sandboxProxyPublicBaseUrl,
      proxyToken: opts.sandboxProxyToken,
      proxyTokens: opts.sandboxProxyTokens,
      mcpServers: inSandboxMcpServers(opts.mcpServers, {
        cwd: opts.cwd,
        proxyToken: opts.sandboxProxyToken,
        proxyTokens: opts.sandboxProxyTokens,
        proxyBaseUrl: config.sandboxProxyPublicBaseUrl,
      }),
      disallowedTools: opts.disallowedTools,
    });
    // No brokered path to OpenRouter → fail closed (never spawn on the host and
    // never hand the VM a real key).
    if (!env) return openCodeSandboxFailClosed(opts, OPENCODE_BROKER_UNAVAILABLE_MESSAGE);
    const sandboxEnv: Record<string, string> = withOpenCodeStateEnv(
      withKeychainUnderlay(opts.keychainEnv, {
        ...env,
        ...agentFilesystemEnvironment(opts.filesystemPolicy),
        ...gitCredentialEnvironment(opts.gitCredential),
        ...(scriptedTurn ? scriptedTurnProcessEnv(scriptedTurn) : {}),
      }),
      opts.cwd,
      statePaths,
      true,
    );

    async function* events(): AsyncGenerator<NormalizedEvent> {
      try {
        yield { type: "session.started", provider: "opencode", providerSessionId: opts.providerSessionId, model };
        // The agent workspace is the task cwd_path — the same absolute path on the
        // host and inside the sandbox (the file bridge mirrors it both ways).
        // mkdir guards the empty-seed case so the CLI never fails to chdir.
        await sandbox.mkdir(opts.cwd).catch(() => {});
        for (const path of openCodeStateDirectories(statePaths)) {
          await sandbox.mkdir(path).catch(() => {});
        }

        let sawTerminal = false;
        let terminalFailed = false;
        // Announce session ids learned from part events so the loop persists the id
        // of a session the in-sandbox CLI just created — this is what lets a stale
        // foreign id self-heal ONCE (the fresh id replaces it) and lets
        // opencode→opencode turns resume for real on the persistent VM/droplet.
        let announcedSessionId: string | null = opts.providerSessionId ?? null;
        const mapperState: OpenCodeEventMapperState = {
          emittedToolUseIds: new Set(),
          emittedReasoningKeys: new Set(),
        };
        const mcpServerNames = Object.keys(opts.mcpServers ?? {});
        let useResume = Boolean(opts.providerSessionId);
        for (let attempt = 1; attempt <= 2; attempt++) {
          // On the self-heal retry the resume was dropped, so this is a FRESH
          // session with none of the prior conversation — use the full standalone
          // prompt (see ProviderRunOpts.loadResumeFallbackPrompt).
          const selfHealingFresh = Boolean(opts.providerSessionId) && !useResume;
          const prompt = selfHealingFresh ? await resolveResumeFallbackPrompt(opts) : opts.prompt;
          // No cwd → no --dir: the sandbox workspace location rides exclusively on
          // the spawn cwd below, which each backend resolves for its own runtime.
          const args = opencodeCliArgs({
            prompt,
            model,
            providerSessionId: useResume ? opts.providerSessionId : null,
            reasoningEffort: opts.reasoningEffort,
          });
          // Stop between "generator started" and "the CLI's first output" must not
          // leave the CLI running: check right before the spawn (never spawn a
          // command for an already-dead turn) and right after it resolves (kill it
          // immediately if Stop landed while the spawn was in flight), instead of
          // relying on the log loop below to notice — that loop cannot run until
          // the CLI emits its first chunk.
          if (abortController.signal.aborted) return;
          let detached: Awaited<ReturnType<SandboxHandle["runCommandDetached"]>>;
          const cliSpawnStartedAt = Date.now();
          // argv, cwd and env stay adapter-supplied — the handle only owns WHEN the
          // spawn happens and how the command is terminated, never what it runs.
          const commandAuthority = scriptedTurnSandboxCommandAuthority(scriptedTurn, opts.filesystemPolicy);
          const output = createProviderOutput({
            sandbox,
            filesystemPolicy: opts.filesystemPolicy,
            authority: commandAuthority,
            cwd: opts.cwd,
            provider: "opencode",
          });
          const turn = createCliTurnHandle({
            spawn: () => {
              const started = sandbox.runCommandDetached(
                "sh",
                [
                  "-c",
                  output.command('exec "$@"'),
                  "opencode-output",
                  command,
                  ...(scriptedTurn ? [scriptedTurn.commandPath] : []),
                  ...args,
                ],
                { cwd: opts.cwd, env: sandboxEnv, ...commandAuthority },
              );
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
          try {
            detached = await started;
          } catch (err) {
            pendingSpawn = null;
            // A runtime without the opencode binary can fail at SPAWN time (the DO
            // runner's Bun.spawn throws ENOENT → RPC error) rather than exiting 127.
            const message = err instanceof Error ? err.message : String(err);
            if (isOpenCodeCliMissing(0, message)) {
              yield { type: "session.error", message: OPENCODE_CLI_MISSING_MESSAGE, recoverable: false, model };
              return;
            }
            throw err;
          }
          pendingSpawn = null;
          if (abortController.signal.aborted) {
            await turn.interrupt();
            return;
          }

          let buffer = "";
          let yielded = false;
          // Narrower than `yielded` on purpose. `yielded` also counts the
          // part-derived `session.started` and every accounting event, and it
          // gates the stale-resume self-heal below — reusing it would change
          // recovery. This one answers only "did the user get anything?".
          let deliveredResult = false;
          let sessionNotFound = false;
          let diagnostics = "";
          let stderrBytes = 0;
          let stdoutBytes = 0;
          // Raw carry of the last stderr chars, ONLY for marker detection across
          // chunk splits (diagnostics trims/joins and would break the marker).
          let stderrCarry = "";

          const drain = function* (line: string): Generator<NormalizedEvent> {
            const trimmed = line.trim();
            if (!trimmed) return;
            if (!trimmed.startsWith("{")) {
              diagnostics = appendSandboxCliDiagnostic(diagnostics, trimmed);
              return;
            }
            let raw: unknown;
            try {
              raw = JSON.parse(trimmed);
            } catch {
              // A stray non-JSON line that happens to start with `{` must not
              // abort an otherwise-successful turn — keep it as diagnostics.
              diagnostics = appendSandboxCliDiagnostic(diagnostics, trimmed);
              return;
            }
            const sessionId = sessionIdFromOpenCodeEvent(raw);
            if (sessionId && sessionId !== announcedSessionId) {
              announcedSessionId = sessionId;
              yielded = true;
              yield { type: "session.started", provider: "opencode", providerSessionId: sessionId, model };
            }
            for (const event of mapOpenCodeJsonEvent(raw, { model, state: mapperState, mcpServerNames })) {
              if (event.type === "session.completed" || event.type === "session.error") {
                sawTerminal = true;
                terminalFailed = event.type === "session.error";
              }
              yielded = true;
              if (opencodeEventDeliversResult(event)) deliveredResult = true;
              yield event;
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
              // The session-not-found marker arrives on STDERR at exit 0 with an
              // empty stdout — detect it here, joined to a small carry so a chunk
              // split can't hide it.
              stderrBytes += Buffer.byteLength(chunk.data, "utf8");
              if (useResume) {
                const joined = stderrCarry + chunk.data;
                if (isOpenCodeSessionNotFound(joined)) sessionNotFound = true;
                stderrCarry = joined.slice(-SESSION_MARKER_CARRY_CHARS);
              }
              diagnostics = appendSandboxCliDiagnostic(diagnostics, chunk.data);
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

          // A stopped turn whose
          // terminate could NOT confirm the exit leaves the command on the handle.
          // `wait()` carries no timeout, so joining it here is exactly what would
          // hang the turn forever; there is no exit coming.
          //
          // `current()` only carries that meaning once `interrupt()` has
          // RESOLVED. The abort listener starts the terminate asynchronously, so
          // reading it unawaited is a latency race against the kill RPC, not a
          // state test.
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
          // Explicit, not `finally`: an unconfirmed terminate must keep its
          // command ON the handle so the cleanup still re-terminates it.
          let exitCode: number;
          try {
            ({ exitCode } = await detachedStream.wait());
          } catch (joinError) {
            turn.retire(detached);
            throw joinError;
          }
          // This command is finished with. Retiring it keeps the cleanup below from
          // signalling a process that already exited.
          turn.retire(detached);
          // Self-heal: retry once WITHOUT --session on a fresh session. Gated on
          // the stderr marker and "nothing real streamed" — NOT the exit code
          // (the CLI exits 0 here). Abort guard mirrors codex: never spawn a
          // second command for an already-dead turn.
          if (!abortController.signal.aborted && useResume && !yielded && sessionNotFound && attempt === 1) {
            // Retain BEFORE retrying. `diagnostics` is scoped to this attempt and
            // resets on the next one, so continuing here would discard the stderr
            // of the very failure this branch exists to recover from — the
            // clean-exit case that motivates retaining it at all. Logging only;
            // recovery control flow is unchanged.
            logSandboxOpenCodeCleanExitDiagnostics({ diagnostics, cwd: opts.cwd, model });
            useResume = false;
            continue;
          }
          // The CLI's own terminal record decides the turn; a non-zero exit
          // after it is only recorded.
          if (exitCode !== 0 && sawTerminal) {
            finalizeSandboxOpenCodeExit({
              exitCode,
              diagnostics,
              cwd: opts.cwd,
              model,
              stderrBytes,
              stdoutBytes,
              cmdId: detached.cmdId ?? null,
              sandboxName: sandbox.name ?? null,
              startedAt: cliSpawnStartedAt,
              terminalOutcome: terminalFailed ? "fail" : "success",
              onCliDiagnostic: opts.onCliDiagnostic,
            });
          } else if (exitCode !== 0 && !abortController.signal.aborted) {
            if (isOpenCodeCliMissing(exitCode, diagnostics)) {
              sawTerminal = true;
              finalizeSandboxOpenCodeExit({
                exitCode,
                diagnostics,
                cwd: opts.cwd,
                model,
                stderrBytes,
                stdoutBytes,
                cmdId: detached.cmdId ?? null,
                sandboxName: sandbox.name ?? null,
                startedAt: cliSpawnStartedAt,
                onCliDiagnostic: opts.onCliDiagnostic,
              });
              yield { type: "session.error", message: OPENCODE_CLI_MISSING_MESSAGE, recoverable: false, model };
              return;
            }
            const diag = finalizeSandboxOpenCodeExit({
              exitCode,
              diagnostics,
              cwd: opts.cwd,
              model,
              stderrBytes,
              stdoutBytes,
              cmdId: detached.cmdId ?? null,
              sandboxName: sandbox.name ?? null,
              startedAt: cliSpawnStartedAt,
              onCliDiagnostic: opts.onCliDiagnostic,
            });
            throw new ProviderCliExitError("opencode CLI (sandbox)", diag);
          }
          // A clean exit is NOT proof of a clean turn: the resume self-heal above
          // exists precisely because this CLI fails while exiting 0. Everything it
          // wrote to stderr used to be dropped here, which is why the production
          // `skill` tool failures (33 events / 8 sessions / 2 dead in 7 days,
          // measured 2026-08-06) left no evidence of what refused the connection.
          // Retain it instead of discarding it; control flow is unchanged.
          logSandboxOpenCodeCleanExitDiagnostics({ diagnostics, cwd: opts.cwd, model });
          if (!sawTerminal && !abortController.signal.aborted) {
            yield deliveredResult
              ? { type: "session.completed", model }
              : { type: "session.error", message: OPENCODE_EMPTY_TURN_MESSAGE, recoverable: true, model };
          }
          return;
        }
      } finally {
        // An abandoned generator never reaches any `return` above, so this is
        // the only thing that stops a detached CLI whose consumer walked away —
        // it would otherwise keep running, and keep billing, with nobody
        // listening. A command already retired above leaves this a no-op, so a
        // turn that ended normally is never signalled twice.
        if (cliTurn?.current() || pendingSpawn) {
          abortController.abort();
          await cliTurn?.interrupt();
        }
        pendingSpawn = null;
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
}

function finalizeSandboxOpenCodeExit(input: {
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
    provider: "opencode",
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
        terminal_event: input.terminalOutcome ? "terminal_record" : "process_exit",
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
 * Retain stderr from a turn the CLI ended with exit code 0.
 *
 * Kept separate from `logSandboxOpenCodeExit` on purpose: that event means the
 * process failed, and reusing it would report healthy turns as exits. A silent
 * return when there is nothing to say keeps this off the normal path — the
 * overwhelming majority of clean turns emit no diagnostics at all.
 */
function logSandboxOpenCodeCleanExitDiagnostics(input: { diagnostics: string; cwd: string; model: string }): void {
  if (!input.diagnostics) return;
  sandboxCleanExitDiagnosticLogger({ cwd: input.cwd, model: input.model, diagnostics: input.diagnostics });
}

export function opencodeCliArgs(opts: OpenCodeCliArgsOptions): string[] {
  const args = ["run", "--format", "json", "--model", opencodeCliModel(opts.model)];
  if (opts.cwd) args.push("--dir", opts.cwd);
  const variant = opencodeVariantForReasoningEffort(opts.reasoningEffort, opts.model);
  if (variant) args.push("--variant", variant);
  if (opts.providerSessionId) args.push("--session", opts.providerSessionId);
  args.push(opts.prompt);
  return args;
}

function opencodeCliModel(model: string | undefined): string {
  const resolved = model ?? DEFAULT_MODEL_BY_PROVIDER.opencode;
  const openrouterId = openrouterModelId(resolved);
  if (openrouterId) return `openrouter/${openrouterId}`;
  return resolved;
}

function openCodeSandboxFailClosed(opts: ProviderRunOpts, message: string): ProviderRunResult {
  async function* events(): AsyncGenerator<NormalizedEvent> {
    yield {
      type: "session.started",
      provider: "opencode",
      providerSessionId: opts.providerSessionId,
      model: opts.model ?? DEFAULT_MODEL_BY_PROVIDER.opencode,
    };
    yield { type: "session.error", message, recoverable: false };
  }
  return { events: events(), async interrupt() {} };
}

export function opencodeVariantForReasoningEffort(
  effort: AgentReasoningEffort | undefined,
  model: string = DEFAULT_MODEL_BY_PROVIDER.opencode,
): string | undefined {
  if (openrouterModelId(model) === OPENCODE_KIMI_K3_MODEL_ID) return "max";
  if (effort === "low") return "minimal";
  if (effort === "xhigh") return "max";
  return effort;
}

export function opencodeProcessEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
  return agentProcessEnv(source, "opencode", {
    OPENCODE_CLIENT: "somic",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: source.OPENCODE_DISABLE_DEFAULT_PLUGINS ?? "1",
  });
}

function openCodeStateDirectories(statePaths: ReturnType<typeof resolveProviderStatePaths>): string[] {
  return [
    statePaths.openCodeConfigDir,
    statePaths.openCodeXdgConfigHome,
    statePaths.openCodeXdgDataHome,
    statePaths.openCodeXdgCacheHome,
    statePaths.openCodeXdgStateHome,
  ].filter((path): path is string => path !== null);
}

function withOpenCodeStateEnv(
  env: Record<string, string>,
  cwd: string,
  statePaths: ReturnType<typeof resolveProviderStatePaths>,
  sandboxed: boolean,
): Record<string, string> {
  if (!statePaths.openCodeConfigDir) return env;
  const runtimePath = (path: string | null): string => {
    if (!path) throw new Error("OpenCode state path missing");
    return sandboxed ? relative(cwd, path).split("\\").join("/") : path;
  };
  return {
    ...env,
    OPENCODE_CONFIG_DIR: runtimePath(statePaths.openCodeConfigDir),
    XDG_CONFIG_HOME: runtimePath(statePaths.openCodeXdgConfigHome),
    XDG_DATA_HOME: runtimePath(statePaths.openCodeXdgDataHome),
    XDG_CACHE_HOME: runtimePath(statePaths.openCodeXdgCacheHome),
    XDG_STATE_HOME: runtimePath(statePaths.openCodeXdgStateHome),
  };
}

async function* withProviderCleanup(
  events: AsyncIterable<NormalizedEvent>,
  cleanup: () => void,
): AsyncGenerator<NormalizedEvent> {
  try {
    yield* events;
  } finally {
    cleanup();
  }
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
  throw new Error(`opencode CLI ${name} pipe was not readable`);
}
