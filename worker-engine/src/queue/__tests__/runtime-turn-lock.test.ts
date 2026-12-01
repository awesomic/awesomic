import { describe, expect, test } from "bun:test";
import { RUNTIME_BACKEND_KINDS } from "@/runtime/runtime-wire.ts";
import { AGENT_TURN_ABORT_REASONS, abortAgentTurn } from "../agent-turn-abort-disposition.ts";
import { isUserStopAbortCrash } from "../agent-turn-crash-disposition.ts";
import {
  acquireRuntimeTurnLock,
  acquireTurnStartLocks,
  HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID,
  PROJECT_TREE_RUNTIME_LOCK_PREFIX,
  ProjectTreeFenceScope,
  projectTreeFenceScope,
  projectTreeRuntimeTurnLockId,
  type RuntimeTurnLockClient,
  RuntimeTurnTryLockStatus,
  SharedSessionLockWaitLimitError,
  tryAcquireRuntimeAndProjectTurnLocks,
  tryAcquireRuntimeTurnLock,
  VERCEL_PROVIDER_AUTH_RUNTIME_LOCK_PREFIX,
  vercelRuntimeTurnLockId,
} from "../runtime-turn-lock.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function clientWithResults(results: Array<boolean | Error>) {
  const queries: string[] = [];
  const releases: Array<boolean | undefined> = [];
  const client: RuntimeTurnLockClient = {
    async query(sql: string) {
      queries.push(sql);
      const result = results.shift();
      if (result instanceof Error) throw result;
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: result ?? false }] };
      }
      return { rows: [{ unlocked: result ?? true }] };
    },
    release(destroy?: boolean) {
      releases.push(destroy);
    },
  };
  return { client, queries, releases };
}

