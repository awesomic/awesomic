import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ProviderAuthHostLease } from "./claude-subscription-validation.ts";
import {
  buildCodexAppServerEnv,
  CODEX_APP_SERVER_EXIT_GRACE_MS,
  CODEX_APP_SERVER_REQUEST_TIMEOUT_MS,
  type CodexAppServerProcess,
  spawnCodexAppServer,
  terminateCodexAppServerProcess,
  withCodexAppServerTimeout as withCodexAppServerTimeoutBase,
} from "./codex-app-server.ts";
import { resolveCodexCliCommand } from "./codex-cli-command.ts";
import type { ProviderDeviceFlowErrorCode } from "./provider-device-flow.ts";
import { CODEX_DEVICE_VERIFICATION_ORIGIN } from "./provider-subscription-contract.ts";
import { type CodexChatGptAuthJson, readCodexAuthJsonFile } from "./provider-subscription-crypto.ts";

export const CODEX_DEVICE_AUTH_ROOT = join(tmpdir(), "awesomic-provider-device-auth");
export const CODEX_DEVICE_AUTH_HOME_PREFIX = "codex-connect-";
export const CODEX_DEVICE_AUTH_TIMEOUT_MS = 10 * 60 * 1_000;
export { CODEX_APP_SERVER_EXIT_GRACE_MS, CODEX_APP_SERVER_REQUEST_TIMEOUT_MS };

export async function withCodexAppServerTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return withCodexAppServerTimeoutBase(promise, timeoutMs).catch(() => {
    throw new Error("Codex device sign-in is unavailable");
  });
}

export function assertCodexDeviceAuthRootStat(
  stat: Pick<Stats, "isDirectory" | "isSymbolicLink" | "mode" | "uid">,
  expectedUid: number | null,
): void {
  const unsafeRoot =
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (stat.mode & 0o777) !== 0o700 ||
    (expectedUid !== null && stat.uid !== expectedUid);
  if (unsafeRoot) throw new Error("Codex device auth root is unsafe");
}

interface AppServerMessage {
  id?: number;
  method?: string;
  result?: unknown;
  error?: unknown;
  params?: unknown;
}

type AppServerProcess = CodexAppServerProcess;

interface PendingFlow {
  flowId: string;
  loginId: string;
  userId: string;
  label: string | null;
  riskAckVersion: number;
  reconnectAccountId: string | null;
  authHome: string;
  deviceLease: ProviderAuthHostLease | null;
  process: AppServerProcess;
  timeout: ReturnType<typeof setTimeout>;
  cleanupPromise?: Promise<void>;
}

interface BlockedAdmission {
  lease: ProviderAuthHostLease | null;
  authHome?: string;
  process?: AppServerProcess;
}

export interface CodexDeviceAuthCompletion {
  flowId: string;
  userId: string;
  label: string | null;
  riskAckVersion: number;
  reconnectAccountId: string | null;
  authJson: CodexChatGptAuthJson;
}

export interface CodexDeviceAuthLifecycle {
  completed(userId: string, flowId: string): Promise<void>;
  /** `errorCode` is set only when `onComplete` refused with a named reason. */
  failed(userId: string, flowId: string, errorCode?: ProviderDeviceFlowErrorCode): Promise<void>;
}

/** Thrown by `onComplete` to refuse a finished sign-in with a reason the person can read. */
export class CodexDeviceAuthRefusal extends Error {
  constructor(readonly code: ProviderDeviceFlowErrorCode) {
    super(code);
    this.name = "CodexDeviceAuthRefusal";
  }
}

export interface CodexDeviceFlowIntent {
  label: string | null;
  riskAckVersion: number;
  reconnectAccountId: string | null;
}

