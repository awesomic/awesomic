import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import {
  childBalanceReader,
  createBrokeredTurnSpendReader,
  createTurnSpendMeter,
  watchBrokeredTurnSpend,
  watchTurnBrokeredSpend,
} from "../turn-spend-meter.ts";

function meter(sessionRemainingUsd: number | null = null, rootProvider: AgentProviderId = "codex") {
  let paused = 0;
  const spend = createTurnSpendMeter({
    rootProvider,
    sessionRemainingUsd,
    isPauseRequested: () => paused > 0,
    onExhausted: () => {
      paused += 1;
    },
  });
  return { spend, paused: () => paused };
}

const broker = (entries: Record<string, number>): ReadonlyMap<string, number> => new Map(Object.entries(entries));

describe("turn spend meter", () => {
  test("a Codex turn whose broker-observed spend reaches the balance at turn start pauses once", () => {
    const { spend, paused } = meter();
    spend.setCeiling(2);

    spend.observeBroker(broker({ openai: 1.5 }));
    spend.requestPauseIfNeeded();
    expect(paused()).toBe(0);

    spend.observeBroker(broker({ openai: 2.1 }));
    spend.requestPauseIfNeeded();
    spend.requestPauseIfNeeded();
    expect(paused()).toBe(1);
  });

  test("root usage events and broker rows for the same inferences are not double counted", () => {
    const { spend, paused } = meter(null, "claude");
    spend.setCeiling(3);

    spend.recordRootRun(2);
    spend.observeBroker(broker({ anthropic: 2 }));
    spend.requestPauseIfNeeded();

    expect(spend.totalUsd).toBe(2);
    expect(paused()).toBe(0);
  });

  test("children and media count on top of the root", () => {
    const { spend, paused } = meter();
    spend.setCeiling(1);

    spend.recordRootRun(0.4);
    spend.recordChild("child-1", "cursor", 0.3);
    spend.requestPauseIfNeeded();
    expect(paused()).toBe(0);

    spend.addMedia(0.3);
    spend.requestPauseIfNeeded();
    expect(paused()).toBe(1);
  });

  test("a turn with no bound is never paused (personal subscription, unlimited team)", () => {
    const { spend, paused } = meter(null);
    spend.setCeiling(undefined);

    spend.observeBroker(broker({ openai: 1_000 }));
    spend.addMedia(1_000);
    spend.requestPauseIfNeeded();

    expect(paused()).toBe(0);
    expect(spend.providerBudgetUsd()).toBeUndefined();
  });

  test("a session ceiling still pauses a turn without a balance ceiling", () => {
    const { spend, paused } = meter(0.5);

    spend.addMedia(0.5);
    spend.requestPauseIfNeeded();

    expect(paused()).toBe(1);
  });

  test("a resumed run keeps counting what earlier runs of the turn spent", () => {
    const { spend, paused } = meter();
    spend.setCeiling(1);

    spend.recordRootRun(0.6);
    spend.beginContinuation();
    expect(spend.providerBudgetUsd()).toBeCloseTo(0.4, 6);

    spend.recordRootRun(0.5);
    spend.requestPauseIfNeeded();
    expect(spend.rootUsd).toBeCloseTo(1.1, 6);
    expect(paused()).toBe(1);
  });

  // A resumed provider run that enforces its own budget must not be handed
  // more than is left after everything the turn already spent.
  test("a resumed run's provider budget excludes earlier media, children and broker-observed spend", () => {
    const { spend } = meter(null, "claude");
    spend.setCeiling(2);

    expect(spend.providerBudgetUsd()).toBe(2);
    spend.recordRootRun(0.3);
    spend.observeBroker(broker({ anthropic: 0.5 }));
    spend.recordChild("child-1", "cursor", 0.4);
    spend.addMedia(0.6);
    spend.beginContinuation();

    expect(spend.providerBudgetUsd()).toBeCloseTo(0.5, 6);
  });

  test("a resumed run gets no budget once the turn has already spent its ceiling", () => {
    const { spend } = meter();
    spend.setCeiling(1);

    spend.addMedia(1.2);
    spend.beginContinuation();

    expect(spend.providerBudgetUsd()).toBe(0);
  });

  // Fusion children call upstream with the turn's broker token, so their
  // inferences are in the broker rows as well as in their own usage events.
  test("a Fusion child's spend counts once even though the broker also recorded it", () => {
    const { spend, paused } = meter(null, "claude");
    spend.setCeiling(1);

    // Root $0.30 and a Claude child $0.40, both on the Anthropic broker: $0.70 there.
    spend.recordRootRun(0.3);
    spend.recordChild("child-claude", "claude", 0.4);
    spend.observeBroker(broker({ anthropic: 0.7 }));
    spend.requestPauseIfNeeded();

    expect(spend.totalUsd).toBeCloseTo(0.7, 6);
    expect(paused()).toBe(0);
  });

  test("a Codex child is counted once against Codex broker rows while the root is Codex too", () => {
    const { spend, paused } = meter(null, "codex");
    spend.setCeiling(1);

    // Codex root reports nothing mid-turn; the broker saw root $0.50 + child $0.30.
    spend.recordChild("child-codex", "codex", 0.3);
    spend.observeBroker(broker({ openai: 0.8 }));
    spend.requestPauseIfNeeded();

    expect(spend.totalUsd).toBeCloseTo(0.8, 6);
    expect(paused()).toBe(0);
  });

  test("a child on another upstream adds to the root's broker spend instead of hiding behind it", () => {
    const { spend } = meter(null, "codex");
    spend.setCeiling(10);

    spend.observeBroker(broker({ openai: 2 }));
    spend.recordChild("child-claude", "claude", 1);
    spend.recordChild("child-cursor", "cursor", 0.5);

    expect(spend.totalUsd).toBeCloseTo(3.5, 6);
  });

  test("broker rows on an upstream no provider maps to still count in full", () => {
    const { spend } = meter(null, "codex");

    spend.observeBroker(broker({ openai: 1, "future-upstream": 0.25 }));

    expect(spend.totalUsd).toBeCloseTo(1.25, 6);
  });
});

