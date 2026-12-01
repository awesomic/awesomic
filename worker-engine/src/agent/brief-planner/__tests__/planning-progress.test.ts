import { expect, test } from "bun:test";
import {
  isRemixPlanContext,
  planningCardState,
  planningProgress,
  readOpenBriefPlans,
} from "@/agent/brief-planner/planning-progress.ts";
import type { PgPool } from "@/db/pool.ts";

const question = (id: string) => ({
  id,
  topic: "goal",
  header: "Goal",
  text: "What should it do?",
  kind: "choice" as const,
  options: [{ id: "sell", label: "Sell something" }],
  allowOther: true,
});

test("counts every question asked and only the ones with a real answer", () => {
  const progress = planningProgress([
    {
      questions: [question("q1"), question("q2"), question("q3")],
      answers: { q1: { optionIds: ["sell"] }, q2: null, q3: { text: "  " } },
      askedAt: "2026-11-03T10:00:00.000Z",
      answeredAt: "2026-11-03T10:01:00.000Z",
    },
    {
      questions: [question("q4")],
      answers: {},
      askedAt: "2026-11-03T10:01:00.000Z",
      answeredAt: null,
    },
  ]);
  expect(progress).toEqual({ answered: 1, asked: 4 });
  expect(planningProgress([])).toEqual({ answered: 0, asked: 0 });
});

test("reads the open plans of a page in one query: the stored rounds and whether each plans a remix", async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return {
        rows: [
          {
            task_id: "t1",
            status: "planning",
            rounds: [
              {
                questions: [
                  { id: "q1", topic: "goal", header: "Goal", text: "?", kind: "text", options: [] },
                  { id: "q2", topic: "goal", header: "Goal", text: "?", kind: "text", options: [] },
                ],
                answers: { q1: { text: "Leads" } },
                asked_at: "2026-11-03T10:00:00.000Z",
              },
            ],
            submission_context: { remix: { galleryItemId: "g1", templateTitle: "Coffee shop" } },
          },
          { task_id: "t3", status: "ready", rounds: [], submission_context: null },
        ],
      };
    },
  } as unknown as PgPool;
  const plans = await readOpenBriefPlans(pool, ["t1", "t2", "t3"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.params).toEqual([
    ["t1", "t2", "t3"],
    ["planning", "ready"],
  ]);
  expect(plans.get("t1")).toEqual({ state: "waiting", progress: { answered: 1, asked: 2 }, remix: true });
  expect(plans.get("t3")).toEqual({ state: "ready", progress: { answered: 0, asked: 0 }, remix: false });
  expect(plans.has("t2")).toBe(false);
  expect((await readOpenBriefPlans(pool, [])).size).toBe(0);
  expect(calls).toHaveLength(1);
});

test("a plan is a remix only when its context carries a readable remix", () => {
  expect(isRemixPlanContext({ remix: { galleryItemId: "g1", templateTitle: "Coffee shop" } })).toBe(true);
  expect(isRemixPlanContext({ remix: { galleryItemId: "g1" } })).toBe(false);
  expect(isRemixPlanContext({ attachments: [] })).toBe(false);
  expect(isRemixPlanContext(null)).toBe(false);
  expect(isRemixPlanContext(["remix"])).toBe(false);
});

test("only planning waits for answers and only ready waits for the Build; no other plan status has a card state", () => {
  expect(planningCardState("planning")).toBe("waiting");
  expect(planningCardState("ready")).toBe("ready");
  for (const status of ["building", "built", "something_new"]) expect(planningCardState(status)).toBeNull();
});
