import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { replaceStoredServerProviderKeys, serverProviderKey } from "@/shared/server-provider-keys.ts";
import {
  decryptInstanceProviderKey,
  encryptInstanceProviderKey,
  INSTANCE_PROVIDER_KEYS_HKDF_INFO,
  loadInstanceProviderKeys,
  loadStoredServerProviderKeysAtBoot,
  maskedKeyTail,
  readInstanceProviderKeyRows,
  upsertInstanceProviderKey,
} from "../instance-provider-keys.ts";

const FAKE_KEY = "sk-ant-fake-key-for-tests-only-WXYZ";
const KEY_ENVS = ["SOMIC_SECRET_ENC_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(KEY_ENVS.map((name) => [name, process.env[name]]));
  for (const name of KEY_ENVS) delete process.env[name];
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  replaceStoredServerProviderKeys({});
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  replaceStoredServerProviderKeys({});
});

function capturingLog() {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  return {
    lines,
    info: (message: string, fields?: Record<string, unknown>) => lines.push({ level: "info", message, fields }),
    warn: (message: string, fields?: Record<string, unknown>) => lines.push({ level: "warn", message, fields }),
  };
}

function rowsPool(rows: Record<string, unknown>[] | Error) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (rows instanceof Error) throw rows;
      return { rows };
    },
  } as unknown as PgPool;
  return { pool, queries };
}

describe("instance provider key envelope", () => {
  test("uses its own HKDF label", () => {
    expect(INSTANCE_PROVIDER_KEYS_HKDF_INFO).toBe("instance-provider-keys-v1");
  });

  test("round-trips, never contains the key, and is fresh each time", () => {
    const envelope = encryptInstanceProviderKey("anthropic", FAKE_KEY);
    expect(envelope.startsWith("v1:")).toBe(true);
    expect(envelope).not.toContain(FAKE_KEY);
    expect(encryptInstanceProviderKey("anthropic", FAKE_KEY)).not.toBe(envelope);
    expect(decryptInstanceProviderKey("anthropic", envelope)).toBe(FAKE_KEY);
  });

  test("a ciphertext moved to another provider's row does not decrypt", () => {
    const envelope = encryptInstanceProviderKey("anthropic", FAKE_KEY);
    expect(() => decryptInstanceProviderKey("openai", envelope)).toThrow();
  });

  test("a different master key does not decrypt", () => {
    const envelope = encryptInstanceProviderKey("openai", "sk-fake-openai");
    process.env.SOMIC_SECRET_ENC_KEY = "1".repeat(64);
    expect(() => decryptInstanceProviderKey("openai", envelope)).toThrow();
  });

  test("malformed envelopes and a missing master key are refused", () => {
    expect(() => decryptInstanceProviderKey("openai", "v2:abc:def")).toThrow("unknown version prefix");
    expect(() => decryptInstanceProviderKey("openai", "v1:abc")).toThrow("malformed envelope");
    delete process.env.SOMIC_SECRET_ENC_KEY;
    expect(() => encryptInstanceProviderKey("openai", "sk-fake-openai")).toThrow("SOMIC_SECRET_ENC_KEY");
  });

  test("the masked tail is the last four characters", () => {
    expect(maskedKeyTail(FAKE_KEY)).toBe("WXYZ");
    expect(maskedKeyTail("sk-or-v1-abcd1234")).toBe("1234");
  });
});

describe("instance provider key rows", () => {
  test("upsert stores only the envelope and the tail, never the key", async () => {
    const { pool, queries } = rowsPool([
      { provider: "anthropic", masked_tail: "WXYZ", updated_at: new Date("2026-12-01T10:00:00Z") },
    ]);
    const row = await upsertInstanceProviderKey(pool, { provider: "anthropic", key: FAKE_KEY, updatedBy: "u1" });
    expect(row).toEqual({ provider: "anthropic", maskedTail: "WXYZ", updatedAt: new Date("2026-12-01T10:00:00Z") });
    const [query] = queries;
    expect(query?.sql).toContain("ON CONFLICT (provider) DO UPDATE");
    expect(query?.params).not.toContain(FAKE_KEY);
    expect(query?.params[0]).toBe("anthropic");
    expect(decryptInstanceProviderKey("anthropic", query?.params[1] as string)).toBe(FAKE_KEY);
    expect(query?.params[2]).toBe("WXYZ");
    expect(query?.params[3]).toBe("u1");
  });

  test("reading rows never selects the ciphertext and drops unknown providers", async () => {
    const { pool, queries } = rowsPool([
      { provider: "openai", masked_tail: "abcd", updated_at: "2026-12-01T10:00:00.000Z" },
      { provider: "mistral", masked_tail: "zzzz", updated_at: "2026-12-01T10:00:00.000Z" },
    ]);
    expect(await readInstanceProviderKeyRows(pool)).toEqual([
      { provider: "openai", maskedTail: "abcd", updatedAt: new Date("2026-12-01T10:00:00.000Z") },
    ]);
    expect(queries[0]?.sql).not.toContain("ciphertext");
  });

  test("load decrypts every row and reports the ones that do not open", async () => {
    const { pool } = rowsPool([
      { provider: "anthropic", ciphertext: encryptInstanceProviderKey("anthropic", FAKE_KEY) },
      // Encrypted for another provider: the AAD does not match.
      { provider: "openrouter", ciphertext: encryptInstanceProviderKey("openai", "sk-or-v1-fake") },
    ]);
    expect(await loadInstanceProviderKeys(pool)).toEqual({ keys: { anthropic: FAKE_KEY }, unreadable: ["openrouter"] });
  });
});

describe("boot load", () => {
  test("replaces the in-memory snapshot and logs provider names only", async () => {
    const { pool } = rowsPool([
      { provider: "anthropic", ciphertext: encryptInstanceProviderKey("anthropic", FAKE_KEY) },
    ]);
    const log = capturingLog();
    await loadStoredServerProviderKeysAtBoot(pool, log);
    expect(serverProviderKey("anthropic")).toBe(FAKE_KEY);
    expect(log.lines).toEqual([
      { level: "info", message: "Stored provider keys loaded", fields: { providers: ["anthropic"] } },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain(FAKE_KEY);
  });

  test("fails open with a warning when the master key is missing", async () => {
    const { pool } = rowsPool([{ provider: "openai", ciphertext: encryptInstanceProviderKey("openai", "sk-fake-o") }]);
    delete process.env.SOMIC_SECRET_ENC_KEY;
    const log = capturingLog();
    await loadStoredServerProviderKeysAtBoot(pool, log);
    expect(serverProviderKey("openai")).toBeUndefined();
    expect(log.lines).toEqual([
      expect.objectContaining({
        level: "warn",
        fields: { providers: ["openai"], reason: "SOMIC_SECRET_ENC_KEY_missing" },
      }),
    ]);
  });

  test("fails open with a warning when the table cannot be read", async () => {
    replaceStoredServerProviderKeys({ openai: "sk-earlier" });
    const { pool } = rowsPool(new Error('relation "instance_provider_keys" does not exist'));
    const log = capturingLog();
    await loadStoredServerProviderKeysAtBoot(pool, log);
    expect(log.lines.map((line) => line.level)).toEqual(["warn"]);
    // The earlier snapshot is not replaced by a failed read.
    expect(serverProviderKey("openai")).toBe("sk-earlier");
  });
});
