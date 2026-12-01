import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { type BrowserSeed, fakeCleanupService, seedBrowserPeople } from "@/browser-store/__tests__/fixtures.ts";
import { PgBrowserStore } from "@/browser-store/store.ts";
import { NotFoundError, ValidationError } from "@/shared/index.ts";
import { BROWSER_SITE_UNCLEAR_CODE, BROWSER_SITE_UNCLEAR_MESSAGE } from "../browser.ts";
import { buildBrowserLoginRouteEntries, createBrowserLoginHandlers } from "../keychain-browser-logins.ts";

const DB_REACHABLE = await isDbReachable();
const SECRET = "fixture-cookie-secret-91ab";
const NOW_S = Math.floor(Date.now() / 1000);

let savedKey: string | undefined;
let pool: PgPool;
let seed: BrowserSeed;

beforeEach(async () => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  if (!DB_REACHABLE) return;
  pool = await getTestPool();
  seed = await seedBrowserPeople(pool);
});

afterEach(async () => {
  if (DB_REACHABLE) await seed.cleanup();
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

function ctx(userId: string): AuthContext {
  return {
    userId,
    email: `${userId}@test.local`,
    name: "Member",
    userRole: "user",
    sessionToken: "session",
    teamId: seed.teamId,
    teamName: "Team",
    teamRole: "member",
  };
}

/** Ann and Bob edit the project; Cat only reads it; nobody but Ann can see the other project. */
function setup() {
  const fake = fakeCleanupService();
  const editors = new Set([seed.ann, seed.bob]);
  const readers = new Set([seed.ann, seed.bob, seed.cat]);
  const handlers = createBrowserLoginHandlers({
    pool,
    service: fake.service,
    access: {
      async read(_pool, projectId, c) {
        if (projectId !== seed.projectId || !readers.has(c.userId)) throw new NotFoundError("project", "not_found");
      },
      async edit(_pool, projectId, c) {
        if (projectId !== seed.projectId || !editors.has(c.userId)) throw new NotFoundError("project", "not_found");
      },
    },
  });
  return { handlers, calls: fake.calls };
}

const BASE = "http://worker.test/keychain/browser-logins";

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function cookieFile(rows: Array<Record<string, unknown>>): string {
  return JSON.stringify(
    rows.map((row) => ({
      domain: ".github.com",
      expirationDate: NOW_S + 3600,
      httpOnly: true,
      name: "user_session",
      path: "/",
      sameSite: "lax",
      secure: true,
      value: SECRET,
      ...row,
    })),
  );
}

async function importAs(
  handlers: ReturnType<typeof setup>["handlers"],
  userId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return handlers.importFile(jsonRequest(`${BASE}/import`, "POST", body), ctx(userId));
}

describe.skipIf(!DB_REACHABLE)("Keychain browser logins routes", () => {
  test("a login whose site the suffix list cannot tell is kept privately but never shared", async () => {
    const { handlers, calls } = setup();
    const unclear = cookieFile([{ domain: ".bbc.co.xx" }]);
    const shared = await importAs(handlers, seed.ann, {
      content: unclear,
      scope: "project",
      project_id: seed.projectId,
    });
    expect(shared.status).toBe(422);
    expect(await shared.json()).toMatchObject({
      code: BROWSER_SITE_UNCLEAR_CODE,
      message: BROWSER_SITE_UNCLEAR_MESSAGE,
    });
    const own = await importAs(handlers, seed.ann, { content: unclear });
    expect(own.status).toBe(200);
    const id = (await own.json()).logins[0].id as string;
    const rescoped = await handlers.rescope(
      jsonRequest(`${BASE}/${id}`, "PATCH", { scope: "project", project_id: seed.projectId }),
      ctx(seed.ann),
    );
    expect(rescoped.status).toBe(422);
    const rows = await pool.query<{ scope_type: string }>(
      "SELECT scope_type FROM browser_logins WHERE owner_user_id = $1",
      [seed.ann],
    );
    expect(rows.rows.map((row) => row.scope_type)).toEqual(["user"]);
    expect(calls.filter((call) => call.op === "pushSharedLogin")).toEqual([]);
  });

  test("import groups by site, skips Google sign-in cookies, and never echoes a value", async () => {
    const { handlers } = setup();
    const response = await importAs(handlers, seed.ann, {
      content: cookieFile([
        {},
        { name: "SID", domain: ".google.com" },
        { name: "theme", domain: "gitlab.com", hostOnly: true },
      ]),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ imported_cookies: 2, google_skipped: 1, expired_skipped: 0 });
    expect(body.logins.map((l: { site: string; scope: string }) => `${l.site}:${l.scope}`)).toEqual([
      "github.com:user",
      "gitlab.com:user",
    ]);
  });

  test("a malformed file is refused with its row number and no cookie text", async () => {
    const { handlers } = setup();
    const response = await importAs(handlers, seed.ann, {
      content: cookieFile([{}, { name: "bad name", value: SECRET }]),
    });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("bad name");
    expect(JSON.parse(text)).toMatchObject({
      code: "invalid_name",
      row: 2,
      message: "Row 2: the cookie name isn't valid.",
    });
    const rows = await pool.query("SELECT 1 FROM browser_logins WHERE owner_user_id = $1", [seed.ann]);
    expect(rows.rowCount).toBe(0);
  });

  test("sharing into a project needs edit access there; a reader or outsider gets 404", async () => {
    const { handlers } = setup();
    const content = cookieFile([{}]);
    await expect(
      importAs(handlers, seed.cat, { content, scope: "project", project_id: seed.projectId }),
    ).rejects.toThrow(NotFoundError);
    await expect(
      importAs(handlers, seed.ann, { content, scope: "project", project_id: seed.otherProjectId }),
    ).rejects.toThrow(NotFoundError);
    await expect(importAs(handlers, seed.ann, { content, scope: "project" })).rejects.toThrow(ValidationError);
    await expect(importAs(handlers, seed.ann, { content, scope: "team" })).rejects.toThrow(ValidationError);
    const ok = await importAs(handlers, seed.ann, { content, scope: "project", project_id: seed.projectId });
    expect((await ok.json()).logins[0]).toMatchObject({ scope: "project", site: "github.com", owner_name: "Ann" });
  });

  test("list: own logins everywhere, plus what is shared with a readable project; never another's private login", async () => {
    const { handlers } = setup();
    await importAs(handlers, seed.ann, { content: cookieFile([{}]) });
    await importAs(handlers, seed.ann, {
      content: cookieFile([{ domain: "gitlab.com", hostOnly: true }]),
      scope: "project",
      project_id: seed.projectId,
    });
    await importAs(handlers, seed.bob, { content: cookieFile([{ domain: ".notion.so" }]) });

    const list = async (userId: string, projectId?: string) => {
      const url = projectId ? `${BASE}?project_id=${projectId}` : BASE;
      const body = await (await handlers.list(new Request(url), ctx(userId))).json();
      return body.logins.map((l: { site: string; is_mine: boolean }) => `${l.site}:${l.is_mine ? "mine" : "theirs"}`);
    };
    expect(await list(seed.ann)).toEqual(["github.com:mine", "gitlab.com:mine"]);
    expect(await list(seed.cat, seed.projectId)).toEqual(["gitlab.com:theirs"]);
    expect(await list(seed.bob, seed.projectId)).toEqual(["gitlab.com:theirs", "notion.so:mine"]);
    await expect(list(seed.cat, seed.otherProjectId)).rejects.toThrow(NotFoundError);
    // The Keychain page (no project): teammates' logins shared with projects the person reads.
    expect(await list(seed.cat)).toEqual(["gitlab.com:theirs"]);
    expect(await list(seed.bob)).toEqual(["gitlab.com:theirs", "notion.so:mine"]);
  });

  test("unsharing or deleting a shared login signs the other members out; only the owner may", async () => {
    const { handlers, calls: allCalls } = setup();
    const forgets = () => allCalls.filter((call) => call.op === "forgetSite");
    const store = new PgBrowserStore(pool);
    const imported = await importAs(handlers, seed.ann, {
      content: cookieFile([{}]),
      scope: "project",
      project_id: seed.projectId,
    });
    const loginId = (await imported.json()).logins[0].id as string;
    for (const userId of [seed.ann, seed.bob]) {
      await store.saveState(seed.projectId, userId, {
        cookies: [
          { name: "user_session", value: SECRET, domain: ".github.com", path: "/", httpOnly: true, secure: true },
        ],
        local_storage: [],
        tabs: [],
      });
    }

    // Bob can see it but not change it.
    await expect(
      handlers.rescope(jsonRequest(`${BASE}/${loginId}`, "PATCH", { scope: "user" }), ctx(seed.bob)),
    ).rejects.toThrow(NotFoundError);
    await expect(
      handlers.remove(new Request(`${BASE}/${loginId}`, { method: "DELETE" }), ctx(seed.bob)),
    ).rejects.toThrow(NotFoundError);
    expect(forgets()).toEqual([]);

    const unshared = await handlers.rescope(
      jsonRequest(`${BASE}/${loginId}`, "PATCH", { scope: "user" }),
      ctx(seed.ann),
    );
    const login = (await unshared.json()).login;
    expect(login).toMatchObject({ scope: "user", site: "github.com", is_mine: true });
    expect(forgets()).toEqual([
      { op: "forgetSite", input: { projectId: seed.projectId, site: "github.com", keepUserId: seed.ann } },
    ]);
    expect((await store.loadState(seed.projectId, seed.bob))?.cookies).toEqual([]);
    expect((await store.loadState(seed.projectId, seed.ann))?.cookies).toHaveLength(1);
    // The moved login still decrypts under its new scope.
    expect((await store.loginsForStart(seed.projectId, seed.ann))[0]?.cookies[0]?.value).toBe(SECRET);

    // Share again, then delete: the others are signed out once more.
    const reshared = await handlers.rescope(
      jsonRequest(`${BASE}/${login.id}`, "PATCH", { scope: "project", project_id: seed.projectId }),
      ctx(seed.ann),
    );
    const sharedId = (await reshared.json()).login.id as string;
    expect(forgets()).toHaveLength(1);
    expect((await store.loginsForStart(seed.projectId, seed.bob)).map((l) => l.site)).toEqual(["github.com"]);
    const deleted = await handlers.remove(new Request(`${BASE}/${sharedId}`, { method: "DELETE" }), ctx(seed.ann));
    expect(deleted.status).toBe(204);
    expect(forgets()).toHaveLength(2);
    expect(await store.loginsForStart(seed.projectId, seed.bob)).toEqual([]);

    // Deleting a private login touches no one else.
    const own = await importAs(handlers, seed.bob, { content: cookieFile([{ domain: ".notion.so" }]) });
    const ownId = (await own.json()).logins[0].id as string;
    await handlers.remove(new Request(`${BASE}/${ownId}`, { method: "DELETE" }), ctx(seed.bob));
    expect(forgets()).toHaveLength(2);
  });

  test("sharing a login (import into the project or change of scope) pushes it to the others' running browsers", async () => {
    const { handlers, calls } = setup();
    const pushes = () =>
      calls
        .filter((call) => call.op === "pushSharedLogin")
        .map((call) => {
          const input = call.input as {
            projectId: string;
            ownerUserId: string;
            login: { site: string; shared: boolean; cookies: Array<{ value: string }> };
          };
          return `${input.projectId === seed.projectId ? "project" : "?"}:${input.ownerUserId === seed.ann ? "ann" : "?"}:${input.login.site}:${input.login.shared}:${input.login.cookies[0]?.value === SECRET}`;
        });

    // A private import pushes nothing.
    const own = await importAs(handlers, seed.ann, { content: cookieFile([{}]) });
    expect(pushes()).toEqual([]);

    // Sharing it pushes the decrypted login, owned by Ann, to the project.
    const ownId = (await own.json()).logins[0].id as string;
    await handlers.rescope(
      jsonRequest(`${BASE}/${ownId}`, "PATCH", { scope: "project", project_id: seed.projectId }),
      ctx(seed.ann),
    );
    expect(pushes()).toEqual(["project:ann:github.com:true:true"]);

    // An import straight into the project pushes each site.
    await importAs(handlers, seed.ann, {
      content: cookieFile([{ domain: "gitlab.com", hostOnly: true }]),
      scope: "project",
      project_id: seed.projectId,
    });
    expect(pushes()).toEqual(["project:ann:github.com:true:true", "project:ann:gitlab.com:true:true"]);
  });

  test("a project shares one login per site: another member's import or share of it is refused by name", async () => {
    const { handlers, calls } = setup();
    const content = cookieFile([{}]);
    const already =
      "Ann already shares a login for github.com with this project. Ask them to stop sharing it first, or keep yours for Just me.";
    const annShare = await importAs(handlers, seed.ann, { content, scope: "project", project_id: seed.projectId });
    expect(annShare.status).toBe(200);
    const pushesBefore = calls.length;

    // Bob imports a file with github.com (and gitlab.com) into the project: nothing is saved.
    const bobImport = await importAs(handlers, seed.bob, {
      content: cookieFile([{}, { domain: "gitlab.com", hostOnly: true }]),
      scope: "project",
      project_id: seed.projectId,
    });
    expect(bobImport.status).toBe(409);
    expect(await bobImport.json()).toMatchObject({ code: "browser_site_already_shared", message: already });
    expect((await pool.query("SELECT 1 FROM browser_logins WHERE owner_user_id = $1", [seed.bob])).rowCount).toBe(0);

    // Bob keeps his own for Just me; moving it into the project is refused and it stays his.
    const own = await importAs(handlers, seed.bob, { content });
    expect(own.status).toBe(200);
    const ownId = (await own.json()).logins[0].id as string;
    const moved = await handlers.rescope(
      jsonRequest(`${BASE}/${ownId}`, "PATCH", { scope: "project", project_id: seed.projectId }),
      ctx(seed.bob),
    );
    expect(moved.status).toBe(409);
    expect(await moved.json()).toMatchObject({ code: "browser_site_already_shared", message: already });
    const bobRows = await pool.query<{ id: string; scope_type: string }>(
      "SELECT id::text, scope_type FROM browser_logins WHERE owner_user_id = $1",
      [seed.bob],
    );
    expect(bobRows.rows).toEqual([{ id: ownId, scope_type: "user" }]);
    expect(calls.length).toBe(pushesBefore);

    // Ann re-sharing her own replaces it, still one shared row for the site.
    const again = await importAs(handlers, seed.ann, { content, scope: "project", project_id: seed.projectId });
    expect(again.status).toBe(200);
    const shared = await pool.query("SELECT 1 FROM browser_logins WHERE scope_type = 'project' AND scope_id = $1", [
      seed.projectId,
    ]);
    expect(shared.rowCount).toBe(1);
  });

  test("route entries mount list, import, change and delete behind auth", () => {
    const entries = buildBrowserLoginRouteEntries({ pool, service: fakeCleanupService().service });
    expect(entries.map((entry) => `${entry.method} ${entry.path} ${entry.access}`)).toEqual([
      "GET /keychain/browser-logins auth",
      "POST /keychain/browser-logins/import auth",
      "PATCH /keychain/browser-logins/:id(uuid) auth",
      "DELETE /keychain/browser-logins/:id(uuid) auth",
    ]);
  });
});
