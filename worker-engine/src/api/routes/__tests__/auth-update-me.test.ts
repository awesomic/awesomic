/**
 * Focused tests for PATCH /auth/me.
 *
 * Bodies go through the UI's own `camelToSnake` — the conversion `request()`
 * applies to every plain-object body — so each test sends the exact wire shape
 * the settings page sends. A handler that reads a camelCase key fails here.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/index.ts";
import { camelToSnake } from "../../../../../ui/src/api/case.ts";
import { createAuthHandlers } from "../auth.ts";

const USER = "22222222-2222-4222-8222-222222222222";

function ctx(): AuthContext {
  return {
    userId: USER,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function makePool(handlers: { match: (s: string) => boolean; rows: (params: unknown[]) => unknown[] }[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const run = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    for (const h of handlers) if (h.match(sql)) return { rows: h.rows(params) };
    return { rows: [] };
  };
  return { pool: { query: run } as unknown as PgPool, calls };
}

/** A PATCH carrying `input` exactly as the UI's `updateMeApi(input)` puts it on the wire. */
function patchReq(input: Record<string, unknown>) {
  return new Request("http://x/auth/me", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(camelToSnake(input)),
  });
}

const userRow = {
  id: USER,
  email: "u@example.com",
  name: "u",
  role: "user",
  avatar_url: null,
  profile_public: true,
  agent_model_toggles: { providers: {}, models: {} },
};

describe("PATCH /auth/me — profilePublic", () => {
  test("persists profile_public and returns the updated flag", async () => {
    const { pool, calls } = makePool([
      {
        match: (s) => s.includes("UPDATE users SET") && s.includes("RETURNING"),
        rows: () => [{ ...userRow, profile_public: false }],
      },
    ]);
    const res = await createAuthHandlers(pool).handleUpdateMe(patchReq({ profilePublic: false }), ctx());
    const body = (await res.json()) as { user: { profilePublic: boolean } };
    expect(body.user.profilePublic).toBe(false);

    const update = calls.find((c) => c.sql.includes("UPDATE users SET"));
    expect(update?.sql).toContain("profile_public = $1");
    expect(update?.sql).toContain("RETURNING id, email, name, role, avatar_url, profile_public");
    expect(update?.params).toEqual([false, USER]);
  });

  test("turns the public profile back on", async () => {
    const { pool, calls } = makePool([
      { match: (s) => s.includes("UPDATE users SET"), rows: (params) => [{ ...userRow, profile_public: params[0] }] },
    ]);
    const res = await createAuthHandlers(pool).handleUpdateMe(patchReq({ profilePublic: true }), ctx());
    expect(((await res.json()) as { user: { profilePublic: boolean } }).user.profilePublic).toBe(true);
    expect(calls.find((c) => c.sql.includes("UPDATE users SET"))?.params).toEqual([true, USER]);
  });

  test("rejects a non-boolean profilePublic", async () => {
    const { pool, calls } = makePool([]);
    await expect(
      createAuthHandlers(pool).handleUpdateMe(patchReq({ profilePublic: "yes" }), ctx()),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test("empty patch returns current user incl. profilePublic without an UPDATE", async () => {
    const { pool, calls } = makePool([
      {
        match: (s) => s.includes("SELECT id, email, name, role, avatar_url, profile_public, agent_model_toggles"),
        rows: () => [userRow],
      },
    ]);
    const res = await createAuthHandlers(pool).handleUpdateMe(patchReq({}), ctx());
    const body = (await res.json()) as { user: { profilePublic: boolean } };
    expect(body.user.profilePublic).toBe(true);
    expect(calls.some((c) => c.sql.includes("UPDATE users SET"))).toBe(false);
  });
});

describe("PATCH /auth/me — job_title", () => {
  const row = (jobTitle: string | null) => ({ ...userRow, job_title: jobTitle });

  test("trims and saves the title, and returns it as job_title", async () => {
    const { pool, calls } = makePool([
      { match: (s) => s.includes("UPDATE users SET"), rows: (params) => [row(params[0] as string | null)] },
    ]);
    const res = await createAuthHandlers(pool).handleUpdateMe(patchReq({ jobTitle: "  Brand designer  " }), ctx());
    const body = (await res.json()) as { user: { job_title: string | null } };
    expect(body.user.job_title).toBe("Brand designer");
    const update = calls.find((c) => c.sql.includes("UPDATE users SET"));
    expect(update?.sql).toContain("job_title = $1");
    expect(update?.params[0]).toBe("Brand designer");
  });

  test("a blank title clears it", async () => {
    const { pool, calls } = makePool([
      { match: (s) => s.includes("UPDATE users SET"), rows: (params) => [row(params[0] as string | null)] },
    ]);
    await createAuthHandlers(pool).handleUpdateMe(patchReq({ jobTitle: "   " }), ctx());
    expect(calls.find((c) => c.sql.includes("UPDATE users SET"))?.params[0]).toBeNull();
  });

  test("refuses a title over 80 characters or of the wrong type", async () => {
    const { pool } = makePool([]);
    await expect(
      createAuthHandlers(pool).handleUpdateMe(patchReq({ jobTitle: "x".repeat(81) }), ctx()),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(createAuthHandlers(pool).handleUpdateMe(patchReq({ jobTitle: 7 }), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe("PATCH /auth/me — wire contract", () => {
  test("saves name, title and visibility together in one UPDATE", async () => {
    const { pool, calls } = makePool([{ match: (s) => s.includes("UPDATE users SET"), rows: () => [userRow] }]);
    await createAuthHandlers(pool).handleUpdateMe(
      patchReq({ name: " Ada ", jobTitle: "Designer", profilePublic: false }),
      ctx(),
    );
    const update = calls.find((c) => c.sql.includes("UPDATE users SET"));
    expect(update?.sql).toContain("name = $1, profile_public = $2, job_title = $3");
    expect(update?.params).toEqual(["Ada", false, "Designer", USER]);
  });
});
