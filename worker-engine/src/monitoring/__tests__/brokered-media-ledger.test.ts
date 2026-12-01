import { describe, expect, test } from "bun:test";
import type { BrokeredMediaCharge } from "@/sandbox/proxy/brokered-media-usage.ts";
import { type BrokeredSpendCharge, createBrokeredMediaLedger, ledgerKey } from "../brokered-media-ledger.ts";

const SESSION = "00000000-0000-4000-8000-0000000000aa";
const TURN = "00000000-0000-4000-8000-0000000000ab";

const imageCharge: BrokeredMediaCharge = {
  occurrenceId: "img_1",
  kind: "image_gen",
  model: "google/gemini-3-pro-image",
  costUsd: 0.04,
};
const videoCharge: BrokeredMediaCharge = {
  occurrenceId: "vid_job-77",
  kind: "video_gen",
  model: "openai/sora-2",
  costUsd: 1.25,
};

const appCharge: BrokeredSpendCharge = {
  occurrenceId: "composio:log_abc",
  kind: "connector_usage",
  model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
  costUsd: 0.0005,
};

/** Minimal in-memory stand-in for the list + SET NX operations the ledger uses. */
function fakeRedis() {
  const lists = new Map<string, string[]>();
  const keys = new Set<string>();
  return {
    lists,
    set: async (key: string, _value: string, _mode: string, _ttl: number, _nx: string) => {
      if (keys.has(key)) return null;
      keys.add(key);
      return "OK";
    },
    rpush: async (key: string, value: string) => {
      const list = lists.get(key) ?? [];
      list.push(value);
      lists.set(key, list);
      return list.length;
    },
    expire: async () => 1,
    eval: async (_script: string, _numKeys: number, key: string) => {
      const list = lists.get(key) ?? [];
      lists.delete(key);
      return list;
    },
  };
}

describe("brokered media ledger", () => {
  test("hands every observed charge to the settling turn once", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);

    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: imageCharge });
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: videoCharge });

    expect(await ledger.drain(SESSION)).toEqual([
      { charge: imageCharge, turnId: TURN },
      { charge: videoCharge, turnId: TURN },
    ]);
    expect(await ledger.drain(SESSION)).toEqual([]);
  });

  test("settles one video job once however many polls observed it", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);

    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: videoCharge });
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: videoCharge });
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: videoCharge });

    expect(await ledger.drain(SESSION)).toEqual([{ charge: videoCharge, turnId: TURN }]);
  });

  test("keeps one session's charges out of another session's settlement", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);
    const other = "00000000-0000-4000-8000-0000000000bb";

    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: imageCharge });

    expect(await ledger.drain(other)).toEqual([]);
    expect(await ledger.drain(SESSION)).toEqual([{ charge: imageCharge, turnId: TURN }]);
  });

  test("drops an unreadable entry instead of billing a guess", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);
    redis.lists.set(ledgerKey(SESSION), [
      "not json",
      JSON.stringify({ ...imageCharge, costUsd: -1 }),
      JSON.stringify({ ...imageCharge, kind: "token" }),
      JSON.stringify({ ...imageCharge, model: "" }),
      JSON.stringify(videoCharge),
    ]);

    expect(await ledger.drain(SESSION)).toEqual([{ charge: videoCharge, turnId: null }]);
  });

  test("keeps a delayed prior turn's signed identity while draining session-wide", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);
    const laterTurn = "00000000-0000-4000-8000-0000000000ac";
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: imageCharge });
    await ledger.append({ sessionId: SESSION, turnId: laterTurn, charge: videoCharge });

    expect(await ledger.drain(SESSION)).toEqual([
      { charge: imageCharge, turnId: TURN },
      { charge: videoCharge, turnId: laterTurn },
    ]);
  });

  test("deduplicates a completed video occurrence even when a later turn observes it", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);
    const laterTurn = "00000000-0000-4000-8000-0000000000ac";
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: videoCharge });
    await ledger.append({ sessionId: SESSION, turnId: laterTurn, charge: videoCharge });

    expect(await ledger.drain(SESSION)).toEqual([{ charge: videoCharge, turnId: TURN }]);
  });

  test("stores a connected-app charge next to media and drains it once", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);

    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: appCharge });
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: appCharge });
    await ledger.append({ sessionId: SESSION, turnId: TURN, charge: imageCharge });

    expect(await ledger.drain(SESSION)).toEqual([
      { charge: appCharge, turnId: TURN },
      { charge: imageCharge, turnId: TURN },
    ]);
    expect(await ledger.drain(SESSION)).toEqual([]);
  });

  test("validates a connected-app charge's kind and shape, with or without a turn", async () => {
    const redis = fakeRedis();
    const ledger = createBrokeredMediaLedger(redis as never);
    redis.lists.set(ledgerKey(SESSION), [
      JSON.stringify(appCharge),
      JSON.stringify({ turnId: TURN, charge: { ...appCharge, kind: "connector" } }),
      JSON.stringify({ turnId: TURN, charge: { ...appCharge, costUsd: -0.1 } }),
      JSON.stringify({ turnId: TURN, charge: { ...appCharge, occurrenceId: "" } }),
      JSON.stringify({ turnId: TURN, charge: appCharge }),
    ]);

    expect(await ledger.drain(SESSION)).toEqual([
      { charge: appCharge, turnId: null },
      { charge: appCharge, turnId: TURN },
    ]);
  });

  test("never throws a Redis outage into the proxy response path", async () => {
    const ledger = createBrokeredMediaLedger({
      set: async () => {
        throw new Error("redis down");
      },
      rpush: async () => 1,
      expire: async () => 1,
      eval: async () => [],
    } as never);

    await expect(ledger.append({ sessionId: SESSION, turnId: TURN, charge: imageCharge })).resolves.toBeUndefined();
  });
});
