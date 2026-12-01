import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

export const DIGITALOCEAN_RUNTIME_TURN_LOCK_WAIT_MS = 30_000;
export const DIGITALOCEAN_RUNTIME_TURN_LOCK_POLL_MS = 100;
/** One cross-worker operational fence for host personal-auth turns and device flows. */
export const HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID = "provider-auth:host:global";
/** Task-scoped Vercel fences remain independent from host and DO runtime locks. */
export const VERCEL_PROVIDER_AUTH_RUNTIME_LOCK_PREFIX = "provider-auth:vercel-task:";
/**
 * Every project-tree writer uses this PROJECT-scoped fence. Keep the pilot-era
 * `thin-project:` wire value during GA so new classic workers contend with thin
 * workers that are still draining during a rolling deploy.
 */
export const PROJECT_TREE_RUNTIME_LOCK_PREFIX = "thin-project:";
const RUNTIME_TURN_LOCK_KEY_PREFIX = "runtime-turn:";
/**
 * A shared key on a pinned turn session (the project VM lifecycle key) waits at
 * most this long behind a drain, so a stuck drain can never hold a worker slot
 * and a lock connection open-endedly.
 */
export const SHARED_SESSION_LOCK_WAIT_MS = 30_000;
const SHARED_SESSION_LOCK_POLL_MS = 250;

/** The shared key stayed taken (or queued for) exclusively past the caller's wait. */
export class SharedSessionLockWaitLimitError extends Error {
  constructor() {
    super("Shared turn lock wait limit reached");
    this.name = "SharedSessionLockWaitLimitError";
  }
}

export interface SharedSessionLockOptions {
  /** Stop: leave the wait at once. */
  signal?: AbortSignal;
  waitMs?: number;
  pollMs?: number;
}

/** One cross-worker fence for every turn that can acquire a task's persistent Vercel sandbox. */
export function vercelRuntimeTurnLockId(taskId: string): string {
  return `${VERCEL_PROVIDER_AUTH_RUNTIME_LOCK_PREFIX}${taskId}`;
}

/** One cross-worker fence serializing every writer of a canonical project tree. */
export function projectTreeRuntimeTurnLockId(projectId: string): string {
  return `${PROJECT_TREE_RUNTIME_LOCK_PREFIX}${projectId}`;
}

export interface RuntimeTurnLockClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(destroy?: boolean): void;
  /** pg emits `error`/`end` when the session dies, taking every advisory lock it held. */
  on?(event: "error" | "end", listener: () => void): unknown;
  removeListener?(event: "error" | "end", listener: () => void): unknown;
}

export interface RuntimeTurnLockLease {
  release(): Promise<void>;
  /**
   * Pinned-session leases only: call `listener` once if the session dies (or
   * already died) while this key is still held, so the holder stops relying on it.
   */
  onLost?(listener: () => void): void;
}

export const RuntimeTurnTryLockStatus = {
  Acquired: "acquired",
  Busy: "busy",
} as const;

export type RuntimeTurnTryLockResult =
  | {
      status: typeof RuntimeTurnTryLockStatus.Acquired;
      lease: RuntimeTurnLockLease;
    }
  | {
      status: typeof RuntimeTurnTryLockStatus.Busy;
    };

export type RuntimeAndProjectTurnLockResult =
  | {
      status: typeof RuntimeTurnTryLockStatus.Acquired;
      runtimeLease: RuntimeTurnLockLease | null;
      /** Null when the caller asked for the runtime key only. */
      projectLease: RuntimeTurnLockLease | null;
      /** The `sharedTryKey` lease, or null when none was asked for. */
      sharedTryLease: RuntimeTurnLockLease | null;
      /**
       * BLOCKING acquire of one more key on the same pinned session. PostgreSQL
       * queues waiters in order. Rejects when the session already closed, so a
       * caller can never proceed without the lock.
       */
      lockOnSession: (serverId: string, signal?: AbortSignal) => Promise<RuntimeTurnLockLease>;
      /**
       * Bounded, abortable shared acquire of an exact key on the same pinned
       * session. It polls the TRY form, which PostgreSQL refuses while an
       * exclusive request is queued, so later turns still wait behind a drain;
       * past the wait it rejects with `SharedSessionLockWaitLimitError`.
       */
      lockSharedOnSession: (key: string, options?: SharedSessionLockOptions) => Promise<RuntimeTurnLockLease>;
    }
  | {
      status: typeof RuntimeTurnTryLockStatus.Busy;
    };

