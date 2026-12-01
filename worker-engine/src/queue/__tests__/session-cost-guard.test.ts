/**
 * Per-session cost guardrail (AGENTS.md § Git, review, and completion "avoid expensive sessions").
 *
 * A cost analysis found that the most expensive agent sessions accounted for
 * most of the spend, with no bound on a single session. The guard latches a one-shot
 * WARN when cumulative session cost crosses `warnUsd` and a one-shot OVER when it
 * crosses `hardUsd`, so the worker can surface a warning and/or abort the turn
 * exactly once per session. Both thresholds default to 0 = disabled.
 *
 * Pure logic, no IO — the caller supplies the running cumulative cost.
 */

import { describe, expect, test } from "bun:test";
import {
  createDurableSessionBudgetGuard,
  createPostgresSessionBudgetSource,
  createSessionCostGuard,
  deriveSessionBudgetState,
  SESSION_BUDGET_PROVIDER_OPTION,
  SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION,
  SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION,
  SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION,
  SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION,
  SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION,
  type SessionBudgetSnapshot,
  type SessionBudgetSource,
} from "../session-cost-guard.ts";

describe("createSessionCostGuard", () => {
  test("WARN fires exactly once when cumulative crosses warnUsd, then stays ok", () => {
    const guard = createSessionCostGuard({ warnUsd: 10, hardUsd: 0 });
    expect(guard.observe("s1", 4)).toBe("ok");
    expect(guard.observe("s1", 9.99)).toBe("ok");
    expect(guard.observe("s1", 10)).toBe("warned");
    expect(guard.observe("s1", 25)).toBe("ok"); // already warned — latched
  });

  test("OVER fires exactly once when cumulative crosses hardUsd", () => {
    const guard = createSessionCostGuard({ warnUsd: 10, hardUsd: 50 });
    expect(guard.observe("s1", 10)).toBe("warned");
    expect(guard.observe("s1", 49)).toBe("ok");
    expect(guard.observe("s1", 50)).toBe("over");
    expect(guard.observe("s1", 80)).toBe("ok"); // latched
  });

  test("warnUsd=0 disables WARN; hardUsd=0 disables OVER", () => {
    const noWarn = createSessionCostGuard({ warnUsd: 0, hardUsd: 50 });
    expect(noWarn.observe("s1", 1000)).toBe("over");

    const noHard = createSessionCostGuard({ warnUsd: 10, hardUsd: 0 });
    expect(noHard.observe("s2", 1000)).toBe("warned");

    const disabled = createSessionCostGuard({ warnUsd: 0, hardUsd: 0 });
    expect(disabled.observe("s3", 1_000_000)).toBe("ok");
  });

  test("crossing hardUsd directly (no prior warn observe) returns OVER and suppresses a later WARN", () => {
    const guard = createSessionCostGuard({ warnUsd: 10, hardUsd: 50 });
    expect(guard.observe("s1", 60)).toBe("over"); // jumped past warn straight to hard
    expect(guard.observe("s1", 70)).toBe("ok"); // no redundant warn afterwards
  });

  test("thresholds latch independently per session", () => {
    const guard = createSessionCostGuard({ warnUsd: 10, hardUsd: 50 });
    expect(guard.observe("a", 10)).toBe("warned");
    expect(guard.observe("b", 10)).toBe("warned"); // b is independent
    expect(guard.observe("a", 50)).toBe("over");
    expect(guard.observe("b", 12)).toBe("ok"); // b warned, not yet over
  });

  test("warn precedes over across successive observes", () => {
    const guard = createSessionCostGuard({ warnUsd: 10, hardUsd: 50 });
    const seq = [5, 15, 30, 55, 60].map((c) => guard.observe("s1", c));
    expect(seq).toEqual(["ok", "warned", "ok", "over", "ok"]);
  });
});

