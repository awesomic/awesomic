import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { isWorkerProcessAlive } from "@/queue/job-ownership-lock.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import { ProviderSubscriptionTurnError } from "./errors.ts";

/** A turn holds its session lock up to the session ceiling; a dead holder is taken over early. */
export const CODEX_ACCOUNT_LOCK_TTL_MS = PROJECT_VM_SESSION_CEILING_MS + 60_000;
/**
 * An operation lock has no takeover, so its TTL alone bounds how long a crashed
 * control-plane read blocks the account. It keeps its pre-ceiling value.
 */
export const CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS = 4 * 60 * 60 * 1_000 + 60_000;
const LOCK_PREFIX = "provider-subscription:codex-account-lock";

type CodexLockRedis = Pick<Redis, "get" | "set" | "eval">;

const RELEASE_IF_OWNED = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  end
  return 0
`;

const TAKEOVER_IF_UNCHANGED = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])
    return 1
  end
  return 0
`;

const TRANSFER_TO_RETIREMENT_IF_UNCHANGED = `
  local current = redis.call("GET", KEYS[1])
  if current == ARGV[2] then
    return 1
  end
  if current == ARGV[1] then
    redis.call("SET", KEYS[1], ARGV[2])
    return 1
  end
  return 0
`;

function lockKey(accountId: string, authEpoch: string): string {
  return `${LOCK_PREFIX}:${accountId}:${authEpoch}`;
}

type SessionOwner = { owner_token: string; owner_kind: "session"; session_id: string; worker_id?: string };
type LockOwner = SessionOwner | { owner_token: string; owner_kind: "operation"; operation_id: string };

export interface CodexAccountLockLease {
  ownerToken: string;
  confirmLeftoversGone(): void;
  transferToRetiredRuntime?(serverId: string): Promise<void>;
  release(): Promise<void>;
}

