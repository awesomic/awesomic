import { describe, expect, test } from "bun:test";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import {
  CODEX_ACCOUNT_LOCK_TTL_MS,
  CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS,
  type CodexAccountLockDeps,
  type CodexCredentialCopy,
  type CodexLockAcquirerRuntime,
  createCodexAccountLock,
} from "../codex-account-lock.ts";

class FakeRedis {
  value: string | null = null;
  ttl = 0;

  async get() {
    return this.value;
  }

  async set(_key: string, value: string, _px: "PX", ttl: number, _nx: "NX") {
    if (this.value !== null) return null;
    this.value = value;
    this.ttl = ttl;
    return "OK";
  }

  async eval(_script: string, _keys: number, _key: string, expected: string, replacement?: string, ttl?: number) {
    if (replacement && ttl === undefined) {
      if (this.value === replacement) return 1;
      if (this.value !== expected) return 0;
      this.value = replacement;
      this.ttl = 0;
      return 1;
    }
    if (this.value !== expected) return 0;
    if (replacement && ttl) {
      this.value = replacement;
      this.ttl = ttl;
    } else {
      this.value = null;
    }
    return 1;
  }
}

const account = {
  accountId: "10000000-0000-4000-8000-000000000001",
  authEpoch: "20000000-0000-4000-8000-000000000002",
};
const CHAT = "30000000-0000-4000-8000-000000000003";
const OTHER_CHAT = "30000000-0000-4000-8000-000000000004";
const CRASHED_WORKER = "40000000-0000-4000-8000-000000000005";
const vercel = (sandboxName: string): CodexLockAcquirerRuntime => ({ kind: "vercel", sandboxName });
const digitalocean: CodexLockAcquirerRuntime = { kind: "digitalocean", sandboxName: null };
const copy = (patch: Partial<CodexCredentialCopy>): CodexCredentialCopy => ({
  runtimeKind: "vercel",
  sandboxName: "chat-vm",
  expired: false,
  serverDeleted: false,
  ...patch,
});

/** A lock in a worker that crashed mid-turn: its Redis value outlives it. */
function crashedHolder(redis: FakeRedis, holder: { sessionId: string; workerId?: string }) {
  redis.value = JSON.stringify({
    owner_token: "crashed-owner",
    owner_kind: "session",
    session_id: holder.sessionId,
    ...(holder.workerId ? { worker_id: holder.workerId } : {}),
  });
}

function lockFor(redis: FakeRedis, deps: Partial<CodexAccountLockDeps> & { copies?: CodexCredentialCopy[] } = {}) {
  const { copies = [], ...rest } = deps;
  return createCodexAccountLock(redis as never, {
    workerId: "50000000-0000-4000-8000-000000000006",
    ownerToken: () => "new-owner",
    isWorkerAlive: async () => false,
    listCredentialCopies: async () => copies,
    ...rest,
  });
}

describe("Codex account lock", () => {
  test("uses an opaque owner token, records its worker and releases only its own generation", async () => {
    const redis = new FakeRedis();
    const lease = await lockFor(redis, { ttlMs: 1234, ownerToken: () => "opaque-owner" }).acquire({
      ...account,
      sessionId: CHAT,
      runtime: vercel("chat-vm"),
    });
    expect(lease.ownerToken).toBe("opaque-owner");
    expect(redis.ttl).toBe(1234);
    expect(JSON.parse(redis.value ?? "{}").worker_id).toBe("50000000-0000-4000-8000-000000000006");
    redis.value = JSON.stringify({ owner_token: "new-owner", session_id: crypto.randomUUID() });
    await lease.release();
    expect(redis.value).toContain("new-owner");
  });

  test("a session lock lasts the session ceiling while an operation lock keeps its short TTL", async () => {
    expect(CODEX_ACCOUNT_LOCK_TTL_MS).toBe(PROJECT_VM_SESSION_CEILING_MS + 60_000);
    expect(CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS).toBeLessThan(PROJECT_VM_SESSION_CEILING_MS);
    const sessionRedis = new FakeRedis();
    await lockFor(sessionRedis).acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    expect(sessionRedis.ttl).toBe(CODEX_ACCOUNT_LOCK_TTL_MS);
    const operationRedis = new FakeRedis();
    await lockFor(operationRedis).acquireOperation({ ...account, operationId: crypto.randomUUID() });
    expect(operationRedis.ttl).toBe(CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS);
  });

  test("only a worker with a liveness id takes a session lock", async () => {
    const lock = createCodexAccountLock(new FakeRedis() as never, {
      isWorkerAlive: async () => false,
      listCredentialCopies: async () => [],
    });
    await expect(lock.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") })).rejects.toThrow(
      "liveness id",
    );
  });
});

