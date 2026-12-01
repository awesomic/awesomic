import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { ResolvedAgentDevServerConfig } from "@/agent/dev-server-config.ts";
import { buildLocalDevServerUrl, loadAgentDevServerConfig } from "@/agent/dev-server-config.ts";
import {
  type AgentDevServerCwdOwnership,
  defaultAgentDevServerCwdOwnership,
  normalizeAgentDevServerCwdPath,
} from "@/agent/dev-server-cwd-ownership.ts";
import {
  agentFilesystemEnvironment,
  agentFilesystemSpawnCommand,
  agentFilesystemSpawnEnv,
  prepareHostAgentFilesystem,
} from "@/agent/providers/filesystem-confinement.ts";
import {
  type AgentFilesystemPolicy,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
  agentFilesystemPolicyWorkingRoot,
  parseAgentFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import { redactRuntimeSecrets } from "@/runtime/redact-runtime-secrets.ts";
import { projectIdFromProjectVmName } from "@/sandbox/project-vm-name.ts";
import { NotFoundError, WorkerError } from "@/shared/index.ts";

const MAX_LOG_LINES = 200;
const STOP_GRACE_MS = 1_500;
const START_READY_TIMEOUT_MS = 8_000;
const SERVICE_START_TIMEOUT_MS = 120_000;
const SERVICE_READY_TIMEOUT_MS = 30_000;
const START_READY_POLL_MS = 250;
const HEALTH_FETCH_TIMEOUT_MS = 500;
const SAFE_DEV_SERVER_ENV_KEYS = ["HOME", "PATH", "USER", "LANG", "TERM", "BUN_INSTALL", "NODE_ENV"] as const;
// zsh only exists on macOS dev machines; the prod worker container (Debian-based
// bun image) ships bash + sh. Resolve at startup instead of hardcoding.
const HOST_SHELL_CANDIDATES = ["/bin/zsh", "/bin/bash"] as const;
const HOST_SHELL_FALLBACK = "/bin/sh";
const SANDBOX_SHELL = "/bin/sh";
const STARTS_CLOSED_MESSAGE = "Agent dev server manager no longer accepts starts";
const DEFAULT_MAX_COMMITTED_SESSION_TOMBSTONES = 4_096;
const DEFAULT_COMMITTED_SESSION_TOMBSTONE_TTL_MS = 5 * 60_000;

export const AGENT_DEV_SERVER_SESSION_DRAINING_CODE = "AGENT_DEV_SERVER_SESSION_DRAINING";

export { AGENT_DEV_SERVER_CWD_BUSY_CODE } from "@/agent/dev-server-cwd-ownership.ts";

export function resolveHostShell(candidates: readonly string[] = HOST_SHELL_CANDIDATES): string {
  for (const shell of candidates) {
    if (existsSync(shell)) return shell;
  }
  return HOST_SHELL_FALLBACK;
}

const HOST_SHELL = resolveHostShell();

export type AgentDevServerState = "stopped" | "running" | "exited";
export type AgentDevServerLogStream = "stdout" | "stderr" | "system";

export interface AgentDevServerLogLine {
  stream: AgentDevServerLogStream;
  text: string;
  ts: string;
}

export interface AgentDevServerStatus {
  sessionId: string;
  state: AgentDevServerState;
  config: ResolvedAgentDevServerConfig;
  command: string;
  installCommand: string | null;
  phaseResults: AgentDevServerPhaseResult[];
  devServerProcessId: string | null;
  cwdPath: string;
  url: string;
  startedAt: string | null;
  exitedAt: string | null;
  exitCode: number | null;
  signalCode: string | null;
  logs: AgentDevServerLogLine[];
}

export type AgentDevServerPhaseKind = "service" | "install" | "setup" | "app" | "health" | "verify";
export type AgentDevServerPhaseState = "running" | "passed" | "failed";

export interface AgentDevServerPhaseResult {
  kind: AgentDevServerPhaseKind;
  name: string;
  state: AgentDevServerPhaseState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
}

export interface StartAgentDevServerInput {
  sessionId: string;
  cwdPath: string;
  config?: ResolvedAgentDevServerConfig;
  sandbox?: AgentDevServerSandboxHandle | null;
  filesystemPolicy?: AgentFilesystemPolicy;
  requireFilesystemConfinement?: boolean;
}

export interface AgentDevServerTaskDrainToken {
  readonly drained: Promise<void>;
  commit(): void;
  release(): void;
}

export interface AgentDevServerManagerOptions {
  maxCommittedSessionTombstones?: number;
  committedSessionTombstoneTtlMs?: number;
  now?: () => number;
}

export class AgentDevServerSessionDrainingError extends WorkerError {
  constructor(readonly sessionId: string) {
    super("This task session is being deleted; retry from an active task", AGENT_DEV_SERVER_SESSION_DRAINING_CODE, 409);
    this.name = "AgentDevServerSessionDrainingError";
  }
}

export interface AgentDevServerDetachedCommand {
  readonly cmdId?: string;
  logs(): AsyncIterable<{ stream: "stdout" | "stderr"; data: string }>;
  wait(): Promise<{ exitCode: number }>;
  kill(signal?: "SIGTERM" | "SIGKILL"): Promise<void>;
}

export class AgentDevServerTerminationUnconfirmedError extends Error {
  constructor() {
    super("App server command did not confirm exit after bounded termination");
    this.name = "AgentDevServerTerminationUnconfirmedError";
  }
}

interface AgentDevServerTerminationTiming {
  termRpcMs: number;
  termGraceMs: number;
  killRpcMs: number;
  killGraceMs: number;
}

/**
 * Bounds both provider kill RPCs and exit confirmation. A provider may apply a
 * signal but never settle the RPC; confirmed exit still wins without replaying
 * the lifecycle action. An unconfirmed exit throws so the caller retains its
 * durable process receipt instead of reporting a false stopped state.
 */
export async function terminateAgentDevServerDetachedCommand(
  command: AgentDevServerDetachedCommand,
  timing: AgentDevServerTerminationTiming = {
    termRpcMs: STOP_GRACE_MS,
    termGraceMs: STOP_GRACE_MS,
    killRpcMs: HEALTH_FETCH_TIMEOUT_MS,
    killGraceMs: HEALTH_FETCH_TIMEOUT_MS,
  },
): Promise<void> {
  let exitConfirmed = false;
  const exit = command.wait().then((result) => {
    exitConfirmed = true;
    return result;
  });
  const confirmedExit = exit.then(
    () => undefined,
    () => new Promise<never>(() => undefined),
  );

  await Promise.race([command.kill("SIGTERM").catch(() => undefined), sleep(timing.termRpcMs)]);
  if (!exitConfirmed) await Promise.race([confirmedExit, sleep(timing.termGraceMs)]);
  if (!exitConfirmed) {
    await Promise.race([command.kill("SIGKILL").catch(() => undefined), sleep(timing.killRpcMs)]);
  }
  if (!exitConfirmed) await Promise.race([confirmedExit, sleep(timing.killGraceMs)]);
  if (!exitConfirmed) throw new AgentDevServerTerminationUnconfirmedError();
  await exit;
}

export interface AgentDevServerSandboxHandle {
  readonly workspaceRoot?: string;
  /** The VM's name; a shared project VM's preview outlives this worker. */
  readonly name?: string;
  mkdir?(path: string, recursive?: boolean): Promise<void>;
  removeFile?(path: string): Promise<void>;
  exists?(path: string): Promise<boolean>;
  runCommand(
    cmd: string,
    args: string[],
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      filesystemPolicy?: AgentFilesystemPolicy;
    },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  runCommandDetached(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string>; filesystemPolicy?: AgentFilesystemPolicy },
  ): Promise<AgentDevServerDetachedCommand>;
  /** Host-owned Vercel app lane. Never selected from app/provider input. */
  runAppCommand?(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; filesystemPolicy?: AgentFilesystemPolicy },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  runAppCommandDetached?(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string>; filesystemPolicy?: AgentFilesystemPolicy },
  ): Promise<AgentDevServerDetachedCommand>;
}