describe("durable session budget", () => {
  test("derives paused and remaining state without a process-local latch", () => {
    expect(deriveSessionBudgetState({ spentUsd: 9.5, budgetUsd: 10 })).toEqual({
      spentUsd: 9.5,
      budgetUsd: 10,
      remainingUsd: 0.5,
      paused: false,
    });
    expect(deriveSessionBudgetState({ spentUsd: 10.25, budgetUsd: 10 })).toEqual({
      spentUsd: 10.25,
      budgetUsd: 10,
      remainingUsd: 0,
      paused: true,
    });
  });

  // The default. `checkQuota` already refuses a turn the user cannot pay for, so
  // a second ceiling here only interrupts them to approve their own spend.
  test("an uncapped guard never pauses, never writes a budget, and ignores a stored one", async () => {
    const source = new MemorySessionBudgetSource(500, { [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: null, stepUsd: 25 });

    const state = await guard.getState("session-1");
    expect(state).toEqual({ spentUsd: 500, budgetUsd: null, remainingUsd: null, paused: false });
    expect(source.defaultWrites).toBe(0);
    // A chat that ran under an earlier ceiling must not keep it.
    expect(source.providerOptions).toEqual({ [SESSION_BUDGET_PROVIDER_OPTION]: 10 });

    // Raising an absent ceiling is a no-op rather than an error: the Continue
    // answer and the build-preflight confirmation both call through here.
    expect(await guard.bump("session-1")).toEqual(state);
    expect(await guard.setBudget?.("session-1", 30)).toEqual(state);
    expect(source.providerOptions).toEqual({ [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
  });

  // Spend still accumulates while uncapped — Cursor bills from it.
  test("an uncapped guard still records Cursor estimates as spend", async () => {
    const source = new MemorySessionBudgetSource(0);
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: null, stepUsd: 25 });

    const state = await guard.recordEstimatedSpend("session-1", "00000000-0000-4000-8000-00000000000a", 4);
    expect(state).toMatchObject({ spentUsd: 4, budgetUsd: null, paused: false });
  });

  test("stores the default budget once and a fresh guard derives the same state after restart", async () => {
    const source = new MemorySessionBudgetSource(12.5);
    const first = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await first.getState("session-1")).toEqual({
      spentUsd: 12.5,
      budgetUsd: 10,
      remainingUsd: 0,
      paused: true,
    });
    expect(source.providerOptions).toEqual({ [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
    expect(source.defaultWrites).toBe(1);

    const afterRestart = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 99, stepUsd: 10 });
    expect(await afterRestart.getState("session-1")).toEqual(await first.getState("session-1"));
    expect(source.defaultWrites).toBe(1);
  });

  test("bumps the stored budget by the configured step and re-derives state from durable spend", async () => {
    const source = new MemorySessionBudgetSource(10, {
      [SESSION_BUDGET_PROVIDER_OPTION]: 10,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 3,
    });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.bump("session-1")).toEqual({
      spentUsd: 13,
      budgetUsd: 20,
      remainingUsd: 7,
      paused: false,
    });
    expect(source.providerOptions).toMatchObject({
      [SESSION_BUDGET_PROVIDER_OPTION]: 20,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 3,
    });
  });

  test("sets an explicit preflight estimate without exposing it outside durable server state", async () => {
    const source = new MemorySessionBudgetSource(2.5, {
      [SESSION_BUDGET_PROVIDER_OPTION]: 10,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 3,
    });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.setBudget?.("session-1", 30)).toEqual({
      spentUsd: 5.5,
      budgetUsd: 30,
      remainingUsd: 24.5,
      paused: false,
    });
    expect(source.providerOptions).toMatchObject({
      [SESSION_BUDGET_PROVIDER_OPTION]: 30,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 3,
    });
  });

  test("does not reduce a larger budget the user already approved", async () => {
    const source = new MemorySessionBudgetSource(12, { [SESSION_BUDGET_PROVIDER_OPTION]: 40 });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.setBudget?.("session-1", 30)).toEqual({
      spentUsd: 12,
      budgetUsd: 40,
      remainingUsd: 28,
      paused: false,
    });
    expect(source.providerOptions).toEqual({ [SESSION_BUDGET_PROVIDER_OPTION]: 40 });
  });

  test("durably accumulates progressive Cursor estimates and ignores replayed occurrence totals", async () => {
    const source = new MemorySessionBudgetSource(0, { [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.recordEstimatedSpend("session-1", "message-1", 2)).toEqual({
      spentUsd: 2,
      budgetUsd: 10,
      remainingUsd: 8,
      paused: false,
    });
    expect(await guard.recordEstimatedSpend("session-1", "message-1", 6)).toEqual({
      spentUsd: 6,
      budgetUsd: 10,
      remainingUsd: 4,
      paused: false,
    });
    expect(await guard.recordEstimatedSpend("session-1", "message-1", 5)).toEqual({
      spentUsd: 6,
      budgetUsd: 10,
      remainingUsd: 4,
      paused: false,
    });
    expect(await guard.recordEstimatedSpend("session-1", "message-2", 6)).toEqual({
      spentUsd: 12,
      budgetUsd: 10,
      remainingUsd: 0,
      paused: true,
    });
    expect(await guard.recordEstimatedSpend("session-1", "message-2", 6)).toEqual({
      spentUsd: 12,
      budgetUsd: 10,
      remainingUsd: 0,
      paused: true,
    });
    expect(source.providerOptions).toMatchObject({
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 12,
      [SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION]: "message-2",
      [SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION]: 6,
    });
  });

  test("reads the additive per-occurrence map after restart and retains legacy scalar compatibility", async () => {
    const source = new MemorySessionBudgetSource(1, {
      [SESSION_BUDGET_PROVIDER_OPTION]: 10,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 99,
      [SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION]: { root: 2, "codex-child": 3.5 },
    });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.getState("session-1")).toEqual({
      spentUsd: 6.5,
      budgetUsd: 10,
      remainingUsd: 3.5,
      paused: false,
    });
  });

  test("counts a Cursor occurrence's estimate only until its usage row bills it", async () => {
    // $2 root estimate already billed as a $2 usage row; the $3.5 Fusion child
    // is still in flight. The billed estimate must not be counted twice.
    const source = new MemorySessionBudgetSource(
      2,
      {
        [SESSION_BUDGET_PROVIDER_OPTION]: 10,
        [SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION]: {
          "message-1": 2,
          "fusion:message-1:tag:0:gemini": 3.5,
        },
      },
      ["message-1"],
    );
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.getState("session-1")).toMatchObject({ spentUsd: 5.5, paused: false });

    source.billedOccurrenceIds = ["message-1", "fusion:message-1:tag:0:gemini"];
    expect(await guard.getState("session-1")).toMatchObject({ spentUsd: 2, paused: false });
  });

  test("atomically claims a Cursor occurrence once before provider execution", async () => {
    const source = new MemorySessionBudgetSource(0, { [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.claimEstimatedSpendOccurrence("session-1", "message-1")).toBe(true);
    expect(await guard.claimEstimatedSpendOccurrence("session-1", "message-1")).toBe(false);
    expect(await guard.recordEstimatedSpend("session-1", "message-1", 6)).toMatchObject({
      spentUsd: 6,
      paused: false,
    });
    expect(source.providerOptions).toMatchObject({
      [SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION]: ["message-1"],
      [SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION]: "message-1",
      [SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION]: 6,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 6,
    });
  });

  test("retains historical Cursor claims across an A to B to A replay sequence", async () => {
    const source = new MemorySessionBudgetSource(0, { [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.claimEstimatedSpendOccurrence("session-1", "message-a")).toBe(true);
    expect(await guard.claimEstimatedSpendOccurrence("session-1", "message-b")).toBe(true);
    expect(await guard.claimEstimatedSpendOccurrence("session-1", "message-a")).toBe(false);
  });

  test("fails closed when durable Cursor claim history is malformed", async () => {
    const source = new MemorySessionBudgetSource(0, {
      [SESSION_BUDGET_PROVIDER_OPTION]: 10,
      [SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION]: "corrupt",
    });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.claimEstimatedSpendOccurrence("session-1", "message-a")).toBe(false);
    expect(source.providerOptions[SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION]).toBe("corrupt");
  });

  test("derives the recorded state from the fresh post-write snapshot", async () => {
    const source: SessionBudgetSource = {
      async read() {
        return {
          spentUsd: 0,
          providerOptions: {
            [SESSION_BUDGET_PROVIDER_OPTION]: 10,
            [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 12,
          },
          billedOccurrenceIds: [],
        };
      },
      async storeDefault() {
        throw new Error("not used");
      },
      async bump() {
        throw new Error("not used");
      },
      async setBudget() {
        throw new Error("not used");
      },
      async recordEstimatedSpend() {
        return {
          [SESSION_BUDGET_PROVIDER_OPTION]: 10,
          [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 6,
        };
      },
    };
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.recordEstimatedSpend("session-1", "message-1", 6)).toEqual({
      spentUsd: 12,
      budgetUsd: 10,
      remainingUsd: 0,
      paused: true,
    });
  });

  test("ignores malformed Cursor shadow values while preserving durable usage spend", async () => {
    const source = new MemorySessionBudgetSource(2.5, {
      [SESSION_BUDGET_PROVIDER_OPTION]: 10,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: "not-a-number",
      [SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION]: 42,
    });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.getState("session-1")).toEqual({
      spentUsd: 2.5,
      budgetUsd: 10,
      remainingUsd: 7.5,
      paused: false,
    });
  });

  test("recovers from malformed serialized provider options without inventing shadow spend", async () => {
    const source: SessionBudgetSource = {
      async read() {
        return { providerOptions: "{malformed-json", spentUsd: "2.5", billedOccurrenceIds: [] };
      },
      async storeDefault() {
        return { [SESSION_BUDGET_PROVIDER_OPTION]: 10 };
      },
      async bump() {
        throw new Error("not used");
      },
      async setBudget() {
        throw new Error("not used");
      },
      async recordEstimatedSpend() {
        throw new Error("not used");
      },
    };
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    expect(await guard.getState("session-1")).toEqual({
      spentUsd: 2.5,
      budgetUsd: 10,
      remainingUsd: 7.5,
      paused: false,
    });
  });

  test("rejects malformed Cursor estimate writes before touching durable state", async () => {
    const source = new MemorySessionBudgetSource(0, { [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
    const guard = createDurableSessionBudgetGuard(source, { defaultBudgetUsd: 10, stepUsd: 10 });

    await expect(guard.recordEstimatedSpend("session-1", "", 6)).rejects.toThrow("occurrence");
    await expect(guard.recordEstimatedSpend("session-1", "message-1", Number.NaN)).rejects.toThrow("positive");
    await expect(guard.recordEstimatedSpend("session-1", "message-1", 0)).rejects.toThrow("positive");
    expect(source.providerOptions).toEqual({ [SESSION_BUDGET_PROVIDER_OPTION]: 10 });
  });

  test("Postgres source reads the durable usage aggregate and atomically updates only the JSONB budget key", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        if (sql.includes("SUM(usage.studio_billable_cost_usd)")) {
          return {
            rows: [
              {
                provider_options: { other: true, session_budget_usd: 10 },
                spent_usd: "7.25",
                billed_occurrence_ids: ["message-1"],
              },
            ],
          };
        }
        return {
          rows: [
            {
              provider_options: {
                other: true,
                session_budget_usd: params.length === 3 ? params[2] : 20,
              },
            },
          ],
        };
      },
    };
    const source = createPostgresSessionBudgetSource(pool as never);

    expect(await source.read("session-1")).toEqual({
      providerOptions: { other: true, session_budget_usd: 10 },
      spentUsd: "7.25",
      billedOccurrenceIds: ["message-1"],
    });
    expect(await source.bump("session-1", 10, 10)).toEqual({ other: true, session_budget_usd: 20 });
    expect(await source.setBudget("session-1", 30)).toEqual({ other: true, session_budget_usd: 30 });
    expect(calls[0]?.sql).toContain("LEFT JOIN usage_records");
    expect(calls[1]?.sql).toContain("jsonb_set");
    expect(calls[1]?.params).toEqual(["session-1", SESSION_BUDGET_PROVIDER_OPTION, 10, 10]);
    expect(calls[2]?.sql).toContain("GREATEST");
    expect(calls[2]?.params).toEqual(["session-1", SESSION_BUDGET_PROVIDER_OPTION, 30]);
  });

  test("Postgres source atomically claims a question resume only with its allowance bump", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return { rows: [{ outcome: "bumped" as const }] };
      },
    };
    const source = createPostgresSessionBudgetSource(pool as never);

    await expect(source.bumpForQuestionResume?.("session-1", "question-1", 10, 10)).resolves.toBe("bumped");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("FOR UPDATE");
    expect(calls[0]?.sql).toContain("bumped_session");
    expect(calls[0]?.sql).toContain("marked_question");
    expect(calls[0]?.sql.indexOf("bumped_session")).toBeLessThan(calls[0]?.sql.indexOf("marked_question") ?? 0);
    expect(calls[0]?.params).toEqual(["session-1", "question-1", 10, SESSION_BUDGET_PROVIDER_OPTION, 10]);
  });

  test("Postgres source atomically stores one Cursor estimate per occurrence without writing usage_records", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return {
          rows: [
            {
              provider_options: {
                [SESSION_BUDGET_PROVIDER_OPTION]: 10,
                [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]: 6,
                [SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION]: "message-1",
                [SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION]: 6,
              },
            },
          ],
        };
      },
    };
    const source = createPostgresSessionBudgetSource(pool as never);

    await source.recordEstimatedSpend("session-1", "message-1", 6);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("UPDATE agent_sessions");
    expect(calls[0]?.sql).toContain("WITH locked");
    expect(calls[0]?.sql).toContain("jsonb_set");
    expect(calls[0]?.sql).not.toContain("usage_records");
    expect(calls[0]?.params).toEqual([
      "session-1",
      SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION,
      SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION,
      "message-1",
      6,
      "__legacy_cursor_estimate_total__",
    ]);
  });

  test("Postgres source atomically claims a Cursor occurrence without charging spend", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return { rows: [{ already_claimed: false }] };
      },
    };
    const source = createPostgresSessionBudgetSource(pool as never);

    expect(await source.claimEstimatedSpendOccurrence?.("session-1", "message-1")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("FOR UPDATE");
    expect(calls[0]?.sql).toContain("jsonb_build_array");
    expect(calls[0]?.sql).not.toContain("usage_records");
    expect(calls[0]?.params).toEqual([
      "session-1",
      SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION,
      SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION,
      SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION,
      "message-1",
      SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION,
    ]);
  });
});

