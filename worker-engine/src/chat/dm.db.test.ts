import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createDirectChat, dmKey } from "./dm.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const team = randomUUID(),
  a = randomUUID(),
  b = randomUUID(),
  x = randomUUID();
const ctx = (u: string): AuthContext => ({
  userId: u,
  email: `${u}@x`,
  name: "x",
  userRole: "user",
  sessionToken: "t",
  teamId: team,
  teamName: "x",
  teamRole: "member",
});

describe.skipIf(!DB_AVAILABLE)("dm (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'dm', $1::text)", [team]);
    for (const u of [a, b, x]) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'x',$3)", [u, `${u}@x`, team]);
    }
    await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')", [
      team,
      a,
      b,
    ]);
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM memberships WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[a, b, x]]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.end();
  });
  describe("dm", () => {
    test("canonical key and idempotent pair", async () => {
      expect(dmKey(b, a)).toBe([a, b].sort().join(":"));
      const [one, two] = await Promise.all([createDirectChat(pool, ctx(a), b), createDirectChat(pool, ctx(b), a)]);
      expect(one.chat.id).toBe(two.chat.id);
      expect([one.created, two.created].filter(Boolean)).toHaveLength(1);
    });
    test("disconnected peer denied", async () => {
      await expect(createDirectChat(pool, ctx(a), x)).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
