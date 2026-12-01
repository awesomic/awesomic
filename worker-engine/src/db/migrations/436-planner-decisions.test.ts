import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PlanRoundRecord } from "@/modules/planner/index.ts";
import {
  claimPlannerCall,
  countPlanAdjustment,
  countPlanDecisionCalls,
  plannerCallClaimed,
  readPlannerDecision,
  recordPlanDecision,
  releasePlannerCall,
} from "@/modules/planner/index.ts";
import { estimateTokenCostUsd } from "@/monitoring/cost-aggregator.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/436-planner-decisions.sql").text();
const down = await Bun.file("src/db/migrations/436-planner-decisions.down.sql").text();
const available = await isDbReachable();
/** What one recorded call of 900 in / 210 out on Haiku 5.5 costs Awesomic. */
const COST = estimateTokenCostUsd("claude-haiku-5-5", { inputTokens: 900, outputTokens: 210 });

function record(overrides: Partial<PlanRoundRecord> = {}): PlanRoundRecord {
  return {
    round: 1,
    attempt: 1,
    outcome: "questions",
    reason: null,
    taskType: "landing_page",
    category: "landing_page",
    persona: "web_ui_designer",
    intent: "A landing page.",
    model: "claude-haiku-5-5",
    latencyMs: 1_840,
    questions: [
      { id: "q1", topic: "goal", layer: "base" },
      { id: "q2", topic: "reference", layer: "task_type" },
    ],
    planSteps: [],
    usage: { inputTokens: 900, outputTokens: 210 },
    ...overrides,
  };
}

