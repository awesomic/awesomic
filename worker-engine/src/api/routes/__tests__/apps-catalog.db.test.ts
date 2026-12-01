import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, getTestRedis, isDbReachable, isRedisReachable } from "@/__tests__/setup.ts";
import { CURATED_TOOLKITS } from "@/apps/app-catalog-curated.ts";
import { LISTED_CATEGORIES } from "@/apps/app-catalog-overlay.ts";
import { createAppCatalogStore } from "@/apps/app-catalog-store.ts";
import { APP_CATALOG_SYNC_LOCK_KEY, syncAppCatalog } from "@/apps/app-catalog-sync.ts";
import { createComposioClient } from "@/apps/composio-client.ts";
import {
  APP_ORIGIN,
  type AppsHarness,
  createUser,
  locationOf,
  redisForRoutes,
  startAppsHarness,
  TestBrowser,
  type TestUser,
} from "./apps-connect-harness.ts";

const READY = (await isDbReachable()) && (await isRedisReachable());

interface WireApp {
  toolkit: string;
  logo_url: string;
  name: string;
  trust: "verified" | "beta";
  connect_kind: string;
  connects_via: string;
  categories: string[];
  sign_in_label: string | null;
  capabilities: Array<{ label: string }>;
  description: string;
  use_cases: string[];
}
interface CatalogBody {
  enabled: boolean;
  verified: WireApp[];
  presets: unknown[];
  coming_soon: Array<{ toolkit: string; name: string; reason: string }>;
  categories: string[];
  apps: WireApp[];
  total: number;
  next_cursor: string | null;
}

