import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { BrowserError, type BrowserService } from "@/browser/service-contract.ts";
import { encryptBrowserLogin } from "@/browser-store/crypto.ts";
import { BROWSER_LOGINS_PER_SCOPE_MAX, BROWSER_SITE_ALREADY_SHARED_CODE } from "@/browser-store/logins.ts";
import type { PgPool } from "@/db/pool.ts";
import { BROWSER_LOGIN_LIMIT_CODE, createBrowserLoginHandlers } from "../keychain-browser-logins.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const LOGIN_ID = "44444444-4444-4444-8444-444444444444";
const BASE = "http://worker.test/keychain/browser-logins";
const NOW_S = Math.floor(Date.now() / 1000);

const ctx = { userId: OWNER, teamId: "t", userRole: "user", teamRole: "member" } as AuthContext;

/** A pool holding one project-shared login of OWNER's and `keptSites` user-scope ones; records every write. */
function fakePool(keptSites: number) {
  const writes: string[] = [];
  const pool = {
    async query(sql: string) {
      if (/^\s*(DELETE|UPDATE|INSERT)/i.test(sql)) {
        writes.push(sql);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM browser_logins WHERE id = $1")) {
        return {
          rows: [
            {
              id: LOGIN_ID,
              scope_type: "project",
              scope_id: PROJECT,
              owner_user_id: OWNER,
              site: "github.com",
              cookie_count: 1,
            },
          ],
        };
      }
      if (sql.includes("SELECT site FROM browser_logins")) {
        return { rows: Array.from({ length: keptSites }, (_, i) => ({ site: `kept${i}.example.com` })) };
      }
      if (sql.includes("FROM browser_profiles")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
    async connect() {
      throw new Error("no transaction expected");
    },
  };
  return { pool: pool as unknown as PgPool, writes };
}

function handlersWith(pool: PgPool, forgetSite: BrowserService["forgetSite"]) {
  return createBrowserLoginHandlers({
    pool,
    service: { forgetSite, pushSharedLogin: async () => {} },
    access: { read: async () => {}, edit: async () => {} },
  });
}

const failingSignOut: BrowserService["forgetSite"] = async () => {
  throw new BrowserError("browser_unavailable", "Couldn't sign everyone out of github.com yet — try again.");
};

describe("browser logins: signing everyone out", () => {
  test("deleting a shared login that could not sign everyone out keeps the row and says so plainly", async () => {
    const { pool, writes } = fakePool(0);
    const res = await handlersWith(pool, failingSignOut).remove(
      new Request(`${BASE}/${LOGIN_ID}`, { method: "DELETE" }),
      ctx,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "BrowserError",
      code: "browser_unavailable",
      message: "Couldn't sign everyone out of github.com yet — try again.",
      statusCode: 503,
    });
    expect(writes).toEqual([]);
  });

  test("unsharing a login that could not sign everyone out leaves it shared", async () => {
    const { pool, writes } = fakePool(0);
    const res = await handlersWith(pool, failingSignOut).rescope(
      new Request(`${BASE}/${LOGIN_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "user" }),
      }),
      ctx,
    );
    expect(res.status).toBe(503);
    expect(writes).toEqual([]);
  });

  test("once everyone is signed out, the shared login is deleted", async () => {
    const { pool, writes } = fakePool(0);
    const signedOut: string[] = [];
    const res = await handlersWith(pool, async ({ site }) => {
      signedOut.push(site);
    }).remove(new Request(`${BASE}/${LOGIN_ID}`, { method: "DELETE" }), ctx);
    expect(res.status).toBe(204);
    expect(signedOut).toEqual(["github.com"]);
    expect(writes).toHaveLength(1);
  });
});

describe("browser logins: import limit", () => {
  function cookieFile(sites: number): string {
    return JSON.stringify(
      Array.from({ length: sites }, (_, i) => ({
        domain: `.new-site-${i}.org`,
        expirationDate: NOW_S + 3600,
        name: "sid",
        path: "/",
        secure: true,
        value: "v",
      })),
    );
  }

  test("an import past the per-scope limit is refused before anything is saved", async () => {
    const { pool, writes } = fakePool(BROWSER_LOGINS_PER_SCOPE_MAX - 2);
    const res = await handlersWith(pool, async () => {}).importFile(
      new Request(`${BASE}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: cookieFile(3), scope: "user" }),
      }),
      ctx,
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe(BROWSER_LOGIN_LIMIT_CODE);
    expect(body.message).toBe(
      `You can keep up to ${BROWSER_LOGINS_PER_SCOPE_MAX} site logins for yourself, and this import would make ${BROWSER_LOGINS_PER_SCOPE_MAX + 1}. Delete some logins or import a file with fewer sites.`,
    );
    expect(writes).toEqual([]);
  });

  test("moving a login into a scope that is already full is refused before anyone is signed out", async () => {
    const { pool, writes } = fakePool(BROWSER_LOGINS_PER_SCOPE_MAX);
    const signedOut: string[] = [];
    const res = await handlersWith(pool, async ({ site }) => {
      signedOut.push(site);
    }).rescope(
      new Request(`${BASE}/${LOGIN_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "user" }),
      }),
      ctx,
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe(BROWSER_LOGIN_LIMIT_CODE);
    expect(body.message).toBe(
      `You can keep up to ${BROWSER_LOGINS_PER_SCOPE_MAX} site logins for yourself, and moving this one would make ${BROWSER_LOGINS_PER_SCOPE_MAX + 1}. Delete some logins there first.`,
    );
    expect(signedOut).toEqual([]);
    expect(writes).toEqual([]);
  });
});

describe("browser logins: one shared login per site and project", () => {
  const ADA = "33333333-3333-4333-8333-333333333333";
  const ALREADY_SHARED =
    "Ada already shares a login for github.com with this project. Ask them to stop sharing it first, or keep yours for Just me.";
  let savedKey: string | undefined;

  beforeEach(() => {
    savedKey = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
    else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
  });

  /**
   * OWNER keeps github.com for themselves. `sharedBefore`: Ada already shares
   * github.com with PROJECT when the request starts. `raceOnInsert`: nobody
   * does at the checks, but Ada's share commits first, so the INSERT hits the
   * unique index. Records the statements of the pool and of the transaction.
   */
  function sharingPool(opts: { sharedBefore: boolean; raceOnInsert: boolean }) {
    const log: string[] = [];
    let adaCommitted = opts.sharedBefore;
    const own = { id: LOGIN_ID, scope_type: "user", scope_id: OWNER, owner_user_id: OWNER, site: "github.com" };
    const sealed = encryptBrowserLogin(
      { id: LOGIN_ID, scopeType: "user", scopeId: OWNER, site: "github.com" },
      Buffer.from(JSON.stringify([{ name: "sid", value: "v", domain: ".github.com", path: "/" }]), "utf8"),
    );
    const answer = async (sql: string) => {
      const verb = sql.trim().split(/\s+/)[0]?.toUpperCase() ?? "";
      if (["BEGIN", "COMMIT", "ROLLBACK", "DELETE", "UPDATE", "INSERT"].includes(verb)) log.push(verb);
      if (verb === "INSERT" && opts.raceOnInsert) {
        adaCommitted = true;
        throw Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "23505",
          constraint: "browser_logins_project_site_key",
        });
      }
      if (["BEGIN", "COMMIT", "ROLLBACK", "DELETE", "UPDATE", "INSERT"].includes(verb))
        return { rows: [], rowCount: 1 };
      if (sql.includes("l.site = ANY")) {
        return { rows: adaCommitted ? [{ site: "github.com", owner_name: "Ada" }] : [] };
      }
      if (sql.includes("l.owner_user_id <> $3")) {
        return { rows: adaCommitted ? [{ owner_user_id: ADA, owner_name: "Ada" }] : [] };
      }
      if (sql.includes("SELECT value_ciphertext")) return { rows: [{ value_ciphertext: sealed }] };
      if (sql.includes("FROM browser_logins WHERE id = $1")) return { rows: [{ ...own, cookie_count: 1 }] };
      if (sql.includes("SELECT site FROM browser_logins")) return { rows: [] };
      if (sql.includes("FOR UPDATE")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    };
    const pool = {
      query: answer,
      async connect() {
        return { query: answer, release() {} };
      },
    };
    return { pool: pool as unknown as PgPool, log };
  }

  function handlersFor(pool: PgPool) {
    const calls: string[] = [];
    const handlers = createBrowserLoginHandlers({
      pool,
      service: {
        forgetSite: async () => {
          calls.push("forgetSite");
        },
        pushSharedLogin: async () => {
          calls.push("pushSharedLogin");
        },
      },
      access: { read: async () => {}, edit: async () => {} },
    });
    return { handlers, calls };
  }

  const importIntoProject = () =>
    new Request(`${BASE}/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: JSON.stringify([
          { domain: ".github.com", expirationDate: NOW_S + 3600, name: "sid", path: "/", secure: true, value: "v" },
        ]),
        scope: "project",
        project_id: PROJECT,
      }),
    });

  const shareOwnLogin = () =>
    new Request(`${BASE}/${LOGIN_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "project", project_id: PROJECT }),
    });

  async function expectAlreadyShared(res: Response) {
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "BrowserLoginError",
      code: BROWSER_SITE_ALREADY_SHARED_CODE,
      message: ALREADY_SHARED,
      statusCode: 409,
    });
  }

  test("importing a site another member already shares is refused before anything is written", async () => {
    const { pool, log } = sharingPool({ sharedBefore: true, raceOnInsert: false });
    const { handlers, calls } = handlersFor(pool);
    await expectAlreadyShared(await handlers.importFile(importIntoProject(), ctx));
    expect(log).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("sharing an own login for a site another member already shares is refused before anyone is signed out", async () => {
    const { pool, log } = sharingPool({ sharedBefore: true, raceOnInsert: false });
    const { handlers, calls } = handlersFor(pool);
    await expectAlreadyShared(await handlers.rescope(shareOwnLogin(), ctx));
    expect(log).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("an import that loses a race to another member's share answers 409, not 500, and keeps nothing", async () => {
    const { pool, log } = sharingPool({ sharedBefore: false, raceOnInsert: true });
    const { handlers, calls } = handlersFor(pool);
    await expectAlreadyShared(await handlers.importFile(importIntoProject(), ctx));
    expect(log).toEqual(["BEGIN", "INSERT", "ROLLBACK"]);
    expect(calls).toEqual([]);
  });

  test("a share of an own login that loses the race rolls the move back and answers 409", async () => {
    const { pool, log } = sharingPool({ sharedBefore: false, raceOnInsert: true });
    const { handlers, calls } = handlersFor(pool);
    await expectAlreadyShared(await handlers.rescope(shareOwnLogin(), ctx));
    // The own row's DELETE is undone with the failed INSERT.
    expect(log).toEqual(["BEGIN", "DELETE", "INSERT", "ROLLBACK"]);
    expect(calls).toEqual([]);
  });
});
