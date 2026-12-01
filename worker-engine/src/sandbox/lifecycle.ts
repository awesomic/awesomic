import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
  RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  RUNTIME_TOKEN_AUDIENCE_MEMORY,
  RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
  RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
  RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
  RUNTIME_TOKEN_AUDIENCE_TRANSFER,
} from "@/runtime/runtime-wire.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import type {
  SandboxBackend,
  SandboxHandle,
  SandboxLiveSessionStateProof,
  SandboxPersistentReplacementAuthorization,
} from "./backend.ts";
import {
  awaitWithAbortSignal,
  findSandboxPersistentReplacementError,
  SandboxPersistentReplacementError,
} from "./backend.ts";
import { deleteExistingVercelSandboxByName } from "./backends/vercel.ts";
import { chatSandboxName, taskIdFromChatSandboxName } from "./chat-sandbox-name.ts";
import { CircuitBreaker } from "./circuit-breaker.ts";
import { recordAcquireFailure, recordColdStart, recordRunTotal } from "./metrics.ts";
import {
  issueSandboxToken,
  revokeSandboxToken,
  revokeSandboxTokenAndRequireDenylist,
  SANDBOX_TOKEN_AUDIENCE_BROWSER,
  SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS,
} from "./proxy/tokens.ts";
import { abortableDelay, findVercelRateLimit, vercelRateLimitDelayMs } from "./vercel-rate-limit.ts";

export {
  assertStoredChatSandboxIdentity,
  CHAT_SANDBOX_NAME_PREFIX,
  CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV,
  chatSandboxName,
  chatSandboxNamePrefix,
  taskIdFromChatSandboxName,
} from "./chat-sandbox-name.ts";
export type { SandboxBackend, SandboxHandle };

// ---------------------------------------------------------------------------
// Chat sandbox — stable task name, but Vercel provider admission is ephemeral.
// Identity comes only from chatSandboxName so legacy and workspace-scoped
// workers cannot drift. Acquisition may briefly resume/create from the trusted
// base persistently, then must prove persistence disabled and task-owned
// snapshots absent before guest/provider authority or the later canonical
// workspace restore is granted.
// ---------------------------------------------------------------------------

export interface ChatAcquireOpts {
  backend: SandboxBackend;
  /** Task (chat) id — becomes part of the stable sandbox name. */
  taskId: string;
  /** Durable task project id, derived by the worker from the task row. */
  projectId?: string | null;
  /**
   * Snapshot to boot from on first create.
   * null when the sandbox already exists (backend.acquire is idempotent for
   * persistent sandboxes with the same name).
   */
  snapshotId: string | null;
  /**
   * Domains the sandbox may reach (the broker proxy host). When set, egress is
   * deny-by-default. Empty/undefined keeps legacy full internet access.
   */
  egressAllowDomains?: string[];
  /** Backoff between acquire retries. Defaults to ACQUIRE_RETRY_DELAY_MS; overridable for tests. */
  retryDelayMs?: number;
  /**
   * Host-trusted run scope (the session id) signed into the per-sandbox token so
   * the templates-RAG broker can bind the rate-limit key to a real run instead of
   * trusting a sandbox-supplied body field.
   */
  runScope?: string;
  /** Current accepted user-message id, signed into provider broker tokens. */
  turnScope?: string;
  /** Initial generation is 0; the sole recovery replacement is generation 1. */
  recoveryGeneration?: 0 | 1;
  /** Durable execution owner for the current recovery worker. */
  recoveryOwner?: string;
  /** Circuit breaker guarding repeated acquire failures. Defaults to the process singleton; injected in tests. */
  breaker?: CircuitBreaker;
  /** The owning turn's cancellation, propagated through create/resume and retry backoff. */
  signal?: AbortSignal;
  /** True only while this process has a live lease for the exact provider session. */
  isRuntimeSessionOwned?: (runtimeSessionId: string) => boolean;
  persistentReplacementAuthorization?: SandboxPersistentReplacementAuthorization;
}

