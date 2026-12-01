// worker-engine/src/sandbox/backend.ts

import type { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import type { WorkspaceIgnoreRules } from "../agent/workspace-ignore-rules.ts";
import type { AgentFilesystemPolicy } from "../runtime/agent-filesystem-policy.ts";
import type { ProjectVmDriveLayout } from "./project-vm-drive.ts";

/**
 * Fixed host-maintenance call sites. This is deliberately not a request,
 * provider, or tool-selected capability: command authority is selected by the
 * worker's internal caller before it reaches a SandboxHandle.
 */
export const TRUSTED_CONTROL_PLANE_CALLERS = [
  "agent-workspace-isolation",
  "cursor-fake-broker",
  "cursor-provider-auth",
  "file-bridge",
  "its-live-deps",
  "provider-credential-materializer",
  "provider-process-generation",
  "scripted-turns",
] as const;

export type TrustedControlPlaneCaller = (typeof TRUSTED_CONTROL_PLANE_CALLERS)[number];

export const SANDBOX_WORKSPACE_RESTORE_STATE = {
  Complete: "complete",
  Incomplete: "incomplete",
} as const;

export type SandboxWorkspaceRestoreState =
  (typeof SANDBOX_WORKSPACE_RESTORE_STATE)[keyof typeof SANDBOX_WORKSPACE_RESTORE_STATE];

/**
 * Internal prefix for a final-delivery diagnostic that retains the typed
 * persistent-replacement failure for operators. The public agent-envelope
 * boundary recognizes this marker and replaces the concrete runtime/session
 * detail with bounded user-facing copy.
 */
export const SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX = "Sandbox persistent replacement failed:";

export type SandboxPersistentReplacementDisposition = "retryable" | "unsafe";

/** Server-derived proof that the current, provider-free turn may retire a
 * previous-base sandbox. The proof is deliberately narrow: it authorizes one
 * exact stop/rebind under the task and App Runtime locks, never name deletion. */
export interface SandboxPersistentReplacementAuthorization {
  readonly taskId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly sandboxName: string;
  readonly canonicalWorkspaceSettled: true;
  readonly providerAdmissionAbsent: true;
  readonly runtimeTaskLockHeld: true;
  readonly withAppRuntimeLock: <T>(operation: () => Promise<T>) => Promise<T>;
}

/** Persistent admission or replacement became unsafe/indeterminate and must
 * not be retried inside the same logical acquire. */
export class SandboxPersistentReplacementError extends Error {
  readonly disposition: SandboxPersistentReplacementDisposition;

  constructor(message: string, options: ErrorOptions & { disposition?: SandboxPersistentReplacementDisposition } = {}) {
    super(message, options);
    this.name = "SandboxPersistentReplacementError";
    this.disposition = options.disposition ?? "retryable";
  }
}

const MAX_SANDBOX_REPLACEMENT_CAUSE_DEPTH = 8;

/** Find the typed replacement boundary through wrappers such as `SandboxUnavailableError`. */
export function findSandboxPersistentReplacementError(error: unknown): SandboxPersistentReplacementError | null {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < MAX_SANDBOX_REPLACEMENT_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof Error) || seen.has(current)) return null;
    if (current instanceof SandboxPersistentReplacementError) return current;
    seen.add(current);
    current = current.cause;
  }
  return null;
}

export interface SandboxCommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  filesystemPolicy?: AgentFilesystemPolicy;
  /** Fixed worker-authored maintenance only. Vercel rejects every policy-free
   * command unless the internal caller explicitly selects this control lane. */
  trustedControlPlane?: TrustedControlPlaneCaller;
}

export interface SandboxDetachedCommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  filesystemPolicy?: AgentFilesystemPolicy;
  trustedControlPlane?: TrustedControlPlaneCaller;
}

/** Trusted server facts that bind one personal-provider process generation. */
export interface ProviderProcessGenerationIdentity {
  readonly taskId: string;
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly materializationGeneration: string;
}

/** Opaque proof that the exact backend-owned generation was drained and empty. */
export interface ProviderProcessGenerationReceipt {
  readonly state: "empty";
}

/**
 * Backend-owned process-tree boundary for one personal Claude/Codex root turn.
 * Callers never receive or choose a cgroup path, process identity, or kill target.
 */