type AgentDevServerProcess =
  | { kind: "host"; process: ReturnType<typeof Bun.spawn> }
  | { kind: "sandbox"; process: AgentDevServerDetachedCommand };

interface AgentDevServerRecord {
  sessionId: string;
  cwdPath: string;
  config: ResolvedAgentDevServerConfig;
  command: string;
  installCommand: string | null;
  phaseResults: AgentDevServerPhaseResult[];
  devServerProcessId: string | null;
  process: AgentDevServerProcess | null;
  sandbox: AgentDevServerSandboxHandle | null;
  filesystemPolicy: AgentFilesystemPolicy | null;
  startedAt: string | null;
  exitedAt: string | null;
  exitCode: number | null;
  signalCode: string | null;
  /** Explicit lifecycle stop is a successful stopped state, not a crashed app exit. */
  stopRequested: boolean;
  logs: AgentDevServerLogLine[];
  ownsCwd: boolean;
  startupSettled: Promise<void>;
  resolveStartupSettled: () => void;
  teardown: Promise<void> | null;
}

export class AgentDevServerManager {
  private readonly records = new Map<string, AgentDevServerRecord>();
  private readonly starts = new Map<string, Promise<AgentDevServerStatus>>();
  private readonly stops = new Map<string, Promise<AgentDevServerStatus>>();
  private readonly drainingSessionIds = new Set<string>();
  private readonly committedSessionTombstones = new Map<string, number>();
  private readonly maxCommittedSessionTombstones: number;
  private readonly committedSessionTombstoneTtlMs: number;
  private readonly now: () => number;
  private acceptingStarts = true;
  private stopAllPromise: Promise<void> | null = null;

