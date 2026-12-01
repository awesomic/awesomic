import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { evictRemovedMemberChats, evictRemovedTeamMemberChats } from "@/api/lib/evict-removed-member-chats.ts";
import type { BrowserService } from "@/browser/service-contract.ts";
import { upsertBrowserLogin } from "../logins.ts";
import {
  removeAccountBrowserData,
  removeDeletedProjectBrowserLogins,
  removeMemberBrowserData,
} from "../member-cleanup.ts";
import { PgBrowserStore } from "../store.ts";
import { type BrowserSeed, fakeCleanupService, fixtureCookie, seedBrowserPeople } from "./fixtures.ts";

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

async function share(owner: string, projectId: string, site: string): Promise<void> {
  await upsertBrowserLogin(pool, {
    ownerUserId: owner,
    scopeType: "project",
    scopeId: projectId,
    site,
    cookies: [fixtureCookie("sid", `.${site}`)],
  });
}

async function signedInState(projectId: string, userId: string, site: string): Promise<void> {
  await store.saveState(projectId, userId, {
    cookies: [fixtureCookie("sid", `.${site}`), fixtureCookie("keep", ".example.org")],
    local_storage: [],
    tabs: [],
  });
}

describe.skipIf(!DB_REACHABLE)("browser data when a member leaves", () => {
  test("stops their browser, deletes their session, history and shared logins, and signs the others out", async () => {
    await share(seed.ann, seed.projectId, "github.com");
    await upsertBrowserLogin(pool, {
      ownerUserId: seed.ann,
      scopeType: "user",
      scopeId: seed.ann,
      site: "notion.so",
      cookies: [fixtureCookie("own", ".notion.so")],
    });
    await signedInState(seed.projectId, seed.ann, "github.com");
    await signedInState(seed.projectId, seed.bob, "github.com");
    await signedInState(seed.projectId, seed.cat, "github.com");
    await store.recordVisit(seed.projectId, seed.ann, "https://github.com/", "GitHub");
    await store.recordVisit(seed.projectId, seed.bob, "https://github.com/", "GitHub");
    const { service, calls } = fakeCleanupService();

    await removeMemberBrowserData(pool, service, { projectId: seed.projectId, userId: seed.ann }, store);

    expect(calls).toEqual([
      { op: "stopUserBrowser", input: { projectId: seed.projectId, userId: seed.ann } },
      { op: "forgetSite", input: { projectId: seed.projectId, site: "github.com", keepUserId: seed.ann } },
    ]);
    expect(await store.loadState(seed.projectId, seed.ann)).toBeNull();
    expect(await store.searchHistory(seed.projectId, seed.ann, "", 8)).toEqual([]);
    expect(await store.searchHistory(seed.projectId, seed.bob, "", 8)).toHaveLength(1);
    for (const other of [seed.bob, seed.cat]) {
      expect((await store.loadState(seed.projectId, other))?.cookies.map((c) => c.name)).toEqual(["keep"]);
    }
    const left = await pool.query<{ site: string }>("SELECT site FROM browser_logins WHERE owner_user_id = $1", [
      seed.ann,
    ]);
    expect(left.rows.map((row) => row.site)).toEqual(["notion.so"]);
  });

  test("an unreachable browser does not keep the member's data", async () => {
    await signedInState(seed.projectId, seed.ann, "github.com");
    const { service } = fakeCleanupService({ failStop: true });
    await removeMemberBrowserData(pool, service, { projectId: seed.projectId, userId: seed.ann }, store);
    expect(await store.loadState(seed.projectId, seed.ann)).toBeNull();
  });
});

