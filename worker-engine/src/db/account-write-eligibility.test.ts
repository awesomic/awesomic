import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { accountWriteEligibleUserSql, activeAccountDeletionSql } from "./account-write-eligibility.ts";

describe("account write eligibility SQL", () => {
  test.each([
    ["share", "FOR SHARE"],
    ["update", "FOR UPDATE"],
  ] as const)("keeps the enabled-user predicate and %s row lock together", (lock, expectedLock) => {
    expect(accountWriteEligibleUserSql("$11::uuid", lock)).toBe(
      `SELECT id FROM users WHERE id = $11::uuid AND disabled = FALSE ${expectedLock}`,
    );
  });

  test("owns the admin re-enable active-deletion predicate", () => {
    expect(activeAccountDeletionSql("$1")).toBe(
      `SELECT 1 FROM account_deletion_operations
           WHERE user_id = $1 AND state <> 'complete'
           LIMIT 1`,
    );
  });

  test("rejects a non-positional SQL parameter", () => {
    expect(() => accountWriteEligibleUserSql("$1; DROP TABLE users" as "$1", "update")).toThrow(
      "account write-eligibility SQL requires a positional PostgreSQL parameter",
    );
    expect(() => activeAccountDeletionSql("users.id" as "$1")).toThrow(
      "account write-eligibility SQL requires a positional PostgreSQL parameter",
    );
  });

  test("rejects a lock outside the closed share/update contract", () => {
    expect(() => accountWriteEligibleUserSql("$1", "key_share" as "share")).toThrow(
      "account write-eligibility SQL requires a share or update lock",
    );
  });

  test("keeps every account-deletion write fence on the shared helper", () => {
    // Call sites per consumer: [accountWriteEligibleUserSql, activeAccountDeletionSql]. A consumer the
    // open-source export replaces with its stub (the header check-ee-boundary requires) has no fence
    // to keep, so only the consumers that are real sources are counted.
    const consumers: Record<string, [number, number]> = {
      "../agent/session.ts": [2, 0],
      "../api/routes/mcp-oauth.ts": [1, 0],
      "../api/routes/figma-oauth.ts": [2, 0],
      "../api/routes/native-push-tokens.ts": [1, 0],
      "../api/routes/user-avatar.ts": [1, 0],
      "../api/routes/admin-users.ts": [0, 1],
      "../integrations/user-github-connection.ts": [1, 0],
      "../integrations/provider-subscription-store.ts": [3, 0],
    };
    const real = Object.entries(consumers)
      .map(([path, expected]) => ({ path, expected, source: readFileSync(new URL(path, import.meta.url), "utf8") }))
      .filter(({ source }) => !source.startsWith("// Not in the open-source edition."));

    for (const { path, expected, source } of real) {
      const calls = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
      expect([path, calls(/accountWriteEligibleUserSql\(/g), calls(/activeAccountDeletionSql\(/g)]).toEqual([
        path,
        ...expected,
      ]);
      expect(source).not.toMatch(/disabled = FALSE FOR (?:SHARE|UPDATE)/);
      expect(source).not.toMatch(/SELECT 1 FROM account_deletion_operations/);
    }
  });
});