  constructor(
    private readonly cwdOwnership: AgentDevServerCwdOwnership = defaultAgentDevServerCwdOwnership,
    options: AgentDevServerManagerOptions = {},
  ) {
    this.maxCommittedSessionTombstones =
      options.maxCommittedSessionTombstones ?? DEFAULT_MAX_COMMITTED_SESSION_TOMBSTONES;
    this.committedSessionTombstoneTtlMs =
      options.committedSessionTombstoneTtlMs ?? DEFAULT_COMMITTED_SESSION_TOMBSTONE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  async status(sessionId: string, cwdPath: string): Promise<AgentDevServerStatus> {
    const existing = this.records.get(sessionId);
    if (existing) return statusFromRecord(existing);
    const config = await loadAgentDevServerConfig(cwdPath, sessionId);
    return stoppedStatus(sessionId, cwdPath, config);
  }

  async start(input: StartAgentDevServerInput): Promise<AgentDevServerStatus> {
    this.assertAcceptingStarts();
    this.assertSessionStartAdmission(input.sessionId);
    if (!existsSync(input.cwdPath)) throw new NotFoundError("Session workspace", input.cwdPath);

    const pendingStart = this.starts.get(input.sessionId);
    if (pendingStart) return pendingStart;

    const start = this.startAfterPendingStop(input);
    this.starts.set(input.sessionId, start);
    try {
      return await start;
    } finally {
      if (this.starts.get(input.sessionId) === start) this.starts.delete(input.sessionId);
    }
  }

  private async startAfterPendingStop(input: StartAgentDevServerInput): Promise<AgentDevServerStatus> {
    const pendingStop = this.stops.get(input.sessionId);
    if (pendingStop) await pendingStop;
    this.assertAcceptingStarts();
    this.assertSessionStartAdmission(input.sessionId);

    let existing = this.records.get(input.sessionId);
    if (existing?.process) return statusFromRecord(existing);
    if (existing?.teardown) {
      await existing.teardown;
      this.assertAcceptingStarts();
      this.assertSessionStartAdmission(input.sessionId);
      existing = this.records.get(input.sessionId);
      if (existing?.process) return statusFromRecord(existing);
    }
    return this.startOwned(input);
  }

  private async startOwned(input: StartAgentDevServerInput): Promise<AgentDevServerStatus> {
    const ownsCwd = !input.sandbox;
    const runtimeCwdPath = ownsCwd
      ? await this.cwdOwnership.acquire(input.cwdPath, input.sessionId)
      : normalizeAgentDevServerCwdPath(input.cwdPath);
    let record: AgentDevServerRecord | null = null;

    try {
      const filesystemPolicy = resolveAppRuntimeFilesystemPolicy(input, runtimeCwdPath);
      if (filesystemPolicy && !input.sandbox) {
        prepareHostAgentFilesystem(filesystemPolicy);
      }
      const config = input.config ?? (await loadAgentDevServerConfig(runtimeCwdPath, input.sessionId));
      const command = buildStartCommand(config);
      const startupSettlement = Promise.withResolvers<void>();
      const activeRecord: AgentDevServerRecord = {
        sessionId: input.sessionId,
        cwdPath: runtimeCwdPath,
        config,
        command: config.devCommand,
        installCommand: config.installCommand,
        phaseResults: [],
        devServerProcessId: null,
        process: null,
        sandbox: input.sandbox ?? null,
        filesystemPolicy,
        startedAt: new Date().toISOString(),
        exitedAt: null,
        exitCode: null,
        signalCode: null,
        stopRequested: false,
        logs: [],
        ownsCwd,
        startupSettled: startupSettlement.promise,
        resolveStartupSettled: startupSettlement.resolve,
        teardown: null,
      };
      record = activeRecord;
      // Register before running any phase so a failure mid-startup can still tear
      // down services that already started (stop() reads from this map).
      this.records.set(input.sessionId, activeRecord);
      if (activeRecord.filesystemPolicy && activeRecord.sandbox?.runAppCommandDetached) {
        if (!activeRecord.sandbox.mkdir) {
          throw new Error("app filesystem temporary authority root preparation is unavailable");
        }
        await activeRecord.sandbox.mkdir(activeRecord.filesystemPolicy.temporaryRoot, true);
      }
      appendLog(activeRecord, "system", `Starting app on ${config.url}`);
      await startServices(activeRecord);
      if (config.installCommand) await runNamedPhaseCommand(activeRecord, "install", "install", config.installCommand);
      for (const setup of config.setupCommands) {
        await runNamedPhaseCommand(activeRecord, "setup", setup.name, setup.command);
      }

      const appPhase = appendPhase(activeRecord, "app", "dev-server");
      if (activeRecord.sandbox) {
        const runDetached = activeRecord.sandbox.runAppCommandDetached
          ? activeRecord.sandbox.runAppCommandDetached.bind(activeRecord.sandbox)
          : activeRecord.sandbox.runCommandDetached.bind(activeRecord.sandbox);
        const process = await runDetached(SANDBOX_SHELL, ["-c", command], {
          cwd: commandCwdPath(activeRecord),
          env: processEnvForRecord(activeRecord),
          ...(activeRecord.filesystemPolicy ? { filesystemPolicy: activeRecord.filesystemPolicy } : {}),
        });
        activeRecord.devServerProcessId = process.cmdId ?? null;
        activeRecord.process = { kind: "sandbox", process };
        consumeDetachedLogs(process, activeRecord);
        void process.wait().then(
          ({ exitCode }) => this.settleSandboxProcess(activeRecord, process, appPhase, { exitCode }),
          (error: unknown) => this.settleSandboxProcess(activeRecord, process, appPhase, { error }),
        );
      } else {
        const process = Bun.spawn(hostCommandArgv(activeRecord, HOST_SHELL, ["-c", command]), {
          cwd: commandCwdPath(activeRecord),
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
          env: hostCommandEnv(activeRecord),
          onExit: (_proc, exitCode, signalCode) => {
            if (activeRecord.process?.kind === "host" && activeRecord.process.process === process) {
              activeRecord.process = null;
            }
            if (activeRecord.stopRequested) {
              activeRecord.exitCode = null;
              activeRecord.signalCode = null;
              activeRecord.exitedAt = null;
              finishPhase(appPhase, "passed", null);
              appendLog(activeRecord, "system", "App server stopped");
            } else {
              activeRecord.exitCode = exitCode;
              activeRecord.signalCode = signalCode === null ? null : String(signalCode);
              activeRecord.exitedAt = new Date().toISOString();
              finishPhase(appPhase, exitCode === 0 ? "passed" : "failed", exitCode);
              appendLog(
                activeRecord,
                "system",
                `App server exited${exitCode === null ? "" : ` with code ${exitCode}`}`,
              );
            }
            this.containBackgroundTeardown(activeRecord);
          },
        });
        activeRecord.process = { kind: "host", process };
        void consumeProcessStream(process.stdout, "stdout", activeRecord);
        void consumeProcessStream(process.stderr, "stderr", activeRecord);
      }
      await waitForHealth(config, activeRecord);
      if (!activeRecord.process) {
        activeRecord.resolveStartupSettled();
        await this.teardownRecord(activeRecord);
        return statusFromRecord(activeRecord);
      }
      for (const verify of config.verifyCommands) {
        await runNamedPhaseCommand(activeRecord, "verify", verify.name, verify.command);
      }
      activeRecord.resolveStartupSettled();
      return statusFromRecord(activeRecord);
    } catch (err) {
      if (record) {
        appendLog(record, "system", err instanceof Error ? err.message : "App startup failed");
        record.resolveStartupSettled();
        await this.stopOwned(input.sessionId, runtimeCwdPath, false);
      } else if (ownsCwd) {
        this.cwdOwnership.release(runtimeCwdPath, input.sessionId);
      }
      throw err;
    }
  }

  async stop(sessionId: string, cwdPath: string): Promise<AgentDevServerStatus> {
    const pendingStop = this.stops.get(sessionId);
    if (pendingStop) return pendingStop;

    const stop = this.stopAfterPendingStart(sessionId, cwdPath);
    this.stops.set(sessionId, stop);
    try {
      return await stop;
    } finally {
      if (this.stops.get(sessionId) === stop) this.stops.delete(sessionId);
    }
  }

  async stopTaskSessions(sessions: readonly { id: string; cwdPath: string }[]): Promise<void> {
    const activeSessions = sessions.filter(({ id }) => this.starts.has(id) || this.records.has(id));
    const results = await Promise.allSettled(activeSessions.map(({ id, cwdPath }) => this.stop(id, cwdPath)));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  beginTaskSessionDrain(sessions: readonly { id: string; cwdPath: string }[]): AgentDevServerTaskDrainToken {
    this.purgeCommittedSessionTombstones();
    const sessionIds = new Set(sessions.map((session) => session.id));
    for (const sessionId of sessionIds) {
      if (this.drainingSessionIds.has(sessionId)) {
        throw new Error(`task app-runtime drain is already active for session: ${sessionId}`);
      }
    }
    for (const sessionId of sessionIds) this.drainingSessionIds.add(sessionId);

    let drainFinished = false;
    let disposition: "active" | "committed" | "released" = "active";
    const drained = this.stopTaskSessions(sessions).then(() => {
      drainFinished = true;
    });
    return {
      drained,
      commit: () => {
        if (disposition !== "active") return;
        if (!drainFinished) throw new Error("task app-runtime drain has not settled");
        disposition = "committed";
        for (const sessionId of sessionIds) {
          this.drainingSessionIds.delete(sessionId);
          this.committedSessionTombstones.delete(sessionId);
          this.committedSessionTombstones.set(sessionId, this.now() + this.committedSessionTombstoneTtlMs);
        }
        this.purgeCommittedSessionTombstones();
      },
      release: () => {
        if (disposition !== "active") return;
        disposition = "released";
        for (const sessionId of sessionIds) this.drainingSessionIds.delete(sessionId);
      },
    };
  }

  private async stopAfterPendingStart(sessionId: string, cwdPath: string): Promise<AgentDevServerStatus> {
    const pendingStart = this.starts.get(sessionId);
    if (pendingStart) {
      try {
        await pendingStart;
      } catch {
        // startOwned settles startup and tears down its partial record before rejecting.
      }
    }
    return this.stopOwned(sessionId, cwdPath, true);
  }

  private async stopOwned(
    sessionId: string,
    cwdPath: string,
    explicitLifecycleStop: boolean,
  ): Promise<AgentDevServerStatus> {
    const record = this.records.get(sessionId);
    if (!record) {
      return this.status(sessionId, cwdPath);
    }
    if (record.process) {
      record.stopRequested = explicitLifecycleStop;
      appendLog(record, "system", "Stopping app server");
      const proc = record.process;
      await terminateDevServerProcess(proc);
      record.process = null;
    }
    record.devServerProcessId = null;
    if (explicitLifecycleStop) {
      record.stopRequested = true;
      record.exitedAt = null;
      record.exitCode = null;
      record.signalCode = null;
    } else {
      record.exitedAt = new Date().toISOString();
    }
    await this.teardownRecord(record);
    return statusFromRecord(record);
  }

  stopAll(): Promise<void> {
    this.acceptingStarts = false;
    if (this.stopAllPromise) return this.stopAllPromise;
    const stopAll = this.stopAllOwned();
    this.stopAllPromise = stopAll;
    return stopAll;
  }

  private async stopAllOwned(): Promise<void> {
    await Promise.allSettled([...this.starts.values()]);
    await Promise.all(
      [...this.records.values()]
        .filter((record) => !outlivesWorker(record))
        .map(async (record) => {
          await this.stop(record.sessionId, record.cwdPath);
        }),
    );
  }

  private assertAcceptingStarts(): void {
    if (!this.acceptingStarts) throw new Error(STARTS_CLOSED_MESSAGE);
  }

  private assertSessionStartAdmission(sessionId: string): void {
    this.purgeCommittedSessionTombstones();
    if (this.drainingSessionIds.has(sessionId) || this.committedSessionTombstones.has(sessionId)) {
      throw new AgentDevServerSessionDrainingError(sessionId);
    }
  }

  private purgeCommittedSessionTombstones(): void {
    const currentTime = this.now();
    for (const [sessionId, expiresAt] of this.committedSessionTombstones) {
      if (expiresAt <= currentTime) this.committedSessionTombstones.delete(sessionId);
    }
    while (this.committedSessionTombstones.size > this.maxCommittedSessionTombstones) {
      const oldestSessionId = this.committedSessionTombstones.keys().next().value;
      if (typeof oldestSessionId !== "string") break;
      this.committedSessionTombstones.delete(oldestSessionId);
    }
  }

  private teardownRecord(record: AgentDevServerRecord): Promise<void> {
    if (record.teardown) return record.teardown;
    const teardown = (async () => {
      try {
        await record.startupSettled;
        await stopServices(record);
        await cleanupAppTemporaryRoot(record);
      } finally {
        if (record.ownsCwd) this.cwdOwnership.release(record.cwdPath, record.sessionId);
      }
    })();
    record.teardown = teardown;
    return teardown;
  }

  private settleSandboxProcess(
    record: AgentDevServerRecord,
    process: AgentDevServerDetachedCommand,
    appPhase: AgentDevServerPhaseResult,
    outcome: { exitCode: number } | { error: unknown },
  ): void {
    if (record.process?.kind === "sandbox" && record.process.process === process) {
      record.process = null;
    }
    if (record.stopRequested) {
      record.exitCode = null;
      record.signalCode = null;
      record.exitedAt = null;
      finishPhase(appPhase, "passed", null);
      appendLog(record, "system", "App server stopped");
    } else if ("exitCode" in outcome) {
      record.exitCode = outcome.exitCode;
      record.signalCode = null;
      record.exitedAt = new Date().toISOString();
      finishPhase(appPhase, outcome.exitCode === 0 ? "passed" : "failed", outcome.exitCode);
      appendLog(record, "system", `App server exited with code ${outcome.exitCode}`);
    } else {
      record.exitCode = null;
      record.signalCode = null;
      record.exitedAt = new Date().toISOString();
      finishPhase(appPhase, "failed", null);
      const message = outcome.error instanceof Error ? outcome.error.message : "Detached app command wait failed";
      appendLog(record, "system", `App server lifecycle observation failed: ${message}`);
    }
    this.containBackgroundTeardown(record);
  }

  private containBackgroundTeardown(record: AgentDevServerRecord): void {
    const teardown = this.teardownRecord(record);
    const contained = teardown.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "App server cleanup failed";
      appendLog(record, "system", `App server cleanup failed: ${message}`);
    });
    if (record.teardown === teardown) record.teardown = contained;
  }
}