export interface ProviderProcessGeneration {
  runCommandDetached(cmd: string, args: string[], opts?: SandboxDetachedCommandOptions): Promise<DetachedCommand>;
  drain(): Promise<ProviderProcessGenerationReceipt>;
  accepts(receipt: ProviderProcessGenerationReceipt | null | undefined): boolean;
}

/**
 * Bound a policy-private filesystem mutation. A backend may reject for abort
 * or timeout only after the remote operation has settled and cannot mutate the
 * target later; callers may then safely start dependent cleanup.
 */
export interface SandboxPrivateFsOperationControl {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A remote private mutation may still complete after its local request ended. */
export class PrivateFsOperationIndeterminateError extends Error {
  readonly code = "private_fs_operation_indeterminate";

  constructor(message = "Private filesystem operation outcome is indeterminate", options?: ErrorOptions) {
    super(message, options);
    this.name = "PrivateFsOperationIndeterminateError";
  }
}

export function isPrivateFsOperationIndeterminateError(error: unknown): error is PrivateFsOperationIndeterminateError {
  return error instanceof PrivateFsOperationIndeterminateError;
}

export type SandboxLiveSessionStateProof = { status: "ok" } | { status: "mismatch"; actualSessionId: string | null };

export interface SandboxHandle {
  readonly name: string;
  readonly workspaceRoot: string; // "/vercel/sandbox" on Vercel
  /** Backend-owned scratch root outside the project and chat context trees. */
  readonly pullScratchRoot?: string;
  readonly isPersistent: boolean;
  /** Backend-owned live session identity used to fence same-name lifecycle reuse. */
  readonly runtimeSessionId?: string | null;
  /** Server-derived system cache drive mounted outside provider filesystem authority, when present. */
  readonly projectDriveName?: string | null;
  /** SDK-reported access mode for the mounted system cache drive. */
  readonly projectDriveMode?: "read-write" | "snapshot" | null;
  /** True only for a VM created or resumed from stopped during this acquire. */
  readonly freshSession?: boolean;
  /** Consume the one-acquire fresh marker before the canonical seed starts. */
  markWorkspaceSeeded?(): void;
  /** One control-plane read proving the live session identity, state, and provenance; never resumes or mutates. */
  proveLiveSessionState?(options?: { signal?: AbortSignal }): Promise<SandboxLiveSessionStateProof>;
  /** Immutable configured base-image provenance for versioned persistent runtimes. */
  readonly baseSnapshotId?: string | null;
  /** Durable canonical-workspace restore state, separate from image provenance. */
  readonly workspaceRestoreState?: SandboxWorkspaceRestoreState | null;
  /** True only while the worker must restore canonical project/context roots. */
  readonly workspaceRestoreRequired?: boolean;
  /** Persist successful canonical restore before the runtime may serve a turn. */
  markWorkspaceRestoreComplete?(): Promise<void>;
  /** Durably demote a persistent sandbox's workspace to non-canonical before quarantine destroy. */
  markWorkspaceRestoreIncomplete?(): Promise<void>;
  /**
   * Vercel task admission: disable automatic snapshots, remove every snapshot
   * owned by this exact task sandbox, and prove the same live session back from
   * the control plane before any guest or provider authority is granted.
   */
  ensureNonPersistent?(options?: { signal?: AbortSignal }): Promise<SandboxHandle>;

  // Filesystem
  readFile(path: string): Promise<Buffer | null>;
  /**
   * Read a credential file with a bounded, no-follow implementation. Unlike
   * readFile, absolute runtime-private paths outside the workspace are valid.
   */
  readPrivateFile?(path: string, root: string, maxBytes: number): Promise<Buffer | null>;
  writeFile(path: string, content: Buffer, mode?: number): Promise<void>;
  /**
   * Write an app-process credential without the shared-workspace permission
   * widening used by normal project sync. Implementations must refuse an
   * existing target and leave the file readable only by the provider process.
   */
  writePrivateFile?(path: string, content: Buffer, control?: SandboxPrivateFsOperationControl): Promise<void>;
  /**
   * Write beneath the named runtime auth root through a backend transport that
   * keeps credential bytes out of command argv, env, stdout, and stderr.
   */
  writePrivateAuthFile?(path: string, root: string, content: Buffer, mode?: 0o600 | 0o700): Promise<void>;
  /**
   * Remove one session generation home beneath the runtime auth root and read
   * back that it is gone. A backend whose chats own their session auth
   * directory deletes as that chat, after stopping its processes when
   * `stopOwner` is set, so a link the chat swaps in never steers root.
   */
  removePrivateAuthHome?(path: string, root: string, options: { stopOwner: boolean; timeoutMs: number }): Promise<void>;
  writeFiles?(files: SandboxWriteFile[]): Promise<void>;
  /** Create several recursive directories in one backend operation when supported. */
  mkdirMany?(paths: readonly string[]): Promise<void>;
  removeFile(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string, recursive?: boolean, control?: SandboxPrivateFsOperationControl): Promise<void>;