/**
 * A sandbox with NO broker tokens. This is what acquisition produces: holding
 * one lets a caller drive the sandbox from the worker side (exec, read, write —
 * everything the file bridge needs) but grants the process INSIDE the sandbox no
 * way to call an LLM, because no token exists to call one with.
 *
 * Provider authority is added separately and deliberately by
 * `grantChatSandboxProviderTokens`. Keeping the two apart is what lets
 * settlement-only recovery reacquire a sandbox after provider work is already
 * admitted without reacquiring the authority to run the provider again.
 */
export interface AcquiredSandbox {
  sandbox: SandboxHandle;
  /** Stable name for this chat's sandbox (written to tasks.sandbox_name on first turn). */
  sandboxName: string;
}

export interface AcquiredChat extends AcquiredSandbox {
  /**
   * Per-sandbox stateless `sbx_` bearer token for the host brokers (Vercel
   * microVMs). Absent on DigitalOcean runtimes, which carry revocable
   * per-audience `rt_` tokens instead (see runtime/runtime-proxy-tokens.ts).
   */
  proxyToken?: string;
  /**
   * Per-audience broker tokens. DigitalOcean uses DB-backed `rt_` tokens;
   * Vercel uses signed `sbx_` tokens for Browser and OpenRouter LLM/media, plus
   * the general turn token for the remaining legacy brokers.
   */
  proxyTokens?: RuntimeProxyTokens;
}

/**
 * Thrown when the isolated sandbox cannot be acquired after retries. Callers
 * MUST fail the turn closed — never fall back to host execution, which would
 * silently drop the isolation the user opted into.
 */