export const defaultAgentDevServerManager = new AgentDevServerManager();

/**
 * A preview running on a shared project VM is the project's, not this
 * worker's: the VM outlives a worker restart, the app runtime receipt on the
 * VM lets the next worker find it, and every chat keeps looking at it. A
 * worker shutdown leaves it running; an explicit stop still stops it.
 */
function outlivesWorker(record: AgentDevServerRecord): boolean {
  const name = record.sandbox?.name;
  return record.process?.kind === "sandbox" && name !== undefined && projectIdFromProjectVmName(name) !== null;
}

function resolveAppRuntimeFilesystemPolicy(
  input: StartAgentDevServerInput,
  runtimeCwdPath: string,
): AgentFilesystemPolicy | null {
  if (!input.filesystemPolicy) {
    if (input.requireFilesystemConfinement) {
      throw new Error("app filesystem policy is required for confined app runtime");
    }
    return null;
  }
  const policy = parseAgentFilesystemPolicy(input.filesystemPolicy);
  if (policy.kind !== APP_PROJECT_ONLY_FILESYSTEM_POLICY && policy.kind !== APP_TASK_ONLY_FILESYSTEM_POLICY) {
    throw new Error("app runtime requires app-only filesystem policy");
  }
  const sandboxRoot = input.sandbox?.workspaceRoot;
  const workingRoot = agentFilesystemPolicyWorkingRoot(policy);
  const workingRootMatchesAuthority = sandboxRoot
    ? workingRoot.startsWith(`${sandboxRoot.replace(/\/+$/, "")}/`)
    : workingRoot === runtimeCwdPath;
  if (!workingRootMatchesAuthority || policy.authReadRoots.length !== 0) {
    throw new Error("app filesystem policy does not match the app runtime cwd");
  }
  return policy;
}