export const ProjectTreeFenceScope = {
  /** The project lock is held for the whole turn. */
  WholeTurn: "whole_turn",
  /** The project lock is held only while seeding and during the save window. */
  SeedAndSave: "seed_and_save",
} as const;

export type ProjectTreeFenceScope = (typeof ProjectTreeFenceScope)[keyof typeof ProjectTreeFenceScope];

/**
 * Admits only `vercel` to the short seed-and-save fence: each Vercel chat works
 * in its own sandbox and touches the project tree only while seeding and
 * saving. Host and DigitalOcean agents write straight into the shared folder,
 * so they and any new backend keep the whole-turn fence (fail closed).
 */
export function projectTreeFenceScope(backend: RuntimeBackendKind): ProjectTreeFenceScope {
  return backend === "vercel" ? ProjectTreeFenceScope.SeedAndSave : ProjectTreeFenceScope.WholeTurn;
}

/** Keeps a non-Error reason (the user's Stop) as `cause`, so the turn settles as that Stop. */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Persistent runtime turn lock aborted", { cause: signal.reason });
}

async function connectWithinWaitBound(input: {
  connect: () => Promise<RuntimeTurnLockClient>;
  signal?: AbortSignal;
  waitMs: number;
}): Promise<RuntimeTurnLockClient> {
  if (input.signal?.aborted) throw abortError(input.signal);

  const pendingClient = input.connect();
  return new Promise<RuntimeTurnLockClient>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => {
      finish(() => reject(abortError(input.signal as AbortSignal)));
    };
    const timeout = setTimeout(() => {
      finish(() => reject(new Error("Runtime turn lock connection wait limit reached")));
    }, input.waitMs);
    input.signal?.addEventListener("abort", onAbort, { once: true });

    pendingClient.then(
      (client) => {
        if (settled) {
          // A pg Pool.connect() promise cannot be cancelled. Return a client
          // that arrives after timeout/abort immediately so it cannot silently
          // consume dedicated lock capacity.
          client.release();
          return;
        }
        finish(() => resolve(client));
      },
      (error) => finish(() => reject(error)),
    );
  });
}

