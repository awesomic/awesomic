import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { createRaceHarness } from "@/agent/__tests__/race-harness.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { createProviderSubscriptionStore } from "@/integrations/provider-subscription-store.ts";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { ProviderSubscriptionTurnError } from "../errors.ts";
import {
  createProviderAuthRuntimeStore,
  providerSubscriptionFailureStatus,
  releaseMaterializationsForServer,
} from "../runtime-store.ts";
import { PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL } from "../selection.ts";

const DB_AVAILABLE = await isDbReachable();

function syntheticIdToken(accountId: string): string {
  return [
    Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        iss: "https://auth.openai.com",
        "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      }),
    ).toString("base64url"),
    "signature-long-enough",
  ].join(".");
}

const AUTH_JSON = {
  auth_mode: "chatgpt" as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: syntheticIdToken("provider-account"),
    access_token: "access-token-long-enough",
    refresh_token: "refresh-token-long-enough",
    account_id: "provider-account",
  },
  last_refresh: "2026-08-28T12:00:00Z",
};

describe("provider auth runtime store", () => {
  test("keeps a setup failure eligible without replacing the saved credential", () => {
    expect(providerSubscriptionFailureStatus(ProviderSubscriptionErrorCode.MaterializeFailed)).toEqual({
      status: "ready",
      lastErrorCode: "materialize_failed",
    });
  });

  test("parks a credential Studio cannot open and an org-blocked account; a refused sign-in and provider limits stay eligible", () => {
    expect(providerSubscriptionFailureStatus(ProviderSubscriptionErrorCode.DecryptFailed)).toEqual({
      status: "attention",
      lastErrorCode: "decrypt_failed",
    });
    expect(providerSubscriptionFailureStatus(ProviderSubscriptionErrorCode.OrgAccessDisabled)).toEqual({
      status: "attention",
      lastErrorCode: "org_access_disabled",
    });
    expect(providerSubscriptionFailureStatus(ProviderSubscriptionErrorCode.AuthExpired)).toEqual({
      status: "ready",
      lastErrorCode: "auth_expired",
    });
    expect(providerSubscriptionFailureStatus(ProviderSubscriptionErrorCode.ProviderLimit)).toEqual({
      status: "ready",
      lastErrorCode: "provider_limit",
    });
  });

  test("failure and success writes preserve epoch plus disabled/revoked fences without cleanup SQL", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return sql.includes("RETURNING id") ? { rows: [{ id: "account" }] } : { rows: [], rowCount: 1 };
      },
    };
    const store = createProviderAuthRuntimeStore(pool as never);

    expect(
      await store.recordFailure({
        accountId: "account",
        authEpoch: "epoch",
        code: ProviderSubscriptionErrorCode.AuthExpired,
      }),
    ).toBeTrue();
    await store.recordSuccess({ accountId: "account", authEpoch: "epoch" });

    expect(calls[0]?.params).toEqual([
      "account",
      "epoch",
      "ready",
      "auth_expired",
      ["decrypt_failed", "org_access_disabled"],
    ]);
    expect(calls[0]?.sql).toContain("WHEN status = 'disabled' THEN 'disabled'");
    expect(calls[0]?.sql).toContain("status <> 'revoked'");
    expect(calls[1]?.params).toEqual(["account", "epoch", ["provider_limit", "materialize_failed", "auth_expired"]]);
    expect(calls[1]?.sql).toContain("status IN ('ready', 'disabled')");
    expect(calls.map(({ sql }) => sql).join("\n")).not.toContain("cleanup_");
  });

  test("Codex refresh uses the exact account, epoch, credential version, and not-revoked CAS fence", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    const store = createProviderAuthRuntimeStore(pool as never, {
      encrypt: () => "encrypted-next",
    });
    const prepared = {
      selectionId: "selection",
      accountId: "account",
      actorUserId: "actor",
      provider: "codex" as const,
      authEpoch: "epoch",
      credentialVersion: "7",
      materializationGeneration: "generation",
      credential: { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON },
    };
    const nextAuthJson = {
      ...AUTH_JSON,
      tokens: { ...AUTH_JSON.tokens, access_token: "rotated-access-token-long-enough" },
      last_refresh: "2026-08-28T12:01:00Z",
    };

    expect(await store.persistCodexRefresh({ prepared, nextAuthJson })).toBe("updated");
    expect(calls[0]?.params).toEqual(["account", "epoch", "7", "encrypted-next"]);
    expect(calls[0]?.sql).toContain("credential_version = $3");
    expect(calls[0]?.sql).toContain("status <> 'revoked'");
    expect(calls[0]?.sql).not.toContain("cleanup_");
  });

  test("finished materialization release clears only the exact active generation", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    const store = createProviderAuthRuntimeStore(pool as never);

    await store.releaseMaterialization({
      selectionId: "selection",
      generation: "44444444-4444-4444-8444-444444444444",
    });

    expect(calls[0]?.params).toEqual(["selection", "44444444-4444-4444-8444-444444444444"]);
    expect(calls[0]?.sql).toContain("materialization_generation = NULL");
    expect(calls[0]?.sql).toContain("materialization_started_at = NULL");
    expect(calls[0]?.sql).toContain("materialization_expires_at = NULL");
    expect(calls[0]?.sql).toContain("cleanup_verified_at = NULL");
    expect(calls[0]?.sql).toContain("materialization_runtime_kind = NULL");
    expect(calls[0]?.sql).toContain("materialization_runtime_server_id = NULL");
    expect(calls[0]?.sql).toContain("materialization_sandbox_name = NULL");
    expect(calls[0]?.sql).toContain("materialization_generation = $2");
    expect(calls[0]?.sql).not.toContain("provider_subscription_accounts");
  });

  // The locked re-check is the last gate before a credential lands: a runner
  // placement binds the runner terms (2), every other placement the floor (1).
  test.each([
    [RUNTIME_PROVIDER_CLOUD_RUNNER, 2],
    ["digitalocean", 2],
    ["vercel", 1],
    ["host", 1],
  ] as const)("binds the %s placement's required disclosure version under the lock", async (runtimeKind, required) => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    };
    const store = createProviderAuthRuntimeStore({ connect: async () => client } as never);
    const lockedReads = () =>
      calls.filter(({ sql }) => sql.includes("FROM provider_auth_selections pas") && sql.includes("FOR UPDATE OF psa"));

    const materialization = await store
      .prepareMaterializationCredential({
        ...prepareInput("selection"),
        runtimeKind,
        runtimeServerId:
          runtimeKind === RUNTIME_PROVIDER_CLOUD_RUNNER || runtimeKind === "digitalocean" ? "server" : null,
      })
      .catch((error) => error);
    expect((materialization as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
    expect(lockedReads().map(({ sql, params }) => [sql.includes("'user_subscription'"), params])).toEqual([
      [true, ["selection", required]],
    ]);

    calls.length = 0;
    const proxy = await store
      .prepareCustomProxyCredential({ selectionId: "selection", runtimeKind })
      .catch((error) => error);
    expect((proxy as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
    expect(lockedReads().map(({ sql, params }) => [sql.includes("'custom_proxy'"), params])).toEqual([
      [true, ["selection", required]],
    ]);
  });

  test("server deletion reuses the complete materialization reset for every retained generation", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 2 };
      },
    };

    await releaseMaterializationsForServer(pool as never, "server-1");

    expect(calls[0]?.params).toEqual(["server-1"]);
    expect(calls[0]?.sql).toContain("materialization_generation = NULL");
    expect(calls[0]?.sql).toContain("materialization_runtime_server_id = $1::text");
    expect(calls[0]?.sql).toContain("materialization_sandbox_name = NULL");
  });
});

