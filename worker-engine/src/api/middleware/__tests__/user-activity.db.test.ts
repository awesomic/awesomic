/**
 * The daily-activity upsert against real PostgreSQL (several workers write the same row), and
 * the retention pass leaving both access ledgers alone.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { runApiRetentionPass } from "@/api/retention-service.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { USER_DAILY_ACTIVITY_UPSERT_SQL } from "../user-activity.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("user_daily_activity writes", () => {
  const created: string[] = [];

  afterAll(async () => {
    const pool = await getTestPool();
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [created]);
  });

  async function seedUser(): Promise<string> {
    const pool = await getTestPool();
    const row = await pool.query<{ id: string }>(
      "INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Activity') RETURNING id",
      [`user-activity-${randomUUID()}@example.com`],
    );
    created.push(row.rows[0]!.id);
    return row.rows[0]!.id;
  }

  test("concurrent first writes make one row, and first/last seen only widen", async () => {
    const pool = await getTestPool();
    const userId = await seedUser();
    const write = (at: string) => pool.query(USER_DAILY_ACTIVITY_UPSERT_SQL, [userId, null, at]);

    await Promise.all([write("2026-10-23T12:00:00Z"), write("2026-10-23T09:00:00Z")]);
    await write("2026-10-23T10:30:00Z"); // out of order: inside the known range, changes nothing

    const rows = await pool.query<{ day: string; first_seen_at: Date; last_seen_at: Date }>(
      "SELECT day::text AS day, first_seen_at, last_seen_at FROM user_daily_activity WHERE user_id = $1",
      [userId],
    );
    expect(rows.rows.map((row) => [row.day, row.first_seen_at.toISOString(), row.last_seen_at.toISOString()])).toEqual([
      ["2026-10-23", "2026-10-23T09:00:00.000Z", "2026-10-23T12:00:00.000Z"],
    ]);
  });

  test("the retention pass leaves both tables alone", async () => {
    const pool = await getTestPool();
    const userId = await seedUser();
    await pool.query(
      `INSERT INTO user_sign_ins (user_id, method, signed_in_at) VALUES ($1, 'password', NOW() - INTERVAL '400 days')`,
      [userId],
    );
    await pool.query(
      `INSERT INTO user_daily_activity (user_id, day, first_seen_at, last_seen_at)
       VALUES ($1, (NOW() - INTERVAL '400 days')::date, NOW() - INTERVAL '400 days', NOW() - INTERVAL '400 days')`,
      [userId],
    );

    await runApiRetentionPass(pool, { kind: "local" } as unknown as StorageDriver);

    const counts = await pool.query(
      `SELECT (SELECT count(*)::int FROM user_sign_ins WHERE user_id = $1) AS sign_ins,
              (SELECT count(*)::int FROM user_daily_activity WHERE user_id = $1) AS days`,
      [userId],
    );
    expect(counts.rows).toEqual([{ sign_ins: 1, days: 1 }]);
  });
});