describe.skipIf(!DB_REACHABLE)("member removal hooks", () => {
  test("removing a project member removes their browser there, with or without a browser service", async () => {
    await share(seed.ann, seed.projectId, "github.com");
    await signedInState(seed.projectId, seed.ann, "github.com");
    await signedInState(seed.projectId, seed.bob, "github.com");
    const { service, calls } = fakeCleanupService();
    const noop = async () => {};
    await evictRemovedMemberChats(pool, { projectId: seed.projectId, userId: seed.ann }, noop, noop, service);
    expect(calls.map((call) => call.op)).toEqual(["stopUserBrowser", "forgetSite"]);
    expect(await store.loadState(seed.projectId, seed.ann)).toBeNull();
    expect((await store.loadState(seed.projectId, seed.bob))?.cookies.map((c) => c.name)).toEqual(["keep"]);

    // No browser service on this worker: the saved rows still go.
    await signedInState(seed.projectId, seed.cat, "github.com");
    await evictRemovedMemberChats(pool, { projectId: seed.projectId, userId: seed.cat }, noop, noop);
    expect(await store.loadState(seed.projectId, seed.cat)).toBeNull();
  });

  test("a sign-out that fails keeps the shared login and fails the removal, so a retry finishes it", async () => {
    await share(seed.ann, seed.projectId, "github.com");
    const failing = {
      async stopUserBrowser() {},
      async forgetSite() {
        throw new Error("vm unreachable");
      },
    } as Pick<BrowserService, "forgetSite" | "stopUserBrowser">;
    const noop = async () => {};
    await expect(
      evictRemovedMemberChats(pool, { projectId: seed.projectId, userId: seed.ann }, noop, noop, failing),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect((await store.loginsForStart(seed.projectId, seed.bob)).map((login) => login.site)).toEqual(["github.com"]);
    await evictRemovedMemberChats(
      pool,
      { projectId: seed.projectId, userId: seed.ann },
      noop,
      noop,
      fakeCleanupService().service,
    );
    expect(await store.loginsForStart(seed.projectId, seed.bob)).toEqual([]);
  });

  test("removing someone from the team removes their browser data in every team project", async () => {
    await signedInState(seed.projectId, seed.ann, "github.com");
    await store.recordVisit(seed.otherProjectId, seed.ann, "https://gitlab.com/", "GitLab");
    const { service, calls } = fakeCleanupService();
    const noop = async () => {};
    await evictRemovedTeamMemberChats(pool, { teamId: seed.teamId, userId: seed.ann }, noop, noop, undefined, service);
    expect(
      calls
        .filter((call) => call.op === "stopUserBrowser")
        .map((call) => call.input.projectId)
        .sort(),
    ).toEqual([seed.projectId, seed.otherProjectId].sort());
    expect(await store.loadState(seed.projectId, seed.ann)).toBeNull();
    expect(await store.searchHistory(seed.otherProjectId, seed.ann, "", 8)).toEqual([]);
  });
});

describe.skipIf(!DB_REACHABLE)("browser data when an account is deleted", () => {
  test("every project's browser stops, every shared login is forgotten by the others, every row goes", async () => {
    await share(seed.ann, seed.projectId, "github.com");
    await share(seed.ann, seed.otherProjectId, "gitlab.com");
    await signedInState(seed.projectId, seed.ann, "github.com");
    await signedInState(seed.otherProjectId, seed.bob, "gitlab.com");
    await store.recordVisit(seed.otherProjectId, seed.ann, "https://gitlab.com/", "GitLab");
    const { service, calls } = fakeCleanupService();

    await removeAccountBrowserData(pool, service, seed.ann, store);

    expect(calls).toContainEqual({ op: "stopUserBrowser", input: { projectId: seed.projectId, userId: seed.ann } });
    expect(calls).toContainEqual({
      op: "forgetSite",
      input: { projectId: seed.otherProjectId, site: "gitlab.com", keepUserId: seed.ann },
    });
    expect((await store.loadState(seed.otherProjectId, seed.bob))?.cookies.map((c) => c.name)).toEqual(["keep"]);
    for (const table of [
      "browser_logins WHERE owner_user_id",
      "browser_profiles WHERE user_id",
      "browser_history WHERE user_id",
    ]) {
      expect((await pool.query(`SELECT 1 FROM ${table} = $1`, [seed.ann])).rowCount).toBe(0);
    }
    // Retried effect: nothing left, nothing fails.
    await removeAccountBrowserData(pool, service, seed.ann, store);
  });
});

describe.skipIf(!DB_REACHABLE)("browser logins of projects an account deletion removed", () => {
  test("logins shared with a deleted project go; those of a project still present stay", async () => {
    await share(seed.ann, seed.projectId, "github.com");
    await share(seed.bob, seed.projectId, "linear.app");
    await share(seed.ann, seed.otherProjectId, "notion.so");
    await pool.query("DELETE FROM projects WHERE id = $1", [seed.projectId]);

    await removeDeletedProjectBrowserLogins(pool, [seed.projectId, seed.otherProjectId]);

    const left = await pool.query<{ site: string }>(
      "SELECT site FROM browser_logins WHERE owner_user_id = ANY($1::uuid[]) ORDER BY site",
      [[seed.ann, seed.bob]],
    );
    expect(left.rows.map((row) => row.site)).toEqual(["notion.so"]);
    await removeDeletedProjectBrowserLogins(pool, []);
  });
});
