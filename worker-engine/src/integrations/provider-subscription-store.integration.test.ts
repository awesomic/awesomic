import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { getTestPool, isDbReachable } from "../__tests__/setup.ts";
import { createProviderAuthSelectionResolver } from "../agent/provider-auth/selection.ts";
import { createProviderSubscriptionStore } from "./provider-subscription-store.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

async function seed() {
  const pool = await getTestPool();
  const teamId = randomUUID();
  const ownerId = randomUUID();
  const otherId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'provider store', $2)`, [
    teamId,
    `provider-store-${teamId}`,
  ]);
  for (const userId of [ownerId, otherId]) {
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'provider store', $3)`,
      [userId, `${userId}@provider-store.test`, teamId],
    );
  }
  await pool.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1,$2,$3,'provider store')`, [
    taskId,
    teamId,
    ownerId,
  ]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path)
     VALUES ($1,$2,'claude','/tmp/provider-store')`,
    [sessionId, taskId],
  );
  return { pool, teamId, ownerId, otherId, sessionId };
}

describeDb("provider subscription store - PostgreSQL", () => {
  /**
   * Regression for the ambiguous `id` in reconnect's RETURNING clause.
   *
   * `reconnectAccount` is the only account write shaped as `UPDATE ... FROM
   * eligible`, and the eligibility CTE selects `id` from `users`. That puts a
   * second `id` in scope, so the bare `id` that opens the returned column list
   * could not be resolved: PostgreSQL rejected the whole statement with
   * `42702 column reference "id" is ambiguous` and every
   * `POST /provider-subscription-accounts/:id/reconnect` answered HTTP 500.
   *
   * The statement has to be PARSED by a real server for this to be visible — a
   * mock keyed on an SQL prefix returns rows for an unparseable statement — so
   * this test drives the real store against real PostgreSQL and asserts on the
   * returned row rather than on the generated SQL string.
   */
  test("reconnect returns the account instead of failing on an ambiguous id", async () => {
    const { pool, ownerId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    const accountId = randomUUID();
    const created = await store.createAccount({
      accountId,
      authEpoch: randomUUID(),
      userId: ownerId,
      provider: "claude",
      label: "Reconnect target",
      encryptedCredentials: "pre-reconnect-ciphertext",
      riskAckVersion: 2,
    });

    const nextEpoch = randomUUID();
    const reconnected = await store.reconnectAccount({
      userId: ownerId,
      accountId,
      authEpoch: nextEpoch,
      encryptedCredentials: "post-reconnect-ciphertext",
      riskAckVersion: 2,
    });

    // The row itself must come back — a null here would mean the UPDATE matched
    // nothing and the fallback read papered over it.
    expect(reconnected).not.toBeNull();
    expect(reconnected?.id).toBe(accountId);
    expect(reconnected?.auth_epoch).toBe(nextEpoch);
    expect(reconnected?.status).toBe("ready");
    expect(reconnected?.risk_ack_version).toBe(2);

    // Every masked field the API serializes must be present and correctly typed,
    // which pins the returned column NAMES and the `::text` credential cast that
    // the aliased column list has to preserve.
    expect(reconnected?.credential_version).toBe("1");
    expect(reconnected?.last_error_code).toBeNull();
    expect(reconnected?.revoked_at).toBeNull();
    expect(reconnected?.provider).toBe("claude");
    expect(reconnected?.label).toBe("Reconnect target");
    expect(reconnected?.position).toBe(created.position);
    expect(reconnected?.created_at).toBeDefined();
    expect(reconnected?.updated_at).toBeDefined();

    // The write really landed, so the RETURNING row is not a read-back illusion.
    const stored = await pool.query<{ auth_epoch: string; encrypted_credentials: string }>(
      `SELECT auth_epoch, encrypted_credentials FROM provider_subscription_accounts WHERE id = $1`,
      [accountId],
    );
    expect(stored.rows[0]?.auth_epoch).toBe(nextEpoch);
    expect(stored.rows[0]?.encrypted_credentials).toBe("post-reconnect-ciphertext");
  });

  /**
   * The eligibility fence still has to reject a disabled user. Aliasing the
   * update target must not turn `account.user_id = eligible.id` into a
   * self-comparison that admits the write.
   */
  test("reconnect stays fenced against a disabled owner", async () => {
    const { pool, ownerId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    const accountId = randomUUID();
    await store.createAccount({
      accountId,
      authEpoch: randomUUID(),
      userId: ownerId,
      provider: "claude",
      label: "Fenced account",
      encryptedCredentials: "fenced-ciphertext",
      riskAckVersion: 2,
    });
    await pool.query(`UPDATE users SET disabled = TRUE WHERE id = $1`, [ownerId]);

    expect(
      await store.reconnectAccount({
        userId: ownerId,
        accountId,
        authEpoch: randomUUID(),
        encryptedCredentials: "must-not-be-written",
        riskAckVersion: 2,
      }),
    ).toBeNull();

    const stored = await pool.query<{ encrypted_credentials: string }>(
      `SELECT encrypted_credentials FROM provider_subscription_accounts WHERE id = $1`,
      [accountId],
    );
    expect(stored.rows[0]?.encrypted_credentials).toBe("fenced-ciphertext");
  });

  // A stale v1 tab must never lower a v2 acknowledgement: neither its
  // acknowledge call nor a reconnect it started before the owner accepted v2.
  test("acknowledgement and reconnect never lower the recorded disclosure version", async () => {
    const { pool, teamId, ownerId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    const create = (riskAckVersion: number) =>
      store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: `Ack ${riskAckVersion}`,
        encryptedCredentials: "ack-ciphertext",
        riskAckVersion,
      });
    const stored = async (accountId: string) =>
      (
        await pool.query<{ risk_ack_version: number }>(
          `SELECT risk_ack_version FROM provider_subscription_accounts WHERE id = $1`,
          [accountId],
        )
      ).rows[0]?.risk_ack_version;
    try {
      const atTwo = await create(2);
      expect((await store.acknowledgeRisk(ownerId, atTwo.id, 1))?.risk_ack_version).toBe(2);
      expect(await stored(atTwo.id)).toBe(2);

      const atOne = await create(1);
      expect((await store.acknowledgeRisk(ownerId, atOne.id, 2))?.risk_ack_version).toBe(2);
      expect(await stored(atOne.id)).toBe(2);

      // Created at 1, acknowledged 2 while a v1 reconnect was pending, then that reconnect lands.
      const racing = await create(1);
      await store.acknowledgeRisk(ownerId, racing.id, 2);
      const reconnected = await store.reconnectAccount({
        userId: ownerId,
        accountId: racing.id,
        authEpoch: randomUUID(),
        encryptedCredentials: "v1-reconnect-ciphertext",
        riskAckVersion: 1,
      });
      expect(reconnected?.risk_ack_version).toBe(2);
      expect(await stored(racing.id)).toBe(2);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  // A redelivered turn reuses the selection its first attempt persisted (keyed
  // by session and message). Reused on a runner with a v1 account, it must come
  // back as the terms refusal, never reach the lock as `selection_stale`.
  test(`a reused v1 personal selection routed onto ${CLOUD_RUNNER_NAME} is a terms refusal`, async () => {
    const { pool, teamId, ownerId, sessionId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    try {
      const account = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: "Reused v1",
        encryptedCredentials: "reused-ciphertext",
        riskAckVersion: 1,
      });
      const messageId = randomUUID();
      await pool.query(
        "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content)VALUES($1,$2,1,'user','message',$3)",
        [
          messageId,
          sessionId,
          JSON.stringify({ type: "message", role: "user", text: "Build it", author: { id: ownerId } }),
        ],
      );
      const { rows } = await pool.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [
        sessionId,
      ]);
      const resolver = createProviderAuthSelectionResolver({
        pool,
        store,
        flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
        loadToggles: async () => ({ providers: {}, models: {} }),
      });
      const turn = {
        messageId,
        sessionId,
        taskId: rows[0]?.task_id as string,
        provider: "claude" as const,
        model: "claude-sonnet-5",
        personalAuthEligible: true,
      };

      const first = await resolver.resolve({ ...turn, runtimeBackendKind: "vercel" });
      expect(first.selection).toMatchObject({ auth_source: "user_subscription", account_id_snapshot: account.id });
      expect(first).not.toHaveProperty("riskAckRequired");

      const redelivered = await resolver.resolve({ ...turn, runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER });
      expect(redelivered.selection?.id).toBe(first.selection?.id);
      expect(redelivered).toMatchObject({ riskAckRequired: true });

      await store.acknowledgeRisk(ownerId, account.id, 2);
      expect(await resolver.resolve({ ...turn, runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER })).not.toHaveProperty(
        "riskAckRequired",
      );
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("request-derived account repair validates tenant ownership before mutating", async () => {
    const { pool, teamId, ownerId, otherId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    try {
      const account = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: "Legacy owner",
        encryptedCredentials: "legacy-owner-ciphertext",
        riskAckVersion: 2,
      });
      await pool.query(
        `UPDATE provider_subscription_accounts
            SET status = 'attention',
                last_error_code = 'cleanup_failed',
                cleanup_recovery_error_code = 'provider_limit',
                updated_at = '2026-08-28T12:00:00Z'
          WHERE id = $1`,
        [account.id],
      );
      const before = await pool.query(`SELECT * FROM provider_subscription_accounts WHERE id = $1`, [account.id]);

      expect(await store.getOwnedAccount(otherId, account.id)).toBeNull();
      expect(
        (await pool.query(`SELECT * FROM provider_subscription_accounts WHERE id = $1`, [account.id])).rows,
      ).toEqual(before.rows);

      expect(await store.getOwnedAccount(ownerId, account.id)).toMatchObject({
        status: "ready",
        last_error_code: "provider_limit",
      });
      expect(
        (
          await pool.query<{
            status: string;
            last_error_code: string | null;
            cleanup_recovery_error_code: string | null;
          }>(
            `SELECT status, last_error_code, cleanup_recovery_error_code
               FROM provider_subscription_accounts
              WHERE id = $1`,
            [account.id],
          )
        ).rows,
      ).toEqual([{ status: "ready", last_error_code: "provider_limit", cleanup_recovery_error_code: null }]);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("owner isolation, append order, status transition, reorder, and revoke delete ciphertext", async () => {
    const { pool, teamId, ownerId, otherId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    try {
      const first = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: "First",
        encryptedCredentials: "ciphertext-marker-not-plaintext",
        riskAckVersion: 2,
      });
      const second = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: "Second",
        encryptedCredentials: "second-ciphertext-marker",
        riskAckVersion: 2,
      });
      expect([first.position, second.position]).toEqual([0, 1]);
      expect(await store.getOwnedAccount(otherId, first.id)).toBeNull();
      expect(JSON.stringify(await store.getOwnedAccount(ownerId, first.id))).not.toContain("ciphertext-marker");
      expect((await store.updateAccount(ownerId, first.id, { status: "disabled" }))?.status).toBe("disabled");
      expect((await store.updateAccount(ownerId, first.id, { status: "ready" }))?.status).toBe("ready");
      await pool.query(
        `UPDATE provider_subscription_accounts
         SET status = 'attention', last_error_code = 'decrypt_failed'
         WHERE id = $1`,
        [first.id],
      );
      expect(await store.updateAccount(ownerId, first.id, { status: "ready" })).toBeNull();
      await pool.query(
        `UPDATE provider_subscription_accounts SET status = 'ready', last_error_code = NULL WHERE id = $1`,
        [first.id],
      );
      const reconnectEpoch = randomUUID();
      expect(
        (
          await store.reconnectAccount({
            userId: ownerId,
            accountId: first.id,
            authEpoch: reconnectEpoch,
            encryptedCredentials: "first-reconnect-ciphertext",
            riskAckVersion: 2,
          })
        )?.auth_epoch,
      ).toBe(reconnectEpoch);
      await store.reconnectAccount({
        userId: ownerId,
        accountId: first.id,
        authEpoch: reconnectEpoch,
        encryptedCredentials: "retry-must-not-replace-ciphertext",
        riskAckVersion: 2,
      });
      const reconnectRaw = await pool.query<{ encrypted_credentials: string }>(
        `SELECT encrypted_credentials FROM provider_subscription_accounts WHERE id = $1`,
        [first.id],
      );
      expect(reconnectRaw.rows[0]?.encrypted_credentials).toBe("first-reconnect-ciphertext");

      await pool.query(
        `UPDATE provider_subscription_accounts SET last_error_code = 'provider_limit' WHERE user_id = $1`,
        [ownerId],
      );
      const moved = await store.moveAccount(ownerId, second.id, "up");
      expect(moved?.map((account) => [account.id, account.position])).toEqual([
        [second.id, 0],
        [first.id, 1],
      ]);
      // Moving an account up clears its limit hint so the next turn tries it first.
      const hints = await pool.query<{ id: string; last_error_code: string | null }>(
        `SELECT id, last_error_code FROM provider_subscription_accounts WHERE user_id = $1 ORDER BY position`,
        [ownerId],
      );
      expect(hints.rows).toEqual([
        { id: second.id, last_error_code: null },
        { id: first.id, last_error_code: "provider_limit" },
      ]);
      await pool.query(`UPDATE provider_subscription_accounts SET last_error_code = NULL WHERE user_id = $1`, [
        ownerId,
      ]);
      const laterWrite = await store.moveAccount(ownerId, second.id, "down");
      expect(laterWrite?.map((account) => account.id)).toEqual([first.id, second.id]);

      const revoked = await store.revokeAccount(ownerId, first.id);
      expect(revoked?.status).toBe("revoked");
      const raw = await pool.query<{ encrypted_credentials: string | null; auth_epoch: string }>(
        `SELECT encrypted_credentials, auth_epoch FROM provider_subscription_accounts WHERE id = $1`,
        [first.id],
      );
      expect(raw.rows[0]?.encrypted_credentials).toBeNull();
      expect(raw.rows[0]?.auth_epoch).not.toBe(first.auth_epoch);
      expect(JSON.stringify(await store.listAccounts(ownerId))).not.toContain("ciphertext-marker");
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("revoking a custom proxy account drops the base URL with the ciphertext", async () => {
    const { pool, teamId, ownerId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    try {
      const proxy = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "codex",
        label: "Proxy",
        encryptedCredentials: "proxy-ciphertext-marker",
        riskAckVersion: 2,
        connectionKind: "custom_proxy",
        proxyBaseUrl: "https://proxy.example.com/v1",
      });
      expect(proxy.proxy_base_url).toBe("https://proxy.example.com/v1");
      const revoked = await store.revokeAccount(ownerId, proxy.id);
      expect(revoked).toMatchObject({ status: "revoked", connection_kind: "custom_proxy", proxy_base_url: null });
      const raw = await pool.query<{
        status: string;
        encrypted_credentials: string | null;
        proxy_base_url: string | null;
      }>(`SELECT status, encrypted_credentials, proxy_base_url FROM provider_subscription_accounts WHERE id = $1`, [
        proxy.id,
      ]);
      expect(raw.rows).toEqual([{ status: "revoked", encrypted_credentials: null, proxy_base_url: null }]);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("selection insert is immutable and idempotent for session/message", async () => {
    const { pool, teamId, ownerId, sessionId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    const messageId = randomUUID();
    const accountId = randomUUID();
    const authEpoch = randomUUID();
    try {
      const first = await store.createOrLoadSelection({
        agent_session_id: sessionId,
        message_id: messageId,
        provider: "claude",
        auth_source: "user_subscription",
        selection_reason: null,
        actor_user_id_snapshot: ownerId,
        account_id_snapshot: accountId,
        account_label_snapshot: "Frozen",
        auth_epoch_snapshot: authEpoch,
        funding_source: "personal_subscription",
      });
      const retry = await store.createOrLoadSelection({
        agent_session_id: sessionId,
        message_id: messageId,
        provider: "codex",
        auth_source: "studio",
        selection_reason: "no_eligible_account",
        actor_user_id_snapshot: randomUUID(),
        account_id_snapshot: null,
        account_label_snapshot: null,
        auth_epoch_snapshot: null,
        funding_source: "studio",
      });
      expect(retry).toEqual(first);
      expect(retry.account_id_snapshot).toBe(accountId);
      expect(retry.actor_user_id_snapshot).toBe(ownerId);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("does not write a provider selection after the actor is disabled", async () => {
    const { pool, teamId, ownerId, sessionId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    try {
      await pool.query("UPDATE users SET disabled = TRUE WHERE id = $1", [ownerId]);
      await expect(
        store.createOrLoadSelection({
          agent_session_id: sessionId,
          message_id: randomUUID(),
          provider: "claude",
          auth_source: "user_subscription",
          selection_reason: null,
          actor_user_id_snapshot: ownerId,
          account_id_snapshot: randomUUID(),
          account_label_snapshot: "Disabled actor",
          auth_epoch_snapshot: randomUUID(),
          funding_source: "personal_subscription",
        }),
      ).rejects.toThrow("provider auth selection conflict row missing");
      expect(
        (await pool.query("SELECT 1 FROM provider_auth_selections WHERE agent_session_id = $1", [sessionId])).rows,
      ).toEqual([]);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("concurrent connects serialize append order and exact retries do not duplicate", async () => {
    const { pool, teamId, ownerId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    const accountIds = [randomUUID(), randomUUID()];
    const [firstAccountId, secondAccountId] = accountIds;
    if (!firstAccountId || !secondAccountId) throw new Error("concurrent account ids were not generated");
    const input = (accountId: string, index: number) => ({
      accountId,
      authEpoch: randomUUID(),
      userId: ownerId,
      provider: "codex" as const,
      label: `Concurrent ${index}`,
      encryptedCredentials: `ciphertext-${index}`,
      riskAckVersion: 2,
    });
    const firstInput = input(firstAccountId, 0);
    try {
      await Promise.all([store.createAccount(firstInput), store.createAccount(input(secondAccountId, 1))]);
      const accounts = await store.listAccounts(ownerId, "codex");
      expect(accounts.map((account) => account.position).sort()).toEqual([0, 1]);
      const [firstAccount, secondAccount] = accounts;
      if (!firstAccount || !secondAccount) throw new Error("concurrent account setup was incomplete");
      await Promise.all([
        store.moveAccount(ownerId, firstAccount.id, "down"),
        store.moveAccount(ownerId, secondAccount.id, "up"),
      ]);
      expect((await store.listAccounts(ownerId, "codex")).map((account) => account.position)).toEqual([0, 1]);
      const replay = await store.createAccount({
        ...firstInput,
        encryptedCredentials: "different-randomized-ciphertext-on-http-retry",
      });
      expect(replay.id).toBe(firstInput.accountId);
      expect(await store.listAccounts(ownerId, "codex")).toHaveLength(2);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("concurrent unlabeled connects receive unique provider-numbered defaults", async () => {
    const { pool, teamId, ownerId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    const input = (accountId: string) => ({
      accountId,
      authEpoch: randomUUID(),
      userId: ownerId,
      provider: "codex" as const,
      label: null,
      encryptedCredentials: `ciphertext-${accountId}`,
      riskAckVersion: 2,
    });
    try {
      await Promise.all([store.createAccount(input(randomUUID())), store.createAccount(input(randomUUID()))]);
      expect((await store.listAccounts(ownerId, "codex")).map((account) => account.label).sort()).toEqual([
        "Codex account 1",
        "Codex account 2",
      ]);
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("stores a custom proxy connection with its own default label and shared ordering", async () => {
    const { pool, teamId, ownerId, sessionId } = await seed();
    const store = createProviderSubscriptionStore(pool);
    try {
      const subscription = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: null,
        encryptedCredentials: "subscription-ciphertext",
        riskAckVersion: 2,
      });
      const proxy = await store.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: null,
        encryptedCredentials: "proxy-token-ciphertext",
        riskAckVersion: 2,
        connectionKind: "custom_proxy",
        proxyBaseUrl: "https://proxy.example.com/gateway",
      });
      expect(subscription).toMatchObject({
        label: "Claude account 1",
        connection_kind: "subscription",
        proxy_base_url: null,
        position: 0,
      });
      expect(proxy).toMatchObject({
        label: "Claude proxy 1",
        connection_kind: "custom_proxy",
        proxy_base_url: "https://proxy.example.com/gateway",
        position: 1,
      });
      expect(await store.getOwnedAccount(ownerId, proxy.id)).toMatchObject({
        connection_kind: "custom_proxy",
        proxy_base_url: "https://proxy.example.com/gateway",
      });
      expect(JSON.stringify(await store.listAccounts(ownerId, "claude"))).not.toContain("ciphertext");
      await expect(
        store.createAccount({
          accountId: randomUUID(),
          authEpoch: randomUUID(),
          userId: ownerId,
          provider: "claude",
          label: "Unpaired",
          encryptedCredentials: "unpaired-ciphertext",
          riskAckVersion: 2,
          connectionKind: "custom_proxy",
          proxyBaseUrl: null,
        }),
      ).rejects.toThrow(/proxy_base_url_check/);

      const selection = await store.createOrLoadSelection({
        agent_session_id: sessionId,
        message_id: randomUUID(),
        provider: "claude",
        auth_source: "custom_proxy",
        selection_reason: null,
        actor_user_id_snapshot: ownerId,
        account_id_snapshot: proxy.id,
        account_label_snapshot: proxy.label,
        auth_epoch_snapshot: proxy.auth_epoch,
        funding_source: "personal_subscription",
      });
      expect(selection).toMatchObject({ auth_source: "custom_proxy", funding_source: "personal_subscription" });
    } finally {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("concurrent reorder is last-commit-wins without deadlock", async () => {
    const { pool, teamId, ownerId } = await seed();
    let releaseFirstCommit = () => {};
    let announceFirstCommit = () => {};
    let announceSecondLock = () => {};
    const holdFirstCommit = new Promise<void>((resolve) => {
      releaseFirstCommit = resolve;
    });
    const firstAtCommit = new Promise<void>((resolve) => {
      announceFirstCommit = resolve;
    });
    const secondAtLock = new Promise<void>((resolve) => {
      announceSecondLock = resolve;
    });
    const firstStore = createProviderSubscriptionStore(pool, {
      beforeMoveCommit: async () => {
        announceFirstCommit();
        await holdFirstCommit;
      },
    });
    const secondStore = createProviderSubscriptionStore(pool, {
      beforeMoveLock: async () => {
        announceSecondLock();
      },
    });
    try {
      const first = await firstStore.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: "First writer target",
        encryptedCredentials: "ciphertext-first-writer",
        riskAckVersion: 2,
      });
      const second = await firstStore.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId: ownerId,
        provider: "claude",
        label: "Later writer target",
        encryptedCredentials: "ciphertext-later-writer",
        riskAckVersion: 2,
      });

      const firstMove = firstStore.moveAccount(ownerId, first.id, "down");
      await firstAtCommit;
      const laterMove = secondStore.moveAccount(ownerId, second.id, "down");
      await secondAtLock;
      releaseFirstCommit();
      await Promise.all([firstMove, laterMove]);

      expect((await firstStore.listAccounts(ownerId, "claude")).map((account) => account.id)).toEqual([
        first.id,
        second.id,
      ]);
    } finally {
      releaseFirstCommit();
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });
});