describe("Persistent runtime turn lock", () => {
  test("pins provider-auth runtime lock namespaces at the lock boundary", () => {
    expect(HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID).toBe("provider-auth:host:global");
    expect(VERCEL_PROVIDER_AUTH_RUNTIME_LOCK_PREFIX).toBe("provider-auth:vercel-task:");
    expect(vercelRuntimeTurnLockId("task-1")).toBe("provider-auth:vercel-task:task-1");
  });

  test("pins the project-tree fence to its rolling-compatible PROJECT-scoped namespace", () => {
    expect(PROJECT_TREE_RUNTIME_LOCK_PREFIX).toBe("thin-project:");
    expect(projectTreeRuntimeTurnLockId("proj-1")).toBe("thin-project:proj-1");
    // Distinct from the task/host fences so a project-tree lease never collides
    // with a task-scoped or host-global one.
    expect(projectTreeRuntimeTurnLockId("proj-1")).not.toBe(vercelRuntimeTurnLockId("proj-1"));
    expect(projectTreeRuntimeTurnLockId("proj-1")).not.toBe(HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID);
  });

  test("fail-fast serializes thin and classic writers per project while other projects stay free", async () => {
    const heldKeys = new Set<string>();
    const connect = async (): Promise<RuntimeTurnLockClient> => ({
      async query(sql, params) {
        const key = String(params?.[0]);
        if (sql.includes("pg_try_advisory_lock")) {
          if (heldKeys.has(key)) return { rows: [{ acquired: false }] };
          heldKeys.add(key);
          return { rows: [{ acquired: true }] };
        }
        return { rows: [{ unlocked: heldKeys.delete(key) }] };
      },
      release() {},
    });
    const tryProjectWriter = (projectId: string) =>
      tryAcquireRuntimeTurnLock({ connect, serverId: projectTreeRuntimeTurnLockId(projectId), waitMs: 10 });

    const thin = await tryProjectWriter("proj-A");
    expect(thin.status).toBe(RuntimeTurnTryLockStatus.Acquired);
    // A classic writer in the SAME project uses the identical fence and is refused immediately.
    expect((await tryProjectWriter("proj-A")).status).toBe(RuntimeTurnTryLockStatus.Busy);
    // A classic writer in a DIFFERENT project is unaffected.
    const classicOtherProject = await tryProjectWriter("proj-B");
    expect(classicOtherProject.status).toBe(RuntimeTurnTryLockStatus.Acquired);

    if (thin.status === RuntimeTurnTryLockStatus.Acquired) await thin.lease.release();
    // Once the holder releases, either execution core can claim the project.
    const classicAfterThin = await tryProjectWriter("proj-A");
    expect(classicAfterThin.status).toBe(RuntimeTurnTryLockStatus.Acquired);
    if (classicAfterThin.status === RuntimeTurnTryLockStatus.Acquired) await classicAfterThin.lease.release();
    if (classicOtherProject.status === RuntimeTurnTryLockStatus.Acquired) await classicOtherProject.lease.release();
  });

  test("pins the complete rolling-compatible Vercel task advisory key", async () => {
    const keys: string[] = [];
    const client: RuntimeTurnLockClient = {
      async query(sql, params) {
        keys.push(String(params?.[0]));
        return sql.includes("pg_try_advisory_lock") ? { rows: [{ acquired: true }] } : { rows: [{ unlocked: true }] };
      },
      release() {},
    };
    const lease = await acquireRuntimeTurnLock({
      connect: async () => client,
      serverId: vercelRuntimeTurnLockId("task-1"),
    });
    await lease.release();
    expect(keys).toEqual([
      "runtime-turn:provider-auth:vercel-task:task-1",
      "runtime-turn:provider-auth:vercel-task:task-1",
    ]);
  });

  test("acquires runtime and project fences on one connection with independent lease release", async () => {
    let connectCalls = 0;
    const keys: string[] = [];
    const releases: Array<boolean | undefined> = [];
    const client: RuntimeTurnLockClient = {
      async query(sql, params) {
        keys.push(String(params?.[0]));
        return sql.includes("pg_try_advisory_lock") ? { rows: [{ acquired: true }] } : { rows: [{ unlocked: true }] };
      },
      release(destroy) {
        releases.push(destroy);
      },
    };

    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => {
        connectCalls += 1;
        return client;
      },
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: projectTreeRuntimeTurnLockId("project-1"),
    });

    expect(result.status).toBe(RuntimeTurnTryLockStatus.Acquired);
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) return;
    expect(connectCalls).toBe(1);
    expect(keys).toEqual(["runtime-turn:provider-auth:vercel-task:task-1", "runtime-turn:thin-project:project-1"]);

    await result.runtimeLease?.release();
    expect(releases).toEqual([]);
    await result.projectLease?.release();
    expect(releases).toEqual([undefined]);
    expect(keys).toEqual([
      "runtime-turn:provider-auth:vercel-task:task-1",
      "runtime-turn:thin-project:project-1",
      "runtime-turn:provider-auth:vercel-task:task-1",
      "runtime-turn:thin-project:project-1",
    ]);
  });

  test("polls the session-scoped advisory lock and releases it explicitly", async () => {
    const fixture = clientWithResults([false, true, true]);
    let now = 0;
    const lease = await acquireRuntimeTurnLock({
      connect: async () => fixture.client,
      serverId: "srv-1",
      waitMs: 10,
      pollMs: 1,
      now: () => now,
      sleep: async () => {
        now += 1;
      },
    });

    await lease.release();

    expect(fixture.queries.filter((sql) => sql.includes("pg_try_advisory_lock"))).toHaveLength(2);
    expect(fixture.queries.some((sql) => sql.includes("pg_advisory_unlock"))).toBe(true);
    expect(fixture.releases).toEqual([undefined]);
  });

  test("startup try-lock skips a busy live target without polling or unlocking its owner", async () => {
    const fixture = clientWithResults([false]);

    await expect(
      tryAcquireRuntimeTurnLock({
        connect: async () => fixture.client,
        serverId: "busy-remote-target",
        waitMs: 10,
      }),
    ).resolves.toEqual({ status: RuntimeTurnTryLockStatus.Busy });

    expect(fixture.queries.filter((sql) => sql.includes("pg_try_advisory_lock"))).toHaveLength(1);
    expect(fixture.queries.some((sql) => sql.includes("pg_advisory_unlock"))).toBe(false);
    expect(fixture.releases).toEqual([undefined]);
  });

  test("startup try-lock returns an explicit lease for the exact target", async () => {
    const fixture = clientWithResults([true, true]);
    const result = await tryAcquireRuntimeTurnLock({
      connect: async () => fixture.client,
      serverId: "unfinished-remote-target",
      waitMs: 10,
    });

    expect(result.status).toBe(RuntimeTurnTryLockStatus.Acquired);
    if (result.status === RuntimeTurnTryLockStatus.Acquired) await result.lease.release();

    expect(fixture.queries.filter((sql) => sql.includes("pg_try_advisory_lock"))).toHaveLength(1);
    expect(fixture.queries.filter((sql) => sql.includes("pg_advisory_unlock"))).toHaveLength(1);
    expect(fixture.releases).toEqual([undefined]);
  });

  test("the global host-provider namespace excludes a second holder while runtime-scoped locks stay independent", async () => {
    const heldKeys = new Set<string>();
    const connect = async (): Promise<RuntimeTurnLockClient> => ({
      async query(sql, params) {
        const key = String(params?.[0]);
        if (sql.includes("pg_try_advisory_lock")) {
          if (heldKeys.has(key)) return { rows: [{ acquired: false }] };
          heldKeys.add(key);
          return { rows: [{ acquired: true }] };
        }
        return { rows: [{ unlocked: heldKeys.delete(key) }] };
      },
      release() {},
    });
    let now = 0;
    const acquire = (serverId: string) =>
      acquireRuntimeTurnLock({
        connect,
        serverId,
        waitMs: 1,
        pollMs: 1,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      });

    const host = await acquire(HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID);
    const digitalOcean = await acquire("00000000-0000-4000-8000-000000000001");
    const vercelTaskId = "00000000-0000-4000-8000-000000000002";
    const otherVercelTaskId = "00000000-0000-4000-8000-000000000003";
    const vercel = await acquire(vercelRuntimeTurnLockId(vercelTaskId));
    const otherVercel = await acquire(vercelRuntimeTurnLockId(otherVercelTaskId));
    await expect(acquire(HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID)).rejects.toThrow("runtime is busy");
    await expect(acquire(vercelRuntimeTurnLockId(vercelTaskId))).rejects.toThrow("runtime is busy");

    await Promise.all([digitalOcean.release(), vercel.release(), otherVercel.release(), host.release()]);
    await expect(acquire(HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID).then((lease) => lease.release())).resolves.toBeUndefined();
  });

  test("fails closed within the configured wait bound without entering a runtime", async () => {
    const fixture = clientWithResults([false, false]);
    let now = 0;

    await expect(
      acquireRuntimeTurnLock({
        connect: async () => fixture.client,
        serverId: "srv-busy",
        waitMs: 1,
        pollMs: 1,
        now: () => now,
        sleep: async () => {
          now += 1;
        },
      }),
    ).rejects.toThrow("runtime is busy");

    expect(fixture.queries.some((sql) => sql.includes("pg_advisory_unlock"))).toBe(false);
    expect(fixture.releases).toEqual([undefined]);
  });

  test("destroys the connection when unlock fails so PostgreSQL releases the session lock", async () => {
    const fixture = clientWithResults([true, new Error("connection lost")]);
    const lease = await acquireRuntimeTurnLock({
      connect: async () => fixture.client,
      serverId: "srv-1",
      waitMs: 10,
      pollMs: 1,
    });

    await lease.release();

    expect(fixture.releases).toEqual([true]);
  });

  test("destroys an uncertain connection when acquisition errors", async () => {
    const fixture = clientWithResults([new Error("database disconnected")]);

    await expect(
      acquireRuntimeTurnLock({
        connect: async () => fixture.client,
        serverId: "srv-1",
        waitMs: 10,
        pollMs: 1,
      }),
    ).rejects.toThrow("database disconnected");

    expect(fixture.releases).toEqual([true]);
  });

  test("bounds initial pool connection acquisition before entering a runtime", async () => {
    const fixture = clientWithResults([true]);
    const pendingClient = deferred<RuntimeTurnLockClient>();
    const acquisition = acquireRuntimeTurnLock({
      connect: () => pendingClient.promise,
      serverId: "srv-pool-starved",
      waitMs: 5,
    });

    await expect(acquisition).rejects.toThrow("connection wait limit reached");
    expect(fixture.queries).toEqual([]);
    expect(fixture.releases).toEqual([]);

    pendingClient.resolve(fixture.client);
    await Bun.sleep(0);
    expect(fixture.releases).toEqual([undefined]);
  });

  test("aborts while the initial connection is pending and releases a late client", async () => {
    const fixture = clientWithResults([true]);
    const pendingClient = deferred<RuntimeTurnLockClient>();
    const abortController = new AbortController();
    const acquisition = acquireRuntimeTurnLock({
      connect: () => pendingClient.promise,
      serverId: "srv-connect-abort",
      signal: abortController.signal,
      waitMs: 1_000,
    });

    abortController.abort(new Error("turn cancelled"));
    await expect(acquisition).rejects.toThrow("turn cancelled");
    expect(fixture.queries).toEqual([]);

    pendingClient.resolve(fixture.client);
    await Bun.sleep(0);
    expect(fixture.releases).toEqual([undefined]);
  });

  test("uses backend-neutral abort copy for the shared runtime fence", async () => {
    const abortController = new AbortController();
    abortController.abort("cancelled");

    let caught: unknown;
    try {
      await acquireRuntimeTurnLock({
        connect: async () => clientWithResults([true]).client,
        serverId: vercelRuntimeTurnLockId("00000000-0000-4000-8000-000000000004"),
        signal: abortController.signal,
      });
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("runtime turn lock aborted");
    expect(String(caught)).not.toContain("DigitalOcean");
  });

  test("a Stop during the turn-start wait for a busy runtime rejects as that Stop", async () => {
    const stop = new AbortController();
    const fixture = clientWithResults([false, false, false]);

    const caught = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => fixture.client,
      runtimeServerId: "do-server-1",
      projectServerId: projectTreeRuntimeTurnLockId("project-1"),
      signal: stop.signal,
      // Another turn holds the runtime; the user presses Stop during the poll.
      sleep: async () => abortAgentTurn(stop, AGENT_TURN_ABORT_REASONS.UserStop),
    }).catch((error: unknown) => error);

    // The worker settles this crash as the user's Stop instead of re-running the turn.
    expect(isUserStopAbortCrash(stop.signal, caught)).toBe(true);
    expect(fixture.releases).toEqual([true]);
  });
});

