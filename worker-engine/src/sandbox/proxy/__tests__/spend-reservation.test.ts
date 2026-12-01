import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { getTestRedis, isRedisReachable } from "../../../__tests__/setup";
import {
  decideReservation,
  type LedgerState,
  microsToUsd,
  SPEND_ACTIVE_SET_KEY,
  SPEND_LEDGER_KEY_PREFIX,
  SPEND_RESERVATION_KEY_PREFIX,
  SPEND_SETTLED_KEY_PREFIX,
  SpendReservationStore,
  usdToMicros,
} from "../spend-reservation";

describe("micro-USD conversion", () => {
  it("round-trips whole and fractional dollars without float drift", () => {
    expect(usdToMicros(1)).toBe(1_000_000);
    expect(usdToMicros(0.000001)).toBe(1);
    expect(usdToMicros(0.1)).toBe(100_000);
    expect(microsToUsd(100_000)).toBe(0.1);
    // 0.1 + 0.2 in micros is exact; in floats it is not.
    expect(usdToMicros(0.1) + usdToMicros(0.2)).toBe(usdToMicros(0.3));
  });
});

describe("decideReservation (pure admission rule)", () => {
  const zero: LedgerState = { committedMicros: 0, reservedMicros: 0, inflightCount: 0 };

  it("admits when committed + reserved is below cap", () => {
    expect(decideReservation(zero, 100, 5)).toEqual({ admit: true, reason: null });
  });

  it("denies over_budget once committed + reserved reaches cap", () => {
    const at: LedgerState = { committedMicros: 60, reservedMicros: 40, inflightCount: 1 };
    expect(decideReservation(at, 100, 5)).toEqual({ admit: false, reason: "over_budget" });
  });

  it("checks over_budget BEFORE too_many_inflight", () => {
    const both: LedgerState = { committedMicros: 100, reservedMicros: 0, inflightCount: 99 };
    expect(decideReservation(both, 100, 5)).toEqual({ admit: false, reason: "over_budget" });
  });

  it("denies too_many_inflight when under budget but at the concurrency bound", () => {
    const busy: LedgerState = { committedMicros: 0, reservedMicros: 0, inflightCount: 5 };
    expect(decideReservation(busy, 100, 5)).toEqual({ admit: false, reason: "too_many_inflight" });
  });

  it("treats a negative cap / maxInflight as disabled", () => {
    const busy: LedgerState = { committedMicros: 999, reservedMicros: 999, inflightCount: 999 };
    expect(decideReservation(busy, -1, -1)).toEqual({ admit: true, reason: null });
  });
});

const REDIS_UP = await isRedisReachable();

