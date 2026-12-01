/**
 * The sites a client names while briefing, against a REAL Postgres (#4462).
 *
 * The routes' handlers run over the real plan table with the planner, the
 * crawl and the turn submitter injected, so no model, no browser and no agent.
 * What only a real row proves is here: the brand column's compare-and-swap
 * when requests overlap, a lookup that lands after the selection moved on, and
 * a plan that reloads exactly as it was written.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import type { BrandLookupOutcome } from "@/agent/brief-planner/brand-lookup.ts";
import type { PlanRoundInput } from "@/agent/brief-planner/planner.ts";
import type { SubmitAgentTurnResult } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createBriefPlannerHandlers } from "@/api/routes/brief-planner.ts";
import type { PgPool } from "@/db/pool.ts";
import type { BriefQuestion } from "@/shared/types/brief-plan.ts";
import { scriptedPlan } from "./scripted-planner.ts";

const available = await isDbReachable();

const USER = "7b1c0de5-2222-4222-8333-444455556700";
const TEAM = "7b1c0de5-2222-4222-8333-444455556701";
const TASK = "7b1c0de5-2222-4222-8333-444455556702";
const MESSAGE = "7b1c0de5-2222-4222-8333-444455556703";

let pool: PgPool;
let switchWas = false;
if (available) pool = await getTestPool();

const ctx = {
  userId: USER,
  email: "sites@test.local",
  name: "Sites",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM,
  teamName: "Team",
  teamRole: "owner",
} as AuthContext;

function question(id: string, topic: string, kind: BriefQuestion["kind"] = "text"): BriefQuestion {
  return { id, topic, header: topic, text: `About ${topic}?`, kind, options: [], allowOther: true };
}

/** The questions the model would ask each round; the real rules filter them. */
const ROUNDS: BriefQuestion[][] = [
  [question("q-goal", "goal"), question("q-website", "website", "url")],
  [question("q-audience", "audience"), question("q-reference", "reference", "url"), question("q-sections", "sections")],
];

interface Harness {
  lookups: Array<{ url: string; settle: (outcome: BrandLookupOutcome) => void }>;
  planned: PlanRoundInput[];
  builds: Array<{ content: string }>;
  call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, any> }>;
}

