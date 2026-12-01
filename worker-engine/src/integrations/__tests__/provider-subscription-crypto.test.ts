import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUSTOM_PROXY_TOKEN_MIN_LENGTH } from "@/integrations/provider-subscription-contract.ts";
import { redactKnownSecretForms } from "@/shared/redact-known-secret-forms.ts";
import {
  assertCodexCredentialIdentityUnchanged,
  type CodexChatGptAuthJson,
  decryptProviderSubscriptionCredentials,
  encryptProviderSubscriptionCredentials,
  isProviderSubscriptionCryptoConfigured,
  PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES,
  PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
  type ProviderSubscriptionCredentialBinding,
  parseClaudeSetupToken,
  parseCodexAuthJson,
  parseCustomProxyToken,
  parseProviderSubscriptionCredentialBundle,
  providerSubscriptionCredentialAad,
  readCodexAuthJsonFile,
} from "../provider-subscription-crypto.ts";

const KEY = "12345678901234567890123456789012";
const OTHER_KEY = "abcdefghijklmnopqrstuvwxyzABCDEF";

const CLAUDE_BINDING: ProviderSubscriptionCredentialBinding = {
  userId: "10000000-0000-4000-8000-000000000001",
  accountId: "20000000-0000-4000-8000-000000000002",
  provider: "claude",
  authEpoch: "30000000-0000-4000-8000-000000000003",
  envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
};

const CODEX_BINDING: ProviderSubscriptionCredentialBinding = {
  ...CLAUDE_BINDING,
  accountId: "20000000-0000-4000-8000-000000000004",
  provider: "codex",
};

const encodeBase64Url = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const jwtForAccount = (accountId: string): string =>
  `${encodeBase64Url({ alg: "RS256", typ: "JWT" })}.${encodeBase64Url({
    iss: "https://auth.openai.com",
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })}.signature`;

const codexAuth = (accountId = "acct-safe"): CodexChatGptAuthJson => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwtForAccount(accountId),
    access_token: `access-${"a".repeat(40)}`,
    refresh_token: `refresh-${"r".repeat(40)}`,
    account_id: accountId,
  },
  last_refresh: "2026-07-26T20:00:00Z",
});

afterEach(() => {
  delete process.env.SOMIC_SECRET_ENC_KEY;
});