describe("planner decisions migration", () => {
  test.skipIf(!available)(
    "keeps one decision per task with every call and its cost, admits only known outcomes and reasons, goes with the task, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `plandec436_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await client.query("CREATE TABLE teams (id UUID PRIMARY KEY)");
        await client.query("CREATE TABLE tasks (id UUID PRIMARY KEY)");
        await client.query(up);
        await client.query(up);

        const userId = randomUUID();
        const taskId = randomUUID();
        await client.query("INSERT INTO users (id) VALUES ($1)", [userId]);
        await client.query("INSERT INTO tasks (id) VALUES ($1)", [taskId]);
        const owner = { taskId, userId, teamId: null };

        // The first round inserts; a second start keeps the first decision, and its call is still spend.
        expect(await recordPlanDecision(client, owner, record())).toBe(true);
        expect(await recordPlanDecision(client, owner, record({ outcome: "complete", questions: [] }))).toBe(true);
        // A follow-up round appends once.
        const followUp = record({ round: 2, outcome: "complete", questions: [], latencyMs: 900 });
        expect(await recordPlanDecision(client, owner, followUp)).toBe(true);
        expect(await recordPlanDecision(client, owner, followUp)).toBe(false);

        const row = await client.query(
          "SELECT outcome, reason, task_type, intent, latency_ms, rounds FROM task_planner_decisions WHERE task_id = $1",
          [taskId],
        );
        expect(row.rows).toEqual([
          {
            outcome: "questions",
            reason: null,
            task_type: "landing_page",
            intent: "A landing page.",
            latency_ms: 1_840,
            rounds: [
              {
                round: 1,
                attempt: 1,
                outcome: "questions",
                reason: null,
                task_type: "landing_page",
                category: "landing_page",
                persona: "web_ui_designer",
                model: "claude-haiku-5-5",
                latency_ms: 1_840,
                input_tokens: 900,
                output_tokens: 210,
                cost_usd: COST,
                questions: [
                  { id: "q1", topic: "goal", layer: "base" },
                  { id: "q2", topic: "reference", layer: "task_type" },
                ],
              },
              {
                round: 1,
                attempt: 1,
                outcome: "complete",
                reason: null,
                task_type: "landing_page",
                category: "landing_page",
                persona: "web_ui_designer",
                model: "claude-haiku-5-5",
                latency_ms: 1_840,
                input_tokens: 900,
                output_tokens: 210,
                cost_usd: COST,
                questions: [],
              },
              {
                round: 2,
                attempt: 1,
                outcome: "complete",
                reason: null,
                task_type: "landing_page",
                category: "landing_page",
                persona: "web_ui_designer",
                model: "claude-haiku-5-5",
                latency_ms: 900,
                input_tokens: 900,
                output_tokens: 210,
                cost_usd: COST,
                questions: [],
              },
            ],
          },
        ]);

        // Two starts race: one went straight to build, the other's plan landed
        // with questions. The decision ends up matching the plan.
        const raced = randomUUID();
        await client.query("INSERT INTO tasks (id) VALUES ($1)", [raced]);
        const racedOwner = { ...owner, taskId: raced };
        expect(await recordPlanDecision(client, racedOwner, record({ outcome: "complete", questions: [] }))).toBe(true);
        expect(await recordPlanDecision(client, racedOwner, record())).toBe(true);
        expect(await recordPlanDecision(client, racedOwner, record({ outcome: "complete", questions: [] }))).toBe(true);
        const racedRow = await client.query(
          "SELECT outcome, jsonb_array_length(rounds) AS calls FROM task_planner_decisions WHERE task_id = $1",
          [raced],
        );
        expect(racedRow.rows).toEqual([{ outcome: "questions", calls: 3 }]);

        // A first call the person left is recorded as `cancelled` with its tokens; the plan that
        // comes later replaces that verdict, and a cancelled call never replaces a real one.
        const leftTask = randomUUID();
        await client.query("INSERT INTO tasks (id) VALUES ($1)", [leftTask]);
        const leftOwner = { ...owner, taskId: leftTask };
        const cancelled = record({ outcome: "failed", reason: "cancelled", intent: null, questions: [] });
        expect(await recordPlanDecision(client, leftOwner, cancelled)).toBe(true);
        const leftBefore = await client.query("SELECT outcome, reason FROM task_planner_decisions WHERE task_id = $1", [
          leftTask,
        ]);
        expect(leftBefore.rows).toEqual([{ outcome: "failed", reason: "cancelled" }]);
        expect(await recordPlanDecision(client, leftOwner, record())).toBe(true);
        expect(await recordPlanDecision(client, leftOwner, cancelled)).toBe(true);
        const leftAfter = await client.query(
          "SELECT outcome, reason, jsonb_array_length(rounds) AS calls FROM task_planner_decisions WHERE task_id = $1",
          [leftTask],
        );
        expect(leftAfter.rows).toEqual([{ outcome: "questions", reason: null, calls: 3 }]);

        // A failure carries its reason; a retry of the first round appends its
        // call and becomes the first message's verdict.
        const failedTask = randomUUID();
        await client.query("INSERT INTO tasks (id) VALUES ($1)", [failedTask]);
        const failedOwner = { ...owner, taskId: failedTask };
        const failed = record({
          outcome: "failed",
          reason: "provider_error",
          intent: null,
          questions: [],
          planSteps: [],
          usage: null,
        });
        expect(await recordPlanDecision(client, failedOwner, failed)).toBe(true);
        const retried = record({ attempt: 2, planSteps: ["Write the page", "Design it"] });
        expect(await recordPlanDecision(client, failedOwner, retried)).toBe(true);
        expect(await recordPlanDecision(client, failedOwner, retried)).toBe(false);
        expect(await countPlanDecisionCalls(client, failedTask, 1)).toBe(2);
        const failedRow = await client.query(
          "SELECT outcome, reason, jsonb_array_length(rounds) AS calls FROM task_planner_decisions WHERE task_id = $1",
          [failedTask],
        );
        expect(failedRow.rows).toEqual([{ outcome: "questions", reason: null, calls: 2 }]);
        // The retry's plan is the plan the brief shows; Adjust answers is counted.
        const view = await readPlannerDecision(client, failedTask);
        expect(view).toMatchObject({ outcome: "questions", planSteps: ["Write the page", "Design it"] });
        expect(await countPlanAdjustment(client, failedTask)).toBe(true);
        const adjusted = await client.query("SELECT adjusted_count FROM task_planner_decisions WHERE task_id = $1", [
          failedTask,
        ]);
        expect(adjusted.rows).toEqual([{ adjusted_count: 1 }]);

        expect(COST).toBeGreaterThan(0);

        const rejects = async (sql: string, params: unknown[], pattern: RegExp) => {
          await client.query("SAVEPOINT attempt");
          await expect(client.query(sql, params)).rejects.toThrow(pattern);
          await client.query("ROLLBACK TO SAVEPOINT attempt");
        };
        const other = randomUUID();
        await client.query("INSERT INTO tasks (id) VALUES ($1)", [other]);
        const insert =
          "INSERT INTO task_planner_decisions (task_id, user_id, model, outcome, reason, latency_ms) VALUES ($1, $2, 'm', $3, $4, 1)";
        await rejects(insert, [other, userId, "chat", null], /check/i);
        await rejects(insert, [other, userId, "fallback", "provider_error"], /check/i);
        await rejects(insert, [other, userId, "failed", null], /check/i);
        await rejects(insert, [other, userId, "skipped", "personal_connection"], /check/i);
        await rejects(insert, [other, userId, "questions", "provider_error"], /check/i);
        await rejects(insert, [other, userId, "failed", "timeout"], /check/i);

        // One planner call per task at a time, across workers: the claim is held until released or lapsed.
        const claim = await claimPlannerCall(client, other);
        expect(claim).not.toBeNull();
        expect(await claimPlannerCall(client, other)).toBeNull();
        expect(await plannerCallClaimed(client, other)).toBe(true);
        await releasePlannerCall(client, other, randomUUID());
        expect(await plannerCallClaimed(client, other)).toBe(true);
        await releasePlannerCall(client, other, claim ?? "");
        expect(await plannerCallClaimed(client, other)).toBe(false);
        // A lease that lapsed (a worker that stopped mid-call) can be taken again.
        expect(await claimPlannerCall(client, other, 0)).not.toBeNull();
        expect(await claimPlannerCall(client, other)).not.toBeNull();
        await client.query("DELETE FROM tasks WHERE id = $1", [other]);
        expect(await plannerCallClaimed(client, other)).toBe(false);

        // The decision goes with its task.
        await client.query("DELETE FROM tasks WHERE id = $1", [taskId]);
        const left = await client.query("SELECT task_id FROM task_planner_decisions WHERE task_id = $1", [taskId]);
        expect(left.rows).toEqual([]);

        await client.query(down);
        const table = await client.query("SELECT to_regclass('task_planner_decisions') AS name");
        expect(table.rows[0]?.name).toBeNull();
        const claims = await client.query("SELECT to_regclass('task_planner_claims') AS name");
        expect(claims.rows[0]?.name).toBeNull();
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );

  test.skipIf(!available)("keeps a call's prompt-cache counts and prices the call with them (#4877)", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `plandec436c_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
      await client.query("CREATE TABLE teams (id UUID PRIMARY KEY)");
      await client.query("CREATE TABLE tasks (id UUID PRIMARY KEY)");
      await client.query(up);
      const userId = randomUUID();
      const taskId = randomUUID();
      await client.query("INSERT INTO users (id) VALUES ($1)", [userId]);
      await client.query("INSERT INTO tasks (id) VALUES ($1)", [taskId]);

      const usage = { inputTokens: 300, outputTokens: 120, cacheCreationInputTokens: 0, cacheReadInputTokens: 2_200 };
      expect(await recordPlanDecision(client, { taskId, userId, teamId: null }, record({ usage }))).toBe(true);
      const row = await client.query("SELECT rounds FROM task_planner_decisions WHERE task_id = $1", [taskId]);
      expect(row.rows[0]?.rounds[0]).toMatchObject({
        input_tokens: 300,
        output_tokens: 120,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 2_200,
        cost_usd: estimateTokenCostUsd("claude-haiku-5-5", usage),
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