async function seedRuntimeCredentialAccount(input: {
  provider?: "claude" | "codex";
  status?: "ready" | "attention" | "disabled" | "revoked";
  lastErrorCode?: string | null;
  cleanupRecoveryErrorCode?: string | null;
}) {
  const pool = await getTestPool();
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const provider = input.provider ?? "claude";
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'runtime store race', $2)`, [
    teamId,
    `runtime-store-${teamId}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'runtime store race', $3)`,
    [userId, `${userId}@runtime-store.test`, teamId],
  );
  await pool.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'runtime store')`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path)
     VALUES ($1, $2, $3, '/tmp/runtime-store')`,
    [sessionId, taskId, provider],
  );
  const accountStore = createProviderSubscriptionStore(pool);
  const account = await accountStore.createAccount({
    accountId: randomUUID(),
    authEpoch: randomUUID(),
    userId,
    provider,
    label: "Runtime race",
    encryptedCredentials: "synthetic-runtime-ciphertext",
    riskAckVersion: 1,
  });
  if (input.status || input.lastErrorCode !== undefined || input.cleanupRecoveryErrorCode !== undefined) {
    await pool.query(
      `UPDATE provider_subscription_accounts
          SET status = COALESCE($2, status),
              last_error_code = $3,
              cleanup_recovery_error_code = $4,
              encrypted_credentials = CASE WHEN $2 = 'revoked' THEN NULL ELSE encrypted_credentials END,
              revoked_at = CASE WHEN $2 = 'revoked' THEN NOW() ELSE revoked_at END
        WHERE id = $1`,
      [account.id, input.status ?? null, input.lastErrorCode ?? null, input.cleanupRecoveryErrorCode ?? null],
    );
  }
  const selection = await accountStore.createOrLoadSelection({
    agent_session_id: sessionId,
    message_id: randomUUID(),
    provider,
    auth_source: "user_subscription",
    actor_user_id_snapshot: userId,
    account_id_snapshot: account.id,
    account_label_snapshot: account.label,
    auth_epoch_snapshot: account.auth_epoch,
    funding_source: "personal_subscription",
    selection_reason: null,
  });
  return { pool, teamId, account, selection };
}

function prepareInput(selectionId: string) {
  return {
    selectionId,
    generation: randomUUID(),
    startedAt: new Date("2026-08-28T12:00:00Z"),
    expiresAt: new Date("2026-08-28T13:00:00Z"),
    runtimeKind: "host" as const,
    runtimeServerId: null,
    sandboxName: null,
  };
}

describe.skipIf(!DB_AVAILABLE)("provider auth runtime store - PostgreSQL compatibility", () => {
  for (const provider of ["claude", "codex"] as const) {
    test.each([
      "legacy attention",
      "legacy cleanup",
      "new failure",
    ] as const)(`${provider} reuses the saved credential after %s materialization failure`, async (history) => {
      const seeded = await seedRuntimeCredentialAccount({
        provider,
        ...(history === "legacy attention"
          ? { status: "attention" as const, lastErrorCode: "materialize_failed" }
          : history === "legacy cleanup"
            ? {
                status: "attention" as const,
                lastErrorCode: "cleanup_failed",
                cleanupRecoveryErrorCode: "materialize_failed",
              }
            : {}),
      });
      try {
        const credential =
          provider === "claude"
            ? { bundle_version: 1 as const, provider, setup_token: "synthetic-token" }
            : { bundle_version: 1 as const, provider, auth_json: AUTH_JSON };
        const opened: Array<{ epoch: string; ciphertext: string }> = [];
        const store = createProviderAuthRuntimeStore(seeded.pool, {
          decrypt: (identity, ciphertext) => {
            opened.push({ epoch: identity.authEpoch, ciphertext });
            return credential;
          },
        });
        const identity = { accountId: seeded.account.id, authEpoch: seeded.account.auth_epoch };
        if (history === "new failure") {
          const first = await store.prepareMaterializationCredential(prepareInput(seeded.selection.id));
          await store.releaseMaterialization({
            selectionId: first.selectionId,
            generation: first.materializationGeneration,
          });
          expect(
            await store.recordFailure({ ...identity, code: ProviderSubscriptionErrorCode.MaterializeFailed }),
          ).toBeTrue();
        }
        // Reads and selection agree before the locking prepare converges persisted status.
        const candidates = await seeded.pool.query(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL, [
          seeded.selection.actor_user_id_snapshot,
          provider,
        ]);
        expect(candidates.rows).toMatchObject([
          { id: seeded.account.id, status: "ready", last_error_code: "materialize_failed" },
        ]);
        const prepared = await store.prepareMaterializationCredential(prepareInput(seeded.selection.id));
        const accounts = createProviderSubscriptionStore(seeded.pool);
        expect(
          await accounts.getOwnedAccount(seeded.selection.actor_user_id_snapshot, seeded.account.id),
        ).toMatchObject({
          id: seeded.account.id,
          status: "ready",
          auth_epoch: seeded.account.auth_epoch,
        });
        expect(await accounts.listAccounts(seeded.selection.actor_user_id_snapshot)).toMatchObject([
          { id: seeded.account.id, status: "ready" },
        ]);
        expect(prepared).toMatchObject({ ...identity, provider, credentialVersion: "1", credential });
        expect(opened).toEqual(
          Array.from({ length: history === "new failure" ? 2 : 1 }, () => ({
            epoch: seeded.account.auth_epoch,
            ciphertext: "synthetic-runtime-ciphertext",
          })),
        );
        const stored = await seeded.pool.query(
          `SELECT status, last_error_code, auth_epoch, credential_version::text, encrypted_credentials
               FROM provider_subscription_accounts WHERE id = $1`,
          [seeded.account.id],
        );
        expect(stored.rows).toEqual([
          {
            status: "ready",
            last_error_code: "materialize_failed",
            auth_epoch: seeded.account.auth_epoch,
            credential_version: "1",
            encrypted_credentials: "synthetic-runtime-ciphertext",
          },
        ]);
        await store.recordSuccess(identity);
        expect(
          (
            await seeded.pool.query(
              `SELECT status, last_error_code FROM provider_subscription_accounts WHERE id = $1`,
              [seeded.account.id],
            )
          ).rows,
        ).toEqual([{ status: "ready", last_error_code: null }]);
      } finally {
        await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
      }
    });
  }

  test.each([
    ["disabled", "materialize_failed"],
    ["disabled", "decrypt_failed"],
    ["revoked", "materialize_failed"],
    ["attention", "decrypt_failed"],
  ] as const)("preserves %s with %s through a later setup failure and success", async (status, lastErrorCode) => {
    const seeded = await seedRuntimeCredentialAccount({ status, lastErrorCode });
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => {
          throw new Error("ineligible account must not decrypt");
        },
      });
      const identity = { accountId: seeded.account.id, authEpoch: seeded.account.auth_epoch };
      await store.recordFailure({ ...identity, code: ProviderSubscriptionErrorCode.MaterializeFailed });
      const afterFailure = await seeded.pool.query(
        `SELECT status, last_error_code FROM provider_subscription_accounts WHERE id = $1`,
        [seeded.account.id],
      );
      expect(afterFailure.rows).toEqual([{ status, last_error_code: lastErrorCode }]);
      await store.recordSuccess(identity);
      const failure = await store
        .prepareMaterializationCredential(prepareInput(seeded.selection.id))
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ProviderSubscriptionTurnError);
      expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
      const afterSuccess = await seeded.pool.query(
        `SELECT status, last_error_code FROM provider_subscription_accounts WHERE id = $1`,
        [seeded.account.id],
      );
      expect(afterSuccess.rows).toEqual([
        {
          status,
          last_error_code: status === "disabled" && lastErrorCode === "materialize_failed" ? null : lastErrorCode,
        },
      ]);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test.each([
    ["disabled", "updated", null],
    ["attention", "updated", "auth_expired"],
    ["revoked", "conflict", null],
  ] as const)("a Codex login rotated after the account turned %s mid-turn is %s", async (status, expected, lastErrorCode) => {
    const seeded = await seedRuntimeCredentialAccount({ provider: "codex" });
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => ({ bundle_version: 1, provider: "codex", auth_json: AUTH_JSON }),
        encrypt: () => "synthetic-rotated-ciphertext",
      });
      const prepared = await store.prepareMaterializationCredential(prepareInput(seeded.selection.id));
      // The owner disables (or disconnects) the account while the turn runs.
      if (status === "revoked") {
        await createProviderSubscriptionStore(seeded.pool).revokeAccount(
          seeded.selection.actor_user_id_snapshot,
          seeded.account.id,
        );
      } else {
        await seeded.pool.query(
          `UPDATE provider_subscription_accounts SET status = $2, last_error_code = $3 WHERE id = $1`,
          [seeded.account.id, status, lastErrorCode],
        );
      }
      const nextAuthJson = {
        ...AUTH_JSON,
        tokens: { ...AUTH_JSON.tokens, refresh_token: "rotated-refresh-token-long-enough" },
        last_refresh: "2026-10-22T12:00:00Z",
      };

      expect(await store.persistCodexRefresh({ prepared, nextAuthJson })).toBe(expected);
      const stored = await seeded.pool.query(
        `SELECT status, last_error_code, credential_version::text, encrypted_credentials
           FROM provider_subscription_accounts WHERE id = $1`,
        [seeded.account.id],
      );
      expect(stored.rows).toEqual([
        expected === "updated"
          ? {
              status,
              last_error_code: lastErrorCode,
              credential_version: "2",
              encrypted_credentials: "synthetic-rotated-ciphertext",
            }
          : { status: "revoked", last_error_code: null, credential_version: "1", encrypted_credentials: null },
      ]);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test(`a v1 account's credential is refused on an ${CLOUD_RUNNER_NAME} runner and prepared on Vercel`, async () => {
    const seeded = await seedRuntimeCredentialAccount({});
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => ({ bundle_version: 1, provider: "claude", setup_token: "synthetic-token" }),
      });
      const refused = await store
        .prepareMaterializationCredential({
          ...prepareInput(seeded.selection.id),
          runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER,
          runtimeServerId: randomUUID(),
        })
        .catch((error) => error);
      expect((refused as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
      const untouched = await seeded.pool.query(
        `SELECT materialization_generation FROM provider_auth_selections WHERE id = $1`,
        [seeded.selection.id],
      );
      expect(untouched.rows).toEqual([{ materialization_generation: null }]);

      const prepared = await store.prepareMaterializationCredential({
        ...prepareInput(seeded.selection.id),
        runtimeKind: "vercel",
        sandboxName: "sbx-runtime-store",
      });
      expect(prepared).toMatchObject({ selectionId: seeded.selection.id, accountId: seeded.account.id });
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test("a refused sign-in keeps the account usable, and an account an older worker parked for it is usable again", async () => {
    const seeded = await seedRuntimeCredentialAccount({ status: "attention", lastErrorCode: "auth_expired" });
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => ({ bundle_version: 1, provider: "claude", setup_token: "synthetic-token" }),
      });
      const identity = { accountId: seeded.account.id, authEpoch: seeded.account.auth_epoch };
      const read = async () =>
        (
          await seeded.pool.query(`SELECT status, last_error_code FROM provider_subscription_accounts WHERE id = $1`, [
            seeded.account.id,
          ])
        ).rows;

      expect(await store.prepareMaterializationCredential(prepareInput(seeded.selection.id))).toMatchObject({
        accountId: seeded.account.id,
      });
      expect(await read()).toEqual([{ status: "ready", last_error_code: "auth_expired" }]);

      expect(await store.recordFailure({ ...identity, code: ProviderSubscriptionErrorCode.AuthExpired })).toBeTrue();
      expect(await read()).toEqual([{ status: "ready", last_error_code: "auth_expired" }]);

      await store.recordSuccess(identity);
      expect(await read()).toEqual([{ status: "ready", last_error_code: null }]);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test("failure and success from an old auth epoch cannot change the reconnected account", async () => {
    const seeded = await seedRuntimeCredentialAccount({ status: "attention", lastErrorCode: "auth_expired" });
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool);
      const staleIdentity = { accountId: seeded.account.id, authEpoch: randomUUID() };
      expect(
        await store.recordFailure({ ...staleIdentity, code: ProviderSubscriptionErrorCode.MaterializeFailed }),
      ).toBeFalse();
      await store.recordSuccess(staleIdentity);
      expect(
        (
          await seeded.pool.query(
            `SELECT status, last_error_code, auth_epoch FROM provider_subscription_accounts WHERE id = $1`,
            [seeded.account.id],
          )
        ).rows,
      ).toEqual([{ status: "attention", last_error_code: "auth_expired", auth_epoch: seeded.account.auth_epoch }]);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test.each([
    ["cleanup_failed", "provider_limit", "provider_limit"],
    ["materialize_failed", null, "materialize_failed"],
  ] as const)("materializes a late %s row written between repair and the locking read", async (lastError, recoveryError, expectedError) => {
    const seeded = await seedRuntimeCredentialAccount({});
    const race = createRaceHarness({
      materializer: ["after-normalization"],
      legacyWriter: ["after-write"],
    } as const);
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => ({ bundle_version: 1, provider: "claude", setup_token: "synthetic-token" }),
        afterLegacyNormalization: () => race.pauseAt("materializer", "after-normalization"),
      });
      const prepared = store.prepareMaterializationCredential(prepareInput(seeded.selection.id));
      await race.waitUntilPaused("materializer", "after-normalization");

      const legacyWrite = seeded.pool
        .query(
          `UPDATE provider_subscription_accounts
              SET status = 'attention',
                  last_error_code = $2,
                  cleanup_recovery_error_code = $3
            WHERE id = $1`,
          [seeded.account.id, lastError, recoveryError],
        )
        .then(() => race.pauseAt("legacyWriter", "after-write"));
      await race.waitUntilPaused("legacyWriter", "after-write");
      race.release("legacyWriter", "after-write");
      await legacyWrite;
      race.release("materializer", "after-normalization");

      expect(await prepared).toMatchObject({ accountId: seeded.account.id, selectionId: seeded.selection.id });
      expect(
        (
          await seeded.pool.query<{
            status: string;
            last_error_code: string | null;
            cleanup_recovery_error_code: string | null;
          }>(
            `SELECT status, last_error_code, cleanup_recovery_error_code
               FROM provider_subscription_accounts
              WHERE id = $1`,
            [seeded.account.id],
          )
        ).rows,
      ).toEqual([{ status: "ready", last_error_code: expectedError, cleanup_recovery_error_code: null }]);
      race.assertComplete();
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test.each([
    ["disabled", "provider_limit"],
    ["revoked", "provider_limit"],
    ["attention", "decrypt_failed"],
  ] as const)("keeps %s cleanup history with %s ineligible", async (status, errorCode) => {
    const seeded = await seedRuntimeCredentialAccount({
      status,
      lastErrorCode: "cleanup_failed",
      cleanupRecoveryErrorCode: errorCode,
    });
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => ({ bundle_version: 1, provider: "claude", setup_token: "synthetic-token" }),
      });
      const failure = await store
        .prepareMaterializationCredential(prepareInput(seeded.selection.id))
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ProviderSubscriptionTurnError);
      expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });
});