describe("Codex account lock after the holding worker dies mid-turn", () => {
  test("the crashed chat's next turn on its own VM takes its lock back", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    // The chat is `running` again for its next turn; that no longer reads as the old turn being alive.
    const lease = await lockFor(redis, {
      copies: [copy({ runtimeKind: "vercel", sandboxName: "chat-vm" })],
    }).acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    expect(lease.ownerToken).toBe("new-owner");
    expect(redis.value).toContain("new-owner");
  });

  test("a crash before any credential was written leaves nothing to wait for", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    await lockFor(redis).acquire({ ...account, sessionId: CHAT, runtime: digitalocean });
    expect(redis.value).toContain("new-owner");
  });

  test("a host copy died with its worker's container", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    await lockFor(redis, { copies: [copy({ runtimeKind: "host", sandboxName: null })] }).acquire({
      ...account,
      sessionId: CHAT,
      runtime: { kind: "host", sandboxName: null },
    });
    expect(redis.value).toContain("new-owner");
  });

  test("a live holder is never taken over, even by its own chat", async () => {
    for (const sessionId of [CHAT, OTHER_CHAT]) {
      const redis = new FakeRedis();
      crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
      const checked: string[] = [];
      await expect(
        lockFor(redis, {
          isWorkerAlive: async (workerId) => {
            checked.push(workerId);
            return true;
          },
        }).acquire({ ...account, sessionId, runtime: vercel("chat-vm") }),
      ).rejects.toMatchObject({ code: "account_in_use" });
      expect(checked).toEqual([CRASHED_WORKER]);
      expect(redis.value).toContain("crashed-owner");
    }
  });

  test("a lease this worker still holds is live; one its turn dropped is not", async () => {
    const redis = new FakeRedis();
    const lock = lockFor(redis, {
      ownerToken: (() => {
        let n = 0;
        return () => `owner-${++n}`;
      })(),
    });
    const first = await lock.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    await expect(lock.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") })).rejects.toMatchObject({
      code: "account_in_use",
    });
    // The turn released, but the Redis delete was lost: the value stays, the lease is gone.
    const value = redis.value;
    await first.release();
    redis.value = value;
    const second = await lock.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    expect(second.ownerToken).toBe("owner-3");
  });

  test("a still-running DigitalOcean orphan is never taken over, not even by its own chat on its droplet", async () => {
    const orphan = copy({ runtimeKind: "digitalocean", sandboxName: null, serverDeleted: false });
    for (const runtime of [digitalocean, vercel("chat-vm")]) {
      const redis = new FakeRedis();
      crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
      await expect(
        lockFor(redis, { copies: [orphan] }).acquire({ ...account, sessionId: CHAT, runtime }),
      ).rejects.toMatchObject({ code: "account_in_use" });
      // The reaper marked the crashed chat `error`; another chat must still not run beside its orphan.
      await expect(
        lockFor(redis, { copies: [orphan] }).acquire({
          ...account,
          sessionId: OTHER_CHAT,
          runtime,
        }),
      ).rejects.toMatchObject({ code: "account_in_use" });
      expect(redis.value).toContain("crashed-owner");
    }
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    await lockFor(redis, { copies: [{ ...orphan, serverDeleted: true }] }).acquire({
      ...account,
      sessionId: CHAT,
      runtime: vercel("chat-vm"),
    });
    expect(redis.value).toContain("new-owner");
  });

  test(`an ${CLOUD_RUNNER_NAME} copy stays live until its runner server is deleted`, async () => {
    const orphan = copy({ runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER, sandboxName: null, serverDeleted: false });
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    await expect(
      lockFor(redis, { copies: [orphan] }).acquire({
        ...account,
        sessionId: CHAT,
        runtime: { kind: RUNTIME_PROVIDER_CLOUD_RUNNER, sandboxName: null },
      }),
    ).rejects.toMatchObject({ code: "account_in_use" });

    await lockFor(redis, { copies: [{ ...orphan, serverDeleted: true }] }).acquire({
      ...account,
      sessionId: CHAT,
      runtime: { kind: RUNTIME_PROVIDER_CLOUD_RUNNER, sandboxName: null },
    });
    expect(redis.value).toContain("new-owner");
  });

  test("a Vercel orphan nobody will kill first is never taken over", async () => {
    const orphan = copy({ runtimeKind: "vercel", sandboxName: "chat-vm" });
    const refused: Array<{ sessionId: string; runtime: CodexLockAcquirerRuntime }> = [
      { sessionId: OTHER_CHAT, runtime: vercel("chat-vm") },
      { sessionId: CHAT, runtime: vercel("replacement-vm") },
      { sessionId: CHAT, runtime: digitalocean },
    ];
    for (const acquirer of refused) {
      const redis = new FakeRedis();
      crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
      await expect(lockFor(redis, { copies: [orphan] }).acquire({ ...account, ...acquirer })).rejects.toMatchObject({
        code: "account_in_use",
      });
    }
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    await lockFor(redis, { copies: [{ ...orphan, expired: true }] }).acquire({
      ...account,
      sessionId: OTHER_CHAT,
      runtime: digitalocean,
    });
    expect(redis.value).toContain("new-owner");
  });

  test("every recorded copy must be gone, and an unknown runtime counts as alive", async () => {
    for (const copies of [
      [copy({ runtimeKind: "vercel" }), copy({ runtimeKind: "digitalocean" })],
      [copy({ runtimeKind: "kubernetes" })],
      [copy({ runtimeKind: null })],
    ]) {
      const redis = new FakeRedis();
      crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
      await expect(
        lockFor(redis, { copies }).acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") }),
      ).rejects.toMatchObject({ code: "account_in_use" });
    }
  });

  test("another chat takes over a dead holder that left no copy", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    const asked: Array<{ sessionId: string }> = [];
    await lockFor(redis, {
      listCredentialCopies: async (input) => {
        asked.push(input);
        return [];
      },
    }).acquire({ ...account, sessionId: OTHER_CHAT, runtime: vercel("other-vm") });
    expect(asked).toEqual([{ sessionId: CHAT, ...account }]);
    expect(redis.value).toContain(OTHER_CHAT);
  });

  test("a holder written before locks named their worker is never taken over; it waits out its TTL", async () => {
    for (const sessionId of [CHAT, OTHER_CHAT]) {
      const redis = new FakeRedis();
      crashedHolder(redis, { sessionId: CHAT });
      await expect(lockFor(redis).acquire({ ...account, sessionId, runtime: vercel("chat-vm") })).rejects.toMatchObject(
        { code: "account_in_use" },
      );
      expect(redis.value).toContain("crashed-owner");
    }
  });

  test("a takeover that relies on killing the leftover keeps the account until that kill ran", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    const leftover = [copy({ runtimeKind: "vercel", sandboxName: "chat-vm" })];
    let n = 0;
    const worker = lockFor(redis, { copies: leftover, ownerToken: () => `owner-${++n}` });
    // The turn fails before its process generation killed the leftover.
    const failed = await worker.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    await failed.release();
    expect(redis.value).toContain("crashed-owner");
    await expect(
      lockFor(redis, { copies: leftover }).acquire({ ...account, sessionId: OTHER_CHAT, runtime: vercel("chat-vm") }),
    ).rejects.toMatchObject({ code: "account_in_use" });

    // The same chat takes it back, kills the leftover, and then release frees the account.
    const retried = await worker.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    retried.confirmLeftoversGone();
    await retried.release();
    expect(redis.value).toBeNull();
  });

  test("a takeover with nothing left to kill frees the account on release", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    const lease = await lockFor(redis).acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") });
    await lease.release();
    expect(redis.value).toBeNull();
  });

  test("a refused acquire forgets its token, and a concurrent one never reads its fresh holder as dropped", async () => {
    const redis = new FakeRedis();
    let n = 0;
    const lock = lockFor(redis, { ownerToken: () => `owner-${++n}` });
    const [first, second] = await Promise.allSettled([
      lock.acquire({ ...account, sessionId: CHAT, runtime: vercel("chat-vm") }),
      lock.acquire({ ...account, sessionId: OTHER_CHAT, runtime: vercel("other-vm") }),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { code: "account_in_use" } });
    expect(redis.value).toContain("owner-1");
  });

  test("a retired runtime owner blocks live copies without a TTL, then yields after deletion proof", async () => {
    const redis = new FakeRedis();
    let serverDeleted = false;
    let owner = 0;
    const lock = lockFor(redis, {
      ownerToken: () => `owner-${++owner}`,
      listCredentialCopies: async () => [
        copy({ runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER, sandboxName: null, serverDeleted }),
      ],
    });
    const lease = await lock.acquire({ ...account, sessionId: CHAT, runtime: digitalocean });

    await lease.transferToRetiredRuntime?.("server-a");
    await lease.transferToRetiredRuntime?.("server-a");
    expect(redis.ttl).toBe(0);
    expect(JSON.parse(redis.value ?? "{}").worker_id).toBe("retired:server-a");
    await expect(
      lock.acquire({ ...account, sessionId: OTHER_CHAT, runtime: vercel("other-vm") }),
    ).rejects.toMatchObject({ code: "account_in_use" });
    await expect(
      lockFor(redis, {
        listCredentialCopies: async () => [
          copy({ runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER, sandboxName: null, serverDeleted }),
        ],
      }).acquire({ ...account, sessionId: OTHER_CHAT, runtime: vercel("other-vm") }),
    ).rejects.toMatchObject({ code: "account_in_use" });

    serverDeleted = true;
    const replacement = await lock.acquire({
      ...account,
      sessionId: OTHER_CHAT,
      runtime: vercel("other-vm"),
    });
    expect(replacement.ownerToken).toBe("owner-3");
  });

  test("runtime retirement transfer fails closed after ownership changed", async () => {
    const redis = new FakeRedis();
    const lease = await lockFor(redis).acquire({ ...account, sessionId: CHAT, runtime: digitalocean });
    redis.value = JSON.stringify({ owner_token: "other", owner_kind: "session", session_id: OTHER_CHAT });

    await expect(lease.transferToRetiredRuntime?.("server-a")).rejects.toThrow("could not be transferred");
  });
});