describe.skipIf(!REDIS_UP)("SpendReservationStore (real Redis)", () => {
  const redis = getTestRedis();
  const sessions: string[] = [];

  function newSession(): string {
    const id = `spend-test-${crypto.randomUUID()}`;
    sessions.push(id);
    return id;
  }

  beforeAll(async () => {
    if (redis.status !== "ready") await redis.connect().catch(() => {});
  });

  afterEach(async () => {
    for (const id of sessions) {
      await redis.del(SPEND_LEDGER_KEY_PREFIX + id, SPEND_RESERVATION_KEY_PREFIX + id, SPEND_SETTLED_KEY_PREFIX + id);
      await redis.srem(SPEND_ACTIVE_SET_KEY, id);
    }
    sessions.length = 0;
  });

  afterAll(async () => {
    redis.disconnect();
  });

  it("reserve → commit moves reserved into committed and clears inflight", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    const r = await store.reserve({
      sessionId,
      requestId: "req-1",
      capMicros: 1_000_000,
      reserveMicros: 100_000,
      maxInflight: 10,
    });
    expect(r.ok).toBe(true);
    expect(r.ledger.reservedMicros).toBe(100_000);
    expect(r.ledger.inflightCount).toBe(1);

    await store.commit(sessionId, "req-1", 42_000);
    const led = await store.readLedger(sessionId);
    expect(led.committedMicros).toBe(42_000);
    expect(led.reservedMicros).toBe(0);
    expect(led.inflightCount).toBe(0);
  });

  it("reserve is idempotent per requestId (no double reserve)", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    await store.reserve({ sessionId, requestId: "dup", capMicros: 1_000_000, reserveMicros: 100_000, maxInflight: 10 });
    const second = await store.reserve({
      sessionId,
      requestId: "dup",
      capMicros: 1_000_000,
      reserveMicros: 100_000,
      maxInflight: 10,
    });
    expect(second.ok).toBe(true);
    expect(second.ledger.reservedMicros).toBe(100_000);
    expect(second.ledger.inflightCount).toBe(1);
  });

  it("commit is idempotent — applying the same requestId twice bills once", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    await store.reserve({
      sessionId,
      requestId: "req-c",
      capMicros: 1_000_000,
      reserveMicros: 100_000,
      maxInflight: 10,
    });
    await store.commit(sessionId, "req-c", 30_000);
    await store.commit(sessionId, "req-c", 30_000);
    const led = await store.readLedger(sessionId);
    expect(led.committedMicros).toBe(30_000);
    expect(led.inflightCount).toBe(0);
  });

  it("release aborts a reservation without billing", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    await store.reserve({
      sessionId,
      requestId: "req-r",
      capMicros: 1_000_000,
      reserveMicros: 100_000,
      maxInflight: 10,
    });
    await store.release(sessionId, "req-r");
    const led = await store.readLedger(sessionId);
    expect(led.committedMicros).toBe(0);
    expect(led.reservedMicros).toBe(0);
    expect(led.inflightCount).toBe(0);
  });

  it("at-budget under parallelism admits at most one-request overshoot", async () => {
    // cap == reserve: from a fresh ledger exactly one concurrent reserve can flip
    // committed+reserved from below cap to >= cap; every other racer is denied.
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    const cap = 100_000;
    const reserve = 100_000;
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        store.reserve({ sessionId, requestId: `race-${i}`, capMicros: cap, reserveMicros: reserve, maxInflight: 100 }),
      ),
    );
    const admitted = results.filter((r) => r.ok);
    expect(admitted.length).toBe(1);
    for (const denied of results.filter((r) => !r.ok)) {
      expect(denied.reason).toBe("over_budget");
    }
    const led = await store.readLedger(sessionId);
    expect(led.reservedMicros).toBe(reserve);
    expect(led.inflightCount).toBe(1);
  });

  it("denies too_many_inflight at the concurrency bound", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    const a = await store.reserve({
      sessionId,
      requestId: "i-1",
      capMicros: 10_000_000,
      reserveMicros: 1,
      maxInflight: 1,
    });
    const b = await store.reserve({
      sessionId,
      requestId: "i-2",
      capMicros: 10_000_000,
      reserveMicros: 1,
      maxInflight: 1,
    });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    expect(b.reason).toBe("too_many_inflight");
  });

  it("reaper floors only expired reservations, billing their reserve as committed", async () => {
    let clock = 1_000_000;
    const store = new SpendReservationStore(redis, () => clock);
    const sessionId = newSession();
    await store.reserve({
      sessionId,
      requestId: "old",
      capMicros: 1_000_000,
      reserveMicros: 50_000,
      maxInflight: 10,
      reserveTtlMs: 1_000,
    });
    clock += 10_000; // "old" is now expired
    await store.reserve({
      sessionId,
      requestId: "new",
      capMicros: 1_000_000,
      reserveMicros: 50_000,
      maxInflight: 10,
      reserveTtlMs: 60_000,
    });

    const released = await store.reap(sessionId);
    expect(released).toBe(1);
    const led = await store.readLedger(sessionId);
    // "old" crashed after forwarding → its reserve is committed as the floor, NOT
    // released to zero (which would reopen the cap despite real upstream spend).
    expect(led.committedMicros).toBe(50_000);
    expect(led.reservedMicros).toBe(50_000); // only "new" remains reserved
    expect(led.inflightCount).toBe(1);
  });

  it("a late commit after the reaper floored a reservation cannot double-bill on top of the floor", async () => {
    // The sbx_ deploy/crash regression proof: a turn that outlives the reserve TTL
    // gets floored by the reaper (real anthropic input spend stays on the ledger).
    // If a late commit then arrives, it must be idempotently blocked — the reaper
    // stamped the settled marker — so committed reflects exactly the floor once.
    let clock = 3_000_000;
    const store = new SpendReservationStore(redis, () => clock);
    const sessionId = newSession();
    await store.reserve({
      sessionId,
      requestId: "late",
      capMicros: 1_000_000,
      reserveMicros: 200_000,
      maxInflight: 10,
      reserveTtlMs: 1_000,
    });
    clock += 5_000; // expire, then reap → floor
    expect(await store.reap(sessionId)).toBe(1);
    let led = await store.readLedger(sessionId);
    expect(led).toMatchObject({ committedMicros: 200_000, reservedMicros: 0, inflightCount: 0 });
    // Parity with the abort→floor path: the reaper marks the attempt settled.
    expect(await redis.hget(SPEND_SETTLED_KEY_PREFIX + sessionId, "late")).toBe("1");

    await store.commit(sessionId, "late", 175_000); // late capture — must no-op
    led = await store.readLedger(sessionId);
    expect(led.committedMicros).toBe(200_000); // floor stands; no double-bill
    expect(led.reservedMicros).toBe(0);
    expect(led.inflightCount).toBe(0);

    await store.commit(sessionId, "late", 175_000); // still idempotent
    expect((await store.readLedger(sessionId)).committedMicros).toBe(200_000);
  });

  it("commitReservedFloor bills the reservation's own reserve instead of reaping to zero", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    await store.reserve({
      sessionId,
      requestId: "req-floor",
      capMicros: 1_000_000,
      reserveMicros: 137_000,
      maxInflight: 10,
    });
    await store.commitReservedFloor(sessionId, "req-floor");
    const led = await store.readLedger(sessionId);
    // The reserved amount is credited as committed — NOT released as free.
    expect(led.committedMicros).toBe(137_000);
    expect(led.reservedMicros).toBe(0);
    expect(led.inflightCount).toBe(0);
  });

  it("commitReservedFloor is idempotent and loses to a real commit that already settled", async () => {
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    await store.reserve({
      sessionId,
      requestId: "req-fi",
      capMicros: 1_000_000,
      reserveMicros: 100_000,
      maxInflight: 10,
    });
    await store.commit(sessionId, "req-fi", 42_000); // real usage settled first
    await store.commitReservedFloor(sessionId, "req-fi"); // late floor — must no-op
    await store.commitReservedFloor(sessionId, "req-fi");
    const led = await store.readLedger(sessionId);
    expect(led.committedMicros).toBe(42_000);
    expect(led.reservedMicros).toBe(0);
    expect(led.inflightCount).toBe(0);
  });

  it("regression: a flat undersized reserve is what let committed blow past the cap", async () => {
    // Documents the HIGH the dynamic reserve fixes: when reserve << real cost, many
    // requests admit before the boundary latches and each bills its full cost.
    const store = new SpendReservationStore(redis);
    const sessionId = newSession();
    const capUsd = 10;
    const flatReserveUsd = 0.5; // the old flat default
    const actualUsd = 1.6; // real per-request cost, >> the flat reserve
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.reserve({
          sessionId,
          requestId: `f-${i}`,
          capMicros: usdToMicros(capUsd),
          reserveMicros: usdToMicros(flatReserveUsd),
          maxInflight: 100,
        }),
      ),
    );
    for (let i = 0; i < results.length; i += 1) {
      if (results[i]?.ok) await store.commit(sessionId, `f-${i}`, usdToMicros(actualUsd));
    }
    const led = await store.readLedger(sessionId);
    expect(microsToUsd(led.committedMicros)).toBeGreaterThan(capUsd + actualUsd);
  });

  it("reapAll sweeps every session in the active set", async () => {
    let clock = 2_000_000;
    const store = new SpendReservationStore(redis, () => clock);
    const s1 = newSession();
    const s2 = newSession();
    await store.reserve({
      sessionId: s1,
      requestId: "a",
      capMicros: 1_000_000,
      reserveMicros: 10_000,
      maxInflight: 10,
      reserveTtlMs: 1_000,
    });
    await store.reserve({
      sessionId: s2,
      requestId: "b",
      capMicros: 1_000_000,
      reserveMicros: 10_000,
      maxInflight: 10,
      reserveTtlMs: 1_000,
    });
    clock += 5_000;
    const released = await store.reapAll();
    expect(released).toBe(2);
    expect(await redis.sismember(SPEND_ACTIVE_SET_KEY, s1)).toBe(0);
    expect(await redis.sismember(SPEND_ACTIVE_SET_KEY, s2)).toBe(0);
  });
});

describe("SpendReservationStore fail-closed", () => {
  it("denies ledger_unavailable when the Redis eval throws", async () => {
    const brokenRedis = {
      eval: async () => {
        throw new Error("ECONNREFUSED");
      },
    } as unknown as import("ioredis").Redis;
    const store = new SpendReservationStore(brokenRedis);
    const r = await store.reserve({
      sessionId: "s",
      requestId: "x",
      capMicros: 100,
      reserveMicros: 10,
      maxInflight: 5,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("ledger_unavailable");
  });
});