describe("custom proxy credential preparation", () => {
  const PROXY_TOKEN = "proxy-bearer-token-value";
  const row = {
    selection_id: "selection",
    account_id: "account",
    actor_user_id: "actor",
    provider: "claude" as const,
    auth_epoch: "epoch",
    proxy_base_url: "https://proxy.example.com",
    encrypted_credentials: "ciphertext",
  };

  function fakePool(rows: unknown[]) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("FROM provider_auth_selections pas")) return { rows, rowCount: rows.length };
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined,
    };
    return { calls, pool: { connect: async () => client } };
  }

  test("locks the proxy selection, decrypts the token, and bumps last_used_at without lifecycle columns", async () => {
    const { calls, pool } = fakePool([row]);
    const store = createProviderAuthRuntimeStore(pool as never, {
      decrypt: (identity) => {
        expect(identity).toMatchObject({
          userId: "actor",
          accountId: "account",
          provider: "claude",
          authEpoch: "epoch",
        });
        return { bundle_version: 1, provider: "claude", kind: "custom_proxy", token: PROXY_TOKEN };
      },
    });

    expect(await store.prepareCustomProxyCredential({ selectionId: "selection", runtimeKind: "vercel" })).toEqual({
      selectionId: "selection",
      accountId: "account",
      actorUserId: "actor",
      provider: "claude",
      authEpoch: "epoch",
      baseUrl: "https://proxy.example.com",
      token: PROXY_TOKEN,
    });
    const sql = calls.map((call) => call.sql);
    expect(sql[0]).toBe("BEGIN");
    expect(sql[1]).toContain("pas.auth_source = 'custom_proxy'");
    expect(sql[1]).toContain("psa.proxy_base_url");
    expect(sql[1]).toContain("FOR UPDATE OF psa");
    expect(calls[1]?.params).toEqual(["selection", 1]);
    expect(sql[2]).toContain("last_used_at = NOW()");
    expect(calls[2]?.params).toEqual(["account", "epoch"]);
    expect(sql[3]).toBe("COMMIT");
    expect(sql.join("\n")).not.toContain("materialization_");
  });

  test("a subscription bundle behind a proxy selection is stale, not a decrypt failure", async () => {
    const { calls, pool } = fakePool([row]);
    const store = createProviderAuthRuntimeStore(pool as never, {
      decrypt: () => ({ bundle_version: 1, provider: "claude", setup_token: "synthetic-token" }),
    });
    const failure = await store
      .prepareCustomProxyCredential({ selectionId: "selection", runtimeKind: "vercel" })
      .catch((error) => error);
    expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
    const sql = calls.map((call) => call.sql);
    expect(sql.slice(0, 3)).toEqual([
      "BEGIN",
      expect.stringContaining("FROM provider_auth_selections pas"),
      "ROLLBACK",
    ]);
    expect(sql.join("\n")).not.toContain("SET status = 'attention'");
  });

  test("a decrypt failure parks the exact account in attention", async () => {
    const { calls, pool } = fakePool([row]);
    const store = createProviderAuthRuntimeStore(pool as never, {
      decrypt: () => {
        throw new Error("bad key");
      },
    });
    const failure = await store
      .prepareCustomProxyCredential({ selectionId: "selection", runtimeKind: "vercel" })
      .catch((error) => error);
    expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.DecryptFailed);
    expect(calls[2]?.sql).toContain("status = 'attention'");
    expect(calls[2]?.params).toEqual(["account", "epoch", "decrypt_failed"]);
    expect(calls[3]?.sql).toBe("COMMIT");
  });
});