describe("brokered turn spend", () => {
  test("reads only this turn's unreconciled broker rows", async () => {
    const calls: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push([sql, params]);
        return { rows: [{ attempt_id: "a", provider: "openai", cost_usd: "0.25" }] };
      },
    } as unknown as Pick<PgPool, "query">;

    const rows = await createBrokeredTurnSpendReader(pool, { sessionId: "s", turnId: "t" })();

    expect(rows).toEqual([{ attemptId: "a", upstream: "openai", costUsd: 0.25 }]);
    expect(String(calls[0]?.[0])).toContain("reconciled_at IS NULL");
    expect(calls[0]?.[1]).toEqual(["s", "t"]);
  });

  test("observes immediately and sums the attempts it has seen per upstream", async () => {
    const { promise: firstObservation, resolve } = Promise.withResolvers<ReadonlyMap<string, number>>();
    const watch = watchBrokeredTurnSpend({
      read: async () => [
        { attemptId: "a", upstream: "openai", costUsd: 1 },
        { attemptId: "b", upstream: "openai", costUsd: 0.5 },
        { attemptId: "c", upstream: "anthropic", costUsd: 0.25 },
      ],
      onObserved: resolve,
      onError: () => {},
    });

    expect(Object.fromEntries(await firstObservation)).toEqual({ openai: 1.5, anthropic: 0.25 });
    await watch.stop();
  });

  test("nothing is observed once the turn has stopped watching", async () => {
    const { promise: readStarted, resolve: markReadStarted } = Promise.withResolvers<void>();
    const { promise: release, resolve: releaseRead } = Promise.withResolvers<void>();
    const observed: ReadonlyMap<string, number>[] = [];
    const watch = watchBrokeredTurnSpend({
      read: async () => {
        markReadStarted();
        await release;
        return [{ attemptId: "a", upstream: "openai", costUsd: 9 }];
      },
      onObserved: (byUpstream) => observed.push(byUpstream),
      onError: () => {},
    });
    await readStarted;
    const stopped = watch.stop();
    releaseRead();
    await stopped;

    expect(observed).toEqual([]);
  });

  test("a failed read is reported and does not observe a total", async () => {
    const observed: ReadonlyMap<string, number>[] = [];
    const errors: unknown[] = [];
    const watch = watchBrokeredTurnSpend({
      read: async () => {
        throw new Error("db blip");
      },
      onObserved: (byUpstream) => observed.push(byUpstream),
      onError: (error) => errors.push(error),
    });
    await watch.stop();

    expect(observed).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});

describe("children's balance under a root Studio does not bound", () => {
  test("children draw on the payer's live balance; only spend saved before the read is already in it", () => {
    const { spend, paused } = meter(null, "claude");
    expect(spend.childBalanceRemainingUsd()).toBeUndefined();

    // A first child has spent 1 so far, unsaved, when the balance (10) is read.
    spend.recordChild("a", "codex", 1);
    spend.beginChildBalanceRead()(10);
    expect(spend.childBalanceRemainingUsd()).toBe(9);

    // It finishes at 3 and is saved; a second child starts and the balance is read again (now 7).
    spend.recordChild("a", "codex", 3);
    spend.settleChild("a");
    spend.beginChildBalanceRead()(7);
    spend.recordChild("b", "claude", 2);
    expect(spend.childBalanceRemainingUsd()).toBe(5);

    // No artificial split: one child may take everything left, and then nothing is left.
    spend.recordChild("b", "claude", 9);
    expect(spend.childBalanceRemainingUsd()).toBe(0);
    // The root's own turn ceiling is untouched: nothing pauses the personal root.
    spend.requestPauseIfNeeded();
    expect(paused()).toBe(0);
  });
});