export class SandboxUnavailableError extends Error {
  /** A cancelled acquire can retain paid-resource ownership after its caller returns. */
  readonly settlement?: Promise<void>;
  constructor(cause: unknown) {
    super(`Isolated sandbox unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SandboxUnavailableError";
    this.cause = cause;
    if (cause instanceof SandboxAcquireIndeterminateError) {
      this.settlement = cause.settlement;
    }
  }
}

export class SandboxAcquireIndeterminateError extends Error {
  constructor(
    cause: unknown,
    readonly settlement: Promise<void>,
  ) {
    super("Sandbox acquisition did not settle before cancellation", { cause });
    this.name = "SandboxAcquireIndeterminateError";
  }
}

class SandboxLateCleanupError extends Error {
  constructor(
    cause: unknown,
    readonly ownershipSettled: boolean,
  ) {
    super("Late sandbox acquisition cleanup failed", { cause });
    this.name = "SandboxLateCleanupError";
  }
}

/**
 * Whether a failed acquisition proved that no sandbox outlives it.
 *
 * `acquireWithCancellation` rejects a cancelled or timed-out create with
 * `SandboxAcquireIndeterminateError`, and `SandboxUnavailableError` carries its
 * `settlement` promise forward, because the create may still land after the
 * caller has given up. The distinction matters operationally — an unsettled
 * attempt can leave a billed microVM nobody holds a handle to — but until now it
 * existed only as a promise nobody read: every terminal path recorded the same
 * `sandbox_acquire_failure`. This is the predicate that lets a caller name the
 * outcome (see `agent/sandbox-lifecycle-log.ts`), and it lives here because this
 * module owns both error shapes.
 */
export function sandboxAcquisitionOwnershipSettled(error: unknown): boolean {
  for (let current: unknown = error, hops = 0; current instanceof Error && hops < 8; hops++) {
    if (current instanceof SandboxAcquireIndeterminateError) return false;
    if (current instanceof SandboxUnavailableError && current.settlement !== undefined) return false;
    current = current.cause;
  }
  return true;
}

/** Total attempts (1 initial + retries) to absorb a transient Vercel API blip. */
const log = createLogger("sandbox-lifecycle");
const ACQUIRE_MAX_ATTEMPTS = 2;
const ACQUIRE_RETRY_DELAY_MS = 1_000;
export const SANDBOX_CHECKOUT_TIMEOUT_MS = 30 * 60 * 1000;
/** Vercel cold resume/create and command-level admission have independent observed budgets. */
// Persistent admission and a safe provider-confirmed absent-name create share
// this cold control-plane budget. Concrete provenance mismatch fails closed;
// the SDK has no session-CAS primitive for safe same-name replacement.
export const CHAT_SANDBOX_CREATE_TIMEOUT_MS = 300_000;
export const CHAT_SANDBOX_ATTESTATION_TIMEOUT_MS = 60_000;
export const CHAT_SANDBOX_CLEANUP_TIMEOUT_MS = 10_000;

/** Own a late abort-ignoring create so a cancelled turn cannot leak its sandbox. */
function acquireWithCancellation(
  acquisition: Promise<SandboxHandle>,
  signal: AbortSignal,
  destroyLateHandle: (sandbox: SandboxHandle) => Promise<void>,
): Promise<SandboxHandle> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const settlement = acquisition.then(
      async (sandbox) => {
        if (cancelled) await destroyLateHandle(sandbox);
      },
      () => undefined,
    );
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelled = true;
      cleanup();
      reject(
        new SandboxAcquireIndeterminateError(signal.reason ?? new DOMException("Aborted", "AbortError"), settlement),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    acquisition.then(
      (sandbox) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(sandbox);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

/**
 * Process-wide breaker shared by every task's acquisition. A sustained Vercel
 * outage trips it after a handful of consecutive failures so subsequent tasks
 * fast-fail instead of each burning the full acquire+retry budget against a
 * down/throttled API (which would deepen a 429).
 */
const acquireCircuitBreaker = new CircuitBreaker();

/**
 * Acquire (or resume) the named sandbox for a chat, then fail closed unless a
 * Vercel handle proves the exact live session is non-persistent and snapshot-free.
 * Retries a transient acquire failure once, then throws SandboxUnavailableError
 * (the caller fails the turn closed). A process-level circuit breaker fast-fails
 * during a sustained outage. Records cold-start latency + acquire-failure metric.
 */
export async function acquireChatSandbox(opts: ChatAcquireOpts): Promise<AcquiredSandbox> {
  if ((opts.recoveryGeneration === 1) !== Boolean(opts.recoveryOwner)) {
    throw new Error("Sandbox recovery generation and execution owner must be acquired together");
  }
  const sandboxName = chatSandboxName(opts.taskId);
  const breaker = opts.breaker ?? acquireCircuitBreaker;

  // Fast-fail while the breaker is OPEN — don't retry-storm a down Vercel API.
  if (!breaker.canAttempt()) {
    const err = new Error("sandbox acquisition circuit is open (repeated failures); cooling down");
    recordAcquireFailure({ taskId: opts.taskId, error: err.message });
    throw new SandboxUnavailableError(err);
  }

  let lastErr: unknown;
  // A Vercel 429 waits inside the same cold-create budget instead of spending
  // an attempt: the request was refused before anything was created.
  const rateLimitDeadline = Date.now() + CHAT_SANDBOX_CREATE_TIMEOUT_MS;
  let rateLimitWaits = 0;
  for (let attempt = 1; attempt <= ACQUIRE_MAX_ATTEMPTS; attempt++) {
    const startMs = Date.now();
    const phaseController = new AbortController();
    let phaseTimer = setTimeout(
      () => phaseController.abort(new DOMException("Sandbox create timed out", "TimeoutError")),
      CHAT_SANDBOX_CREATE_TIMEOUT_MS,
    );
    phaseTimer.unref?.();
    const signal = opts.signal ? AbortSignal.any([opts.signal, phaseController.signal]) : phaseController.signal;
    try {
      const acquisition = opts.backend.acquire({
        name: sandboxName,
        persistent: true,
        fromSnapshotId: opts.snapshotId,
        projectId: opts.projectId,
        timeoutMs: SANDBOX_CHECKOUT_TIMEOUT_MS,
        egressAllowDomains: opts.egressAllowDomains,
        signal,
        isRuntimeSessionOwned: opts.isRuntimeSessionOwned,
        persistentReplacementAuthorization: opts.persistentReplacementAuthorization,
        onControlPlaneAcquired: () => {
          clearTimeout(phaseTimer);
          phaseTimer = setTimeout(
            () => phaseController.abort(new DOMException("Sandbox attestation timed out", "TimeoutError")),
            CHAT_SANDBOX_ATTESTATION_TIMEOUT_MS,
          );
          phaseTimer.unref?.();
        },
      });
      const sandbox = await acquireWithCancellation(acquisition, signal, async (lateHandle) => {
        if (lateHandle.isPersistent !== false) {
          throw new SandboxLateCleanupError(
            new SandboxPersistentReplacementError(
              "Late sandbox acquisition did not prove an exact non-persistent session",
              { disposition: "unsafe" },
            ),
            false,
          );
        }
        try {
          await awaitWithAbortSignal(lateHandle.destroy(), AbortSignal.timeout(CHAT_SANDBOX_CLEANUP_TIMEOUT_MS));
        } catch (destroyFailure) {
          // A concrete handle existed. Name-only reconciliation can race a
          // successor after this turn releases its task lock, so preserve
          // indeterminate ownership and fail closed on the exact destroy.
          throw new SandboxLateCleanupError(destroyFailure, false);
        }
      });
      if (opts.backend.name === "vercel") {
        if (sandbox.isPersistent !== false || !sandbox.proveLiveSessionState) {
          throw new SandboxPersistentReplacementError(
            "Vercel task sandbox did not provide post-readiness live-state proof",
            { disposition: "unsafe" },
          );
        }
        let liveStateProof: SandboxLiveSessionStateProof;
        try {
          liveStateProof = await sandbox.proveLiveSessionState({ signal });
        } catch (cause) {
          throw new SandboxPersistentReplacementError(
            "Vercel task sandbox live state could not be verified after readiness",
            { cause },
          );
        }
        if (liveStateProof.status === "mismatch") {
          throw new SandboxPersistentReplacementError(
            `Vercel task sandbox changed live state after readiness (observed session ${liveStateProof.actualSessionId ?? "unknown"})`,
            { disposition: "unsafe" },
          );
        }
      }
      clearTimeout(phaseTimer);
      recordColdStart(Date.now() - startMs);
      breaker.recordSuccess();
      // No token is minted here on purpose. Acquisition yields a sandbox the
      // worker can drive; the authority for the process inside it to reach a
      // provider is granted separately by grantChatSandboxProviderTokens.
      return { sandbox, sandboxName };
    } catch (err) {
      clearTimeout(phaseTimer);
      lastErr = err;
      const throttled = findVercelRateLimit(err);
      if (throttled && findSandboxPersistentReplacementError(err)?.disposition !== "unsafe" && !opts.signal?.aborted) {
        const waitMs = opts.retryDelayMs ?? vercelRateLimitDelayMs(throttled, rateLimitWaits);
        // Throttled past the budget: fail closed now rather than start a fresh attempt budget.
        if (Date.now() + waitMs >= rateLimitDeadline) break;
        rateLimitWaits += 1;
        log.warn("vercel throttled the chat sandbox; waiting", { task_id: opts.taskId, wait_ms: waitMs });
        try {
          await abortableDelay(waitMs, opts.signal);
        } catch {
          // Stopped while waiting: the turn ends on the 429 it was waiting out.
          break;
        }
        attempt -= 1;
        continue;
      }
      if (err instanceof SandboxPersistentReplacementError) {
        recordAcquireFailure({ taskId: opts.taskId, error: err.message });
        throw new SandboxUnavailableError(err);
      }
      if (signal.aborted) break;
      if (attempt < ACQUIRE_MAX_ATTEMPTS) {
        try {
          await abortableDelay(opts.retryDelayMs ?? ACQUIRE_RETRY_DELAY_MS, signal);
        } catch (delayError) {
          lastErr = delayError;
          break;
        }
      }
    }
  }
  // Throttling is Vercel saying "not yet" to this team, not a broken API: tripping
  // the breaker on it would fail every user's turn for the whole cooldown.
  if (!findVercelRateLimit(lastErr)) breaker.recordFailure();
  recordAcquireFailure({ taskId: opts.taskId, error: lastErr instanceof Error ? lastErr.message : String(lastErr) });
  throw new SandboxUnavailableError(lastErr);
}

/**
 * Grant provider authority to an acquired sandbox.
 *
 * This is the ONLY place an ordinary turn's broker tokens come into existence,
 * which is what makes their absence checkable: a caller that never invokes this
 * holds a sandbox whose inhabitant cannot reach an LLM at all.
 */
export function grantChatSandboxProviderTokens(
  acquired: AcquiredSandbox,
  opts: {
    runScope?: string;
    turnScope?: string;
    recoveryGeneration?: 0 | 1;
    recoveryOwner?: string;
  },
): AcquiredChat {
  const recoveryGeneration = opts.recoveryGeneration ?? 0;
  const proxyToken = issueSandboxToken(
    acquired.sandboxName,
    opts.runScope,
    undefined,
    opts.turnScope,
    recoveryGeneration,
    opts.recoveryOwner,
  );
  return {
    ...acquired,
    proxyToken,
    proxyTokens: issueVercelProxyTokens(
      acquired.sandboxName,
      opts.runScope,
      proxyToken,
      opts.turnScope,
      recoveryGeneration,
      opts.recoveryOwner,
    ),
  };
}

function stripAndRevokeChatSandboxProxyTokens(acq: AcquiredChat): AcquiredChat {
  const { proxyToken, proxyTokens, ...withoutToken } = acq;
  for (const token of new Set([proxyToken, ...Object.values(proxyTokens ?? {})])) {
    if (token) revokeSandboxToken(token);
  }
  return withoutToken;
}

/** Revoke tokens synchronously only when no durable Vercel mutation authority is attached. */
export function revokeChatSandboxProxyToken(acq: AcquiredChat): AcquiredChat {
  const hasStrictMutationToken = [
    acq.proxyTokens?.appRuntime,
    acq.proxyTokens?.siteManagement,
    acq.proxyTokens?.studioTools,
  ].some((token) => token?.startsWith("sbx_"));
  if ("appRuntimeKind" in acq.sandbox && acq.sandbox.appRuntimeKind === "vercel" && hasStrictMutationToken) {
    throw new Error("Vercel mutation authority requires durable revocation before release");
  }
  return stripAndRevokeChatSandboxProxyTokens(acq);
}

/** Issue a fresh, session-bound token when a parked sandbox is reused. */
export function issueFreshChatSandboxProxyToken(
  acq: AcquiredChat,
  runScope: string,
  turnScope?: string,
  recoveryGeneration: 0 | 1 = 0,
  recoveryOwner?: string,
): AcquiredChat {
  const withoutToken = revokeChatSandboxProxyToken(acq);
  const proxyToken = issueSandboxToken(
    withoutToken.sandboxName,
    runScope,
    undefined,
    turnScope,
    recoveryGeneration,
    recoveryOwner,
  );
  return {
    ...withoutToken,
    proxyToken,
    proxyTokens: issueVercelProxyTokens(
      withoutToken.sandboxName,
      runScope,
      proxyToken,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
  };
}

function issueVercelProxyTokens(
  sandboxName: string,
  runScope: string | undefined,
  generalToken: string,
  turnScope?: string,
  recoveryGeneration: 0 | 1 = 0,
  recoveryOwner?: string,
): RuntimeProxyTokens {
  return {
    ...(runScope ? { sessionId: runScope } : {}),
    ...(turnScope ? { turnId: turnScope } : {}),
    browser: issueSandboxToken(
      sandboxName,
      runScope,
      SANDBOX_TOKEN_AUDIENCE_BROWSER,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    llmOpenai: generalToken,
    // Thin billing floor (H2): the anthropic broker is credential-bearing, so its
    // token is scoped to `llm.anthropic` (can't be replayed at another LLM broker).
    // The anthropic proxy requires this exact audience — do NOT hand it the
    // general token. It lives as long as the general token: a turn has no elapsed
    // cap and the CLI reads the token once at spawn, so an expiry shorter than the
    // turn kills it with `401 invalid token`. Its bound is the strict release
    // revoke below.
    llmAnthropic: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    llmCursor: generalToken,
    llmOpenrouter: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    openrouterImage: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    templatesRag: generalToken,
    projectFilesMutation: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    siteManagement: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    videoStudio: generalToken,
    appRuntime: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    // Memory and Transfer tool servers read their token once from env at turn
    // start and hold it for the whole turn, so like `llmAnthropic` they live as
    // long as the general token; the strict release revoke below bounds them.
    memory: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_MEMORY,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    transfer: issueSandboxToken(
      sandboxName,
      runScope,
      RUNTIME_TOKEN_AUDIENCE_TRANSFER,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
    // Schedule/skill writes and user questions are mutations bound to this
    // session and turn; the strict release revoke below bounds the token.
    studioTools: issueSandboxToken(
      sandboxName,
      runScope,
      SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS,
      turnScope,
      recoveryGeneration,
      recoveryOwner,
    ),
  };
}

/**
 * Mutating and credential-bearing broker authorities must be globally revoked
 * before this VM is parked or stopped.
 */
function revokeStrictTokensBeforeRelease(acq: AcquiredChat): Promise<void> | null {
  if (!("appRuntimeKind" in acq.sandbox) || acq.sandbox.appRuntimeKind !== "vercel") return null;
  const tokens = [
    acq.proxyTokens?.llmAnthropic,
    acq.proxyTokens?.appRuntime,
    acq.proxyTokens?.siteManagement,
    acq.proxyTokens?.memory,
    acq.proxyTokens?.transfer,
    acq.proxyTokens?.studioTools,
  ].filter((token): token is string => typeof token === "string" && token.startsWith("sbx_"));
  if (tokens.length === 0) return null;
  return Promise.all(tokens.map((token) => revokeSandboxTokenAndRequireDenylist(token))).then(() => undefined);
}

/**
 * Remove broker authority only after the anthropic, app-control, and
 * site-management sbx_ tokens are durably denylisted across workers. Callers
 * that park, replace, quarantine, stop, or destroy a Vercel chat sandbox must
 * await this before changing lifecycle state.
 */
export function revokeChatSandboxProxyTokenAndWait(acq: AcquiredChat): AcquiredChat | Promise<AcquiredChat> {
  const strictRevoke = revokeStrictTokensBeforeRelease(acq);
  if (strictRevoke) return strictRevoke.then(() => stripAndRevokeChatSandboxProxyTokens(acq));
  return stripAndRevokeChatSandboxProxyTokens(acq);
}

/**
 * Release a chat sandbox after a turn completes.
 *
 * - permanent: true  → destroy the exact task runtime.
 * - permanent: false → stop the live session; admitted Vercel task runtimes are
 *   non-persistent, so this cannot create a provider-login snapshot.
 */
export async function releaseChatSandbox(acq: AcquiredChat, opts: { permanent: boolean }): Promise<void> {
  const startMs = Date.now();
  const revoked = revokeChatSandboxProxyTokenAndWait(acq);
  const withoutToken = revoked instanceof Promise ? await revoked : revoked;
  if (opts.permanent) {
    await withoutToken.sandbox.destroy();
  } else {
    await withoutToken.sandbox.stop();
  }
  recordRunTotal(Date.now() - startMs);
}

/**
 * Permanently destroy a chat's sandbox by name (used on task deletion, where we
 * only have the stored `sandbox_name`, not a live handle). No-op when the sandbox
 * feature is disabled — nothing was ever created. Keeps the concrete backend +
 * config read out of the thin route handler.
 */
export async function destroyChatSandboxByName(sandboxName: string): Promise<void> {
  if (!loadConfigSafe().useVercelSandbox) return;
  const taskId = taskIdFromChatSandboxName(sandboxName);
  if (taskId === null) throw new Error("Invalid Vercel chat sandbox identity");
  await deleteExistingVercelSandboxByName({ taskId, sandboxName });
}