type SessionLockMode = "exclusive" | "shared";

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function sharedSessionLeases(
  client: RuntimeTurnLockClient,
  keys: readonly string[],
  sharedKeys: readonly string[] = [],
): {
  leases: Map<string, RuntimeTurnLockLease>;
  lockOnSession: (key: string, signal?: AbortSignal) => Promise<RuntimeTurnLockLease>;
  lockSharedOnSession: (key: string, options?: SharedSessionLockOptions) => Promise<RuntimeTurnLockLease>;
} {
  const heldKeys = new Map<string, SessionLockMode>([
    ...keys.map((key): [string, SessionLockMode] => [key, "exclusive"]),
    ...sharedKeys.map((key): [string, SessionLockMode] => [key, "shared"]),
  ]);
  let operation = Promise.resolve();
  let sessionClosed = false;
  const lostListeners = new Map<string, Array<() => void>>();

  // Every key still held when the session closes is gone with it: tell its holder.
  const closeSession = (destroy = false): void => {
    if (sessionClosed) return;
    sessionClosed = true;
    const lostKeys = [...heldKeys.keys()];
    heldKeys.clear();
    client.removeListener?.("error", onConnectionLost);
    client.removeListener?.("end", onConnectionLost);
    client.release(destroy || undefined);
    for (const key of lostKeys) for (const listener of lostListeners.get(key) ?? []) listener();
    lostListeners.clear();
  };
  const onConnectionLost = (): void => closeSession(true);
  client.on?.("error", onConnectionLost);
  client.on?.("end", onConnectionLost);

  const releaseKey = (key: string): Promise<void> => {
    operation = operation.then(async () => {
      const mode = heldKeys.get(key);
      if (sessionClosed || !mode) return;
      try {
        const unlock = mode === "shared" ? "pg_advisory_unlock_shared" : "pg_advisory_unlock";
        const result = await client.query(`SELECT ${unlock}(hashtextextended($1, 0)) AS unlocked`, [key]);
        heldKeys.delete(key);
        if (result.rows[0]?.unlocked !== true) {
          closeSession(true);
          return;
        }
        if (heldKeys.size === 0) closeSession();
      } catch {
        heldKeys.delete(key);
        closeSession(true);
      }
    });
    return operation;
  };

  const leaseFor = (key: string): RuntimeTurnLockLease => {
    let request: Promise<void> | null = null;
    return {
      release: () => (request ??= releaseKey(key)),
      onLost(listener) {
        if (request) return;
        if (!heldKeys.has(key)) return listener();
        lostListeners.set(key, [...(lostListeners.get(key) ?? []), listener]);
      },
    };
  };

  const serialized = <T>(step: () => Promise<T>): Promise<T> => {
    const result = operation.then(step);
    operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const assertOpenAndFree = (key: string): void => {
    if (sessionClosed) throw new Error("Turn lock session is closed; refusing to continue without the lock");
    if (heldKeys.has(key)) throw new Error("Turn lock key is already held on this session");
  };
  // A failed lock query leaves ownership uncertain; destroying the session releases every key.
  const queryOrClose = async (sql: string, key: string) => {
    try {
      return await client.query(sql, [key]);
    } catch (error) {
      closeSession(true);
      throw error;
    }
  };

  /**
   * An aborted caller never waits: it gets the key only if it is free right
   * now. An abort during the wait destroys the session (and every key on it),
   * because a queued `pg_advisory_lock` cannot be withdrawn on its own.
   */
  const lockOrAbandon = async (key: string, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      const result = await queryOrClose(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, key);
      if (result.rows[0]?.acquired !== true) throw abortError(signal);
      return;
    }
    const locked = queryOrClose(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, key);
    if (!signal) {
      await locked;
      return;
    }
    let onAbort = (): void => undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        locked.catch(() => undefined);
        closeSession(true);
        reject(abortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([locked, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  const lockOnSession = (key: string, signal?: AbortSignal): Promise<RuntimeTurnLockLease> =>
    serialized(async () => {
      assertOpenAndFree(key);
      await lockOrAbandon(key, signal);
      // The session can die while the lock query is in flight.
      if (sessionClosed) throw new Error("Turn lock session is closed; refusing to continue without the lock");
      heldKeys.set(key, "exclusive");
      return leaseFor(key);
    });

  const lockSharedOnSession = (key: string, options: SharedSessionLockOptions = {}): Promise<RuntimeTurnLockLease> =>
    serialized(async () => {
      const deadlineAt = Date.now() + Math.max(1, options.waitMs ?? SHARED_SESSION_LOCK_WAIT_MS);
      const pollMs = Math.max(1, options.pollMs ?? SHARED_SESSION_LOCK_POLL_MS);
      for (;;) {
        assertOpenAndFree(key);
        if (options.signal?.aborted) throw abortError(options.signal);
        const result = await queryOrClose(
          `SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS acquired`,
          key,
        );
        if (result.rows[0]?.acquired === true) break;
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) throw new SharedSessionLockWaitLimitError();
        await abortableSleep(Math.min(pollMs, remainingMs), options.signal);
      }
      heldKeys.set(key, "shared");
      return leaseFor(key);
    });

  return {
    leases: new Map([...keys, ...sharedKeys].map((key) => [key, leaseFor(key)])),
    lockOnSession: (serverId, signal) => lockOnSession(`${RUNTIME_TURN_LOCK_KEY_PREFIX}${serverId}`, signal),
    lockSharedOnSession,
  };
}

/**
 * Acquire the optional runtime fence and the optional fail-fast project fence on
 * one PostgreSQL session. The returned handles unlock independently while the
 * shared connection stays pinned until every held key has released.
 */
export async function tryAcquireRuntimeAndProjectTurnLocks(input: {
  connect: () => Promise<RuntimeTurnLockClient>;
  runtimeServerId?: string | null;
  projectServerId: string | null;
  /** An exact key tried SHARED after the project key; busy like the project key. */
  sharedTryKey?: string | null;
  signal?: AbortSignal;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<RuntimeAndProjectTurnLockResult> {
  const waitMs = Math.max(1, input.waitMs ?? DIGITALOCEAN_RUNTIME_TURN_LOCK_WAIT_MS);
  const pollMs = Math.max(1, input.pollMs ?? DIGITALOCEAN_RUNTIME_TURN_LOCK_POLL_MS);
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? Bun.sleep;
  const deadlineAt = now() + waitMs;
  const runtimeKey = input.runtimeServerId ? `${RUNTIME_TURN_LOCK_KEY_PREFIX}${input.runtimeServerId}` : null;
  const projectKey = input.projectServerId ? `${RUNTIME_TURN_LOCK_KEY_PREFIX}${input.projectServerId}` : null;
  if (!runtimeKey && !projectKey) throw new Error("A turn lock needs a runtime or project key");
  const client = await connectWithinWaitBound({ connect: input.connect, signal: input.signal, waitMs });
  const acquiredKeys: string[] = [];

  try {
    if (runtimeKey) {
      while (true) {
        if (input.signal?.aborted) throw abortError(input.signal);
        const result = await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [
          runtimeKey,
        ]);
        if (result.rows[0]?.acquired === true) {
          acquiredKeys.push(runtimeKey);
          break;
        }
        const remainingMs = deadlineAt - now();
        if (remainingMs <= 0) throw new Error("Persistent runtime is busy; turn lock wait limit reached");
        await sleep(Math.min(pollMs, remainingMs));
      }
    }

    if (input.signal?.aborted) throw abortError(input.signal);
    if (projectKey) {
      const projectResult = await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [
        projectKey,
      ]);
      if (projectResult.rows[0]?.acquired !== true) {
        if (acquiredKeys.length === 0) {
          client.release();
        } else {
          const { leases } = sharedSessionLeases(client, acquiredKeys);
          await Promise.all(acquiredKeys.map((key) => leases.get(key)?.release()));
        }
        return { status: RuntimeTurnTryLockStatus.Busy };
      }
      acquiredKeys.push(projectKey);
      if (input.signal?.aborted) throw abortError(input.signal);
    }

    const sharedKeys: string[] = [];
    if (input.sharedTryKey) {
      const shared = await client.query(`SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS acquired`, [
        input.sharedTryKey,
      ]);
      if (shared.rows[0]?.acquired !== true) {
        if (acquiredKeys.length === 0) {
          client.release();
        } else {
          const { leases } = sharedSessionLeases(client, acquiredKeys);
          await Promise.all(acquiredKeys.map((key) => leases.get(key)?.release()));
        }
        return { status: RuntimeTurnTryLockStatus.Busy };
      }
      sharedKeys.push(input.sharedTryKey);
    }

    const { leases, lockOnSession, lockSharedOnSession } = sharedSessionLeases(client, acquiredKeys, sharedKeys);
    return {
      status: RuntimeTurnTryLockStatus.Acquired,
      runtimeLease: runtimeKey ? (leases.get(runtimeKey) ?? null) : null,
      projectLease: projectKey ? (leases.get(projectKey) ?? null) : null,
      sharedTryLease: input.sharedTryKey ? (leases.get(input.sharedTryKey) ?? null) : null,
      lockOnSession,
      lockSharedOnSession,
    };
  } catch (error) {
    // Any acquisition failure leaves session-scoped lock ownership uncertain.
    // Destroying the connection releases every key it may hold.
    client.release(true);
    throw error;
  }
}

/**
 * One-shot startup/reconciliation acquisition.
 *
 * Busy is a healthy result: another live worker owns this exact runtime, so a
 * startup safety pass must skip it without polling or destructive isolation.
 * Connection/query uncertainty still throws and destroys the uncertain DB
 * session so an advisory lock can never survive hidden in the pool.
 */
export async function tryAcquireRuntimeTurnLock(input: {
  connect: () => Promise<RuntimeTurnLockClient>;
  serverId: string;
  waitMs?: number;
}): Promise<RuntimeTurnTryLockResult> {
  const waitMs = Math.max(1, input.waitMs ?? DIGITALOCEAN_RUNTIME_TURN_LOCK_WAIT_MS);
  const key = `${RUNTIME_TURN_LOCK_KEY_PREFIX}${input.serverId}`;
  const client = await connectWithinWaitBound({
    connect: input.connect,
    waitMs,
  });
  let acquired = false;
  let released = false;

  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    try {
      const result = await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked`, [key]);
      if (result.rows[0]?.unlocked !== true) {
        client.release(true);
        return;
      }
      client.release();
    } catch {
      client.release(true);
    }
  };

  try {
    const result = await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [key]);
    acquired = result.rows[0]?.acquired === true;
    if (!acquired) {
      released = true;
      client.release();
      return { status: RuntimeTurnTryLockStatus.Busy };
    }
    return {
      status: RuntimeTurnTryLockStatus.Acquired,
      lease: { release },
    };
  } catch (error) {
    if (!released) {
      client.release(true);
      released = true;
    }
    throw error;
  }
}

export async function acquireRuntimeTurnLock(input: {
  connect: () => Promise<RuntimeTurnLockClient>;
  serverId: string;
  signal?: AbortSignal;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<RuntimeTurnLockLease> {
  const waitMs = Math.max(1, input.waitMs ?? DIGITALOCEAN_RUNTIME_TURN_LOCK_WAIT_MS);
  const pollMs = Math.max(1, input.pollMs ?? DIGITALOCEAN_RUNTIME_TURN_LOCK_POLL_MS);
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? Bun.sleep;
  const deadlineAt = now() + waitMs;
  const key = `${RUNTIME_TURN_LOCK_KEY_PREFIX}${input.serverId}`;
  const client = await connectWithinWaitBound({
    connect: input.connect,
    signal: input.signal,
    waitMs,
  });
  let acquired = false;
  let released = false;

  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (!acquired) {
      client.release();
      return;
    }
    try {
      const result = await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked`, [key]);
      if (result.rows[0]?.unlocked !== true) {
        client.release(true);
        return;
      }
      client.release();
    } catch {
      // Advisory locks are session-scoped. Destroying an uncertain connection
      // makes PostgreSQL release the lock even if the worker died mid-turn.
      client.release(true);
    }
  };

  try {
    while (true) {
      if (input.signal?.aborted) {
        await release();
        throw abortError(input.signal);
      }
      const result = await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [key]);
      acquired = result.rows[0]?.acquired === true;
      if (acquired) {
        if (input.signal?.aborted) {
          await release();
          throw abortError(input.signal);
        }
        return { release };
      }
      const remainingMs = deadlineAt - now();
      if (remainingMs <= 0) {
        await release();
        throw new Error("Persistent runtime is busy; turn lock wait limit reached");
      }
      await sleep(Math.min(pollMs, remainingMs));
    }
  } catch (error) {
    if (!released) {
      // A failed query leaves acquisition state uncertain. Destroy that DB
      // session so a lock cannot survive in the pool.
      client.release(true);
      released = true;
    }
    throw error;
  }
}

