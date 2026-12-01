import { describe, expect, test } from "bun:test";
import {
  BEARER_HEADER,
  hasSharedKeychainNameSuffix,
  inferKeychainEntryFromValue,
  isEngineReservedName,
  proposeKeychainName,
  toKeychainName,
} from "../keychain-known-prefixes";

const FAKE_TAIL = "FAKEfake0000fake";

describe("inferKeychainEntryFromValue", () => {
  test.each([
    ["sk_live_", "STRIPE_KEY", "api.stripe.com", BEARER_HEADER],
    ["sk_test_", "STRIPE_KEY", "api.stripe.com", BEARER_HEADER],
    ["rk_live_", "STRIPE_KEY", "api.stripe.com", BEARER_HEADER],
    ["rk_test_", "STRIPE_KEY", "api.stripe.com", BEARER_HEADER],
    ["ghp_", "GITHUB_TOKEN", null, BEARER_HEADER],
    ["github_pat_", "GITHUB_TOKEN", null, BEARER_HEADER],
    ["gho_", "GITHUB_TOKEN", null, BEARER_HEADER],
    ["sk-ant-", "ANTHROPIC_API_KEY", null, "x-api-key"],
    ["sk-proj-", "OPENAI_API_KEY", null, BEARER_HEADER],
    ["sk-", "OPENAI_API_KEY", null, BEARER_HEADER],
    ["xoxb-", "SLACK_TOKEN", "slack.com", BEARER_HEADER],
    ["xoxp-", "SLACK_TOKEN", "slack.com", BEARER_HEADER],
    ["xapp-", "SLACK_TOKEN", "slack.com", BEARER_HEADER],
    ["figd_", "FIGMA_TOKEN", "api.figma.com", "x-figma-token"],
    ["re_", "RESEND_API_KEY", "api.resend.com", BEARER_HEADER],
    ["sbp_", "SUPABASE_ACCESS_TOKEN", "api.supabase.com", BEARER_HEADER],
    ["lin_api_", "LINEAR_API_KEY", null, BEARER_HEADER],
    ["ntn_", "NOTION_TOKEN", "api.notion.com", BEARER_HEADER],
    ["secret_", "NOTION_TOKEN", "api.notion.com", BEARER_HEADER],
  ])("%s → %s at %s", (prefix, name, host, header) => {
    expect(inferKeychainEntryFromValue(`${prefix}${FAKE_TAIL}`)).toEqual({ name, host, header });
  });

  test("the longest prefix wins: sk-ant- is Anthropic, not OpenAI", () => {
    expect(inferKeychainEntryFromValue(`sk-ant-api03-${FAKE_TAIL}`)?.name).toBe("ANTHROPIC_API_KEY");
    expect(inferKeychainEntryFromValue(`sk-proj-${FAKE_TAIL}`)?.name).toBe("OPENAI_API_KEY");
  });

  test("unknown values, bare prefixes and empty input are not guessed", () => {
    expect(inferKeychainEntryFromValue(`pk_${FAKE_TAIL}`)).toBeNull();
    expect(inferKeychainEntryFromValue("sk-")).toBeNull();
    expect(inferKeychainEntryFromValue("")).toBeNull();
  });

  test("surrounding whitespace from a paste is ignored", () => {
    expect(inferKeychainEntryFromValue(`  ghp_${FAKE_TAIL}\n`)?.name).toBe("GITHUB_TOKEN");
  });
});

describe("proposeKeychainName", () => {
  test("engine names become MY_<NAME> with the reason", () => {
    expect(proposeKeychainName("ANTHROPIC_API_KEY")).toEqual({
      name: "MY_ANTHROPIC_API_KEY",
      reason: "ANTHROPIC_API_KEY is used by the agent's engine, so this key is saved as MY_ANTHROPIC_API_KEY.",
    });
    expect(proposeKeychainName("OPENAI_API_KEY").name).toBe("MY_OPENAI_API_KEY");
  });

  test("names under a reserved engine/runtime prefix are renamed too", () => {
    for (const name of [
      "CLAUDE_X",
      "ANTHROPIC_ORG",
      "OPENAI_ORG_ID",
      "CODEX_X",
      "CURSOR_X",
      "OPENCODE_X",
      "OTEL_EXPORTER",
      "NODE_ENV",
      "NPM_CONFIG_REGISTRY",
      "BUN_INSTALL",
    ]) {
      expect(isEngineReservedName(name)).toBe(true);
      expect(proposeKeychainName(name).name).toBe(`MY_${name}`);
    }
  });

  test("other names pass through untouched", () => {
    expect(proposeKeychainName("STRIPE_KEY")).toEqual({ name: "STRIPE_KEY", reason: null });
    expect(isEngineReservedName("OPENAI_KEY_BACKUP")).toBe(true);
    expect(isEngineReservedName("MY_OPENAI_API_KEY")).toBe(false);
    expect(isEngineReservedName("NODEJS_TOKEN")).toBe(false);
  });
});

describe("hasSharedKeychainNameSuffix", () => {
  test("project and team names end in a credential suffix", () => {
    for (const name of ["STRIPE_KEY", "GH_PAT", "SENTRY_DSN", "DATABASE_URL", "CLIENT_ID", "APP_SECRET"]) {
      expect(hasSharedKeychainNameSuffix(name)).toBe(true);
    }
    for (const name of ["STRIPE", "MY_KEYS", "TOKEN", "DATABASE_URL_2"]) {
      expect(hasSharedKeychainNameSuffix(name)).toBe(false);
    }
  });

  test("every name the sheet proposes from a pasted key already complies", () => {
    for (const prefix of [
      "sk_test_",
      "ghp_",
      "sk-ant-",
      "sk-proj-",
      "xoxb-",
      "figd_",
      "re_",
      "sbp_",
      "lin_api_",
      "ntn_",
    ]) {
      const inferred = inferKeychainEntryFromValue(`${prefix}${FAKE_TAIL}`);
      const proposed = proposeKeychainName(inferred?.name ?? "").name;
      expect(hasSharedKeychainNameSuffix(proposed)).toBe(true);
    }
  });
});

describe("toKeychainName", () => {
  test("normalizes free text into an env-style name", () => {
    expect(toKeychainName(" Stripe dashboard ")).toBe("STRIPE_DASHBOARD");
    expect(toKeychainName("2nd admin-login!")).toBe("ND_ADMIN_LOGIN");
    expect(toKeychainName("???")).toBe("");
  });
});