function commandCwdPath(record: AgentDevServerRecord): string {
  return record.filesystemPolicy ? agentFilesystemPolicyWorkingRoot(record.filesystemPolicy) : record.cwdPath;
}

function hostCommandArgv(record: AgentDevServerRecord, command: string, args: string[]): string[] {
  return agentFilesystemSpawnCommand(record.filesystemPolicy ?? undefined, command, args);
}

function hostCommandEnv(record: AgentDevServerRecord): Record<string, string> {
  return agentFilesystemSpawnEnv(record.filesystemPolicy ?? undefined, processEnvForRecord(record));
}

function stoppedStatus(sessionId: string, cwdPath: string, config: ResolvedAgentDevServerConfig): AgentDevServerStatus {
  return {
    sessionId,
    state: "stopped",
    config,
    command: config.devCommand,
    installCommand: config.installCommand,
    phaseResults: [],
    devServerProcessId: null,
    cwdPath,
    url: config.url,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    signalCode: null,
    logs: [],
  };
}

function statusFromRecord(record: AgentDevServerRecord): AgentDevServerStatus {
  return {
    sessionId: record.sessionId,
    state: record.process ? "running" : record.exitedAt ? "exited" : "stopped",
    config: record.config,
    command: record.command,
    installCommand: record.installCommand,
    phaseResults: [...record.phaseResults],
    devServerProcessId: record.devServerProcessId,
    cwdPath: record.cwdPath,
    url: record.config.url,
    startedAt: record.startedAt,
    exitedAt: record.exitedAt,
    exitCode: record.exitCode,
    signalCode: record.signalCode,
    logs: [...record.logs],
  };
}