describe("children's balance reads", () => {
  test("a child saved while the balance is being read still counts, and a staler read never wins", () => {
    const { spend } = meter(null, "claude");
    spend.recordChild("a", "codex", 2);
    // The read starts while "a" is unsaved; "a" is saved before the read returns (balance 10 excludes it).
    const firstRead = spend.beginChildBalanceRead();
    spend.settleChild("a");
    const laterRead = spend.beginChildBalanceRead();
    laterRead(8);
    expect(spend.childBalanceRemainingUsd()).toBe(8);
    // The older read returns last: it is ignored.
    firstRead(10);
    expect(spend.childBalanceRemainingUsd()).toBe(8);
  });

  test("an older read applied first still counts the child that settled during it", () => {
    const { spend } = meter(null, "claude");
    spend.recordChild("a", "codex", 2);
    const read = spend.beginChildBalanceRead();
    spend.settleChild("a");
    read(10);
    expect(spend.childBalanceRemainingUsd()).toBe(8);
  });
});

describe("children's balance from broker-observed spend", () => {
  test("a Codex child with no usage events still draws the balance down through the broker, counted once", () => {
    const { spend } = meter(null, "claude");
    spend.beginChildBalanceRead()(10);
    // Codex reports nothing until it exits; the broker sees its calls on the turn token.
    spend.observeBroker(broker({ openai: 4 }));
    expect(spend.childBalanceRemainingUsd()).toBe(6);
    spend.observeBroker(broker({ openai: 10.5 }));
    expect(spend.childBalanceRemainingUsd()).toBe(0);
  });

  test("a child's final usage and the broker rows of the same calls are not double counted, before or after saving", () => {
    const { spend } = meter(null, "claude");
    spend.beginChildBalanceRead()(10);
    spend.observeBroker(broker({ openai: 4 }));
    spend.recordChild("a", "codex", 4.5);
    expect(spend.childBalanceRemainingUsd()).toBe(5.5);
    // Saved, and the balance re-read already includes it: nothing of "a" counts again.
    spend.settleChild("a");
    spend.beginChildBalanceRead()(5.5);
    spend.observeBroker(broker({ openai: 4.5 }));
    expect(spend.childBalanceRemainingUsd()).toBe(5.5);
    // A new Codex child's broker spend counts above what "a" already saved.
    spend.observeBroker(broker({ openai: 6 }));
    expect(spend.childBalanceRemainingUsd()).toBe(4);
  });

  test("the broker watch runs under a root Studio does not bound when children draw on the balance", async () => {
    const { spend } = meter(null, "claude");
    expect(spend.hasCeiling).toBe(false);
    spend.beginChildBalanceRead()(1);
    const pool = {
      query: async () => ({ rows: [{ attempt_id: "sbx:1", provider: "openai", cost_usd: "1.2" }] }),
    } as unknown as Pick<PgPool, "query">;
    const scope = { sessionId: "s", turnId: "t" };
    let checks = 0;
    expect(
      watchTurnBrokeredSpend(pool, spend, scope, { boundsChildren: false, requestPauseIfNeeded: () => undefined }),
    ).toBeNull();
    const watch = watchTurnBrokeredSpend(pool, spend, scope, {
      boundsChildren: true,
      requestPauseIfNeeded: () => {
        checks += 1;
      },
    });
    while (checks === 0) await Bun.sleep(1);
    await watch?.stop();
    expect(checks).toBe(1);
    expect(spend.childBalanceRemainingUsd()).toBe(0);
  });
});

describe("the balance a starting sub-agent reads", () => {
  test("under a Studio-funded root the payer's quota and the turn's own ceiling both bound it", async () => {
    const { spend } = meter(null, "claude");
    spend.setCeiling(4);
    const read = childBalanceReader({
      turnSpend: spend,
      studioFunded: true,
      readQuota: async () => ({ allowed: true, remainingUsd: 10 }),
    });
    await expect(read()).resolves.toEqual({ quota: { allowed: true, remainingUsd: 10 }, remainingUsd: 4 });
    const unbounded = childBalanceReader({ turnSpend: meter().spend, studioFunded: true, readQuota: async () => null });
    await expect(unbounded()).resolves.toEqual({ quota: null, remainingUsd: undefined });
  });

  test("under a personal-subscription root it is the quota less what earlier children spent unsaved", async () => {
    const { spend } = meter(null, "claude");
    spend.recordChild("a", "codex", 1.5);
    const read = childBalanceReader({
      turnSpend: spend,
      studioFunded: false,
      readQuota: async () => ({ allowed: true, remainingUsd: 10 }),
    });
    await expect(read()).resolves.toMatchObject({ remainingUsd: 8.5 });
  });
});