  // Shell
  runCommand(
    cmd: string,
    args: string[],
    opts?: SandboxCommandOptions,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;

  /** Detached command (e.g. long-running codex CLI). Caller consumes logs() and exit. */
  runCommandDetached(cmd: string, args: string[], opts?: SandboxDetachedCommandOptions): Promise<DetachedCommand>;

  /**
   * A short detached command of a chat whose own command already ran this turn,
   * so its preparation already ran: the same user, cgroup and policy, without
   * running that preparation again (its disk check and VM-wide lock). Backends
   * with no per-command preparation omit it.
   */
  runPreparedChatCommandDetached?(
    cmd: string,
    args: string[],
    opts?: SandboxDetachedCommandOptions,
  ): Promise<DetachedCommand>;

  /**
   * Kill every process the session's chat still runs once its turn ends, so
   * background children never outlive the turn. Backends without per-chat
   * process groups omit it. With the turn's policy, it also shares the chat's
   * own project files with the project group, so the Files mirror can read them,
   * skipping what `ignore` keeps out of Files.
   */
  endChatTurn?(
    sessionId: string,
    filesystemPolicy?: AgentFilesystemPolicy,
    ignore?: WorkspaceIgnoreRules,
  ): Promise<void>;

  /** Vercel-only trusted personal-provider generation factory. */
  createProviderProcessGeneration?(identity: ProviderProcessGenerationIdentity): Promise<ProviderProcessGeneration>;

  /** Persistent sandboxes: stop snapshots; ephemeral: destroys. */
  stop(): Promise<void>;

  /** Permanently delete a persistent sandbox + all snapshots. No-op for ephemeral. */
  destroy(): Promise<void>;

  /** Extends the current session's timeout. */
  extendTimeout(ms: number, maximumDeadlineMs?: number): Promise<void>;

  /** Provider-owned creation time and cumulative timeout for the live session. */
  getTimeoutSnapshot?(): SandboxTimeoutSnapshot | null;
  classifyTimeoutExtensionError?(error: unknown): "stopping" | "stopped" | null;

  /**
   * Re-attests a retained remote handle before it is reused for another turn.
   * Only backends with an admission proof expose this; callers must not treat a
   * warm in-memory lease as proof for a recreated or resumed sandbox.
   */
  assertReadiness?(options?: { signal?: AbortSignal }): Promise<void>;
  /** Re-runs remote verification instead of returning a cached startup proof. */
  assertFreshReadiness?(options?: { signal?: AbortSignal }): Promise<void>;

  /**
   * Active CPU ms the backend reports for the current session, for compute
   * billing. null when the backend doesn't report it (e.g. noop) or it isn't
   * yet populated — callers fall back to memory-only cost (see sandbox-cost.ts).
   */
  getActiveCpuUsageMs(): number | null;

  /**
   * Temporarily widen a deny-by-default runtime policy for direct provider
   * traffic. Broad-egress runtimes may return a no-op lease.
   */
  allowProviderEgress?(domains: readonly string[]): Promise<{ restore(): Promise<void> }>;

  /** Replace a project VM's sealed keychain headers; only Vercel has them. Throws `SealedPolicyUnavailableError`. */
  applySealedPolicy?(rules: readonly { host: string; headerName: string; headerValue: string }[]): Promise<void>;
}

/**
 * Deliberately narrow host-only capability for the App panel on an already
 * running Vercel chat sandbox. The scoped app MCP may request App-panel work,
 * but only host route selection chooses this lane; request/provider input has
 * no privilege or lane parameter.
 */
export interface VercelAppRuntimeHandle extends SandboxHandle {
  readonly appRuntimeKind: "vercel";
  publishAppPort(port: number): Promise<string>;
  runAppCommand(
    cmd: string,
    args: string[],
    opts?: Omit<SandboxCommandOptions, "trustedControlPlane">,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  runAppCommandDetached(
    cmd: string,
    args: string[],
    opts?: Omit<SandboxDetachedCommandOptions, "trustedControlPlane">,
  ): Promise<DetachedCommand>;
  getAppCommand(cmdId: string): Promise<DetachedCommand & { readonly exitCode: number | null }>;
  writeAppRuntimeReceipt(taskId: string, receipt: { cmdId: string; port: number; startedAt: string }): Promise<void>;
  readAppRuntimeReceipt(taskId: string): Promise<{ cmdId: string; port: number; startedAt: string } | null>;
  removeAppRuntimeReceipt(taskId: string): Promise<void>;
  getAppPublicUrl(port: number): Promise<string>;
}

export interface SandboxTimeoutSnapshot {
  /** Stable provider identity for the live session, when available. */
  sessionId?: string;
  createdAtMs: number;
  timeoutMs: number;
  /** Conservative lower bound advanced only by successful provider mutations. */
  confirmedDeadlineMs?: number;
}

export interface SandboxWriteFile {
  path: string;
  content: Buffer;
  mode?: number;
}

export interface DetachedCommand {
  readonly cmdId: string;
  /**
   * Stream command output. Backends with cancellable remote transports should
   * forward the signal so an interrupted provider turn cannot remain blocked
   * waiting for the next log frame.
   */
  logs(opts?: DetachedCommandWaitOptions): AsyncIterable<{ stream: "stdout" | "stderr"; data: string }>;
  /** Wait for command exit, aborting the remote wait when supported. */
  wait(opts?: DetachedCommandWaitOptions): Promise<{ exitCode: number }>;
  kill(signal?: "SIGTERM" | "SIGKILL"): Promise<void>;
}

export interface DetachedCommandWaitOptions {
  signal?: AbortSignal;
}

export function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface SandboxCreateOptions {
  /** For persistent: stable, unique within project. For ephemeral: scratch name; backend may ignore. */
  name: string;
  /** true → persistent (auto-snapshot on stop). false → ephemeral. */
  persistent: boolean;
  /** Snapshot to boot from. null = cold create. */
  fromSnapshotId: string | null;
  /** Durable worker-owned project UUID. Request/provider input never supplies this field. */
  projectId?: string | null;
  /**
   * A project VM only, and required for one: which Drives it mounts (the 1 TiB
   * Drive at the root, or the legacy Drive there plus the 1 TiB one at the side
   * mount before the project's switch). Decided at create, never for a running VM.
   */
  projectVmDriveLayout?: ProjectVmDriveLayout;
  /** Env passed to sandbox at create time. NOT for orchestrator. NOT for upstream API keys (see ADR #3). */
  env?: Record<string, string>;
  vcpus?: number;
  /** Initial session timeout in ms. */
  timeoutMs?: number;
  /** Cancels bounded control-plane create/resume work when the caller supports it. */
  signal?: AbortSignal;
  /** Called once remote create/resume ownership is established, before admission attestation starts. */
  onControlPlaneAcquired?: () => void;
  /**
   * Process-local ownership proof used only to retire an exact, provenance-proven
   * incomplete Vercel session. Missing/true keeps replacement fail-closed.
   */
  isRuntimeSessionOwned?: (runtimeSessionId: string) => boolean;
  /** Durable current-turn authority required for previous-base rebind. */
  persistentReplacementAuthorization?: SandboxPersistentReplacementAuthorization;
  /**
   * Domains the sandbox may reach. When non-empty, egress is deny-by-default:
   * only these domains (plus the broker proxy) are allowed, and link-local /
   * RFC1918 / loopback subnets are explicitly denied. Empty/undefined = full
   * internet access (legacy / non-isolated). Primary prompt-injection
   * containment — an injected agent cannot exfiltrate to an arbitrary host.
   */
  egressAllowDomains?: string[];
}

/** A remote control-plane failure that is safe to retry only after the old lease is proven retired. */
export class SandboxFreshReadinessTransientError extends Error {
  constructor(cause: unknown) {
    super("Sandbox fresh readiness control-plane probe failed", { cause });
    this.name = "SandboxFreshReadinessTransientError";
  }
}

export interface SandboxBackend {
  readonly name: "vercel" | "noop" | "digitalocean" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER;

  /** Idempotent: if a persistent sandbox with this name exists, resume it. Otherwise create. */
  acquire(opts: SandboxCreateOptions): Promise<SandboxHandle>;
}