describe.skipIf(!READY)("All apps: the synced catalog, search, Notify me and connecting Beta apps", async () => {
  // Bun still runs a skipped describe's body to collect its tests; connect only when the services are up.
  if (!READY) return;
  const pool = await getTestPool();
  const redis = await redisForRoutes(getTestRedis());
  let harness: AppsHarness;
  const users: TestUser[] = [];
  const user = async (prefix?: string) => {
    const created = await createUser(pool, prefix);
    users.push(created);
    return created;
  };

  async function catalog(query = ""): Promise<CatalogBody> {
    const response = await harness.worker(`${APP_ORIGIN}/api/apps/catalog${query}`);
    expect(response.status).toBe(200);
    return (await response.json()) as CatalogBody;
  }

  async function row(toolkit: string) {
    const result = await pool.query(
      "SELECT trust, connect_kind, connectable, unavailable_reason, auth_scheme, auth_config_id, usage_rank, categories FROM app_catalog WHERE toolkit = $1",
      [toolkit],
    );
    return result.rows[0];
  }

  beforeAll(async () => {
    harness = startAppsHarness(pool, redis);
    // A row from an earlier catalog that Composio no longer lists.
    await pool.query(
      `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind) VALUES ('oldapp_gone', 'Old app', 'u', 'oauth')
       ON CONFLICT (toolkit) DO UPDATE SET connectable = TRUE, unavailable_reason = NULL`,
    );
    const result = await syncAppCatalog({ pool, client: harness.client });
    expect(result.locked).toBe(false);
  });
  afterAll(async () => {
    harness.stop();
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [users.map((u) => u.id)]);
  });

  test("the sync pulls the whole catalog in pages and decides who can connect what", async () => {
    const pages = harness.fake.state.requests.filter((r) => r === "GET /api/v3.1/toolkits");
    // 1,600 toolkits at 1,000 a page, read twice: with retired toolkits and without, since
    // nothing on a retired toolkit says so except which listing it is in.
    expect(pages).toHaveLength(4);
    const counts = await pool.query<{ connectable: boolean; n: number }>(
      "SELECT connectable, COUNT(*)::int AS n FROM app_catalog WHERE synced_at IS NOT NULL GROUP BY connectable",
    );
    const connectable = counts.rows.find((r) => r.connectable)?.n ?? 0;
    expect(connectable).toBeGreaterThan(1200);
    expect(await row("gmail")).toMatchObject({ trust: "verified", connectable: true, usage_rank: 1 });
    expect(await row("stripe")).toMatchObject({
      trust: "beta",
      connect_kind: "api_key",
      auth_scheme: "API_KEY",
      connectable: true,
      categories: ["Finance"],
    });
    expect(await row("linear")).toMatchObject({ connect_kind: "oauth", connectable: true });
    expect(await row("hackernews")).toMatchObject({ connect_kind: "none", connectable: true });
    expect(await row("twitter")).toMatchObject({ connectable: false, unavailable_reason: "coming_soon" });
    expect(await row("quickbooks")).toMatchObject({ connectable: false, unavailable_reason: "byo_oauth_only" });
    expect(await row("jira_server")).toMatchObject({ connectable: false, unavailable_reason: "auth_config_fields" });
    expect(await row("composio_search")).toMatchObject({ connectable: false, unavailable_reason: "instant_tool" });
    expect(await row("googleplus")).toMatchObject({ connectable: false, unavailable_reason: "deprecated" });
    expect(await row("oldapp_gone")).toMatchObject({ connectable: false, unavailable_reason: "removed" });
  });

  test("a later sync never overwrites a stored auth config, and only one worker syncs at a time", async () => {
    await pool.query("UPDATE app_catalog SET auth_config_id = 'ac_stripe_kept' WHERE toolkit = 'stripe'");
    harness.fake.state.toolkits = harness.fake.state.toolkits.map((t) =>
      t.slug === "hackernews" ? { ...t, name: "Hacker News Daily" } : t,
    );
    await syncAppCatalog({ pool, client: harness.client });
    expect(await row("stripe")).toMatchObject({ auth_config_id: "ac_stripe_kept" });
    expect((await pool.query("SELECT name FROM app_catalog WHERE toolkit = 'hackernews'")).rows[0]?.name).toBe(
      "Hacker News Daily",
    );

    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [APP_CATALOG_SYNC_LOCK_KEY]);
      const before = harness.fake.state.requests.length;
      expect((await syncAppCatalog({ pool, client: harness.client })).locked).toBe(true);
      expect(harness.fake.state.requests.length).toBe(before);
    } finally {
      await holder.query("SELECT pg_advisory_unlock($1)", [APP_CATALOG_SYNC_LOCK_KEY]);
      holder.release();
    }
  });

  test("when Composio refuses the sync, the previous catalog stays", async () => {
    const refused = createComposioClient({ apiKey: "wrong-key", baseUrl: harness.fake.url });
    const before = await pool.query("SELECT COUNT(*)::int AS n FROM app_catalog WHERE connectable");
    await expect(syncAppCatalog({ pool, client: refused })).rejects.toThrow();
    const after = await pool.query("SELECT COUNT(*)::int AS n FROM app_catalog WHERE connectable");
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  test("I browse every curated app on one page, in curated order, with no Load more", async () => {
    const first = await catalog();
    expect(first.enabled).toBe(true);
    expect(first.apps.slice(0, 2).map((app) => app.toolkit)).toEqual(["gmail", "outlook"]);
    expect(first.apps[0]?.use_cases.length).toBeGreaterThanOrEqual(3);
    expect(first.next_cursor).toBeNull();
    expect(first.categories).toEqual([...LISTED_CATEGORIES]);
    // Backward compatible: the Verified row, presets and the full coming-soon list are still there.
    expect(first.verified).toHaveLength(16);
    expect(first.coming_soon.map((app) => app.name)).toContain("Threads");
    // Exactly the curated apps, in curated order, less the two the fake can't connect yet (bring-your-own OAuth).
    const order = first.apps.map((app) => app.toolkit);
    expect(order).toEqual(CURATED_TOOLKITS.filter((slug) => slug !== "quickbooks" && slug !== "linkedin_ads"));
    expect(order).toHaveLength(first.total);
    expect(order).toContain("canva");
  });

  test("searching finds the app first, synonyms find what people mean, beta tiles say what agents can do", async () => {
    const stripe = await catalog("?q=stripe");
    expect(stripe.apps[0]).toMatchObject({ toolkit: "stripe", trust: "beta", connect_kind: "api_key" });
    expect(stripe.apps[0]?.capabilities).toEqual([{ label: "Read and act in Stripe" }]);
    expect(stripe.coming_soon).toEqual([]);

    const email = await catalog("?q=email");
    expect(email.apps.slice(0, 3).map((app) => app.toolkit)).toEqual(
      expect.arrayContaining(["gmail", "outlook", "mailchimp"]),
    );

    const crm = await catalog("?q=CRM");
    expect(crm.apps.slice(0, 4).map((app) => app.toolkit)).toEqual(
      expect.arrayContaining(["hubspot", "salesforce", "pipedrive"]),
    );

    // Search covers descriptions and categories too, and spaces in names.
    expect((await catalog("?q=google%20meet")).apps[0]?.toolkit).toBe("googlemeet");
    expect((await catalog("?q=invoices")).apps.map((a) => a.toolkit)).toContain("xero");
    expect((await catalog("?q=100%25")).apps).toEqual([]);
  });

  test("coming-soon apps appear only in search results, with their reason; deprecated ones never", async () => {
    const twitter = await catalog("?q=twitter");
    expect(twitter.apps.map((a) => a.toolkit)).not.toContain("twitter");
    expect(twitter.coming_soon.map((a) => a.name)).toEqual(["X"]);

    const threads = await catalog("?q=threads");
    // Curated lines mention "threads" (Gmail, Slack, Reddit); the Threads app itself is not listed.
    expect(threads.apps.map((a) => a.toolkit)).not.toContain("threads");
    expect(threads.coming_soon[0]?.name).toBe("Threads");

    const quickbooks = await catalog("?q=quickbooks");
    expect(quickbooks.apps).toEqual([]);
    expect(quickbooks.coming_soon).toEqual([
      expect.objectContaining({
        toolkit: "quickbooks",
        reason: "QuickBooks needs our own developer app. We're setting it up.",
      }),
    ]);

    const google = await catalog("?q=google%2B");
    expect(google.apps).toEqual([]);
    expect(google.coming_soon).toEqual([]);
  });

  test("the long tail is not listed, but search finds it by part of its name and connecting still works", async () => {
    const store = createAppCatalogStore(pool);
    expect((await catalog()).apps.map((a) => a.toolkit)).not.toContain("hackernews");
    expect((await catalog("?q=hacker")).apps.map((a) => a.toolkit)).toContain("hackernews");
    expect((await catalog("?q=hackernews")).apps[0]).toMatchObject({
      toolkit: "hackernews",
      description: "Use Hacker News Daily from your chats",
      use_cases: [],
    });
    expect((await catalog("?q=hacker%20news%20daily")).apps[0]?.toolkit).toBe("hackernews");
    expect(await store.identities(["hackernews"])).toEqual([
      { toolkit: "hackernews", name: "Hacker News Daily", logo_url: "/apps/logos/hackernews" },
    ]);
    expect(await store.findForConnect("hackernews")).toMatchObject({ toolkit: "hackernews", connectKind: "none" });

    const figma = (await catalog("?q=figma")).apps[0];
    expect(figma).toMatchObject({ toolkit: "figma", description: "Read your Figma files and catch up on comments" });
    expect(figma?.use_cases.length).toBeGreaterThanOrEqual(3);
    expect((await catalog("?category=Design")).apps.map((a) => a.toolkit)).toEqual([
      "imagegen",
      "templates",
      "video-studio",
      "figma",
      "canva",
    ]);

    // Curated matches come first, then the long tail in Composio's usage order (not alphabetical).
    const desk = (await catalog("?q=desk")).apps.map((a) => a.toolkit);
    const firstTail = desk.findIndex((slug) => !CURATED_TOOLKITS.includes(slug));
    expect(desk.slice(0, firstTail)).toContain("freshdesk");
    expect(desk.slice(firstTail).some((slug) => CURATED_TOOLKITS.includes(slug))).toBe(false);
    expect(desk.slice(firstTail, firstTail + 3)).toEqual(["brightdesk", "clouddesk", "swiftdesk"]);

    // A search can outgrow one page: the count covers the whole match and the next page continues it.
    // The cursor counts catalog rows; our MCP apps (Browser is in Productivity) join page one only.
    const pro = await catalog("?q=pro");
    expect(pro.total).toBeGreaterThan(pro.apps.length);
    expect(pro.next_cursor).toBe(String(pro.apps.filter((app) => app.connects_via !== "mcp").length));
    const next = await catalog(`?q=pro&cursor=${pro.next_cursor}`);
    expect(next.apps.some((app) => pro.apps.some((seen) => seen.toolkit === app.toolkit))).toBe(false);
    // Curated matches lead even when they match only in their copy; in the long tail, name hits
    // ("… Pro") come before more popular apps that match only in their description ("Read projects…").
    const proTail = pro.apps.filter((app) => !CURATED_TOOLKITS.includes(app.toolkit));
    expect(
      pro.apps.slice(0, pro.apps.length - proTail.length).every((app) => CURATED_TOOLKITS.includes(app.toolkit)),
    ).toBe(true);
    expect(proTail.length).toBeGreaterThan(0);
    expect(proTail.filter((app) => !/pro/i.test(`${app.name} ${app.toolkit}`)).map((app) => app.toolkit)).toEqual([]);

    // Filters still narrow a search that reaches the long tail.
    expect((await catalog("?q=hacker&connect_kind=none")).apps.map((a) => a.toolkit)).toContain("hackernews");
    expect((await catalog("?q=hacker&connect_kind=oauth")).apps.map((a) => a.toolkit)).not.toContain("hackernews");
  });

  // Composio's GitHub gave agents API actions but no git, so no commit history: GitHub is ours.
  test("GitHub signs in through Awesomic's GitHub App and Composio can no longer connect it", async () => {
    const store = createAppCatalogStore(pool);
    const github = (await catalog("?q=github")).apps.find((a) => a.toolkit === "github");
    expect(github).toMatchObject({ toolkit: "github", connects_via: "github_app" });
    expect(github?.description).toContain("push");
    expect((await catalog("?q=sentry")).apps.find((a) => a.toolkit === "sentry")?.connects_via).toBe("partner");
    expect(await store.findForConnect("github")).toBe("not_connectable");
    // Sent unfiltered with every page, so Connected keeps GitHub under any category.
    const design = (await catalog("?category=Design")) as unknown as { first_party: WireApp[]; apps: WireApp[] };
    expect(design.apps.map((a) => a.toolkit)).not.toContain("github");
    expect(design.first_party.map((a) => [a.toolkit, a.connects_via])).toContainEqual(["github", "github_app"]);
    expect(await store.findForConnect("sentry")).toMatchObject({ toolkit: "sentry" });
  });

  // Product rule: our apps and the partner's must look and sort the same, so ours are curated rows too.
  test("Awesomic's own apps list among the curated apps, in its order, and only Studio connects them", async () => {
    const store = createAppCatalogStore(pool);
    const ours = ["browser", "ordinal", "imagegen", "templates", "video-studio"];
    const grid = await catalog();
    const listed = grid.apps.map((a) => a.toolkit);
    // Each sits where the curated list puts it, among the partner's rows.
    expect(listed.filter((toolkit) => CURATED_TOOLKITS.includes(toolkit))).toEqual(
      CURATED_TOOLKITS.filter((toolkit) => listed.includes(toolkit)),
    );
    for (const toolkit of ours) expect(listed).toContain(toolkit);
    expect(grid.total).toBe(listed.length);
    expect(grid.apps.find((a) => a.toolkit === "browser")).toMatchObject({
      name: "Browser",
      connects_via: "mcp",
      connect_kind: "none",
      trust: "verified",
      description: "Open web pages, read them and take screenshots for you",
      // Studio ships this logo itself; the partner logo route never serves the slug.
      logo_url: "",
    });
    expect(grid.apps.find((a) => a.toolkit === "ordinal")).toMatchObject({
      connects_via: "mcp",
      connect_kind: "oauth",
    });
    // Category, search and an exact slug (the detail page's lookup) find them like any app.
    expect((await catalog("?category=Social%20media")).apps[0]?.toolkit).toBe("ordinal");
    expect((await catalog("?category=Design&q=image")).apps.map((a) => a.toolkit)).toContain("imagegen");
    expect((await catalog("?category=Finance&q=image")).apps.map((a) => a.toolkit)).not.toContain("imagegen");
    expect((await catalog("?q=templates")).apps[0]?.toolkit).toBe("templates");
    expect((await catalog("?q=video-studio")).apps[0]?.toolkit).toBe("video-studio");
    expect((await catalog("?connect_kind=api_key")).apps.map((a) => a.toolkit)).not.toContain("browser");
    const design = (await catalog("?category=Design")) as unknown as { first_party: WireApp[] };
    expect(design.first_party.map((a) => a.toolkit)).toEqual(expect.arrayContaining(ours));
    for (const toolkit of ours) expect(await store.findForConnect(toolkit)).toBe("not_connectable");
  });

  test("a partner row that shares an Awesomic app's slug never lists, so the slug stays ours", async () => {
    await pool.query(
      `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind, categories) VALUES ('browser', 'Partner Browser', 'u', 'oauth', '{Productivity}')
       ON CONFLICT (toolkit) DO UPDATE SET name = 'Partner Browser', connectable = TRUE, unavailable_reason = NULL`,
    );
    try {
      const found = (await catalog("?q=browser")).apps.filter((a) => a.toolkit === "browser");
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ name: "Browser", connects_via: "mcp" });
    } finally {
      await pool.query("DELETE FROM app_catalog WHERE toolkit = 'browser'");
    }
  });

  test("the sign-in filter and categories narrow the grid; bad filters are refused", async () => {
    const keys = await catalog("?connect_kind=api_key");
    expect(keys.apps.every((a) => a.connect_kind === "api_key")).toBe(true);
    expect(keys.apps.map((a) => a.toolkit)).toContain("stripe");
    const none = await catalog("?connect_kind=none");
    expect(none.apps.map((a) => a.toolkit)).not.toContain("hackernews");
    expect(none.apps.map((a) => a.toolkit)).not.toContain("composio_search");
    const finance = await catalog("?category=Finance&q=stripe");
    expect(finance.apps[0]?.toolkit).toBe("stripe");
    // The long tail is not listed, so its catch-all category browses empty.
    expect((await catalog("?category=More")).total).toBe(0);
    const narrowed = await catalog("?category=Finance&connect_kind=oauth");
    expect(narrowed.total).toBeLessThan((await catalog("?category=Finance")).total);

    for (const bad of ["?category=Nope", "?connect_kind=dcr", "?cursor=-1", "?cursor=abc", `?q=${"x".repeat(101)}`]) {
      expect((await harness.worker(`${APP_ORIGIN}/api/apps/catalog${bad}`)).status).toBe(400);
    }
  });

  test("Notify me counts each person once and shows only the count", async () => {
    const [ana, ben, cleo] = [await user("ana"), await user("ben"), await user("cleo")];
    const tap = (person: TestUser, toolkit: unknown) =>
      harness.api(person, "/apps/interest", { method: "POST", body: { toolkit } });
    expect(await (await tap(ana, "threads")).json()).toEqual({ toolkit: "threads", count: 1, asked: true });
    expect(await (await tap(ana, "threads")).json()).toEqual({ toolkit: "threads", count: 1, asked: true });
    expect(await (await tap(ben, "Threads")).json()).toEqual({ toolkit: "threads", count: 2, asked: true });
    // "Can't find My CRM?" → Notify me records the search itself.
    expect(await (await tap(ben, "My CRM")).json()).toMatchObject({ toolkit: "my_crm", count: 1 });
    expect((await tap(ben, "   ")).status).toBe(400);

    const read = await harness.api(cleo, "/apps/interest?toolkits=threads,twitter,threads");
    expect(await read.json()).toEqual({
      interest: [
        { toolkit: "threads", count: 2, asked: false },
        { toolkit: "twitter", count: 0, asked: false },
      ],
    });
    const anonymous = await harness.worker(`${APP_ORIGIN}/api/apps/interest?toolkits=threads`);
    expect(anonymous.status).toBe(401);
  });

  test("I connect a Beta one-click app, a Beta API-key app and a no-sign-in app", async () => {
    const roman = await user("roman");
    const { response, body } = await harness.startConnect(roman, ["linear", "stripe", "hackernews"]);
    expect(response.status).toBe(201);

    // The no-sign-in app is live at once, with no Composio account behind it.
    const live = await pool.query(
      "SELECT toolkit, status, external_account_id FROM user_app_connections WHERE user_id = $1 AND toolkit = 'hackernews'",
      [roman.id],
    );
    expect(live.rows[0]).toEqual({ toolkit: "hackernews", status: "active", external_account_id: null });

    const browser = new TestBrowser(harness, roman.token);
    const linearLink = await browser.openHandoffAndContinue(String(body.first_url));
    expect(browser.lastPage).not.toContain("Hacker News");
    const stripeLink = locationOf(await browser.decide(linearLink, "allow"));
    const keyForm = await browser.open(stripeLink);
    expect(await keyForm.text()).toContain('name="api_key"');
    const final = locationOf(await browser.decide(stripeLink, "allow", "sk_test_not_a_real_key"));
    expect(final).toBe(`${APP_ORIGIN}/apps/connected?done=hackernews,linear,stripe&failed=&return_to=%2Fapps`);

    const configs = harness.fake.state.authConfigs.filter((c) => ["linear", "stripe"].includes(c.toolkit));
    expect(configs.map((c) => [c.toolkit, c.is_composio_managed, c.auth_scheme]).sort()).toEqual([
      ["linear", true, "OAUTH2"],
      ["stripe", false, "API_KEY"],
    ]);
    const listed = (await (await harness.api(roman, "/apps/connections")).json()) as {
      connections: Array<{ toolkit: string; status: string; trust: string }>;
    };
    expect(listed.connections.map((c) => [c.toolkit, c.status, c.trust]).sort()).toEqual([
      ["hackernews", "active", "beta"],
      ["linear", "active", "beta"],
      ["stripe", "active", "beta"],
    ]);
  });

  test("apps that can't be connected yet are refused at start", async () => {
    const dana = await user("dana");
    for (const [toolkit, error] of [
      ["twitter", "not_connectable"],
      ["quickbooks", "not_connectable"],
      ["googleplus", "not_connectable"],
      ["composio_search", "not_connectable"],
      ["threads", "not_connectable"],
      ["no_such_app", "unknown_toolkit"],
    ] as const) {
      const { response, body } = await harness.startConnect(dana, [toolkit]);
      expect([toolkit, response.status, body.error]).toEqual([toolkit, 400, error]);
    }
  });
});