describe("Codex account lock and control-plane operations", () => {
  test("a turn never takes over a bounded control-plane operation", async () => {
    const redis = new FakeRedis();
    const lease = await lockFor(redis, { ownerToken: () => "quota-owner" }).acquireOperation({
      ...account,
      operationId: crypto.randomUUID(),
    });
    expect(redis.value).toContain('"owner_kind":"operation"');
    await expect(
      lockFor(redis, { ownerToken: () => "turn-owner" }).acquire({
        ...account,
        sessionId: CHAT,
        runtime: vercel("chat-vm"),
      }),
    ).rejects.toMatchObject({ code: "account_in_use" });
    await lease.release();
    expect(redis.value).toBeNull();
  });

  test("an operation runs on no VM, so it never takes over a crashed turn whose Vercel copy may live", async () => {
    const redis = new FakeRedis();
    crashedHolder(redis, { sessionId: CHAT, workerId: CRASHED_WORKER });
    await expect(
      lockFor(redis, { copies: [copy({ runtimeKind: "vercel" })] }).acquireOperation({
        ...account,
        operationId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "account_in_use" });
    await lockFor(redis).acquireOperation({ ...account, operationId: crypto.randomUUID() });
    expect(redis.value).toContain('"owner_kind":"operation"');
  });
});