describe.skipIf(!DB_AVAILABLE)("custom proxy credential preparation - PostgreSQL", () => {
  const PROXY_TOKEN = "proxy-bearer-token-value";
  const bundle = {
    bundle_version: 1 as const,
    provider: "codex" as const,
    kind: "custom_proxy" as const,
    token: PROXY_TOKEN,
  };

  async function seedProxy() {
    const pool = await getTestPool();
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'proxy store', $2)`, [teamId, `proxy-${teamId}`]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'proxy owner', $3)`,
      [userId, `${userId}@proxy-store.test`, teamId],
    );
    await pool.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'proxy store')`, [
      taskId,
      teamId,
      userId,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'codex', '/tmp/proxy-store')`,
      [sessionId, taskId],
    );
    const accountStore = createProviderSubscriptionStore(pool);
    const account = await accountStore.createAccount({
      accountId: randomUUID(),
      authEpoch: randomUUID(),
      userId,
      provider: "codex",
      label: null,
      encryptedCredentials: "synthetic-proxy-ciphertext",
      riskAckVersion: 1,
      connectionKind: "custom_proxy",
      proxyBaseUrl: "https://proxy.example.com",
    });
    const selection = await accountStore.createOrLoadSelection({
      agent_session_id: sessionId,
      message_id: randomUUID(),
      provider: "codex",
      auth_source: "custom_proxy",
      actor_user_id_snapshot: userId,
      account_id_snapshot: account.id,
      account_label_snapshot: account.label,
      auth_epoch_snapshot: account.auth_epoch,
      funding_source: "personal_subscription",
      selection_reason: null,
    });
    return { pool, teamId, userId, account, selection };
  }

  test("returns the proxy base URL and token for the owner's live selection", async () => {
    const seeded = await seedProxy();
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, { decrypt: () => bundle });
      expect(
        await store.prepareCustomProxyCredential({ selectionId: seeded.selection.id, runtimeKind: "vercel" }),
      ).toEqual({
        selectionId: seeded.selection.id,
        accountId: seeded.account.id,
        actorUserId: seeded.userId,
        provider: "codex",
        authEpoch: seeded.account.auth_epoch,
        baseUrl: "https://proxy.example.com",
        token: PROXY_TOKEN,
      });
      const stored = await seeded.pool.query(
        `SELECT last_used_at IS NOT NULL AS used, materialization_generation
           FROM provider_subscription_accounts psa
           JOIN provider_auth_selections pas ON pas.account_id_snapshot = psa.id
          WHERE psa.id = $1`,
        [seeded.account.id],
      );
      expect(stored.rows).toEqual([{ used: true, materialization_generation: null }]);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test(`a v1 proxy token is refused on an ${CLOUD_RUNNER_NAME} runner and prepared on Vercel`, async () => {
    const seeded = await seedProxy();
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, { decrypt: () => bundle });
      const refused = await store
        .prepareCustomProxyCredential({ selectionId: seeded.selection.id, runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER })
        .catch((e) => e);
      expect((refused as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
      expect(
        await store.prepareCustomProxyCredential({ selectionId: seeded.selection.id, runtimeKind: "vercel" }),
      ).toMatchObject({ selectionId: seeded.selection.id, token: PROXY_TOKEN });
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test("is stale when the selection's actor is not the account owner", async () => {
    const seeded = await seedProxy();
    try {
      const otherUserId = randomUUID();
      await seeded.pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'collaborator', $3)`,
        [otherUserId, `${otherUserId}@proxy-store.test`, seeded.teamId],
      );
      await seeded.pool.query(`UPDATE provider_auth_selections SET actor_user_id_snapshot = $2 WHERE id = $1`, [
        seeded.selection.id,
        otherUserId,
      ]);
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => {
          throw new Error("must not decrypt for a non-owner");
        },
      });
      const failure = await store
        .prepareCustomProxyCredential({ selectionId: seeded.selection.id, runtimeKind: "vercel" })
        .catch((e) => e);
      expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });

  test("is stale once the account is revoked or its epoch rotates", async () => {
    const seeded = await seedProxy();
    try {
      const store = createProviderAuthRuntimeStore(seeded.pool, {
        decrypt: () => {
          throw new Error("must not decrypt a revoked account");
        },
      });
      await seeded.pool.query(`UPDATE provider_subscription_accounts SET auth_epoch = $2 WHERE id = $1`, [
        seeded.account.id,
        randomUUID(),
      ]);
      const rotated = await store
        .prepareCustomProxyCredential({ selectionId: seeded.selection.id, runtimeKind: "vercel" })
        .catch((e) => e);
      expect((rotated as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
      await seeded.pool.query(
        `UPDATE provider_subscription_accounts
            SET auth_epoch = $2, status = 'revoked', encrypted_credentials = NULL, proxy_base_url = NULL,
                revoked_at = NOW()
          WHERE id = $1`,
        [seeded.account.id, seeded.account.auth_epoch],
      );
      const revoked = await store
        .prepareCustomProxyCredential({ selectionId: seeded.selection.id, runtimeKind: "vercel" })
        .catch((e) => e);
      expect((revoked as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.SelectionStale);
    } finally {
      await seeded.pool.query(`DELETE FROM teams WHERE id = $1`, [seeded.teamId]);
    }
  });
});