export type TurnStartLocks =
  | {
      status: typeof RuntimeTurnTryLockStatus.Acquired;
      runtimeLease: RuntimeTurnLockLease | null;
      /** Whole-turn project lease; null when the project lock is windowed. */
      projectLease: RuntimeTurnLockLease | null;
      /**
       * Seed-and-save scope only: blocking acquire of the project key on the
       * pinned session. An aborted `signal` stops the wait (see `lockOnSession`).
       */
      lockProjectTreeWindow: ((signal?: AbortSignal) => Promise<RuntimeTurnLockLease>) | null;
      /** Bounded, abortable SHARED acquire of an exact key on the same pinned session. */
      lockSharedOnSession: (key: string, options?: SharedSessionLockOptions) => Promise<RuntimeTurnLockLease>;
    }
  | { status: typeof RuntimeTurnTryLockStatus.Busy };

/**
 * Turn-start locks for one agent turn. The runtime fence is the per-chat Vercel
 * task key, a DigitalOcean server, or the host personal-auth key. Every
 * provider/core can write the canonical project tree, so one PROJECT fence
 * serializes them; legacy projectless tasks keep their task-id scope.
 *
 * Whole-turn scope tries the project key fail-fast (busy requeues instead of
 * pinning a worker). Seed-and-save scope takes no project key here; the turn
 * locks it on the same pinned session around seeding and the save window.
 */