class MemorySessionBudgetSource implements SessionBudgetSource {
  defaultWrites = 0;

  constructor(
    private readonly spentUsd: number,
    public providerOptions: Record<string, unknown> = {},
    public billedOccurrenceIds: readonly string[] = [],
  ) {}

  async read(): Promise<SessionBudgetSnapshot> {
    return {
      providerOptions: this.providerOptions,
      spentUsd: this.spentUsd,
      billedOccurrenceIds: this.billedOccurrenceIds,
    };
  }

  async storeDefault(_sessionId: string, defaultBudgetUsd: number): Promise<unknown> {
    this.defaultWrites++;
    if (typeof this.providerOptions[SESSION_BUDGET_PROVIDER_OPTION] !== "number") {
      this.providerOptions = { ...this.providerOptions, [SESSION_BUDGET_PROVIDER_OPTION]: defaultBudgetUsd };
    }
    return this.providerOptions;
  }

  async bump(_sessionId: string, defaultBudgetUsd: number, stepUsd: number): Promise<unknown> {
    const current = this.providerOptions[SESSION_BUDGET_PROVIDER_OPTION];
    const budgetUsd = typeof current === "number" && current > 0 ? current : defaultBudgetUsd;
    this.providerOptions = {
      ...this.providerOptions,
      [SESSION_BUDGET_PROVIDER_OPTION]: budgetUsd + stepUsd,
    };
    return this.providerOptions;
  }