function parseOwner(raw: string | null): LockOwner | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.owner_token !== "string") return null;
    if (value.owner_kind === "operation" && typeof value.operation_id === "string") {
      return { owner_token: value.owner_token, owner_kind: "operation", operation_id: value.operation_id };
    }
    if (typeof value.session_id === "string" && (value.owner_kind === undefined || value.owner_kind === "session")) {
      if (value.worker_id !== undefined && typeof value.worker_id !== "string") return null;
      return {
        owner_token: value.owner_token,
        owner_kind: "session",
        session_id: value.session_id,
        ...(typeof value.worker_id === "string" ? { worker_id: value.worker_id } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Where the acquiring turn runs. */
export interface CodexLockAcquirerRuntime {
  kind: RuntimeBackendKind;
  sandboxName: string | null;
}

/** A credential copy the holder session still has recorded: materialized, release never recorded. */
export interface CodexCredentialCopy {
  runtimeKind: string | null;
  sandboxName: string | null;
  /** Past the materialization expiry, which lies past the Vercel VM lifetime ceiling. */
  expired: boolean;
  /** The persistent runner server it was written to is deleted, its computer proven absent. */
  serverDeleted: boolean;
}

/**
 * What a recorded copy of a holder whose worker is dead can still do by the time the acquirer
 * writes its own credentials: nothing (`gone`), nothing once the acquirer's
 * own VM has killed it (`acquirer_kills_first`), or run Codex (`may_run`).
 */
export type CredentialCopyState = "gone" | "acquirer_kills_first" | "may_run";

export function credentialCopyState(
  copy: CodexCredentialCopy,
  input: {
    holderSessionId: string;
    /** Null for a control-plane operation, which runs on no runtime. */
    acquirer: { sessionId: string; runtime: CodexLockAcquirerRuntime } | null;
  },
): CredentialCopyState {
  switch (copy.runtimeKind) {
    case "host":
      // Host providers are children of the holder's worker, which is dead; they ended with its container.
      return "gone";
    case "vercel":
      if (copy.expired) return "gone";
      // A chat's new provider process generation kills that chat's leftover
      // generations in its VM before any credential is written.
      return input.acquirer !== null &&
        input.acquirer.sessionId === input.holderSessionId &&
        input.acquirer.runtime.kind === "vercel" &&
        copy.sandboxName !== null &&
        copy.sandboxName === input.acquirer.runtime.sandboxName
        ? "acquirer_kills_first"
        : "may_run";
    case "digitalocean":
    case RUNTIME_PROVIDER_CLOUD_RUNNER:
      // Runner commands outlive the worker and nothing kills them, so only the
      // runner's proven deletion ends them.
      return copy.serverDeleted ? "gone" : "may_run";
    default:
      return "may_run";
  }
}

export interface CodexAccountLockDeps {
  /** Session lock TTL; operation locks keep their own. */
  ttlMs?: number;
  ownerToken?: () => string;
  /** This worker process's liveness id; session locks record it, so only a worker takes them. */
  workerId?: string;
  isWorkerAlive: (workerId: string) => Promise<boolean>;
  listCredentialCopies: (input: {
    sessionId: string;
    accountId: string;
    authEpoch: string;
  }) => Promise<CodexCredentialCopy[]>;
}

export function createCodexAccountLock(redis: CodexLockRedis, deps: CodexAccountLockDeps) {
  const sessionTtlMs = deps.ttlMs ?? CODEX_ACCOUNT_LOCK_TTL_MS;
  const ownerToken = deps.ownerToken ?? randomUUID;
  // Leases this process took and has not released. A lease of this worker that
  // is missing here was dropped by its turn, though the worker itself lives.
  const heldTokens = new Set<string>();

  async function holderWorkerDead(owner: SessionOwner): Promise<boolean> {
    // A holder written before locks named their worker proves nothing; it waits out its TTL.
    if (owner.worker_id === undefined) return false;
    if (owner.worker_id === deps.workerId) return !heldTokens.has(owner.owner_token);
    return !(await deps.isWorkerAlive(owner.worker_id));
  }

  /** Null when the holder may still run; otherwise whether the acquirer must kill a leftover first. */
  async function holderReplacement(
    owner: SessionOwner,
    account: { accountId: string; authEpoch: string },
    acquirer: { sessionId: string; runtime: CodexLockAcquirerRuntime } | null,
  ): Promise<{ awaitsLeftoverKill: boolean } | null> {
    if (!(await holderWorkerDead(owner))) return null;
    const copies = await deps.listCredentialCopies({
      sessionId: owner.session_id,
      accountId: account.accountId,
      authEpoch: account.authEpoch,
    });
    const states = copies.map((copy) => credentialCopyState(copy, { holderSessionId: owner.session_id, acquirer }));
    if (states.includes("may_run")) return null;
    return { awaitsLeftoverKill: states.includes("acquirer_kills_first") };
  }

  type AcquireInput =
    | {
        accountId: string;
        authEpoch: string;
        ownerKind: "session";
        sessionId: string;
        runtime: CodexLockAcquirerRuntime;
      }
    | { accountId: string; authEpoch: string; ownerKind: "operation"; operationId: string };

  /**
   * Sets the lock or replaces a dead holder. Returns the replaced value while
   * the acquirer must still kill that holder's leftover, else null.
   */
  async function setOrReplace(key: string, value: string, ttlMs: number, input: AcquireInput): Promise<string | null> {
    if ((await redis.set(key, value, "PX", ttlMs, "NX")) === "OK") return null;
    const currentRaw = await redis.get(key);
    const current = parseOwner(currentRaw);
    const acquirer = input.ownerKind === "session" ? { sessionId: input.sessionId, runtime: input.runtime } : null;
    const replacement =
      current && current.owner_kind === "session" ? await holderReplacement(current, input, acquirer) : null;
    if (!replacement) throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
    if (!currentRaw || (await redis.eval(TAKEOVER_IF_UNCHANGED, 1, key, currentRaw, value, ttlMs)) !== 1) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
    }
    return replacement.awaitsLeftoverKill ? currentRaw : null;
  }

  async function acquireOwner(input: AcquireInput): Promise<CodexAccountLockLease> {
    if (input.ownerKind === "session" && !deps.workerId) {
      throw new Error("Codex session locks need this worker's liveness id");
    }
    const key = lockKey(input.accountId, input.authEpoch);
    const ttlMs = input.ownerKind === "session" ? sessionTtlMs : CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS;
    const token = ownerToken();
    const value = JSON.stringify(
      input.ownerKind === "session"
        ? { owner_token: token, owner_kind: "session", session_id: input.sessionId, worker_id: deps.workerId }
        : { owner_token: token, owner_kind: "operation", operation_id: input.operationId },
    );
    // Held from before Redis can show the value, so a concurrent acquire in this
    // process never reads its own fresh holder as dropped.
    if (input.ownerKind === "session") heldTokens.add(token);
    let holderAwaitingKill: string | null;
    try {
      holderAwaitingKill = await setOrReplace(key, value, ttlMs, input);
    } catch (error) {
      heldTokens.delete(token);
      throw error;
    }
    return {
      ownerToken: token,
      /** The acquirer's VM has killed the holder's leftover processes. */
      confirmLeftoversGone(): void {
        holderAwaitingKill = null;
      },
      async transferToRetiredRuntime(serverId: string): Promise<void> {
        if (input.ownerKind !== "session") {
          throw new Error("Only a session account lock can be transferred to runtime retirement");
        }
        const retiredValue = JSON.stringify({
          owner_token: token,
          owner_kind: "session",
          session_id: input.sessionId,
          worker_id: `retired:${serverId}`,
        });
        // A live credential copy must keep this owner beyond the ordinary turn
        // ceiling. The next acquire replaces it only after the database proves
        // the retired server is deleted and the copy record is cleared.
        const transferred = await redis.eval(TRANSFER_TO_RETIREMENT_IF_UNCHANGED, 1, key, value, retiredValue);
        if (transferred !== 1) {
          throw new Error("Codex account lock could not be transferred to runtime retirement");
        }
        heldTokens.delete(token);
      },
      async release(): Promise<void> {
        heldTokens.delete(token);
        if (holderAwaitingKill) {
          // Freed before that kill ran, the account would let any chat start
          // Codex beside the leftover. The dead holder goes back instead, so
          // only its own chat can take it again, and that turn kills first.
          await redis.eval(TAKEOVER_IF_UNCHANGED, 1, key, value, holderAwaitingKill, ttlMs);
          return;
        }
        await redis.eval(RELEASE_IF_OWNED, 1, key, value);
      },
    };
  }

  function acquire(input: {
    accountId: string;
    authEpoch: string;
    sessionId: string;
    runtime: CodexLockAcquirerRuntime;
  }) {
    return acquireOwner({ ...input, ownerKind: "session" });
  }

  function acquireOperation(input: { accountId: string; authEpoch: string; operationId: string }) {
    return acquireOwner({ ...input, ownerKind: "operation" });
  }

  return { acquire, acquireOperation };
}

export type CodexAccountLock = ReturnType<typeof createCodexAccountLock>;

interface CodexLockQueryPool {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** The database facts a holder is judged by, shared by the worker and the API process. */
export function createCodexAccountLockProbes(
  pool: CodexLockQueryPool,
): Pick<CodexAccountLockDeps, "isWorkerAlive" | "listCredentialCopies"> {
  return {
    isWorkerAlive: (workerId) => isWorkerProcessAlive(pool, workerId),
    listCredentialCopies: async ({ sessionId, accountId, authEpoch }) => {
      const result = await pool.query(
        `SELECT selections.materialization_runtime_kind AS runtime_kind,
                selections.materialization_sandbox_name AS sandbox_name,
                selections.materialization_expires_at <= NOW() AS expired,
                COALESCE(servers.status = 'deleted', false) AS server_deleted
           FROM provider_auth_selections selections
           LEFT JOIN runtime_servers servers
             ON servers.id::text = selections.materialization_runtime_server_id
          WHERE selections.agent_session_id = $1
            AND selections.account_id_snapshot = $2
            AND selections.auth_epoch_snapshot = $3
            AND selections.materialization_generation IS NOT NULL`,
        [sessionId, accountId, authEpoch],
      );
      return result.rows.map((row) => ({
        runtimeKind: typeof row.runtime_kind === "string" ? row.runtime_kind : null,
        sandboxName: typeof row.sandbox_name === "string" ? row.sandbox_name : null,
        expired: row.expired === true,
        serverDeleted: row.server_deleted === true,
      }));
    },
  };
}