function harness(): Harness {
  const lookups: Harness["lookups"] = [];
  const planned: PlanRoundInput[] = [];
  const builds: Harness["builds"] = [];
  const turnKeys = new Set<string>();
  const handlers = createBriefPlannerHandlers(pool, {
    plan: scriptedPlan(
      (input) => ROUNDS[input.roundNumber - 1] ?? [],
      (input) => planned.push(input),
    ),
    lookupBrand: (url: string) =>
      new Promise<BrandLookupOutcome>((resolve) => {
        lookups.push({ url, settle: resolve });
      }),
    // Like the turn core: one message per idempotency key, a second submit
    // with the same key is a replay. A plan already `building` is submitted
    // again on purpose (service `build`), so only the key dedupes it.
    submitTurn: async (input) => {
      const key = input.idempotencyKey ?? "";
      const replay = turnKeys.has(key);
      turnKeys.add(key);
      if (!replay) builds.push({ content: input.content });
      return {
        kind: "accepted",
        replay,
        messageId: MESSAGE,
        sessionId: "7b1c0de5-2222-4222-8333-444455556705",
        queued: false,
      } as SubmitAgentTurnResult;
    },
  });
  const routes: Record<string, (req: Request, c: AuthContext) => Promise<Response>> = {
    "POST start": handlers.handleStart,
    "GET brief": handlers.handleGet,
    "POST answer": handlers.handleAnswer,
    "POST build": handlers.handleBuild,
    "POST site-intent": handlers.handleSiteIntent,
    "POST confirm": handlers.handleConfirmBrand,
    "POST adjust": handlers.handleAdjust,
  };
  return {
    lookups,
    planned,
    builds,
    call: async (method, path, body) => {
      const route = routes[`${method} ${path}`];
      if (!route) throw new Error(`no route ${method} ${path}`);
      const url =
        path === "brief"
          ? `/tasks/${TASK}/brief`
          : `/tasks/${TASK}/brief/${path === "confirm" ? "brand/confirm" : path}`;
      try {
        const response = await route(
          new Request(`http://localhost${url}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
          ctx,
        );
        return { status: response.status, body: (await response.json()) as Record<string, any> };
      } catch (error) {
        // The server's error handler turns a thrown error into its status.
        const status = (error as { statusCode?: number }).statusCode;
        if (typeof status !== "number") throw error;
        return { status, body: { error: (error as Error).message } };
      }
    },
  };
}

const FOUND: BrandLookupOutcome = {
  found: true,
  lookup: { facts: { name: "Roastery", logoUrl: null, colors: ["#b45309"], tagline: "Coffee." }, logo: null },
};

/** The Admin switch, written directly: the settings row's `updated_by` would otherwise pin the seeded user. */
async function setSwitch(enabled: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO brief_planner_settings (id, enabled, enabled_since) VALUES (true, $1::boolean, CASE WHEN $1::boolean THEN now() END)
     ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [enabled],
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
}

beforeEach(async () => {
  if (!available) return;
  await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
  await pool.query("DELETE FROM brand_configs WHERE team_id = $1", [TEAM]);
  await pool.query(
    `INSERT INTO teams (id, name, slug, feature_flags) VALUES ($1, 'Sites team', 'sites-team', '{"projects": true}')
     ON CONFLICT (id) DO NOTHING`,
    [TEAM],
  );
  await pool.query(
    `INSERT INTO users (id, email, name, role, team_id, email_verified)
     VALUES ($1, 'sites@test.local', 'Sites', 'user', $2, true) ON CONFLICT (id) DO NOTHING`,
    [USER, TEAM],
  );
  await pool.query(
    `INSERT INTO memberships (id, user_id, team_id, role) VALUES ($1, $2, $3, 'owner') ON CONFLICT (id) DO NOTHING`,
    ["7b1c0de5-2222-4222-8333-444455556704", USER, TEAM],
  );
  await pool.query(
    `INSERT INTO tasks (id, team_id, created_by, title, status, kind)
     VALUES ($1, $2, $3, 'Sites test', 'draft', 'agent') ON CONFLICT (id) DO NOTHING`,
    [TASK, TEAM, USER],
  );
  const current = await pool.query("SELECT enabled FROM brief_planner_settings WHERE id");
  switchWas = current.rows[0]?.enabled === true;
  await setSwitch(true);
});

afterAll(async () => {
  if (!available) return;
  await setSwitch(switchWas);
  await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
  await pool.query("DELETE FROM brand_configs WHERE team_id = $1", [TEAM]);
  await pool.query("DELETE FROM tasks WHERE id = $1", [TASK]);
  await pool.query("DELETE FROM memberships WHERE user_id = $1", [USER]);
  await pool.query("DELETE FROM users WHERE id = $1", [USER]);
  await pool.query("DELETE FROM teams WHERE id = $1", [TEAM]);
  await teardownPool();
});

const sitesOf = (body: Record<string, any>): Array<{ url: string; intent: string }> =>
  (body.brand?.sites ?? []).map((site: { url: string; intent: string }) => ({ url: site.url, intent: site.intent }));

describe.skipIf(!available)("the sites a client names while briefing", () => {
  // AC1
  test("an own site stated in the first prompt starts discovery and shows its result", async () => {
    const h = harness();
    const started = await h.call("POST", "start", {
      prompt: "Our website is https://roastery.example. Build a landing page.",
    });
    expect(started.body.brand.status).toBe("looking");
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://roastery.example"]);
    h.lookups[0]?.settle(FOUND);
    await flush();
    const read = await h.call("GET", "brief");
    expect(read.body.brand).toMatchObject({ status: "found", lookup_url: "https://roastery.example" });
    expect(read.body.brand.facts.name).toBe("Roastery");
    // The website question is not asked: the plan already knows the site.
    expect(read.body.rounds[0].questions.map((q: { topic: string }) => q.topic)).not.toContain("website");
  });

  // AC2: the real topic and the real wire payload.
  test("a URL typed into the website question starts discovery", async () => {
    const h = harness();
    const started = await h.call("POST", "start", { prompt: "A landing page for my roastery" });
    const asked = started.body.rounds[0].questions.find((q: { topic: string }) => q.topic === "website");
    expect(asked).toBeDefined();
    const answered = await h.call("POST", "answer", {
      round: 1,
      answers: [{ question_id: asked.id, text: "roastery.example" }],
    });
    expect(answered.body.brand.status).toBe("looking");
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://roastery.example"]);
  });

  // AC3
  test("'our website is …' under another topic starts the same discovery and keeps earlier answers", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page for my roastery" });
    await h.call("POST", "answer", {
      round: 1,
      answers: [
        { question_id: "q-goal", text: "Sell beans" },
        { question_id: "q-website", text: "no website yet" },
      ],
    });
    expect(h.lookups).toHaveLength(0);
    const second = await h.call("POST", "answer", {
      round: 2,
      answers: [{ question_id: "q-audience", text: "Our website is https://roastery.example, for home brewers" }],
    });
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://roastery.example"]);
    expect(second.body.brand.status).toBe("looking");
    const read = await h.call("GET", "brief");
    expect(read.body.rounds[0].answers).toHaveLength(2);
    // The follow-up round was the last one: the plan did not restart, it is Ready.
    expect(read.body.rounds).toHaveLength(2);
    expect(read.body.status).toBe("ready");
  });

  // AC4
  test("a reference URL, in the prompt or in an answer, is never a brand candidate", async () => {
    const h = harness();
    const started = await h.call("POST", "start", { prompt: "A landing page. I like https://stripe.com" });
    expect(sitesOf(started.body)).toEqual([{ url: "https://stripe.com", intent: "reference" }]);
    expect(started.body.brand.status).toBe("idle");
    // A liked site is not the client's website, so the website question is still asked.
    expect(started.body.rounds[0].questions.map((q: { topic: string }) => q.topic)).toContain("website");
    await h.call("POST", "answer", { round: 1, answers: [{ question_id: "q-goal", text: "Sell beans" }] });
    const second = await h.call("POST", "answer", {
      round: 2,
      answers: [{ question_id: "q-reference", text: "https://linear.app" }],
    });
    expect(sitesOf(second.body)).toEqual([
      { url: "https://stripe.com", intent: "reference" },
      { url: "https://linear.app", intent: "reference" },
    ]);
    expect(h.lookups).toHaveLength(0);
    const team = await pool.query("SELECT count(*)::int AS n FROM brand_configs WHERE team_id = $1", [TEAM]);
    expect(team.rows[0]?.n).toBe(0);
  });

  // AC5
  test("a bare URL asks; My brand starts discovery once, even when the choice is sent twice at once", async () => {
    const h = harness();
    const started = await h.call("POST", "start", { prompt: "A landing page for https://roastery.example" });
    expect(sitesOf(started.body)).toEqual([{ url: "https://roastery.example", intent: "unknown" }]);
    expect(started.body.brand.status).toBe("idle");
    expect(h.lookups).toHaveLength(0);

    const choice = { url: "https://roastery.example", intent: "own" };
    const results = await Promise.all([1, 2, 3, 4].map(() => h.call("POST", "site-intent", choice)));
    expect(results.every((result) => result.status === 200)).toBe(true);
    await flush();
    expect(h.lookups).toHaveLength(1);
    const read = await h.call("GET", "brief");
    expect(read.body.brand.sites[0]).toMatchObject({ intent: "own", chosen: true });
  });

  test("Reference keeps the site as context and never crawls it", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page for https://acme.example" });
    const chosen = await h.call("POST", "site-intent", { url: "https://acme.example", intent: "reference" });
    expect(sitesOf(chosen.body)).toEqual([{ url: "https://acme.example", intent: "reference" }]);
    expect(chosen.body.brand.status).toBe("idle");
    await flush();
    expect(h.lookups).toHaveLength(0);
  });

  // AC6
  test("own and reference links stay separate; several own candidates wait for a choice", async () => {
    const h = harness();
    const started = await h.call("POST", "start", {
      prompt: "Our website is https://roastery.example and I like https://stripe.com",
    });
    expect(sitesOf(started.body)).toEqual([
      { url: "https://roastery.example", intent: "own" },
      { url: "https://stripe.com", intent: "reference" },
    ]);
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://roastery.example"]);

    const two = harness();
    await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
    const ambiguous = await two.call("POST", "start", {
      prompt: "Our site is https://a.example. Our website is https://b.example",
    });
    expect(sitesOf(ambiguous.body)).toEqual([
      { url: "https://a.example", intent: "unknown" },
      { url: "https://b.example", intent: "unknown" },
    ]);
    expect(two.lookups).toHaveLength(0);
    const picked = await two.call("POST", "site-intent", { url: "https://b.example", intent: "own" });
    expect(picked.body.brand.lookup_url).toBe("https://b.example");
    await flush();
    expect(two.lookups.map((lookup) => lookup.url)).toEqual(["https://b.example"]);
  });

  // AC7, AC17
  test("a saved team brand stays active: no lookup, no write, no website question", async () => {
    await pool.query(
      `INSERT INTO brand_configs (team_id, name, palette, logo_urls, tagline)
       VALUES ($1, 'Saved Co', '{"colors":["#111111"]}'::jsonb, '{}'::jsonb, 'Saved.')`,
      [TEAM],
    );
    const h = harness();
    const started = await h.call("POST", "start", { prompt: "Our website is https://other.example. A landing page." });
    expect(started.body.brand).toMatchObject({ status: "saved", lookup_url: null });
    expect(started.body.brand.facts.name).toBe("Saved Co");
    expect(started.body.rounds[0].questions.map((q: { topic: string }) => q.topic)).not.toContain("website");
    const chosen = await h.call("POST", "site-intent", { url: "https://other.example", intent: "own" });
    expect(chosen.body.brand.status).toBe("saved");
    await flush();
    expect(h.lookups).toHaveLength(0);
    const saved = await pool.query("SELECT name FROM brand_configs WHERE team_id = $1", [TEAM]);
    expect(saved.rows.map((row) => row.name)).toEqual(["Saved Co"]);
  });

  test("finding a brand does not save it; confirming saves it once and never overwrites", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "Our website is https://roastery.example" });
    h.lookups[0]?.settle(FOUND);
    await flush();
    const none = await pool.query("SELECT count(*)::int AS n FROM brand_configs WHERE team_id = $1", [TEAM]);
    expect(none.rows[0]?.n).toBe(0);
    expect((await h.call("POST", "confirm")).status).toBe(200);
    expect((await h.call("POST", "confirm")).status).toBe(409);
    const saved = await pool.query("SELECT name FROM brand_configs WHERE team_id = $1", [TEAM]);
    expect(saved.rows.map((row) => row.name)).toEqual(["Roastery"]);
    // The confirmation kept the sites the plan holds.
    expect(sitesOf((await h.call("GET", "brief")).body)).toEqual([{ url: "https://roastery.example", intent: "own" }]);
  });

  // AC8, AC9
  test("pending, found and failure states are stored and never spin forever", async () => {
    for (const reason of ["blocked", "timeout", "error", "no_brand"] as const) {
      await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
      const h = harness();
      const started = await h.call("POST", "start", { prompt: "Our website is https://roastery.example" });
      expect(started.body.brand.status).toBe("looking");
      h.lookups[0]?.settle({ found: false, reason });
      await flush();
      const read = await h.call("GET", "brief");
      expect(read.body.brand).toMatchObject({ status: "not_found", reason, facts: null });
      // Skip stays available while and after the lookup.
      expect((await h.call("POST", "build", { outcome: "skip" })).status).toBe(202);
      await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
    }
  });

  // AC10
  test("reload restores answers, sites, intent and brand without starting work again", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page for https://roastery.example" });
    await h.call("POST", "site-intent", { url: "https://roastery.example", intent: "own" });
    h.lookups[0]?.settle(FOUND);
    await flush();
    const first = await h.call("GET", "brief");
    const reloaded = await harness().call("GET", "brief");
    expect(reloaded.body.brand).toEqual(first.body.brand);
    expect(reloaded.body.brand).toMatchObject({ status: "found", lookup_url: "https://roastery.example" });
    expect(first.body.brand.sites[0]).toMatchObject({ intent: "own", chosen: true });
  });

  // AC11
  test("the same site named again, or on a second device, starts no second lookup", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "Our website is https://roastery.example" });
    await h.call("POST", "start", { prompt: "Our website is https://roastery.example" });
    await h.call("POST", "answer", { round: 1, answers: [{ question_id: "q-goal", text: "Visit roastery.example/" }] });
    await flush();
    expect(h.lookups).toHaveLength(1);
  });

  // AC12
  test("an answer that lost the round check starts no lookup and writes no site", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page" });
    const stale = await h.call("POST", "answer", {
      round: 2,
      answers: [{ question_id: "q-goal", text: "Our website is https://roastery.example" }],
    });
    expect(stale.status).toBe(409);
    await flush();
    expect(h.lookups).toHaveLength(0);
    expect(sitesOf((await h.call("GET", "brief")).body)).toEqual([]);
  });

  // AC13
  test("a late result for site A is ignored after B was selected, and after the build started", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "Pages: https://a.example and https://b.example" });
    await h.call("POST", "site-intent", { url: "https://a.example", intent: "own" });
    await h.call("POST", "site-intent", { url: "https://b.example", intent: "own" });
    await flush();
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://a.example", "https://b.example"]);

    h.lookups[0]?.settle({
      found: true,
      lookup: { facts: { name: "Site A", logoUrl: null, colors: [], tagline: null }, logo: null },
    });
    await flush();
    expect((await h.call("GET", "brief")).body.brand).toMatchObject({ status: "looking", facts: null });

    h.lookups[1]?.settle({
      found: true,
      lookup: { facts: { name: "Site B", logoUrl: null, colors: [], tagline: null }, logo: null },
    });
    await flush();
    expect((await h.call("GET", "brief")).body.brand.facts.name).toBe("Site B");

    // A lookup that finishes after the build started changes nothing.
    await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
    const late = harness();
    await late.call("POST", "start", { prompt: "Our website is https://roastery.example" });
    expect((await late.call("POST", "build", { outcome: "skip" })).status).toBe(202);
    late.lookups[0]?.settle(FOUND);
    await flush();
    expect((await late.call("GET", "brief")).body.brand).toMatchObject({ status: "looking", facts: null });
    expect(late.builds).toHaveLength(1);
  });

  /** A Ready brief whose website answer named `site`, found as "Roastery" when `found`. */
  async function readyWithWebsite(h: Harness, site: string, found: boolean): Promise<void> {
    await h.call("POST", "start", { prompt: "A landing page for my shop" });
    await h.call("POST", "answer", {
      round: 1,
      answers: [
        { question_id: "q-goal", text: "Sell beans" },
        { question_id: "q-website", text: site },
      ],
    });
    if (found) {
      h.lookups[0]?.settle(FOUND);
      await flush();
    }
    const ready = await h.call("POST", "answer", {
      round: 2,
      answers: [{ question_id: "q-audience", text: "Home brewers" }],
    });
    expect(ready.body.status).toBe("ready");
  }

  const adjustWebsite = (h: Harness, site: string) =>
    h.call("POST", "adjust", {
      rounds: [
        {
          round: 1,
          answers: [
            { question_id: "q-goal", text: "Sell beans" },
            { question_id: "q-website", text: site },
          ],
        },
      ],
    });

  test("Adjust answers to another website: the build carries the new site only, never the old site or its brand", async () => {
    const h = harness();
    await readyWithWebsite(h, "https://a-roastery.example", true);
    expect((await h.call("GET", "brief")).body.brand.facts.name).toBe("Roastery");

    const adjusted = await adjustWebsite(h, "https://b-bakery.example");
    expect(adjusted.status).toBe(200);
    expect(sitesOf(adjusted.body)).toEqual([{ url: "https://b-bakery.example", intent: "own" }]);
    expect(adjusted.body.brand).toMatchObject({
      status: "looking",
      facts: null,
      lookup_url: "https://b-bakery.example",
    });
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://a-roastery.example", "https://b-bakery.example"]);

    expect((await h.call("POST", "build", { outcome: "build" })).status).toBe(202);
    const text = h.builds[0]?.content ?? "";
    expect(text).toContain("Client's own website:\n- https://b-bakery.example");
    expect(text).not.toContain("a-roastery.example");
    expect(text).not.toContain("Roastery");
    expect(text).not.toContain("Brand (read from the client's own site)");
  });

  test("a late result for the website an adjustment replaced is dropped; the new site's result lands", async () => {
    const h = harness();
    await readyWithWebsite(h, "https://a-roastery.example", false);
    await adjustWebsite(h, "https://b-bakery.example");
    h.lookups[0]?.settle(FOUND);
    await flush();
    expect((await h.call("GET", "brief")).body.brand).toMatchObject({
      status: "looking",
      facts: null,
      lookup_url: "https://b-bakery.example",
    });
    h.lookups[1]?.settle({
      found: true,
      lookup: { facts: { name: "Bakery", logoUrl: null, colors: [], tagline: null }, logo: null },
    });
    await flush();
    expect((await h.call("GET", "brief")).body.brand.facts.name).toBe("Bakery");

    // An answer that no longer names a site leaves no site and no brand behind.
    const none = await adjustWebsite(h, "I don't have a website yet");
    expect(none.body.brand).toMatchObject({ status: "idle", facts: null, lookup_url: null, sites: [] });
    expect(h.lookups).toHaveLength(2);
  });

  test("with a saved team brand, adjusting the website keeps that brand and looks nothing up", async () => {
    await pool.query(
      `INSERT INTO brand_configs (team_id, name, palette, logo_urls, tagline)
       VALUES ($1, 'Saved Co', '{"colors":["#111111"]}'::jsonb, '{}'::jsonb, 'Saved.')`,
      [TEAM],
    );
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page" });
    await h.call("POST", "answer", {
      round: 1,
      answers: [{ question_id: "q-goal", text: "Our website is https://a.example" }],
    });
    await h.call("POST", "answer", { round: 2, answers: [{ question_id: "q-audience", text: "Home brewers" }] });
    const adjusted = await h.call("POST", "adjust", {
      rounds: [{ round: 1, answers: [{ question_id: "q-goal", text: "Our website is https://b.example" }] }],
    });
    expect(adjusted.body.brand).toMatchObject({ status: "saved", lookup_url: null });
    expect(adjusted.body.brand.facts.name).toBe("Saved Co");
    expect(sitesOf(adjusted.body)).toEqual([{ url: "https://b.example", intent: "own" }]);
    await flush();
    expect(h.lookups).toHaveLength(0);
    expect((await h.call("POST", "build", { outcome: "build" })).status).toBe(202);
    expect(h.builds[0]?.content ?? "").not.toContain("a.example");
  });

  // AC14, AC16
  test("an unresolved URL does not block Build; the brief labels every site and the build goes out once", async () => {
    const h = harness();
    await h.call("POST", "start", {
      prompt: "Our website is https://roastery.example, I like https://stripe.com and see https://mystery.example/x",
    });
    // The lookup is still pending, one URL is unresolved: Build still works.
    // A double-click: one build lands, the other replays or is refused; the turn goes out once.
    const built = await Promise.all([
      h.call("POST", "build", { outcome: "skip" }),
      h.call("POST", "build", { outcome: "skip" }),
    ]);
    expect(built.map((result) => result.status)).toContain(202);
    expect(built.every((result) => [200, 202, 409].includes(result.status))).toBe(true);
    expect(h.builds).toHaveLength(1);
    const text = h.builds[0]?.content ?? "";
    expect(text.startsWith("Our website is https://roastery.example")).toBe(true);
    expect(text).toContain("Client's own website:\n- https://roastery.example");
    expect(text).toContain("Reference sites (inspiration only, not the client's brand):\n- https://stripe.com");
    expect(text).toContain("ownership unknown");
    expect(text).toContain("- https://mystery.example/x");
    expect(text).not.toContain("Brand (read from the client's own site)");
    const replay = await h.call("POST", "build", { outcome: "skip" });
    expect(replay.body.replay).toBe(true);
  });

  // AC15
  test("a URL in the last round starts discovery; the plan is Ready, with no third round; the choice works in Ready", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page" });
    await h.call("POST", "answer", { round: 1, answers: [{ question_id: "q-goal", text: "Sell beans" }] });
    const last = await h.call("POST", "answer", {
      round: 2,
      answers: [
        { question_id: "q-audience", text: "Home brewers" },
        { question_id: "q-sections", text: "Warm. Our website is https://roastery.example" },
      ],
    });
    expect(last.body.status).toBe("ready");
    expect(last.body.rounds).toHaveLength(2);
    expect(last.body.brand.status).toBe("looking");
    expect(h.lookups.map((lookup) => lookup.url)).toEqual(["https://roastery.example"]);

    const ambiguous = harness();
    await pool.query("DELETE FROM task_brief_plans WHERE task_id = $1", [TASK]);
    await ambiguous.call("POST", "start", { prompt: "A landing page" });
    await ambiguous.call("POST", "answer", { round: 1, answers: [{ question_id: "q-goal", text: "Sell beans" }] });
    const ready = await ambiguous.call("POST", "answer", {
      round: 2,
      answers: [
        { question_id: "q-audience", text: "Home brewers" },
        { question_id: "q-sections", text: "Like https://roastery.example but warmer" },
      ],
    });
    expect(ready.body.status).toBe("ready");
    const chosen = await ambiguous.call("POST", "site-intent", {
      url: "https://roastery.example",
      intent: "reference",
    });
    expect(chosen.status).toBe(200);
    expect(sitesOf(chosen.body)).toEqual([{ url: "https://roastery.example", intent: "reference" }]);
  });

  // AC20
  test("with the planner off the choice is refused as the other routes are, and a built plan cannot change", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page for https://roastery.example" });
    await setSwitch(false);
    const off = await h.call("POST", "site-intent", { url: "https://roastery.example", intent: "own" });
    expect(off.body).toEqual({ status: "skipped_disabled", reason: "disabled" });
    await setSwitch(true);
    await h.call("POST", "build", { outcome: "skip" });
    const built = await h.call("POST", "site-intent", { url: "https://roastery.example", intent: "own" });
    expect(built.status).toBe(409);
    expect(h.lookups).toHaveLength(0);
  });

  test("a site the plan never named, a malformed intent and a missing URL are refused", async () => {
    const h = harness();
    await h.call("POST", "start", { prompt: "A landing page for https://roastery.example" });
    expect((await h.call("POST", "site-intent", { url: "https://elsewhere.example", intent: "own" })).status).toBe(400);
    expect((await h.call("POST", "site-intent", { url: "https://roastery.example", intent: "maybe" })).status).toBe(
      400,
    );
    expect((await h.call("POST", "site-intent", { intent: "own" })).status).toBe(400);
    expect((await h.call("POST", "site-intent", { url: "ftp://roastery.example", intent: "own" })).status).toBe(400);
  });
});
