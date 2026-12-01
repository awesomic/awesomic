import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import { decryptKeychainValue } from "@/secrets/keychain.ts";
import { ValidationError } from "@/shared/index.ts";
import {
  countSealedEntriesSharingPolicy,
  deleteKeychainEntry,
  type KeychainEntryWrite,
  listKeychainEntries,
  listKeychainEntriesForTurn,
  upsertKeychainEntry,
} from "../repository.ts";
import { resolveEffectiveEntries } from "../resolve.ts";

const DB_REACHABLE = await isDbReachable();
const FAKE_VALUE = "fake-keychain-db-test-value-9z9z";
let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

async function seed(client: PgClient) {
  const nonce = crypto.randomUUID();
  const insertTeam = async (label: string) =>
    (
      await client.query<{ id: string }>("INSERT INTO teams (name, slug) VALUES ($1, $2) RETURNING id", [
        label,
        `keychain-${label}-${nonce}`,
      ])
    ).rows[0]!.id;
  const teamId = await insertTeam("team");
  const otherTeamId = await insertTeam("other");
  const userId = (
    await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, email_verified)
       VALUES ($1, 'test-only-password-hash', 'Ann', TRUE) RETURNING id`,
      [`keychain-${nonce}@example.test`],
    )
  ).rows[0]!.id;
  const projectId = crypto.randomUUID();
  const write = (fields: Partial<KeychainEntryWrite>): KeychainEntryWrite => ({
    teamId,
    scopeType: "project",
    scopeId: projectId,
    name: "SHARED_KEY",
    value: FAKE_VALUE,
    description: null,
    sealed: false,
    sealedHost: null,
    sealedHeader: null,
    updatedBy: userId,
    ...fields,
  });
  return { teamId, otherTeamId, userId, projectId, write };
}

describe.skipIf(!DB_REACHABLE)("keychain repository", () => {
  test("replacing keeps the id and the new ciphertext decrypts under it; list shows the editor, never a value", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const { userId, projectId, write } = await seed(client);
      const id = await upsertKeychainEntry(client, write({}));
      const again = await upsertKeychainEntry(client, write({ value: `${FAKE_VALUE}-rotated` }));
      expect(again).toBe(id);

      const stored = await client.query<{ ciphertext: string }>(
        "SELECT ciphertext FROM keychain_entries WHERE id = $1",
        [id],
      );
      const identity = { id, scopeType: "project", scopeId: projectId, name: "SHARED_KEY" };
      expect(decryptKeychainValue(identity, stored.rows[0]!.ciphertext)).toBe(`${FAKE_VALUE}-rotated`);

      const listed = await listKeychainEntries(client, "project", projectId);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id, name: "SHARED_KEY", masked_tail: "ated", updated_by: userId });
      expect(listed[0]?.updated_by_name).toBe("Ann");
      expect(JSON.stringify(listed)).not.toContain(FAKE_VALUE);
      expect(Object.keys(listed[0] ?? {})).not.toContain("ciphertext");

      expect(await deleteKeychainEntry(client, id)).toBe(true);
      expect(await deleteKeychainEntry(client, id)).toBe(false);
    });
  });

  test("a personal key saved from another team is refused, not moved", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const { teamId, otherTeamId, userId, write } = await seed(client);
      const mine = write({ scopeType: "user", scopeId: userId, name: "MY_TOKEN" });
      const id = await upsertKeychainEntry(client, mine);
      await expect(upsertKeychainEntry(client, { ...mine, teamId: otherTeamId })).rejects.toThrow(
        new ValidationError("This personal key belongs to your other team; delete it there first"),
      );
      const row = await client.query<{ team_id: string }>("SELECT team_id::text FROM keychain_entries WHERE id = $1", [
        id,
      ]);
      expect(row.rows[0]?.team_id).toBe(teamId);
      expect(await upsertKeychainEntry(client, { ...mine, value: `${FAKE_VALUE}-rotated` })).toBe(id);
    });
  });

  test("a turn reads its project, its team, and the sender's own keys saved in that team", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const { teamId, otherTeamId, userId, projectId, write } = await seed(client);
      await upsertKeychainEntry(client, write({}));
      await upsertKeychainEntry(client, write({ scopeType: "team", scopeId: teamId }));
      await upsertKeychainEntry(client, write({ scopeType: "user", scopeId: userId, name: "MY_TOKEN" }));
      await upsertKeychainEntry(client, write({ scopeType: "team", scopeId: otherTeamId, teamId: otherTeamId }));
      await upsertKeychainEntry(client, write({ scopeType: "project", scopeId: crypto.randomUUID() }));

      const rows = await listKeychainEntriesForTurn(client, { projectId, teamId, userId });
      expect(rows.map((row) => `${row.scope_type}:${row.name}`).sort()).toEqual([
        "project:SHARED_KEY",
        "team:SHARED_KEY",
        "user:MY_TOKEN",
      ]);
      const resolved = resolveEffectiveEntries(rows, { projectId, teamId, userId });
      expect(resolved.effective.map((entry) => [entry.name, entry.entry.scope_type, entry.shadowed])).toEqual([
        ["MY_TOKEN", "user", []],
        ["SHARED_KEY", "project", ["team"]],
      ]);

      const authorless = await listKeychainEntriesForTurn(client, { projectId, teamId, userId: null });
      expect(authorless.map((row) => row.scope_type).sort()).toEqual(["project", "team"]);
      // The same person's keys stay in the team they were saved in.
      const elsewhere = await listKeychainEntriesForTurn(client, {
        projectId: crypto.randomUUID(),
        teamId: otherTeamId,
        userId,
      });
      expect(elsewhere.map((row) => `${row.scope_type}:${row.name}`)).toEqual(["team:SHARED_KEY"]);
    });
  });

  test("the sealed count covers the project's and the team's sealed keys, minus the one being replaced", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const { teamId, projectId, write } = await seed(client);
      const sealed = { sealed: true, sealedHost: "api.stripe.com", sealedHeader: "authorization" };
      await upsertKeychainEntry(client, write({ name: "P_ONE", ...sealed }));
      await upsertKeychainEntry(client, write({ name: "P_TWO", ...sealed }));
      await upsertKeychainEntry(client, write({ name: "P_PLAIN" }));
      await upsertKeychainEntry(client, write({ name: "T_ONE", scopeType: "team", scopeId: teamId, ...sealed }));

      const projectTarget = { teamId, scopeType: "project" as const, scopeId: projectId };
      expect(await countSealedEntriesSharingPolicy(client, { ...projectTarget, name: "NEW_KEY" })).toBe(3);
      expect(await countSealedEntriesSharingPolicy(client, { ...projectTarget, name: "P_ONE" })).toBe(2);
      const teamTarget = { teamId, scopeType: "team" as const, scopeId: teamId };
      expect(await countSealedEntriesSharingPolicy(client, { ...teamTarget, name: "NEW_KEY" })).toBe(3);
      expect(await countSealedEntriesSharingPolicy(client, { ...teamTarget, name: "T_ONE" })).toBe(2);
    });
  });
});
