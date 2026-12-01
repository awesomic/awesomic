/**
 * The brief plan store against a REAL Postgres.
 *
 * Two things the fake-pool route tests cannot prove, because they are about
 * what the database does when two requests arrive at once:
 *
 *   - two starts at once must not race on the primary key: the second insert
 *     answers with the plan the first one wrote;
 *   - a write that expects the plan to still be in a status must not land on a
 *     plan that moved on: it is refused instead of overwriting it.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import { emptyBrandState } from "@/agent/brief-planner/site-intent.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  BriefPlanConflictError,
  changeBriefBrand,
  insertBriefPlan,
  landBriefBrandLookup,
  readBriefPlan,
  saveBriefBrand,
  saveBriefPlan,
} from "@/modules/planner/index.ts";

const available = await isDbReachable();

const USER = "7b1c0de5-1111-4222-8333-444455556700";
const TEAM = "7b1c0de5-1111-4222-8333-444455556701";
const SITE = "https://roastery.example";
const TASK = "7b1c0de5-1111-4222-8333-444455556702";
const TASK_TWO = "7b1c0de5-1111-4222-8333-444455556703";

let pool: PgPool;

if (available) pool = await getTestPool();

beforeEach(async () => {
  if (!available) return;
  await pool.query("DELETE FROM task_brief_plans WHERE task_id = ANY($1::uuid[])", [[TASK, TASK_TWO]]);
});

afterAll(async () => {
  if (!available) return;
  await pool.query("DELETE FROM task_brief_plans WHERE task_id = ANY($1::uuid[])", [[TASK, TASK_TWO]]);
  await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [[TASK, TASK_TWO]]);
  await pool.query("DELETE FROM memberships WHERE user_id = $1", [USER]);
  await pool.query("DELETE FROM users WHERE id = $1", [USER]);
  await pool.query("DELETE FROM teams WHERE id = $1", [TEAM]);
  await teardownPool();
});

/** The team and the person whose task carries the plan. */
async function seedPeople(): Promise<void> {
  await pool.query(
    `INSERT INTO teams (id, name, slug, feature_flags)
     VALUES ($1, 'Brief plan team', 'brief-plan-team', '{"projects": true}')
     ON CONFLICT (id) DO NOTHING`,
    [TEAM],
  );
  await pool.query(
    `INSERT INTO users (id, email, name, role, team_id, email_verified)
     VALUES ($1, 'brief-plan@test.local', 'Brief Plan', 'user', $2, true)
     ON CONFLICT (id) DO NOTHING`,
    [USER, TEAM],
  );
  await pool.query(
    `INSERT INTO memberships (id, user_id, team_id, role)
     VALUES ($1, $2, $3, 'owner')
     ON CONFLICT (id) DO NOTHING`,
    ["7b1c0de5-1111-4222-8333-444455556704", USER, TEAM],
  );
}

async function seedTask(taskId: string): Promise<void> {
  await pool.query(
    `INSERT INTO tasks (id, team_id, created_by, title, status, kind)
     VALUES ($1, $2, $3, 'Brief plan test', 'draft', 'agent')
     ON CONFLICT (id) DO NOTHING`,
    [taskId, TEAM, USER],
  );
}