describe("Short project-tree windows on the pinned lock session", () => {
  function sessionClient() {
    const calls: Array<{ sql: string; key: string }> = [];
    const releases: Array<boolean | undefined> = [];
    const client: RuntimeTurnLockClient = {
      async query(sql, params) {
        calls.push({ sql, key: String(params?.[0]) });
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        return { rows: [{}] };
      },
      release(destroy) {
        releases.push(destroy);
      },
    };
    return { client, calls, releases };
  }

  test("only the vercel backend gets the seed-and-save scope; every other member keeps the whole turn", () => {
    for (const backend of RUNTIME_BACKEND_KINDS) {
      expect(projectTreeFenceScope(backend)).toBe(
        backend === "vercel" ? ProjectTreeFenceScope.SeedAndSave : ProjectTreeFenceScope.WholeTurn,
      );
    }
    expect(projectTreeFenceScope("not-a-backend" as never)).toBe(ProjectTreeFenceScope.WholeTurn);
  });

  test("a null project key takes the runtime key only", async () => {
    const fixture = sessionClient();
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => fixture.client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    expect(result.status).toBe(RuntimeTurnTryLockStatus.Acquired);
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) return;
    expect(result.projectLease).toBeNull();
    expect(fixture.calls.map((call) => call.key)).toEqual(["runtime-turn:provider-auth:vercel-task:task-1"]);
    await result.runtimeLease?.release();
    expect(fixture.releases).toEqual([undefined]);
  });

  test("refuses a lock request with neither a runtime nor a project key", async () => {
    await expect(
      tryAcquireRuntimeAndProjectTurnLocks({
        connect: async () => sessionClient().client,
        runtimeServerId: null,
        projectServerId: null,
      }),
    ).rejects.toThrow("needs a runtime or project key");
  });

  test("the blocking session acquire unlocks only its own key and can be taken again", async () => {
    const fixture = sessionClient();
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => fixture.client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
    const projectKey = "runtime-turn:thin-project:project-1";

    const seed = await result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"));
    expect(fixture.calls.at(-1)).toEqual({ sql: "SELECT pg_advisory_lock(hashtextextended($1, 0))", key: projectKey });
    await seed.release();
    await seed.release();
    const save = await result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"));
    await save.release();

    expect(fixture.calls.map((call) => call.key)).toEqual([
      "runtime-turn:provider-auth:vercel-task:task-1",
      projectKey,
      projectKey,
      projectKey,
      projectKey,
    ]);
    // The runtime key is still held, so the session stays pinned.
    expect(fixture.releases).toEqual([]);
    await result.runtimeLease?.release();
    expect(fixture.releases).toEqual([undefined]);
  });

  test("a shared key on the pinned session locks and unlocks in shared mode with its exact name", async () => {
    const fixture = sessionClient();
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => fixture.client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
    const shared = await result.lockSharedOnSession("project-vm-lifecycle:project-1");
    expect(fixture.calls.at(-1)).toEqual({
      sql: "SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS acquired",
      key: "project-vm-lifecycle:project-1",
    });
    await shared.release();
    expect(fixture.calls.at(-1)?.sql).toContain("pg_advisory_unlock_shared");
    expect(fixture.releases).toEqual([]);
    await result.runtimeLease?.release();
    expect(fixture.releases).toEqual([undefined]);
  });

  test("a shared key held exclusively elsewhere gives up at its bound or on Stop and keeps the session", async () => {
    const fixture = sessionClient();
    const query = fixture.client.query.bind(fixture.client);
    fixture.client.query = async (sql, params) =>
      sql.includes("pg_try_advisory_lock_shared") ? { rows: [{ acquired: false }] } : query(sql, params);
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => fixture.client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");

    await expect(
      result.lockSharedOnSession("project-vm-lifecycle:project-1", { waitMs: 30, pollMs: 5 }),
    ).rejects.toBeInstanceOf(SharedSessionLockWaitLimitError);
    const stop = new AbortController();
    const waiting = result.lockSharedOnSession("project-vm-lifecycle:project-1", { signal: stop.signal });
    stop.abort(new Error("user stop"));
    await expect(waiting).rejects.toThrow("user stop");
    // Neither give-up destroyed the pinned session: the runtime key releases cleanly.
    expect(fixture.releases).toEqual([]);
    await result.runtimeLease?.release();
    expect(fixture.releases).toEqual([undefined]);
  });

  test("the blocking acquire rejects once the pinned session closed and destroys it on a query error", async () => {
    const fixture = sessionClient();
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => fixture.client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
    await result.runtimeLease?.release();
    await expect(result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"))).rejects.toThrow(
      "lock session is closed",
    );

    const failing = sessionClient();
    failing.client.query = async (sql) => {
      if (sql.includes("pg_advisory_lock(")) throw new Error("connection lost");
      return { rows: [{ acquired: true }] };
    };
    const second = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => failing.client,
      runtimeServerId: vercelRuntimeTurnLockId("task-2"),
      projectServerId: null,
    });
    if (second.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
    await expect(second.lockOnSession(projectTreeRuntimeTurnLockId("project-1"))).rejects.toThrow("connection lost");
    expect(failing.releases).toEqual([true]);
  });

  test("turn-start locks: Vercel defers the project key to its windows, host and DigitalOcean take it for the whole turn", async () => {
    const start = async (backend: "vercel" | "host" | "digitalocean") => {
      const fixture = sessionClient();
      const locks = await acquireTurnStartLocks({
        pool: { connect: async () => fixture.client },
        backend,
        taskId: "task-1",
        projectId: "project-1",
        digitalOceanServerId: backend === "digitalocean" ? "server-1" : null,
        hostSubscriptionAuth: false,
      });
      if (locks.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
      return { locks, keys: fixture.calls.map((call) => call.key) };
    };

    const vercel = await start("vercel");
    expect(vercel.keys).toEqual(["runtime-turn:provider-auth:vercel-task:task-1"]);
    expect(vercel.locks.projectLease).toBeNull();
    expect(vercel.locks.lockProjectTreeWindow).not.toBeNull();

    const host = await start("host");
    expect(host.keys).toEqual(["runtime-turn:thin-project:project-1"]);
    expect(host.locks.projectLease).not.toBeNull();
    expect(host.locks.lockProjectTreeWindow).toBeNull();

    const digitalOcean = await start("digitalocean");
    expect(digitalOcean.keys).toEqual(["runtime-turn:server-1", "runtime-turn:thin-project:project-1"]);
    expect(digitalOcean.locks.lockProjectTreeWindow).toBeNull();

    await expect(
      acquireTurnStartLocks({
        pool: undefined,
        backend: "vercel",
        taskId: "task-1",
        projectId: null,
        digitalOceanServerId: null,
        hostSubscriptionAuth: false,
      }),
    ).rejects.toThrow("Vercel sandbox turn serialization requires PostgreSQL");
  });
});