function buildStartCommand(config: ResolvedAgentDevServerConfig): string {
  return `set -e\nexec ${config.devCommand}`;
}

async function startServices(record: AgentDevServerRecord): Promise<void> {
  for (const service of record.config.services) {
    appendLog(record, "system", `Starting service ${service.name}`);
    await runNamedPhaseCommand(
      record,
      "service",
      `${service.name}:start`,
      service.startCommand,
      SERVICE_START_TIMEOUT_MS,
    );
    if (service.readyCommand) await waitForServiceReady(record, service.name, service.readyCommand);
  }
}

async function stopServices(record: AgentDevServerRecord): Promise<void> {
  for (const service of [...record.config.services].reverse()) {
    if (!service.stopCommand) continue;
    appendLog(record, "system", `Stopping service ${service.name}`);
    try {
      await runNamedPhaseCommand(
        record,
        "service",
        `${service.name}:stop`,
        service.stopCommand,
        SERVICE_START_TIMEOUT_MS,
      );
    } catch (err) {
      appendLog(record, "system", err instanceof Error ? err.message : `Failed to stop service ${service.name}`);
    }
  }
}

async function waitForServiceReady(record: AgentDevServerRecord, serviceName: string, command: string): Promise<void> {
  const deadline = Date.now() + SERVICE_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await runReadinessCommand(record, command)) === 0) {
      appendLog(record, "system", `Service ${serviceName} ready`);
      return;
    }
    await sleep(START_READY_POLL_MS);
  }
  throw new Error(`Service ${serviceName} was not ready after ${SERVICE_READY_TIMEOUT_MS}ms`);
}