describe.skipIf(!available)("the brief plan store", () => {
  test("two starts at once leave one plan, and the second insert answers with it", async () => {
    await seedPeople();
    await seedTask(TASK);

    const [first, second] = await Promise.all([
      insertBriefPlan(pool, {
        taskId: TASK,
        userId: USER,
        teamId: TEAM,
        prompt: "Landing page",
        modelId: null,
        status: "planning",
      }),
      insertBriefPlan(pool, {
        taskId: TASK,
        userId: USER,
        teamId: TEAM,
        prompt: "Landing page",
        modelId: null,
        status: "planning",
      }),
    ]);

    // Neither insert failed, and both name the same plan. Exactly one of them
    // is told it wrote it: the caller that lost answers with the plan that
    // exists, so the client is never asked a second round.
    expect(first.plan.taskId).toBe(TASK);
    expect(second.plan.taskId).toBe(TASK);
    expect([first.inserted, second.inserted].filter(Boolean)).toHaveLength(1);
    const stored = await pool.query("SELECT count(*)::int AS count FROM task_brief_plans WHERE task_id = $1", [TASK]);
    expect(stored.rows[0]?.count).toBe(1);
  });

  test("the first message's context is written with the plan and survives every later write", async () => {
    await seedPeople();
    await seedTask(TASK);

    const context = { content: "A landing page for the bakery", skill_ids: [], skill_placements: [], attachments: [] };
    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      submissionContext: context,
      status: "planning",
    });
    expect(created.submissionContext).toEqual(context);

    // A plan write carries the snapshot it read, and the context is not one of
    // its columns: the build still finds what the first message carried.
    await saveBriefPlan(pool, { ...created, status: "ready", submissionContext: null }, "planning", created.updatedAt);
    const stored = await readBriefPlan(pool, TASK);
    expect(stored?.status).toBe("ready");
    expect(stored?.submissionContext).toEqual(context);
  });

  test("a write that expects a status does not land on a plan that moved on", async () => {
    await seedPeople();
    await seedTask(TASK_TWO);

    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK_TWO,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      status: "planning",
    });

    // The plan moved on: it is built.
    await saveBriefPlan(pool, { ...created, status: "built", buildMessageId: "44444444-4444-4444-8444-444444444444" });

    // A late write that still believes the plan is planning must not drag it
    // back and lose the message id.
    await expect(
      saveBriefPlan(pool, { ...created, status: "planning" }, "planning", created.updatedAt),
    ).rejects.toBeInstanceOf(BriefPlanConflictError);

    const stored = await readBriefPlan(pool, TASK_TWO);
    expect(stored?.status).toBe("built");
    expect(stored?.buildMessageId).toBe("44444444-4444-4444-8444-444444444444");
  });

  test("a write that expects the status the plan has lands", async () => {
    await seedPeople();
    await seedTask(TASK_TWO);

    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK_TWO,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      status: "planning",
    });

    const saved = await saveBriefPlan(pool, { ...created, summary: "A landing page." }, "planning", created.updatedAt);
    expect(saved.summary).toBe("A landing page.");
  });

  test("the plan keeps the brand it was created with", async () => {
    await seedPeople();
    await seedTask(TASK);

    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      brand: {
        status: "saved",
        reason: null,
        facts: { name: "Lisbon Coffee", logoUrl: null, colors: ["#123456"], tagline: null },
        sites: [],
        lookupUrl: null,
      },
      status: "planning",
    });

    // The team's saved brand reaches the planner: a plan created with one
    // never asks for the website again.
    expect(created.brand?.status).toBe("saved");
    expect(created.brand?.facts?.colors).toEqual(["#123456"]);
    const stored = await readBriefPlan(pool, TASK);
    expect(stored?.brand?.status).toBe("saved");
    expect(stored?.brand?.facts?.name).toBe("Lisbon Coffee");
  });

  test("a stored logo is kept only when it is this team's own brand-logo URL", async () => {
    await seedPeople();
    await seedTask(TASK);
    const own = `/api/teams/${TEAM}/brand-logo?v=1-aaaaaaaa`;
    await insertBriefPlan(pool, {
      taskId: TASK,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      brand: {
        status: "found",
        reason: null,
        facts: { name: "Lisbon Coffee", logoUrl: own, colors: [], tagline: null },
        sites: [],
        lookupUrl: null,
      },
      status: "planning",
    });
    expect((await readBriefPlan(pool, TASK))?.brand?.facts?.logoUrl).toBe(own);

    for (const foreign of [
      "https://tracker.example/pixel.png",
      "/api/teams/77777777-7777-4777-8777-777777777777/brand-logo?v=1-aaaaaaaa",
      `/api/teams/${TEAM}/brand-logo?v=../../secret`,
    ]) {
      await saveBriefBrand(pool, TASK, {
        status: "found",
        reason: null,
        facts: { name: "Lisbon Coffee", logoUrl: foreign, colors: [], tagline: null },
      });
      const plan = await readBriefPlan(pool, TASK);
      // The brand stays; only the logo that is not this team's asset goes.
      expect(plan?.brand?.facts?.name).toBe("Lisbon Coffee");
      expect(plan?.brand?.facts?.logoUrl).toBeNull();
    }
  });

  test("a plan write leaves the brand it read", async () => {
    await seedPeople();
    await seedTask(TASK);

    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      brand: { status: "looking", reason: null, facts: null, sites: [], lookupUrl: null },
      status: "planning",
    });

    // The lookup finds the brand while the client is still answering, so the
    // plan the client answers on carries a brand the plan write knows about.
    await saveBriefBrand(pool, TASK, {
      status: "found",
      reason: null,
      facts: { name: "Lisbon Coffee", logoUrl: null, colors: ["#123456"], tagline: null },
    });

    // The plan write carries the snapshot it read — a brand that was `looking`
    // — and it must not put that stale brand back on the row.
    const saved = await saveBriefPlan(pool, { ...created, summary: "A landing page." }, "planning", created.updatedAt);
    expect(saved.summary).toBe("A landing page.");
    expect(saved.brand?.status).toBe("found");
    expect(saved.brand?.facts?.name).toBe("Lisbon Coffee");
  });

  test("a lookup's result lands only over the looking it answers", async () => {
    await seedPeople();
    await seedTask(TASK);
    await insertBriefPlan(pool, {
      taskId: TASK,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      brand: { status: "looking", reason: null, facts: null, sites: [], lookupUrl: null },
      status: "planning",
    });
    const facts = { name: "Lisbon Coffee", logoUrl: null, colors: ["#123456"], tagline: null };

    expect(await landBriefBrandLookup(pool, TASK, SITE, { status: "found", reason: null, facts })).toBe(true);
    await saveBriefBrand(pool, TASK, { status: "saved", reason: null, facts });

    // A second lookup on the same plan finishes after the brand was kept: it
    // must not overwrite the saved brand, found or failed.
    const late = { ...facts, name: "Late lookup" };
    expect(await landBriefBrandLookup(pool, TASK, SITE, { status: "found", reason: null, facts: late })).toBe(false);
    expect(await landBriefBrandLookup(pool, TASK, SITE, { status: "not_found", reason: "error", facts: null })).toBe(
      false,
    );
    const plan = await readBriefPlan(pool, TASK);
    expect(plan?.brand?.status).toBe("saved");
    expect(plan?.brand?.facts?.name).toBe("Lisbon Coffee");
  });

  test("a brand write does not move the plan's version", async () => {
    await seedPeople();
    await seedTask(TASK);

    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      brand: { status: "idle", reason: null, facts: null, sites: [], lookupUrl: null },
      status: "planning",
    });

    // The brand lands between a build's read and its write. The version is
    // the plan's own, so the brand write must not make the plan's write look
    // stale: a build refused for a brand it never asked about is a bug.
    await changeBriefBrand(pool, TASK, (current) => ({
      brand: { ...(current ?? emptyBrandState()), status: "looking" },
      startUrl: null,
    }));
    const afterBrand = await readBriefPlan(pool, TASK);
    expect(afterBrand?.updatedAt).toBe(created.updatedAt);

    // The write that expects the version it read still lands.
    const saved = await saveBriefPlan(pool, { ...created, summary: "A landing page." }, "planning", created.updatedAt);
    expect(saved.summary).toBe("A landing page.");
  });

  test("the plan's version is the same on a connection in another time zone", async () => {
    await seedPeople();
    await seedTask(TASK_TWO);

    const { plan: created } = await insertBriefPlan(pool, {
      taskId: TASK_TWO,
      userId: USER,
      teamId: TEAM,
      prompt: "Landing page",
      modelId: null,
      status: "planning",
    });

    // A route that shows an admin a chart in their own time zone sets that
    // zone on the connection and leaves it there, so the pooled connection
    // does not always carry the database's zone. The plan's version is what a
    // write compares itself against, so it must not change with the zone.
    const client = await pool.connect();
    try {
      // The same call the admin overview route makes, so the connection ends
      // up in the state that route leaves it in.
      await client.query("SELECT set_config('TimeZone', $1, false)", ["America/Sao_Paulo"]);
      const read = await readBriefPlan(client, TASK_TWO);
      expect(read?.updatedAt).toBe(created.updatedAt);
    } finally {
      await client.query("RESET TimeZone");
      client.release();
    }

    // And the write that expects the version it read still lands.
    const saved = await saveBriefPlan(pool, { ...created, summary: "A landing page." }, "planning", created.updatedAt);
    expect(saved.summary).toBe("A landing page.");
  });
});