describe("A save-window wait that must end (worker shutdown)", () => {
  /** The project key is held by a sibling: try-locks fail, a blocking lock waits. */
  function busyProjectClient() {
    const calls: string[] = [];
    const releases: Array<boolean | undefined> = [];
    const client: RuntimeTurnLockClient = {
      async query(sql, params) {
        const key = String(params?.[0]);
        const busy = key.includes("thin-project:");
        if (sql.includes("pg_try_advisory_lock")) {
          calls.push(`try:${key}`);
          return { rows: [{ acquired: !busy }] };
        }
        if (sql.includes("pg_advisory_lock(")) {
          calls.push(`lock:${key}`);
          return busy ? new Promise(() => {}) : { rows: [{}] };
        }
        return { rows: [{ unlocked: true }] };
      },
      release(destroy) {
        releases.push(destroy);
      },
    };
    return { client, calls, releases };
  }

  async function pinned(client: RuntimeTurnLockClient) {
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
    return result;
  }

  /** Fails instead of hanging when a wait that must end does not. */
  function within<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
    return Promise.race([
      promise,
      Bun.sleep(ms).then(() => {
        throw new Error("still waiting for the lock");
      }),
    ]);
  }

  test("an already-aborted caller never queues: it only tries the key", async () => {
    const fixture = busyProjectClient();
    const result = await pinned(fixture.client);
    const shutdown = new AbortController();
    shutdown.abort(new Error("worker shutdown"));

    await expect(
      within(result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"), shutdown.signal)),
    ).rejects.toThrow("worker shutdown");
    expect(fixture.calls.at(-1)).toBe("try:runtime-turn:thin-project:project-1");
    // The session stays usable; the runtime key still releases normally.
    await result.runtimeLease?.release();
    expect(fixture.releases).toEqual([undefined]);
  });

  test("an already-aborted caller still takes a free key", async () => {
    const fixture = sessionClient();
    const result = await pinned(fixture.client);
    const shutdown = new AbortController();
    shutdown.abort(new Error("worker shutdown"));

    const lease = await result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"), shutdown.signal);
    expect(fixture.calls.at(-1)?.sql).toContain("pg_try_advisory_lock");
    await lease.release();
  });

  test("an abort during the wait leaves the queue by dropping the session", async () => {
    const fixture = busyProjectClient();
    const result = await pinned(fixture.client);
    const shutdown = new AbortController();
    let runtimeLost = false;
    result.runtimeLease?.onLost?.(() => {
      runtimeLost = true;
    });

    const waiting = result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"), shutdown.signal);
    await Bun.sleep(5);
    expect(fixture.calls.at(-1)).toBe("lock:runtime-turn:thin-project:project-1");
    shutdown.abort(new Error("worker shutdown"));

    await expect(within(waiting)).rejects.toThrow("worker shutdown");
    // A queued pg_advisory_lock cannot be withdrawn; closing the session does it.
    expect(fixture.releases).toEqual([true]);
    expect(runtimeLost).toBe(true);
  });

  function sessionClient() {
    const calls: Array<{ sql: string; key: string }> = [];
    const client: RuntimeTurnLockClient = {
      async query(sql, params) {
        calls.push({ sql, key: String(params?.[0]) });
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        return { rows: [{}] };
      },
      release() {},
    };
    return { client, calls };
  }
});