async function runShellCommand(record: AgentDevServerRecord, command: string, timeoutMs: number): Promise<void> {
  if (record.sandbox) {
    const runCommand = record.sandbox.runAppCommand
      ? record.sandbox.runAppCommand.bind(record.sandbox)
      : record.sandbox.runCommand.bind(record.sandbox);
    const result = await runCommand(SANDBOX_SHELL, ["-c", command], {
      cwd: commandCwdPath(record),
      env: processEnvForRecord(record),
      timeoutMs,
      ...(record.filesystemPolicy ? { filesystemPolicy: record.filesystemPolicy } : {}),
    });
    appendLog(record, "stdout", result.stdout);
    appendLog(record, "stderr", result.stderr);
    if (result.exitCode !== 0) throw new Error(`Command failed with code ${result.exitCode}: ${command}`);
    return;
  }
  const proc = Bun.spawn(hostCommandArgv(record, HOST_SHELL, ["-c", command]), {
    cwd: commandCwdPath(record),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: hostCommandEnv(record),
  });
  const stdoutDrained = consumeProcessStream(proc.stdout, "stdout", record);
  const stderrDrained = consumeProcessStream(proc.stderr, "stderr", record);
  const exitCode = await waitForProcess(proc, timeoutMs);
  // proc.exited can resolve before the stream readers see the final chunks; a
  // caller (the start route's failure path) reads record.logs immediately after
  // this throw, so the tail — usually the actual error line — must be in first.
  await Promise.all([stdoutDrained, stderrDrained]);
  if (exitCode !== 0) throw new Error(`Command failed with code ${exitCode}: ${command}`);
}

async function runNamedPhaseCommand(
  record: AgentDevServerRecord,
  kind: AgentDevServerPhaseKind,
  name: string,
  command: string,
  timeoutMs = SERVICE_START_TIMEOUT_MS,
): Promise<void> {
  const phase = appendPhase(record, kind, name);
  try {
    await runShellCommand(record, command, timeoutMs);
    finishPhase(phase, "passed", 0);
  } catch (err) {
    finishPhase(phase, "failed", null);
    throw err;
  }
}

async function runReadinessCommand(record: AgentDevServerRecord, command: string): Promise<number | null> {
  if (record.sandbox) {
    const runCommand = record.sandbox.runAppCommand
      ? record.sandbox.runAppCommand.bind(record.sandbox)
      : record.sandbox.runCommand.bind(record.sandbox);
    const result = await runCommand(SANDBOX_SHELL, ["-c", command], {
      cwd: commandCwdPath(record),
      env: processEnvForRecord(record),
      timeoutMs: HEALTH_FETCH_TIMEOUT_MS,
      ...(record.filesystemPolicy ? { filesystemPolicy: record.filesystemPolicy } : {}),
    });
    return result.exitCode;
  }
  const proc = Bun.spawn(hostCommandArgv(record, HOST_SHELL, ["-c", command]), {
    cwd: commandCwdPath(record),
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
    env: hostCommandEnv(record),
  });
  return waitForProcess(proc, HEALTH_FETCH_TIMEOUT_MS);
}

async function waitForProcess(proc: ReturnType<typeof Bun.spawn>, timeoutMs: number): Promise<number | null> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      proc.exited,
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve(null);
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function waitForHealth(config: ResolvedAgentDevServerConfig, record: AgentDevServerRecord): Promise<void> {
  const phase = appendPhase(record, "health", config.healthPath);
  const healthUrl = buildLocalDevServerUrl({ host: config.host, port: config.port, path: config.healthPath });
  const deadline = Date.now() + START_READY_TIMEOUT_MS;
  while (record.process && Date.now() < deadline) {
    let healthy = false;
    if (record.sandbox) {
      try {
        healthy = (await runReadinessCommand(record, `curl -fsS ${shellQuote(healthUrl)} >/dev/null`)) === 0;
      } catch {
        // Vercel may take longer than the per-probe RPC deadline to schedule a
        // command even though the app is already healthy. That is one missed
        // readiness sample, not a terminal startup result; the outer deadline
        // remains the single bounded settlement owner.
      }
    } else {
      healthy = await canReachHealthUrl(healthUrl);
    }
    if (healthy) {
      appendLog(record, "system", `App server ready at ${config.url}`);
      finishPhase(phase, "passed", 0);
      return;
    }
    await sleep(START_READY_POLL_MS);
  }
  if (record.process) {
    appendLog(record, "system", `App server still starting after ${START_READY_TIMEOUT_MS}ms`);
    finishPhase(phase, "failed", null);
  }
}

