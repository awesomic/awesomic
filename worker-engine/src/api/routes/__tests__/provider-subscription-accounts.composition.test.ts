import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type Redis from "ioredis";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { validateClaudeSubscriptionSetupToken } from "../../../integrations/claude-subscription-validation.ts";
import { createProviderSubscriptionComposition } from "../../provider-subscription-composition.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;
const TEST_ENCRYPTION_KEY = "11".repeat(32);
const TEST_SETUP_TOKEN = "sk-ant-oat01-composition-integration-token";

function successfulClaudeValidationQuery() {
  return (() => {
    const iterator = {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success" } as SDKMessage;
      },
      close() {},
    };
    return iterator;
  }) as never;
}

describeDb("provider subscription HTTP composition", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  let sessionToken: string;
  const previousEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    userId = randomUUID();
    sessionToken = `provider-composition-${randomUUID()}`;
    for (const key of [
      "PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED",
      "CLAUDE_SUBSCRIPTION_AUTH_ENABLED",
      "SOMIC_SECRET_ENC_KEY",
    ]) {
      previousEnv[key] = process.env[key];
    }
    process.env.PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED = "true";
    process.env.CLAUDE_SUBSCRIPTION_AUTH_ENABLED = "true";
    process.env.SOMIC_SECRET_ENC_KEY = TEST_ENCRYPTION_KEY;

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'provider composition', $2)`, [
      teamId,
      `provider-composition-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id, email_verified)
       VALUES ($1, $2, 'x', 'Provider composition', $3, true)`,
      [userId, `${userId}@provider-composition.test`, teamId],
    );
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [userId, teamId]);
    await pool.query(`INSERT INTO sessions (user_id, token) VALUES ($1, $2)`, [userId, sessionToken]);
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("authenticated POST validates, encrypts, persists, and returns only the masked account", async () => {
    const validatedInputs: unknown[] = [];
    const composition = createProviderSubscriptionComposition(pool, {} as Redis, undefined, {
      validateClaudeCredentials: async (input) => {
        validatedInputs.push(input);
        return validateClaudeSubscriptionSetupToken(input, {
          queryFn: successfulClaudeValidationQuery(),
        });
      },
    });
    try {
      const response = await composition.routes.create(
        new Request("http://localhost/provider-subscription-accounts", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${sessionToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({
            provider: "claude",
            label: "Connected Claude",
            setup_token: TEST_SETUP_TOKEN,
            risk_ack_version: 1,
          }),
        }),
      );

      expect(response.status).toBe(200);
      expect(validatedInputs).toEqual([{ setup_token: TEST_SETUP_TOKEN }]);
      const body = (await response.json()) as { account: Record<string, unknown> };
      expect(body.account).toMatchObject({
        provider: "claude",
        label: "Connected Claude",
        status: "ready",
        risk_ack_version: 1,
      });
      expect(body.account).not.toHaveProperty("encrypted_credentials");

      const persisted = await pool.query<{ encrypted_credentials: string }>(
        `SELECT encrypted_credentials
           FROM provider_subscription_accounts
          WHERE user_id = $1 AND provider = 'claude'`,
        [userId],
      );
      expect(persisted.rows).toHaveLength(1);
      expect(persisted.rows[0]?.encrypted_credentials).toStartWith("v1:");
      expect(persisted.rows[0]?.encrypted_credentials).not.toContain(TEST_SETUP_TOKEN);
    } finally {
      await composition.shutdown();
    }
  });
});