describe("provider subscription credential schemas", () => {
  test("keeps only the smallest validated Claude setup-token value", () => {
    const token = `sk-ant-oat01-${"x".repeat(48)}`;
    expect(parseClaudeSetupToken({ setup_token: `  ${token}\n` })).toEqual({
      bundle_version: 1,
      provider: "claude",
      setup_token: token,
    });
    expect(() => parseClaudeSetupToken({ setup_token: token, email: "not-stored@example.com" })).toThrow(
      "Invalid provider subscription credential",
    );
    expect(() => parseClaudeSetupToken({ setup_token: "sk-ant-api03-not-a-setup-token" })).toThrow(
      "Invalid provider subscription credential",
    );
    expect(() =>
      parseClaudeSetupToken({
        setup_token: `sk-ant-oat01-${"x".repeat(32)}\u0000`,
      }),
    ).toThrow("Invalid provider subscription credential");
  });

  test("accepts only the pinned ChatGPT auth.json shape", () => {
    const auth = codexAuth();
    expect(parseCodexAuthJson(auth)).toEqual(auth);
    expect(
      parseCodexAuthJson({
        ...auth,
        agent_identity: null,
        personal_access_token: null,
        bedrock_api_key: null,
      }),
    ).toEqual(auth);

    for (const invalid of [
      { ...auth, auth_mode: "apikey" },
      { ...auth, OPENAI_API_KEY: "sk-platform" },
      { ...auth, personal_access_token: "pat-secret" },
      { ...auth, bedrock_api_key: { access_key: "secret" } },
      { ...auth, agent_identity: "identity-secret" },
      { ...auth, unexpected: "secret" },
      { ...auth, tokens: { ...auth.tokens, unexpected: "secret" } },
      { ...auth, tokens: { ...auth.tokens, account_id: "" } },
      { ...auth, tokens: { ...auth.tokens, id_token: "not-a-jwt" } },
      { ...auth, tokens: { ...auth.tokens, access_token: `${auth.tokens.access_token}\nsecret` } },
      { ...auth, last_refresh: "yesterday" },
      {
        ...auth,
        tokens: {
          ...auth.tokens,
          id_token: jwtForAccount("different-account"),
        },
      },
    ]) {
      expect(() => parseCodexAuthJson(invalid)).toThrow("Invalid provider subscription credential");
    }
  });

  test("rejects provider mismatch, nested unknown fields, and unsafe identity change", () => {
    const auth = codexAuth();
    expect(
      parseProviderSubscriptionCredentialBundle("codex", {
        bundle_version: 1,
        provider: "codex",
        auth_json: auth,
      }),
    ).toEqual({
      bundle_version: 1,
      provider: "codex",
      auth_json: auth,
    });
    expect(() =>
      parseProviderSubscriptionCredentialBundle("claude", {
        bundle_version: 1,
        provider: "codex",
        auth_json: auth,
      }),
    ).toThrow("Invalid provider subscription credential");
    expect(() =>
      parseProviderSubscriptionCredentialBundle("codex", {
        bundle_version: 1,
        provider: "codex",
        auth_json: auth,
        extra: true,
      }),
    ).toThrow("Invalid provider subscription credential");
    expect(() =>
      parseProviderSubscriptionCredentialBundle("other" as never, {
        bundle_version: 1,
        provider: "codex",
        auth_json: auth,
      }),
    ).toThrow("Invalid provider subscription credential");
    expect(() => assertCodexCredentialIdentityUnchanged(codexAuth("first"), codexAuth("second"))).toThrow(
      "Invalid provider subscription credential",
    );
    expect(() => assertCodexCredentialIdentityUnchanged(codexAuth("first"), codexAuth("first"))).not.toThrow();
  });

  test("never includes rejected credential values in thrown errors", () => {
    const marker = "UNIQUE-REJECTED-SECRET-MARKER";
    let message = "";
    try {
      parseCodexAuthJson({
        ...codexAuth(),
        OPENAI_API_KEY: marker,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Invalid provider subscription credential");
    expect(message).not.toContain(marker);
  });

  test("reads a bounded regular auth.json without following symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "provider-auth-test-"));
    const authPath = join(dir, "auth.json");
    await writeFile(authPath, JSON.stringify(codexAuth()), { mode: 0o600 });
    expect(await readCodexAuthJsonFile(authPath)).toEqual(codexAuth());

    const linkedPath = join(dir, "linked-auth.json");
    await symlink(authPath, linkedPath);
    await expect(readCodexAuthJsonFile(linkedPath)).rejects.toThrow("Invalid provider subscription credential");

    const oversizedPath = join(dir, "oversized-auth.json");
    await writeFile(oversizedPath, Buffer.alloc(PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES + 1, 0x61));
    await expect(readCodexAuthJsonFile(oversizedPath)).rejects.toThrow("Invalid provider subscription credential");
  });
});

describe("custom proxy credential bundle", () => {
  test("the minimum token length is long enough for known-secret redaction to catch it", () => {
    const token = "a".repeat(CUSTOM_PROXY_TOKEN_MIN_LENGTH);
    expect(parseCustomProxyToken("claude", { token }).token).toBe(token);
    expect(redactKnownSecretForms(`stderr: bearer ${token} rejected`, [token], "[REDACTED]")).toBe(
      "stderr: bearer [REDACTED] rejected",
    );
  });

  test("accepts one printable bearer token per provider and rejects everything else", () => {
    expect(parseCustomProxyToken("codex", { token: "lb_abc.DEF-123~" })).toEqual({
      bundle_version: 1,
      provider: "codex",
      kind: "custom_proxy",
      token: "lb_abc.DEF-123~",
    });
    expect(parseCustomProxyToken("codex", { token: "12345678" }).token).toBe("12345678");
    for (const input of [
      { token: "" },
      { token: "1234567" },
      { token: "has space" },
      { token: "tab\there" },
      { token: "x".repeat(4097) },
      { token: 42 },
      { token: "ok", extra: true },
      "lb_abc",
      null,
    ]) {
      expect(() => parseCustomProxyToken("claude", input)).toThrow("Invalid provider subscription credential");
    }
  });

  test("parses a stored proxy bundle for the bound provider only", () => {
    const stored = { bundle_version: 1, provider: "claude", kind: "custom_proxy", token: "tok-12345" };
    expect(parseProviderSubscriptionCredentialBundle("claude", stored)).toEqual({
      bundle_version: 1,
      provider: "claude",
      kind: "custom_proxy",
      token: "tok-12345",
    });
    expect(() => parseProviderSubscriptionCredentialBundle("codex", stored)).toThrow(
      "Invalid provider subscription credential",
    );
    expect(() => parseProviderSubscriptionCredentialBundle("claude", { ...stored, bundle_version: 2 })).toThrow(
      "Invalid provider subscription credential",
    );
    expect(() => parseProviderSubscriptionCredentialBundle("claude", { ...stored, setup_token: "x" })).toThrow(
      "Invalid provider subscription credential",
    );
  });

  test("round trips a proxy token through the vault under the account binding", () => {
    process.env.SOMIC_SECRET_ENC_KEY = KEY;
    const token = "lb_super-secret-token";
    const ciphertext = encryptProviderSubscriptionCredentials(CODEX_BINDING, {
      bundle_version: 1,
      provider: "codex",
      kind: "custom_proxy",
      token,
    });
    expect(ciphertext).not.toContain(token);
    expect(decryptProviderSubscriptionCredentials(CODEX_BINDING, ciphertext)).toEqual({
      bundle_version: 1,
      provider: "codex",
      kind: "custom_proxy",
      token,
    });
    expect(() => decryptProviderSubscriptionCredentials(CLAUDE_BINDING, ciphertext)).toThrow(
      "Could not open provider subscription credential",
    );
  });
});

describe("provider subscription authenticated encryption", () => {
  test("round trips with AES-GCM without exposing plaintext", () => {
    process.env.SOMIC_SECRET_ENC_KEY = KEY;
    const token = `sk-ant-oat01-${"x".repeat(48)}`;
    const ciphertext = encryptProviderSubscriptionCredentials(CLAUDE_BINDING, {
      setup_token: token,
    });
    const [, ivBase64, , tagBase64] = ciphertext.split(":");
    expect(ciphertext).toStartWith("v1:");
    expect(ciphertext).not.toContain(token);
    if (!ivBase64 || !tagBase64) throw new Error("encrypted envelope is malformed");
    expect(Buffer.from(ivBase64, "base64")).toHaveLength(12);
    expect(Buffer.from(tagBase64, "base64")).toHaveLength(16);
    expect(providerSubscriptionCredentialAad(CLAUDE_BINDING).toString("utf8")).toBe(
      [
        CLAUDE_BINDING.userId,
        CLAUDE_BINDING.accountId,
        CLAUDE_BINDING.provider,
        CLAUDE_BINDING.authEpoch,
        String(CLAUDE_BINDING.envelopeVersion),
      ].join("|"),
    );
    expect(decryptProviderSubscriptionCredentials(CLAUDE_BINDING, ciphertext)).toEqual({
      bundle_version: 1,
      provider: "claude",
      setup_token: token,
    });
    expect(
      encryptProviderSubscriptionCredentials(CLAUDE_BINDING, {
        setup_token: token,
      }),
    ).not.toBe(ciphertext);
    expect(isProviderSubscriptionCryptoConfigured()).toBe(true);
  });

  test("accepts the existing raw, hex, and base64 32-byte key conventions", () => {
    const token = `sk-ant-oat01-${"x".repeat(48)}`;
    const encodings = [KEY, Buffer.from(KEY, "utf8").toString("hex"), Buffer.from(KEY, "utf8").toString("base64")];
    for (const key of [...encodings, ...encodings.map((encoding) => ` \n${encoding}\t`)]) {
      process.env.SOMIC_SECRET_ENC_KEY = key;
      const ciphertext = encryptProviderSubscriptionCredentials(CLAUDE_BINDING, {
        setup_token: token,
      });
      expect(decryptProviderSubscriptionCredentials(CLAUDE_BINDING, ciphertext)).toEqual({
        bundle_version: 1,
        provider: "claude",
        setup_token: token,
      });
    }
  });

  test("fails closed for swapped AAD fields, versions, tamper, truncation, and wrong key", () => {
    process.env.SOMIC_SECRET_ENC_KEY = KEY;
    const ciphertext = encryptProviderSubscriptionCredentials(CODEX_BINDING, codexAuth());
    const invalidBindings: ProviderSubscriptionCredentialBinding[] = [
      { ...CODEX_BINDING, userId: "10000000-0000-4000-8000-000000000099" },
      { ...CODEX_BINDING, accountId: "20000000-0000-4000-8000-000000000099" },
      { ...CODEX_BINDING, provider: "claude" },
      { ...CODEX_BINDING, authEpoch: "30000000-0000-4000-8000-000000000099" },
      { ...CODEX_BINDING, envelopeVersion: 2 },
    ];
    for (const binding of invalidBindings) {
      expect(() => decryptProviderSubscriptionCredentials(binding, ciphertext)).toThrow(
        "Could not open provider subscription credential",
      );
    }

    const chars = [...ciphertext];
    chars[chars.length - 2] = chars[chars.length - 2] === "A" ? "B" : "A";
    expect(() => decryptProviderSubscriptionCredentials(CODEX_BINDING, chars.join(""))).toThrow(
      "Could not open provider subscription credential",
    );
    expect(() => decryptProviderSubscriptionCredentials(CODEX_BINDING, ciphertext.slice(0, -12))).toThrow(
      "Could not open provider subscription credential",
    );

    process.env.SOMIC_SECRET_ENC_KEY = OTHER_KEY;
    expect(() => decryptProviderSubscriptionCredentials(CODEX_BINDING, ciphertext)).toThrow(
      "Could not open provider subscription credential",
    );
  });

  test("rejects malformed bindings, keys, ciphertext, and oversized plaintext", () => {
    expect(isProviderSubscriptionCryptoConfigured()).toBe(false);
    process.env.SOMIC_SECRET_ENC_KEY = "short";
    expect(isProviderSubscriptionCryptoConfigured()).toBe(false);
    expect(() =>
      encryptProviderSubscriptionCredentials(CLAUDE_BINDING, {
        setup_token: `sk-ant-oat01-${"x".repeat(48)}`,
      }),
    ).toThrow("Provider subscription encryption is not configured");

    process.env.SOMIC_SECRET_ENC_KEY = KEY;
    expect(() =>
      encryptProviderSubscriptionCredentials(
        { ...CLAUDE_BINDING, userId: "not-a-uuid" },
        { setup_token: `sk-ant-oat01-${"x".repeat(48)}` },
      ),
    ).toThrow("Invalid provider subscription credential binding");
    expect(() =>
      encryptProviderSubscriptionCredentials(CLAUDE_BINDING, {
        setup_token: `sk-ant-oat01-${"x".repeat(PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES)}`,
      }),
    ).toThrow("Invalid provider subscription credential");
    expect(() => decryptProviderSubscriptionCredentials(CLAUDE_BINDING, "v1:not-base64:nope:nope")).toThrow(
      "Could not open provider subscription credential",
    );
  });
});
