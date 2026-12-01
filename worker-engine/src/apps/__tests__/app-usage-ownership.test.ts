/**
 * Whose call a charged execution with no payer row is (#5306): the three-way split that decides
 * whether the reconciler alerts on it and keeps it in the drift, and what it reports.
 */
import { describe, expect, test } from "bun:test";
import { loadNoPayerOwnership, NoPayerTally, studioUserIdOf } from "../app-usage-ownership.ts";
import { composioUserId } from "../app-wire.ts";

const OURS = "0b1e7a52-6a4b-4c1e-9d3e-2f6b8a1c0d11";
const GONE = "7c9d2e10-3b5a-4f8e-a1d2-9e8f7a6b5c44";

describe("studioUserIdOf", () => {
  test("is composioUserId's inverse, and lower-cases the id", () => {
    expect(studioUserIdOf(composioUserId(OURS))).toBe(OURS);
    expect(studioUserIdOf(composioUserId(OURS.toUpperCase()))).toBe(OURS);
  });

  test("names nobody for a missing, foreign-shaped or malformed Composio user", () => {
    for (const value of [null, undefined, "", OURS, "someone_else", composioUserId("not-a-uuid")]) {
      expect({ value, id: studioUserIdOf(value) }).toEqual({ value, id: null });
    }
  });
});

describe("loadNoPayerOwnership", () => {
  test("asks once for the valid ids and splits them into own, foreign and unidentified", async () => {
    const queries: unknown[][] = [];
    const pool = {
      query: async (_sql: string, params: unknown[]) => {
        queries.push(params);
        return { rows: [{ id: OURS }] };
      },
    };
    const owner = await loadNoPayerOwnership(pool as never, [
      composioUserId(OURS),
      composioUserId(GONE),
      composioUserId(OURS),
      "garbage",
      null,
    ]);
    expect(queries).toHaveLength(1);
    expect(new Set(queries[0]?.[0] as string[])).toEqual(new Set([OURS, GONE]));
    expect(owner(composioUserId(OURS))).toBe("own");
    expect(owner(composioUserId(GONE))).toBe("foreign");
    expect(owner("garbage")).toBe("unidentified");
    expect(owner(null)).toBe("unidentified");
  });

  test("does not query when no Composio user names a Studio id", async () => {
    let queried = false;
    const pool = {
      query: async () => {
        queried = true;
        return { rows: [] };
      },
    };
    const owner = await loadNoPayerOwnership(pool as never, [null, "garbage"]);
    expect(queried).toBe(false);
    expect(owner(null)).toBe("unidentified");
  });
});

describe("NoPayerTally", () => {
  function recorder() {
    const lines: { level: "error" | "warn"; msg: string; fields: Record<string, unknown> }[] = [];
    return {
      lines,
      log: {
        error: (msg: string, fields?: Record<string, unknown>) =>
          lines.push({ level: "error", msg, fields: fields ?? {} }),
        warn: (msg: string, fields?: Record<string, unknown>) =>
          lines.push({ level: "warn", msg, fields: fields ?? {} }),
      },
    };
  }

  test("errors on calls that may be ours and only warns on foreign ones", () => {
    const tally = new NoPayerTally(2);
    tally.add("own", "s1", "l1");
    tally.add("unidentified", "s2", "l2");
    tally.add("unidentified", "s2", "l3");
    tally.add("foreign", "s3", "l4");
    expect(tally.mayBeOurs).toBe(3);
    expect(tally.foreign).toBe(1);
    const { lines, log } = recorder();
    tally.report(log as never);
    expect(lines.map((line) => line.level)).toEqual(["error", "warn"]);
    expect(lines[0]?.fields).toEqual({
      count: 3,
      sessions: 2,
      own_user_calls: 1,
      unidentified_user_calls: 2,
      sample_log_ids: ["l1", "l2"],
    });
    expect(lines[1]?.fields).toEqual({ count: 1, sessions: 1, sample_log_ids: ["l4"] });
  });

  test("reports nothing when every call had a payer", () => {
    const { lines, log } = recorder();
    new NoPayerTally(5).report(log as never);
    expect(lines).toEqual([]);
  });
});
