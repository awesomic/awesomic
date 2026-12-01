/**
 * GET /auth/me carries the Admin -> Infra Video Studio switch, so the app learns it on the
 * request it already makes at start. Anything but a stored `true` reads as off, and a failed read
 * must never fail the request.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createAuthHandlers } from "../auth.ts";

const USER = "22222222-2222-4222-8222-222222222222";

const ctx: AuthContext = {
  userId: USER,
  email: "u@example.com",
  name: "u",
  userRole: "user",
  sessionToken: "token",
  teamId: null,
  teamName: null,
  teamRole: null,
};

const userRow = {
  id: USER,
  email: "u@example.com",
  name: "u",
  role: "user",
  avatar_url: null,
  profile_public: true,
  agent_model_toggles: { providers: {}, models: {} },
};

type SettingsAnswer = { rows: unknown[] } | Error;

function poolAnswering(settings: SettingsAnswer): PgPool {
  const query = async (sql: string) => {
    if (sql.includes("video_studio_settings")) {
      if (settings instanceof Error) throw settings;
      return settings;
    }
    if (sql.includes("FROM users WHERE id")) return { rows: [userRow] };
    return { rows: [] };
  };
  return { query } as unknown as PgPool;
}

async function me(settings: SettingsAnswer): Promise<Record<string, unknown>> {
  const res = await createAuthHandlers(poolAnswering(settings)).handleGetMe(new Request("http://x/auth/me"), ctx);
  expect(res.status).toBe(200);
  return ((await res.json()) as { user: Record<string, unknown> }).user;
}

const row = (enabled: unknown) => ({
  rows: [{ video_studio_enabled: enabled, updated_by: null, updated_by_name: null, updated_at: null }],
});

describe("GET /auth/me — video_studio_enabled", () => {
  test("is true only when an admin turned it on", async () => {
    expect((await me(row(true))).video_studio_enabled).toBe(true);
  });

  test("is false for the seed, a missing row and a non-boolean value", async () => {
    expect((await me(row(false))).video_studio_enabled).toBe(false);
    expect((await me({ rows: [] })).video_studio_enabled).toBe(false);
    expect((await me(row("true"))).video_studio_enabled).toBe(false);
    expect((await me(row(1))).video_studio_enabled).toBe(false);
  });

  test("a failed read answers false and the request still succeeds", async () => {
    expect((await me(new Error("connection terminated"))).video_studio_enabled).toBe(false);
  });
});