  async setBudget(_sessionId: string, budgetUsd: number): Promise<unknown> {
    const existingBudget = Number(this.providerOptions[SESSION_BUDGET_PROVIDER_OPTION]);
    this.providerOptions = {
      ...this.providerOptions,
      [SESSION_BUDGET_PROVIDER_OPTION]:
        Number.isFinite(existingBudget) && existingBudget > budgetUsd ? existingBudget : budgetUsd,
    };
    return this.providerOptions;
  }

  async claimEstimatedSpendOccurrence(_sessionId: string, occurrenceId: string): Promise<boolean> {
    const rawClaimedOccurrences = this.providerOptions[SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION];
    if (
      rawClaimedOccurrences !== undefined &&
      (!Array.isArray(rawClaimedOccurrences) ||
        !rawClaimedOccurrences.every((value): value is string => typeof value === "string"))
    ) {
      return false;
    }
    const claimedOccurrences = rawClaimedOccurrences ?? [];
    if (claimedOccurrences.includes(occurrenceId)) {
      return false;
    }
    this.providerOptions = {
      ...this.providerOptions,
      [SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION]: [...claimedOccurrences, occurrenceId],
      [SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION]: occurrenceId,
      [SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION]: 0,
    };
    return true;
  }

  async recordEstimatedSpend(_sessionId: string, occurrenceId: string, usd: number): Promise<unknown> {
    const current = Number(this.providerOptions[SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]);
    const sameOccurrence = this.providerOptions[SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION] === occurrenceId;
    const priorOccurrenceUsd = sameOccurrence
      ? Number(this.providerOptions[SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION])
      : 0;
    const nextOccurrenceUsd =
      sameOccurrence && Number.isFinite(priorOccurrenceUsd) ? Math.max(priorOccurrenceUsd, usd) : usd;
    const estimateDelta = Math.max(
      0,
      nextOccurrenceUsd - (Number.isFinite(priorOccurrenceUsd) ? priorOccurrenceUsd : 0),
    );
    this.providerOptions = {
      ...this.providerOptions,
      [SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION]:
        (Number.isFinite(current) && current >= 0 ? current : 0) + estimateDelta,
      [SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION]: occurrenceId,
      [SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION]: nextOccurrenceUsd,
    };
    return this.providerOptions;
  }
}
