import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { resendVerificationEmail } from "./resend-verification-email.ts";

const available = await isDbReachable();
let pool: PgPool;
const ids: string[] = [];
beforeAll(async () => {
  if (available) pool = await getTestPool();
});
afterAll(async () => {
  if (!available) return;
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
  await teardownPool();
});
async function account(extra = "") {
  const id = crypto.randomUUID();
  ids.push(id);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, verification_token, verification_token_created_at)
    VALUES ($1::uuid, $2, 'unused', 'Same Display Name', 'expired-token-' || $1::text, NOW() - INTERVAL '25 hours')`,
    [id, `${id}@example.com`],
  );
  if (extra) await pool.query(`UPDATE users SET ${extra} WHERE id = $1`, [id]);
  return id;
}

describe.skipIf(!available)("verification resend database admission", () => {
  test("parallel sign-ins send once and persist a fresh usable token", async () => {
    const id = await account();
    const sent: string[] = [];
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        resendVerificationEmail(pool, id, async (token) => {
          sent.push(token);
        }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    const verified = await pool.query(
      `UPDATE users SET email_verified = TRUE
      WHERE id = $1 AND verification_token = $2 AND verification_token_created_at > NOW() - INTERVAL '24 hours'
      RETURNING id`,
      [id, sent[0]],
    );
    expect(verified.rows).toHaveLength(1);
  });
  test("verified and disabled accounts never receive another verification email", async () => {
    for (const state of ["email_verified = TRUE", "disabled = TRUE"]) {
      const id = await account(state);
      expect(
        await resendVerificationEmail(pool, id, async () => {
          throw new Error("must not send");
        }),
      ).toBe(false);
    }
  });
  test("provider failure remains rate limited without marking email verified", async () => {
    const id = await account();
    await expect(
      resendVerificationEmail(pool, id, async () => {
        throw new Error("provider unavailable");
      }),
    ).rejects.toThrow("provider unavailable");
    expect(
      await resendVerificationEmail(pool, id, async () => {
        throw new Error("must not retry");
      }),
    ).toBe(false);
    const result = await pool.query("SELECT email_verified FROM users WHERE id = $1", [id]);
    expect(result.rows[0].email_verified).toBe(false);
  });
});