describe("A pinned lock session that dies", () => {
  function dyingClient() {
    const listeners = new Map<string, Set<() => void>>();
    const releases: Array<boolean | undefined> = [];
    const client: RuntimeTurnLockClient = {
      async query(sql) {
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
        if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
        return { rows: [{}] };
      },
      release(destroy) {
        releases.push(destroy);
      },
      on(event, listener) {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
      },
      removeListener(event, listener) {
        listeners.get(event)?.delete(listener);
      },
    };
    const emit = (event: "error" | "end") => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener();
    };
    return { client, releases, emit, listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) };
  }

  async function pinned(client: RuntimeTurnLockClient) {
    const result = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: async () => client,
      runtimeServerId: vercelRuntimeTurnLockId("task-1"),
      projectServerId: null,
    });
    if (result.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected acquired");
    return result;
  }

  test("tells the holder of every key still held, once, and destroys the session", async () => {
    const fixture = dyingClient();
    const result = await pinned(fixture.client);
    const save = await result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"));
    const lost: string[] = [];
    save.onLost?.(() => lost.push("save"));
    result.runtimeLease?.onLost?.(() => lost.push("runtime"));

    // pg emits `error` on a checked-out client whose backend died; with no
    // listener that is an uncaught exception that crashes the worker.
    fixture.emit("error");
    fixture.emit("end");
    expect(lost.sort()).toEqual(["runtime", "save"]);
    expect(fixture.releases).toEqual([true]);
    // A holder that registers after the loss hears about it at once.
    save.onLost?.(() => lost.push("late"));
    expect(lost).toContain("late");
    await expect(result.lockOnSession(projectTreeRuntimeTurnLockId("project-2"))).rejects.toThrow(
      "lock session is closed",
    );
  });

  test("a deliberate release reports no loss and leaves no listener on the pooled client", async () => {
    const fixture = dyingClient();
    const result = await pinned(fixture.client);
    const save = await result.lockOnSession(projectTreeRuntimeTurnLockId("project-1"));
    let lost = false;
    save.onLost?.(() => {
      lost = true;
    });
    await save.release();
    await result.runtimeLease?.release();
    fixture.emit("error");
    expect(lost).toBe(false);
    expect(fixture.releases).toEqual([undefined]);
    expect(fixture.listenerCount()).toBe(0);
  });
});