export async function acquireTurnStartLocks(input: {
  pool: { connect(): Promise<unknown> } | undefined;
  backend: RuntimeBackendKind;
  taskId: string;
  projectId: string | null;
  digitalOceanServerId: string | null;
  hostSubscriptionAuth: boolean;
  signal?: AbortSignal;
  waitMs?: number;
  pollMs?: number;
}): Promise<TurnStartLocks> {
  const pool = input.pool;
  if (!pool) {
    throw new Error(
      input.backend === "vercel"
        ? "Vercel sandbox turn serialization requires PostgreSQL"
        : "Project-tree turn serialization requires PostgreSQL",
    );
  }
  const runtimeServerId =
    input.backend === "vercel"
      ? vercelRuntimeTurnLockId(input.taskId)
      : (input.digitalOceanServerId ??
        (input.backend === "host" && input.hostSubscriptionAuth ? HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID : null));
  const projectServerId = projectTreeRuntimeTurnLockId(input.projectId ?? input.taskId);
  const windowed = projectTreeFenceScope(input.backend) === ProjectTreeFenceScope.SeedAndSave;
  const locks = await tryAcquireRuntimeAndProjectTurnLocks({
    connect: async () => (await pool.connect()) as RuntimeTurnLockClient,
    runtimeServerId,
    projectServerId: windowed ? null : projectServerId,
    signal: input.signal,
    waitMs: input.waitMs,
    pollMs: input.pollMs,
  });
  if (locks.status === RuntimeTurnTryLockStatus.Busy) return locks;
  return {
    status: RuntimeTurnTryLockStatus.Acquired,
    runtimeLease: locks.runtimeLease,
    projectLease: locks.projectLease,
    lockProjectTreeWindow: windowed ? (signal) => locks.lockOnSession(projectServerId, signal) : null,
    lockSharedOnSession: locks.lockSharedOnSession,
  };
}
