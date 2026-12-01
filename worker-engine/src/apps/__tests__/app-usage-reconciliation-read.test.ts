// The admin Apps block reads the last reconciliation run from Redis; a corrupt
// value reads as "no run yet" and says so in the worker log.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { readAppUsageReconciliation } from "../app-usage-reconciler.ts";

describe("reading the last app usage reconciliation", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  const stderr = spyOn(process.stderr, "write");
  afterEach(() => stderr.mockClear());

  test("a stored run reads back as written", async () => {
    const redis = { get: async () => JSON.stringify({ backfilled: 2 }) };
    expect(await readAppUsageReconciliation(redis)).toMatchObject({ backfilled: 2 });
  });

  test("a corrupt stored run reads as none and logs a warning", async () => {
    const redis = { get: async () => "{not json" };
    expect(await readAppUsageReconciliation(redis)).toBeNull();
    const lines = stderr.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("app_usage_reconciliation_corrupt"))).toBe(true);
  });
});
