import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { BrowserState } from "@/browser/service-contract.ts";
import {
  BrowserLoginSharedByOtherError,
  BrowserSiteAlreadySharedError,
  rescopeBrowserLogin,
  upsertBrowserLogin,
} from "../logins.ts";
import { BROWSER_HISTORY_MAX_ROWS, PgBrowserStore } from "../store.ts";
import { type BrowserSeed, fixtureCookie, seedBrowserPeople } from "./fixtures.ts";

const DB_REACHABLE = await isDbReachable();
let savedKey: string | undefined;
let pool: PgPool;
let seed: BrowserSeed;
let store: PgBrowserStore;

beforeEach(async () => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  if (!DB_REACHABLE) return;
  pool = await getTestPool();
  seed = await seedBrowserPeople(pool);
  store = new PgBrowserStore(pool);
});

afterEach(async () => {
  if (DB_REACHABLE) await seed.cleanup();
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

const TAB = { tab_id: "11111111-1111-4111-8111-111111111111", url: "https://github.com/", title: "GitHub" };

describe.skipIf(!DB_REACHABLE)("browser store — sessions", () => {
  test("a saved state reads back for that person only, encrypted at rest", async () => {
    const state: BrowserState = {
      cookies: [fixtureCookie("user_session", ".github.com")],
      local_storage: [{ origin: "https://github.com", items: [["k", "v"]] }],
      tabs: [TAB],
    };
    expect(await store.loadState(seed.projectId, seed.ann)).toBeNull();
    await store.saveState(seed.projectId, seed.ann, state);
    expect(await store.loadState(seed.projectId, seed.ann)).toEqual(state);
    expect(await store.loadState(seed.projectId, seed.bob)).toBeNull();
    expect(await store.loadState(seed.otherProjectId, seed.ann)).toBeNull();

    const raw = await pool.query<{ state_ciphertext: Buffer }>(
      "SELECT state_ciphertext FROM browser_profiles WHERE project_id = $1 AND user_id = $2",
      [seed.projectId, seed.ann],
    );
    expect(raw.rows[0]?.state_ciphertext.includes(Buffer.from("fixture-user_session-value"))).toBe(false);

    // Moved onto another person's row, it does not decrypt: they start fresh.
    await pool.query("INSERT INTO browser_profiles (project_id, user_id, state_ciphertext) VALUES ($1, $2, $3)", [
      seed.projectId,
      seed.bob,
      raw.rows[0]?.state_ciphertext,
    ]);
    expect(await store.loadState(seed.projectId, seed.bob)).toBeNull();
  });

  test("activity marks: the newest across the project's people", async () => {
    expect(await store.lastActiveAt(seed.projectId)).toBeNull();
    await store.touchActive(seed.projectId, seed.ann);
    await pool.query(
      "UPDATE browser_profiles SET last_active_at = NOW() - INTERVAL '1 hour' WHERE project_id = $1 AND user_id = $2",
      [seed.projectId, seed.ann],
    );
    await store.touchActive(seed.projectId, seed.bob);
    const last = await store.lastActiveAt(seed.projectId);
    expect(last).not.toBeNull();
    expect(Date.now() - (last as Date).getTime()).toBeLessThan(60_000);
    expect(await store.lastActiveAt(seed.otherProjectId)).toBeNull();
  });

  test("forgetSiteInState strips the site's cookies and storage and keeps the rest", async () => {
    await store.saveState(seed.projectId, seed.bob, {
      cookies: [fixtureCookie("a", ".github.com"), fixtureCookie("b", "gitlab.com")],
      local_storage: [{ origin: "https://gist.github.com", items: [] }],
      tabs: [TAB],
    });
    await store.forgetSiteInState(seed.projectId, seed.bob, "github.com");
    const after = await store.loadState(seed.projectId, seed.bob);
    expect(after?.cookies.map((c) => c.name)).toEqual(["b"]);
    expect(after?.local_storage).toEqual([]);
    expect(after?.tabs).toEqual([TAB]);
    // No saved state: nothing to do.
    await store.forgetSiteInState(seed.projectId, seed.cat, "github.com");
    expect(await store.loadState(seed.projectId, seed.cat)).toBeNull();
  });
});

describe.skipIf(!DB_REACHABLE)("browser store — history", () => {
  test("redacts URL secrets, bumps a revisit, skips non-web URLs, and is scoped to (person, project)", async () => {
    await store.recordVisit(seed.projectId, seed.ann, "https://example.com/a?access_token=fixture-token&x=1", "A");
    await store.recordVisit(seed.projectId, seed.ann, "https://user:pw@example.com/b", "B");
    await store.recordVisit(seed.projectId, seed.ann, "about:blank", "");
    await store.recordVisit(seed.projectId, seed.ann, "javascript:alert(1)", "");
    await store.recordVisit(seed.projectId, seed.ann, "https://example.com/a?access_token=fixture-token&x=1", "A2");
    await store.recordVisit(seed.projectId, seed.bob, "https://bob.example/", "Bob's page");
    await store.recordVisit(seed.otherProjectId, seed.ann, "https://elsewhere.example/", "Elsewhere");

    const mine = await store.searchHistory(seed.projectId, seed.ann, "", 8);
    expect(mine.map((entry) => entry.title)).toEqual(["A2", "B"]);
    expect(JSON.stringify(mine)).not.toContain("fixture-token");
    expect(JSON.stringify(mine)).not.toContain("pw@");
    expect(await store.searchHistory(seed.projectId, seed.bob, "", 8)).toHaveLength(1);
    expect(await store.searchHistory(seed.projectId, seed.cat, "", 8)).toEqual([]);
  });

  test("search matches url or title case-insensitively, treats % and _ literally, and caps at 8", async () => {
    for (let i = 0; i < 12; i++) {
      await store.recordVisit(seed.projectId, seed.ann, `https://docs.example.com/page-${i}`, `Docs ${i}`);
    }
    await store.recordVisit(seed.projectId, seed.ann, "https://github.com/", "GitHub");
    await store.recordVisit(seed.projectId, seed.ann, "https://x.example/100%_off", "Sale");
    expect(await store.searchHistory(seed.projectId, seed.ann, "DOCS", 50)).toHaveLength(8);
    expect((await store.searchHistory(seed.projectId, seed.ann, "github", 8)).map((e) => e.url)).toEqual([
      "https://github.com/",
    ]);
    expect((await store.searchHistory(seed.projectId, seed.ann, "100%_", 8)).map((e) => e.title)).toEqual(["Sale"]);
    expect(await store.searchHistory(seed.projectId, seed.ann, "%", 8)).toHaveLength(1);
    expect(await store.searchHistory(seed.projectId, seed.ann, "page-1", 2)).toHaveLength(2);

    await store.clearHistory(seed.projectId, seed.ann);
    expect(await store.searchHistory(seed.projectId, seed.ann, "", 8)).toEqual([]);
  });

  test(`keeps the newest ${BROWSER_HISTORY_MAX_ROWS} rows per person and project`, async () => {
    await pool.query(
      `INSERT INTO browser_history (project_id, user_id, url, title, visited_at)
       SELECT $1, $2, 'https://old.example/' || n, 'old', NOW() - (n || ' minutes')::interval
         FROM generate_series(1, $3) AS n`,
      [seed.projectId, seed.ann, BROWSER_HISTORY_MAX_ROWS],
    );
    await store.recordVisit(seed.otherProjectId, seed.ann, "https://other.example/", "other project");
    await store.recordVisit(seed.projectId, seed.ann, "https://new.example/", "new");
    const count = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM browser_history WHERE project_id = $1 AND user_id = $2",
      [seed.projectId, seed.ann],
    );
    expect(Number(count.rows[0]?.count)).toBe(BROWSER_HISTORY_MAX_ROWS);
    const oldest = await pool.query("SELECT 1 FROM browser_history WHERE url = $1 AND user_id = $2", [
      `https://old.example/${BROWSER_HISTORY_MAX_ROWS}`,
      seed.ann,
    ]);
    expect(oldest.rowCount).toBe(0);
    expect((await store.searchHistory(seed.projectId, seed.ann, "", 1))[0]?.url).toBe("https://new.example/");
    expect(await store.searchHistory(seed.otherProjectId, seed.ann, "", 8)).toHaveLength(1);
  });
});

describe.skipIf(!DB_REACHABLE)("browser store — logins", () => {
  test("a browser starts with other members' project logins (tagged shared) and the person's own, shared ones included", async () => {
    const save = (owner: string, scopeType: "user" | "project", scopeId: string, site: string, name: string) =>
      upsertBrowserLogin(pool, {
        ownerUserId: owner,
        scopeType,
        scopeId,
        site,
        cookies: [fixtureCookie(name, `.${site}`)],
      });
    await save(seed.ann, "user", seed.ann, "github.com", "ann-own");
    await save(seed.ann, "project", seed.projectId, "github.com", "ann-shared");
    await save(seed.bob, "project", seed.projectId, "gitlab.com", "bob-shared");
    await save(seed.bob, "user", seed.bob, "notion.so", "bob-own");
    await save(seed.cat, "project", seed.otherProjectId, "figma.com", "cat-elsewhere");

    const forAnn = await store.loginsForStart(seed.projectId, seed.ann);
    expect(forAnn.map((login) => `${login.cookies[0]?.name}:${login.shared}`)).toEqual([
      "bob-shared:true",
      "ann-own:false",
      // Ann's own login shared with the project is hers: applied to her browser untagged.
      "ann-shared:false",
    ]);
    const forBob = await store.loginsForStart(seed.projectId, seed.bob);
    expect(forBob.map((login) => `${login.cookies[0]?.name}:${login.shared}`)).toEqual([
      "ann-shared:true",
      "bob-shared:false",
      "bob-own:false",
    ]);
    const forCat = await store.loginsForStart(seed.projectId, seed.cat);
    expect(forCat.map((login) => login.site).sort()).toEqual(["github.com", "gitlab.com"]);
    expect(forCat[0]?.cookies[0]?.value).toMatch(/^fixture-/);
  });

  test("Save login refuses a copy of another member's shared login for the same site", async () => {
    await upsertBrowserLogin(pool, {
      ownerUserId: seed.ann,
      scopeType: "project",
      scopeId: seed.projectId,
      site: "github.com",
      cookies: [fixtureCookie("ann-shared", ".github.com")],
    });
    expect(await store.sharedLoginOwner(seed.projectId, seed.bob, "github.com")).toEqual({
      owner_user_id: seed.ann,
      owner_name: "Ann",
    });
    // Not for the owner, another site, or another project.
    expect(await store.sharedLoginOwner(seed.projectId, seed.ann, "github.com")).toBeNull();
    expect(await store.sharedLoginOwner(seed.projectId, seed.bob, "gitlab.com")).toBeNull();
    expect(await store.sharedLoginOwner(seed.otherProjectId, seed.bob, "github.com")).toBeNull();
    for (const scope of ["user", "project"] as const) {
      const attempt = store.saveLogin({
        projectId: seed.projectId,
        ownerUserId: seed.bob,
        scope,
        site: "github.com",
        cookies: [fixtureCookie("copied", ".github.com")],
      });
      await expect(attempt).rejects.toBeInstanceOf(BrowserLoginSharedByOtherError);
      await expect(attempt).rejects.toThrow("You're signed in with Ann's shared login. Only Ann can save it.");
    }
    const bobRows = await pool.query("SELECT 1 FROM browser_logins WHERE owner_user_id = $1", [seed.bob]);
    expect(bobRows.rowCount).toBe(0);

    // The owner saves over their own shared login; another site is fine for Bob.
    const own = await store.saveLogin({
      projectId: seed.projectId,
      ownerUserId: seed.ann,
      scope: "project",
      site: "github.com",
      cookies: [fixtureCookie("a", ".github.com"), fixtureCookie("b", ".github.com")],
    });
    expect(own).toMatchObject({
      site: "github.com",
      scope: "project",
      cookie_count: 2,
      is_mine: true,
      owner_name: "Ann",
    });
    const bobs = await store.saveLogin({
      projectId: seed.projectId,
      ownerUserId: seed.bob,
      scope: "user",
      site: "gitlab.com",
      cookies: [fixtureCookie("g", ".gitlab.com")],
    });
    expect(bobs).toMatchObject({ scope: "user", site: "gitlab.com", is_mine: true });
    expect(JSON.stringify(bobs)).not.toContain("fixture-");
  });

  test("a project shares one login per site: another member's share is refused, the owner's own replaces", async () => {
    const shareAs = (owner: string, name: string) =>
      upsertBrowserLogin(pool, {
        ownerUserId: owner,
        scopeType: "project",
        scopeId: seed.projectId,
        site: "github.com",
        cookies: [fixtureCookie(name, ".github.com")],
      });
    const annId = await shareAs(seed.ann, "ann-1");
    const refused = shareAs(seed.bob, "bob");
    await expect(refused).rejects.toBeInstanceOf(BrowserSiteAlreadySharedError);
    await expect(refused).rejects.toThrow(
      "Ann already shares a login for github.com with this project. Ask them to stop sharing it first, or keep yours for Just me.",
    );
    // Save from a tab with scope project goes through the same write.
    expect(await shareAs(seed.ann, "ann-2")).toBe(annId);

    // Bob's own login for the site cannot be moved into the project either; it stays his.
    const bobOwn = await upsertBrowserLogin(pool, {
      ownerUserId: seed.bob,
      scopeType: "user",
      scopeId: seed.bob,
      site: "github.com",
      cookies: [fixtureCookie("bob-own", ".github.com")],
    });
    const bobRow = {
      id: bobOwn,
      scope_type: "user" as const,
      scope_id: seed.bob,
      owner_user_id: seed.bob,
      site: "github.com",
      cookie_count: 1,
    };
    await expect(
      rescopeBrowserLogin(pool, bobRow, { scopeType: "project", scopeId: seed.projectId }),
    ).rejects.toBeInstanceOf(BrowserSiteAlreadySharedError);
    const rows = await pool.query<{ owner: string; scope_type: string }>(
      `SELECT CASE WHEN owner_user_id = $2 THEN 'ann' ELSE 'bob' END AS owner, scope_type
         FROM browser_logins WHERE site = 'github.com' AND owner_user_id = ANY($1::uuid[]) ORDER BY 1, 2`,
      [[seed.ann, seed.bob], seed.ann],
    );
    expect(rows.rows.map((row) => `${row.owner}:${row.scope_type}`)).toEqual(["ann:project", "bob:user"]);
    // Bob starts with Ann's shared cookies only, and his own private login.
    const forBob = await store.loginsForStart(seed.projectId, seed.bob);
    expect(forBob.map((login) => `${login.cookies[0]?.name}:${login.shared}`)).toEqual(["ann-2:true", "bob-own:false"]);
  });

  test("two members sharing the same site at once: one wins, the other gets the plain refusal", async () => {
    // Bob's share is written but not committed when Ann's starts, so Ann's
    // checks see nothing and her INSERT waits on the unique index.
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        `INSERT INTO browser_logins (id, scope_type, scope_id, owner_user_id, site, cookie_count, value_ciphertext)
         VALUES (gen_random_uuid(), 'project', $1, $2, 'github.com', 1, '\\x01'::bytea)`,
        [seed.projectId, seed.bob],
      );
      const ann = upsertBrowserLogin(pool, {
        ownerUserId: seed.ann,
        scopeType: "project",
        scopeId: seed.projectId,
        site: "github.com",
        cookies: [fixtureCookie("ann", ".github.com")],
      });
      ann.catch(() => undefined);
      await Bun.sleep(150);
      await blocker.query("COMMIT");
      await expect(ann).rejects.toThrow(
        "Bob already shares a login for github.com with this project. Ask them to stop sharing it first, or keep yours for Just me.",
      );
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
    const rows = await pool.query("SELECT 1 FROM browser_logins WHERE scope_id = $1 AND site = 'github.com'", [
      seed.projectId,
    ]);
    expect(rows.rowCount).toBe(1);
  });
});