interface CodexDeviceAuthManagerDeps {
  /**
   * Cross-worker host-provider fence. It spans one live flow so no other
   * user's host turn or credential-bearing connection can share the OS
   * namespace while the auth home exists.
   */
  acquireHostLease?(): Promise<ProviderAuthHostLease>;
  lifecycle: CodexDeviceAuthLifecycle;
  onComplete(input: CodexDeviceAuthCompletion): Promise<void>;
  command?: string;
  resolveCliEntrypoint?: () => string;
  authRoot?: string;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  exitGraceMs?: number;
  spawn?: (command: string[], options: { env: Record<string, string> }) => AppServerProcess;
  chmodPath?: (path: string, mode: number) => Promise<void>;
  removePath?: (path: string) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseCodexDeviceLoginResponse(value: unknown): {
  loginId: string;
  verificationUrl: string;
  userCode: string;
} {
  if (
    !isRecord(value) ||
    value.type !== "chatgptDeviceCode" ||
    typeof value.loginId !== "string" ||
    typeof value.verificationUrl !== "string" ||
    typeof value.userCode !== "string"
  ) {
    throw new Error("Codex device sign-in is unavailable");
  }
  let url: URL;
  try {
    url = new URL(value.verificationUrl);
  } catch {
    throw new Error("Codex device sign-in is unavailable");
  }
  if (
    url.origin !== CODEX_DEVICE_VERIFICATION_ORIGIN ||
    value.loginId.length > 256 ||
    value.userCode.length > 128 ||
    !/^[A-Z0-9-]+$/i.test(value.userCode)
  ) {
    throw new Error("Codex device sign-in is unavailable");
  }
  return {
    loginId: value.loginId,
    verificationUrl: url.toString(),
    userCode: value.userCode,
  };
}

export function buildCodexDeviceAuthEnv(authHome: string): Record<string, string> {
  return buildCodexAppServerEnv(authHome);
}

export function createCodexDeviceAuthManager(deps: CodexDeviceAuthManagerDeps) {
  const authRoot = resolve(deps.authRoot ?? CODEX_DEVICE_AUTH_ROOT);
  const timeoutMs = deps.timeoutMs ?? CODEX_DEVICE_AUTH_TIMEOUT_MS;
  const requestTimeoutMs = deps.requestTimeoutMs ?? CODEX_APP_SERVER_REQUEST_TIMEOUT_MS;
  const exitGraceMs = deps.exitGraceMs ?? CODEX_APP_SERVER_EXIT_GRACE_MS;
  const spawn = deps.spawn ?? spawnCodexAppServer;
  const acquireHostLease = deps.acquireHostLease;
  const chmodPath = deps.chmodPath ?? chmod;
  const removePath = deps.removePath ?? ((path: string) => rm(path, { recursive: true, force: true }));
  const pendingByFlow = new Map<string, PendingFlow>();
  const flowByLogin = new Map<string, string>();
  const completingFlows = new Set<string>();
  const completionPromises = new Map<string, Promise<void>>();
  const completingByFlow = new Map<string, PendingFlow>();
  let rootReady: Promise<void> | null = null;
  let blockedAdmission: BlockedAdmission | null = null;
  let shuttingDown = false;

  function ensureRoot(): Promise<void> {
    if (rootReady) return rootReady;
    rootReady = (async () => {
      let rootStat: Stats;
      try {
        rootStat = await lstat(authRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // Another manager may create the root between the lstat and this mkdir;
        // whoever made it, the stat check below still decides whether it is safe.
        await mkdir(authRoot, { mode: 0o700 }).catch((mkdirError: NodeJS.ErrnoException) => {
          if (mkdirError.code !== "EEXIST") throw mkdirError;
        });
        rootStat = await lstat(authRoot);
      }
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
      assertCodexDeviceAuthRootStat(rootStat, expectedUid);
    })();
    return rootReady;
  }

  async function removeAndVerifyUnlocked(authHome: string): Promise<void> {
    const resolvedHome = resolve(authHome);
    if (!resolvedHome.startsWith(`${authRoot}/`)) throw new Error("Codex device auth-home teardown is unsafe");
    await removePath(resolvedHome);
    try {
      await lstat(resolvedHome);
      throw new Error("Codex device auth-home teardown failed");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async function terminateAndRemove(process: AppServerProcess, authHome: string): Promise<void> {
    let terminationError: unknown;
    await terminateCodexAppServerProcess(process, exitGraceMs).catch((error) => {
      terminationError = error;
    });
    await removeAndVerifyUnlocked(authHome);
    if (terminationError) throw terminationError;
  }

  async function recoverBlockedAdmission(state: BlockedAdmission): Promise<void> {
    if (state.authHome) {
      if (state.process) await terminateAndRemove(state.process, state.authHome);
      else await removeAndVerifyUnlocked(state.authHome);
      state.authHome = undefined;
      state.process = undefined;
    }
    if ((await readdir(authRoot)).length > 0) {
      throw new Error("Codex device auth root contains unverified state");
    }
  }

  async function claimAdmissionLease(): Promise<ProviderAuthHostLease | undefined> {
    const retained = blockedAdmission;
    if (!retained) return (await acquireHostLease?.()) ?? undefined;
    blockedAdmission = null;
    try {
      await recoverBlockedAdmission(retained);
      return retained.lease ?? undefined;
    } catch {
      blockedAdmission = retained;
      throw new Error("Codex device auth teardown could not be verified");
    }
  }

  async function cleanup(flow: PendingFlow): Promise<void> {
    clearTimeout(flow.timeout);
    if (flow.cleanupPromise) return flow.cleanupPromise;
    const cleanupPromise = (async () => {
      const deviceLease = flow.deviceLease;
      await terminateAndRemove(flow.process, flow.authHome);
      await deviceLease?.release();
      flow.deviceLease = null;
      pendingByFlow.delete(flow.flowId);
      flowByLogin.delete(flow.loginId);
    })()
      .catch(() => {
        // Retain the flow and its cross-worker host lease. A later explicit
        // cancel/shutdown may retry the exact teardown, but no other host
        // credential-bearing process may run while residue is unverified.
        throw new Error("Codex device auth teardown could not be verified");
      })
      .finally(() => {
        flow.cleanupPromise = undefined;
      });
    flow.cleanupPromise = cleanupPromise;
    return cleanupPromise;
  }

  async function failAndClose(flow: PendingFlow, errorCode?: ProviderDeviceFlowErrorCode): Promise<void> {
    await cleanup(flow);
    await deps.lifecycle.failed(flow.userId, flow.flowId, errorCode).catch(() => undefined);
  }

  async function runCompletion(flow: PendingFlow, success: boolean): Promise<void> {
    completingFlows.add(flow.flowId);
    let teardownAttempted = false;
    try {
      if (!success) throw new Error("Codex device sign-in failed");
      const authJson = await readCodexAuthJsonFile(join(flow.authHome, "auth.json"));
      // The account must not become usable while its host process or plaintext
      // auth home can still be reached. This is exact flow teardown, not the
      // deleted per-turn cleanup/quarantine state machine.
      teardownAttempted = true;
      await cleanup(flow);
      await deps.onComplete({
        flowId: flow.flowId,
        userId: flow.userId,
        label: flow.label,
        riskAckVersion: flow.riskAckVersion,
        reconnectAccountId: flow.reconnectAccountId,
        authJson,
      });
      await deps.lifecycle.completed(flow.userId, flow.flowId);
    } catch (error) {
      if (teardownAttempted && pendingByFlow.has(flow.flowId)) return;
      // Functional failure is published only after the exact auth home is
      // verified absent. Teardown failure keeps the flow and host lease live
      // without writing cleanup-specific account/device-flow state.
      await failAndClose(flow, error instanceof CodexDeviceAuthRefusal ? error.code : undefined).catch(() => undefined);
    } finally {
      completingFlows.delete(flow.flowId);
      completingByFlow.delete(flow.flowId);
    }
  }

  function handleCompletion(loginId: string, success: boolean): Promise<void> {
    if (shuttingDown) return Promise.resolve();
    const flowId = flowByLogin.get(loginId);
    const flow = flowId ? pendingByFlow.get(flowId) : undefined;
    if (!flow) return Promise.resolve();
    const existing = completionPromises.get(flow.flowId);
    if (existing) return existing;
    completingByFlow.set(flow.flowId, flow);
    const completion = runCompletion(flow, success).finally(() => {
      completionPromises.delete(flow.flowId);
    });
    completionPromises.set(flow.flowId, completion);
    return completion;
  }

  async function readMessages(
    process: AppServerProcess,
    responses: Map<number, (message: AppServerMessage) => void>,
  ): Promise<void> {
    const reader = process.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffered += decoder.decode(chunk.value, { stream: true });
        while (buffered.includes("\n")) {
          const newline = buffered.indexOf("\n");
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          let message: AppServerMessage;
          try {
            message = JSON.parse(line) as AppServerMessage;
          } catch {
            continue;
          }
          if (typeof message.id === "number") responses.get(message.id)?.(message);
          if (message.method === "account/login/completed" && isRecord(message.params)) {
            const loginId = message.params.loginId;
            const success = message.params.success;
            if (typeof loginId === "string" && typeof success === "boolean") {
              void handleCompletion(loginId, success).catch(() => undefined);
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async function request(
    process: AppServerProcess,
    responses: Map<number, (message: AppServerMessage) => void>,
    id: number,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const response = new Promise<AppServerMessage>((resolveResponse) => responses.set(id, resolveResponse));
    process.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    await process.stdin.flush();
    const message = await withCodexAppServerTimeout(response, requestTimeoutMs);
    responses.delete(id);
    if (message.error !== undefined) throw new Error("Codex device sign-in is unavailable");
    return message.result;
  }

  async function start(input: {
    flowId: string;
    userId: string;
    label: string | null;
    riskAckVersion: number;
    reconnectAccountId: string | null;
  }) {
    if (shuttingDown) throw new Error("Codex device sign-in is unavailable");
    if (
      [...pendingByFlow.values()].some((flow) => flow.userId === input.userId) ||
      [...completingByFlow.values()].some((flow) => flow.userId === input.userId)
    ) {
      throw new Error("Codex device sign-in is unavailable");
    }
    let authHome: string | undefined;
    let child: AppServerProcess | undefined;
    let deviceLease: ProviderAuthHostLease | undefined;
    try {
      await startupSweep;
      deviceLease = await claimAdmissionLease();
      const rootEntries = await readdir(authRoot);
      if (rootEntries.length > 0) {
        // Never delete or reuse unknown prior-flow state during admission. The
        // manager owns the held cross-worker lease until an exact later retry
        // verifies that the root is empty.
        blockedAdmission = { lease: deviceLease ?? null };
        deviceLease = undefined;
        throw new Error("Codex device auth root contains unverified state");
      }
      authHome = await mkdtemp(join(authRoot, CODEX_DEVICE_AUTH_HOME_PREFIX));
      await chmodPath(authHome, 0o700);
      const command = resolveCodexCliCommand(deps.command ?? process.env.CODEX_COMMAND, deps.resolveCliEntrypoint);
      child = spawn([...command, "app-server", "--stdio"], {
        env: buildCodexDeviceAuthEnv(authHome),
      });
      void child.stderr.pipeTo(new WritableStream({ write() {} })).catch(() => undefined);
      const responses = new Map<number, (message: AppServerMessage) => void>();
      void readMessages(child, responses).catch(() => undefined);
      await request(child, responses, 1, "initialize", {
        clientInfo: { name: "awesomic-studio", title: "Awesomic", version: "1" },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          mcpServerOpenaiFormElicitation: false,
          optOutNotificationMethods: [],
        },
      });
      child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      await child.stdin.flush();
      const login = parseCodexDeviceLoginResponse(
        await request(child, responses, 2, "account/login/start", { type: "chatgptDeviceCode" }),
      );
      const flowId = input.flowId;
      const timeout = setTimeout(() => {
        const flow = pendingByFlow.get(flowId);
        if (!flow) return;
        void failAndClose(flow).catch(() => undefined);
      }, timeoutMs);
      const flow: PendingFlow = {
        flowId,
        loginId: login.loginId,
        userId: input.userId,
        label: input.label,
        riskAckVersion: input.riskAckVersion,
        reconnectAccountId: input.reconnectAccountId,
        authHome,
        deviceLease: deviceLease ?? null,
        process: child,
        timeout,
      };
      deviceLease = undefined;
      pendingByFlow.set(flowId, flow);
      flowByLogin.set(login.loginId, flowId);
      void child.exited
        .then(() => {
          const exitedFlow = pendingByFlow.get(flowId);
          if (!exitedFlow || exitedFlow.cleanupPromise || completingFlows.has(flowId)) return;
          return failAndClose(exitedFlow);
        })
        .catch(() => undefined);
      return {
        flowId,
        verificationUrl: login.verificationUrl,
        userCode: login.userCode,
        expiresInSeconds: Math.floor(timeoutMs / 1_000),
      };
    } catch {
      if (authHome) {
        try {
          if (child) await terminateAndRemove(child, authHome);
          else await removeAndVerifyUnlocked(authHome);
        } catch {
          blockedAdmission = {
            authHome,
            lease: deviceLease ?? null,
            process: child,
          };
          deviceLease = undefined;
        }
      }
      await deviceLease?.release().catch(() => undefined);
      deviceLease = undefined;
      throw new Error("Codex device sign-in is unavailable");
    }
  }

  async function cancel(flowId: string): Promise<void> {
    const completion = completionPromises.get(flowId);
    if (completion) {
      await completion;
      return;
    }
    const flow = pendingByFlow.get(flowId);
    if (!flow) return;
    try {
      // The local process/auth-home teardown below is authoritative; the
      // provider cancellation RPC is best effort.
      flow.process.stdin.write(
        `${JSON.stringify({ id: 3, method: "account/login/cancel", params: { loginId: flow.loginId } })}\n`,
      );
      await flow.process.stdin.flush();
    } catch {
      // Provider cancellation acknowledgement is not authoritative. Verified
      // local process and auth-home cleanup remains mandatory below.
    }
    await cleanup(flow);
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true;
    await startupSweep;
    const completionResults = await Promise.allSettled([...completionPromises.values()]);
    if (completionResults.some((result) => result.status === "rejected")) {
      throw new Error("Codex device auth completion could not be drained");
    }
    const pending = [...pendingByFlow.values()];
    await Promise.all(pending.map((flow) => failAndClose(flow)));
    const retained = blockedAdmission;
    if (!retained) return;
    blockedAdmission = null;
    try {
      await recoverBlockedAdmission(retained);
      await retained.lease?.release();
    } catch {
      blockedAdmission = retained;
      throw new Error("Codex device auth teardown could not be verified");
    }
  }

  const startupSweep = ensureRoot();

  function has(flowId: string): boolean {
    return pendingByFlow.has(flowId) || completingByFlow.has(flowId);
  }

  function matchesIntent(flowId: string, intent: CodexDeviceFlowIntent): boolean {
    const flow = pendingByFlow.get(flowId) ?? completingByFlow.get(flowId);
    return Boolean(
      flow &&
        flow.label === intent.label &&
        flow.riskAckVersion === intent.riskAckVersion &&
        flow.reconnectAccountId === intent.reconnectAccountId,
    );
  }

  return { cancel, has, matchesIntent, shutdown, start, startupSweep };
}

export type CodexDeviceAuthManager = ReturnType<typeof createCodexDeviceAuthManager>;