async function killDevServerProcess(proc: AgentDevServerProcess, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  if (proc.kind === "host") proc.process.kill(signal);
  else await proc.process.kill(signal);
}

async function terminateDevServerProcess(proc: AgentDevServerProcess): Promise<void> {
  if (proc.kind === "sandbox") {
    await terminateAgentDevServerDetachedCommand(proc.process);
    return;
  }
  await killDevServerProcess(proc, "SIGTERM");
  if (await waitForDevServerExit(proc, STOP_GRACE_MS)) return;
  await killDevServerProcess(proc, "SIGKILL");
  await waitForDevServerExit(proc, HEALTH_FETCH_TIMEOUT_MS);
}

async function waitForDevServerExit(proc: AgentDevServerProcess, timeoutMs: number): Promise<boolean> {
  const exited = proc.kind === "host" ? proc.process.exited.then(() => true) : proc.process.wait().then(() => true);
  return Promise.race([exited.catch(() => true), sleep(timeoutMs).then(() => false)]);
}

async function canReachHealthUrl(url: string): Promise<boolean> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), HEALTH_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendLog(record: AgentDevServerRecord, stream: AgentDevServerLogStream, text: string): void {
  const trimmed = text.replace(/\r/g, "").trimEnd();
  if (!trimmed) return;
  // Redact before storing: this is a whole, already-reassembled line (callers
  // buffer partial chunks until a newline — see consumeProcessStream/
  // consumeDetachedLogs), so a secret can never straddle two appendLog calls.
  // A command run on a DigitalOcean Droplet dev server (printenv, a verbose
  // build script, a curl error) can otherwise echo a real token straight into
  // this API's response.
  const redacted = redactRuntimeSecrets(trimmed);
  record.logs.push({ stream, text: redacted.slice(0, 2_000), ts: new Date().toISOString() });
  if (record.logs.length > MAX_LOG_LINES) record.logs.splice(0, record.logs.length - MAX_LOG_LINES);
}

function appendPhase(
  record: AgentDevServerRecord,
  kind: AgentDevServerPhaseKind,
  name: string,
): AgentDevServerPhaseResult {
  const phase: AgentDevServerPhaseResult = {
    kind,
    name,
    state: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
  };
  record.phaseResults.push(phase);
  return phase;
}

function finishPhase(phase: AgentDevServerPhaseResult, state: "passed" | "failed", exitCode: number | null): void {
  phase.state = state;
  phase.finishedAt = new Date().toISOString();
  phase.exitCode = exitCode;
}

function consumeProcessStream(
  stream: ReadableStream<Uint8Array> | null,
  name: "stdout" | "stderr",
  record: AgentDevServerRecord,
): Promise<void> {
  if (!stream) return Promise.resolve();
  const decoder = new TextDecoder();
  let pending = "";
  return (async () => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) appendLog(record, name, line);
      }
      pending += decoder.decode();
      appendLog(record, name, pending);
    } catch (err) {
      appendLog(record, "system", err instanceof Error ? err.message : "Failed to read app server output");
    } finally {
      reader.releaseLock();
    }
  })();
}

function consumeDetachedLogs(process: AgentDevServerDetachedCommand, record: AgentDevServerRecord): void {
  void (async () => {
    try {
      for await (const line of process.logs()) appendLog(record, line.stream, line.data);
    } catch (err) {
      appendLog(record, "system", err instanceof Error ? err.message : "Failed to read app server output");
    }
  })();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function processEnvForRecord(record: AgentDevServerRecord): Record<string, string> {
  return {
    ...safeBaseProcessEnv(),
    ...agentFilesystemEnvironment(record.filesystemPolicy ?? undefined),
    HOST: record.config.host,
    PORT: String(record.config.port),
    SOMIC_SESSION_ID: record.sessionId,
    SOMIC_RUNTIME_PROJECT: `somic-app-${record.sessionId.replace(/-/g, "").slice(0, 12)}`,
    SOMIC_DEV_SERVER_PORT: String(record.config.port),
    SOMIC_DEV_SERVER_URL: record.config.url,
  };
}

async function cleanupAppTemporaryRoot(record: AgentDevServerRecord): Promise<void> {
  const temporaryRoot = record.filesystemPolicy?.temporaryRoot;
  if (!temporaryRoot) return;
  if (record.sandbox) {
    if (!record.sandbox.removeFile || !record.sandbox.exists) {
      throw new Error("app filesystem temporary authority root cleanup is unavailable");
    }
    await record.sandbox.removeFile(temporaryRoot);
    if (await record.sandbox.exists(temporaryRoot)) {
      throw new Error("app filesystem temporary authority root cleanup failed");
    }
    return;
  }
  await rm(temporaryRoot, { recursive: true, force: true });
  if (existsSync(temporaryRoot)) throw new Error("app filesystem temporary authority root cleanup failed");
}

function safeBaseProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_DEV_SERVER_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}
