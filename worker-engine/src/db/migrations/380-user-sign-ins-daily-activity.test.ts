import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const { Pool } = pg;

const SQL = await Bun.file("src/db/migrations/380-user-sign-ins-daily-activity.sql").text();
const DOWN_SQL = await Bun.file("src/db/migrations/380-user-sign-ins-daily-activity.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("migration 380 — user sign-ins and daily activity", () => {
  test.skipIf(!DB_REACHABLE)(
    "enforces the method enum, the impersonation rule, one row per user and day, cascades, and down",
    async () => {
      const admin = await getTestPool();
      const schema = `user_activity_380_${randomUUID().replaceAll("-", "")}`;
      const connectionString =
        process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
      await admin.query(`CREATE SCHEMA ${schema}`);
      const isolated = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
      const userId = randomUUID();
      const adminId = randomUUID();
      const teamId = randomUUID();

      try {
        await isolated.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await isolated.query("CREATE TABLE teams (id UUID PRIMARY KEY)");
        await isolated.query("INSERT INTO users (id) VALUES ($1), ($2)", [userId, adminId]);
        await isolated.query("INSERT INTO teams (id) VALUES ($1)", [teamId]);
        await isolated.query(SQL);
        await isolated.query(SQL); // replay-safe

        const signIn = (method: string, impersonator: string | null = null) =>
          isolated.query(
            "INSERT INTO user_sign_ins (user_id, team_id, method, impersonated_by_user_id) VALUES ($1, $2, $3, $4)",
            [userId, teamId, method, impersonator],
          );
        await signIn("password");
        await signIn("impersonation", adminId);
        await expect(signIn("magic_link")).rejects.toMatchObject({ code: "23514" });
        await expect(signIn("password", adminId)).rejects.toMatchObject({ code: "23514" });

        const day = "2026-10-23";
        await isolated.query(
          `INSERT INTO user_daily_activity (user_id, team_id, day, first_seen_at, last_seen_at)
           VALUES ($1, $2, $3, $4, $4)`,
          [userId, teamId, day, `${day}T10:00:00Z`],
        );
        await expect(
          isolated.query(
            `INSERT INTO user_daily_activity (user_id, team_id, day, first_seen_at, last_seen_at)
             VALUES ($1, $2, $3, $4, $4)`,
            [userId, teamId, day, `${day}T11:00:00Z`],
          ),
        ).rejects.toMatchObject({ code: "23505" });
        await isolated.query(
          `INSERT INTO user_daily_activity (user_id, team_id, day, first_seen_at, last_seen_at)
           VALUES ($1, $2, ($3::timestamptz AT TIME ZONE 'UTC')::date, $3, $3)
           ON CONFLICT (user_id, day) DO UPDATE
              SET first_seen_at = LEAST(user_daily_activity.first_seen_at, EXCLUDED.first_seen_at),
                  last_seen_at  = GREATEST(user_daily_activity.last_seen_at, EXCLUDED.last_seen_at)`,
          [userId, teamId, `${day}T12:00:00Z`],
        );
        const activity = await isolated.query<{ last_seen_at: Date }>("SELECT last_seen_at FROM user_daily_activity");
        expect(activity.rows.map((row) => row.last_seen_at.toISOString())).toEqual([`${day}T12:00:00.000Z`]);

        const indexes = (
          await isolated.query<{ indexname: string }>(
            "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()",
          )
        ).rows.map((row) => row.indexname);
        expect(indexes).toEqual(
          expect.arrayContaining([
            "idx_user_sign_ins_user_time",
            "idx_user_sign_ins_time",
            "idx_user_daily_activity_day",
            "user_daily_activity_pkey",
          ]),
        );

        await isolated.query("DELETE FROM teams WHERE id = $1", [teamId]);
        expect(
          (
            await isolated.query(
              `SELECT (SELECT count(*)::int FROM user_sign_ins WHERE team_id IS NULL) AS sign_ins,
                      (SELECT count(*)::int FROM user_daily_activity WHERE team_id IS NULL) AS days`,
            )
          ).rows,
        ).toEqual([{ sign_ins: 2, days: 1 }]);

        await isolated.query("DELETE FROM users WHERE id = $1", [userId]);
        expect(
          (
            await isolated.query(
              `SELECT (SELECT count(*)::int FROM user_sign_ins) AS sign_ins,
                      (SELECT count(*)::int FROM user_daily_activity) AS days`,
            )
          ).rows,
        ).toEqual([{ sign_ins: 0, days: 0 }]);

        await isolated.query(DOWN_SQL);
        expect(
          (
            await isolated.query(
              `SELECT to_regclass('${schema}.user_sign_ins') AS sign_ins,
                      to_regclass('${schema}.user_daily_activity') AS days`,
            )
          ).rows,
        ).toEqual([{ sign_ins: null, days: null }]);
      } finally {
        await isolated.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    },
    20_000,
  );
});
