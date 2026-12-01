/**
 * Smoke tests for `withTx` — proves writes inside the callback are visible to
 * the same client and invisible to the outer pool after the transaction
 * rolls back.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgPool, withTx } from "./setup.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("withTx — transaction wrapper", () => {
  let pool: PgPool;
  const teamSlug = `withtx-smoke-${crypto.randomUUID()}`;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    // Defensive: even though withTx rolls back, sweep any row that escaped.
    await pool.query(`DELETE FROM teams WHERE slug = $1`, [teamSlug]).catch(() => {});
  });

  test("writes inside the callback are visible to the client during the txn", async () => {
    await withTx(pool, async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO teams (name, slug) VALUES ('withTx test', $1) RETURNING id`,
        [teamSlug],
      );
      expect(ins.rows[0]?.id).toBeDefined();

      const sel = await client.query<{ slug: string }>(`SELECT slug FROM teams WHERE slug = $1`, [teamSlug]);
      expect(sel.rows).toHaveLength(1);
    });
  });

  test("after withTx returns, the outer pool sees zero rows (rolled back)", async () => {
    const after = await pool.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM teams WHERE slug = $1`, [
      teamSlug,
    ]);
    expect(after.rows[0]?.count).toBe("0");
  });

  test("a thrown error inside the callback still rolls back", async () => {
    const thrownSlug = `withtx-throw-${crypto.randomUUID()}`;
    let caught: Error | null = null;
    try {
      await withTx(pool, async (client) => {
        await client.query(`INSERT INTO teams (name, slug) VALUES ('throw', $1)`, [thrownSlug]);
        throw new Error("intentional");
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught?.message).toBe("intentional");

    const after = await pool.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM teams WHERE slug = $1`, [
      thrownSlug,
    ]);
    expect(after.rows[0]?.count).toBe("0");
  });
});
