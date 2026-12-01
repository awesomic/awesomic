import { describe, expect, test } from "bun:test";
import { BASE_AGENT_ENV_KEYS, PROVIDER_AGENT_ENV_KEYS } from "@/agent/providers/agent-env.ts";
import { GITHUB_TOKEN_ENV, gitCredentialEnvironment } from "@/agent/providers/git-credential-env.ts";
import { CLOUD_RUNNER_NAME } from "@/runtime/runtime-wire.ts";
import { CLOUD_RUNNER_RESERVED_KEYCHAIN_NAME } from "../config.ts";
import {
  engineReservedEnvNames,
  isKeychainSettingName,
  isReservedEnvName,
  keychainMaskedTail,
  keychainNameProblem,
  keychainValueProblem,
  SHARED_KEYCHAIN_NAME_SUFFIXES,
  suggestKeychainRename,
} from "../keychain-name.ts";

const SCOPES = ["project", "user", "team"] as const;

describe("keychain name policy", () => {
  test(`the worker's ${CLOUD_RUNNER_NAME} key cannot be created or used as a user keychain entry`, () => {
    expect(isReservedEnvName(CLOUD_RUNNER_RESERVED_KEYCHAIN_NAME)).toBe(true);
    for (const scope of SCOPES) {
      expect(keychainNameProblem(CLOUD_RUNNER_RESERVED_KEYCHAIN_NAME, scope)).toBe("reserved_name");
    }
  });

  test.each([
    "PATH",
    "HOME",
    "SHELL",
    "TMPDIR",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "NODE_OPTIONS",
    "NODE_PATH",
    "PYTHONPATH",
    "GIT_SSH_COMMAND",
    "GIT_CONFIG_COUNT",
    "SSH_AUTH_SOCK",
    "CURL_CA_BUNDLE",
    "BASH_ENV",
    "BASH_FUNC_X",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
  ])("%s is reserved by the runtime", (name) => {
    expect(isReservedEnvName(name)).toBe(true);
    for (const scope of SCOPES) expect(keychainNameProblem(name, scope)).toBe("reserved_name");
  });

  test.each([
    "MY_OPENAI_KEY",
    "GH_READONLY",
    "DATABASE_URL",
    "STRIPE_KEY",
    "MY_OPENAI_API_KEY",
    "A",
  ])("%s is accepted", (name) => {
    expect(keychainNameProblem(name, "user")).toBeNull();
  });

  test.each([
    "ANTHROPIC_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "CURSOR_API_KEY",
    "CURSOR_API_ENDPOINT",
    "PLAYWRIGHT_BROWSERS_PATH",
    "GH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_SHELL_PREFIX",
    "OPENAI_KEY",
    "ANTHROPIC_FOO",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "CODEX_FOO",
    "CURSOR_FOO",
    "OPENCODE_CONFIG",
    "NPM_CONFIG_REGISTRY",
    "BUN_CONFIG_REGISTRY",
  ])("%s is an engine name and gets a MY_ rename", (name) => {
    expect(keychainNameProblem(name, "user")).toBe("engine_reserved_name");
    expect(suggestKeychainRename(name)).toBe(`MY_${name}`);
    expect(keychainNameProblem(suggestKeychainRename(name), "user")).toBeNull();
  });

  test("the engine set is derived from the runtime allowlists, so a new provider key is reserved too", () => {
    const engine = engineReservedEnvNames();
    for (const key of BASE_AGENT_ENV_KEYS) expect(engine.has(key)).toBe(true);
    for (const keys of Object.values(PROVIDER_AGENT_ENV_KEYS))
      for (const key of keys) expect(engine.has(key)).toBe(true);
    const gitEnv = gitCredentialEnvironment({ token: "fake-token", commitIdentity: { name: "A", email: "a@x.test" } });
    for (const key of Object.keys(gitEnv)) expect(engine.has(key)).toBe(true);
    expect(engine.has(GITHUB_TOKEN_ENV)).toBe(true);
    expect(engine.has("GIT_AUTHOR_EMAIL")).toBe(true);
  });

  test.each(["", "lower", "1ABC", "_ABC", "A-B", "A B", "ÄBC", "A".repeat(65)])("%p is not a valid name", (name) => {
    expect(keychainNameProblem(name, "user")).toBe("invalid_name");
  });

  test("a 64-character name is the longest accepted, and a rename never exceeds it", () => {
    expect(keychainNameProblem(`K${"A".repeat(63)}`, "user")).toBeNull();
    expect(suggestKeychainRename("A".repeat(64))).toHaveLength(64);
  });
});

describe("keychain name policy — tool configuration names", () => {
  test.each([
    "XDG_CONFIG_HOME",
    "PIP_INDEX_URL",
    "UV_INDEX_URL",
    "PUB_HOSTED_URL",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "GEM_HOME",
    "BUNDLE_GEMFILE",
    "COMPOSER_HOME",
    "GOPROXY",
    "GOFLAGS",
    "GOPATH",
    "GONOSUMDB",
    "GOPRIVATE",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "MAVEN_OPTS",
    "GRADLE_OPTS",
    "PYTHONHOME",
    "LESS",
    "LESSOPEN",
    "LESSCLOSE",
    "LESSKEY",
    "LESSSECURE",
    "LESSCHARSET",
    "LESSHISTFILE",
    "BROWSER",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "MANPAGER",
    "GCONV_PATH",
    "GLIBC_TUNABLES",
    "LOCPATH",
  ])("%s is reserved at every scope", (name) => {
    for (const scope of SCOPES) expect(keychainNameProblem(name, scope)).toBe("reserved_name");
  });

  test("a GO name outside the exact list stays a normal name", () => {
    expect(keychainNameProblem("GOOGLE_MAPS_KEY", "project")).toBeNull();
  });

  test("a LESS name outside the exact list stays a normal name", () => {
    expect(keychainNameProblem("LESSON_KEY", "project")).toBeNull();
    expect(keychainNameProblem("LESSOPEN", "project")).toBe("reserved_name");
  });
});

describe("keychain name policy — shared keys need a credential suffix", () => {
  test.each([
    "DATABASE_URL",
    "SENTRY_DSN",
    "STRIPE_KEY",
    "CLIENT_ID",
    "GH_READONLY_TOKEN",
    "APP_SECRET",
    "ADMIN_PAT",
  ])("%s is accepted as a project and a team key", (name) => {
    expect(keychainNameProblem(name, "project")).toBeNull();
    expect(keychainNameProblem(name, "team")).toBeNull();
  });

  test.each([
    "FOO",
    "MAX_THINKING_TOKENS",
    "GH_READONLY",
    "STRIPE_KEYS",
    "A",
  ])("%s is refused as a shared key but kept as a personal one", (name) => {
    expect(keychainNameProblem(name, "project")).toBe("invalid_name");
    expect(keychainNameProblem(name, "team")).toBe("invalid_name");
    expect(keychainNameProblem(name, "user")).toBeNull();
  });

  test.each(["PIP_INDEX_URL", "PYTHONHOME", "XDG_CONFIG_HOME"])("%s is refused as a project key", (name) => {
    expect(keychainNameProblem(name, "project")).not.toBeNull();
  });

  test("the suffix list is the documented one", () => {
    expect([...SHARED_KEYCHAIN_NAME_SUFFIXES]).toEqual([
      "_KEY",
      "_TOKEN",
      "_SECRET",
      "_PASSWORD",
      "_USERNAME",
      "_PAT",
      "_DSN",
      "_URL",
      "_ID",
    ]);
  });
});

describe("keychain value policy", () => {
  test("values are 12 bytes to 8 KiB and carry no NUL", () => {
    expect(keychainValueProblem("K", "12345678")).toBe("value_too_short");
    expect(keychainValueProblem("K", "x".repeat(11))).toBe("value_too_short");
    expect(keychainValueProblem("K", "x".repeat(12))).toBeNull();
    expect(keychainValueProblem("K", "x".repeat(8192))).toBeNull();
    expect(keychainValueProblem("K", "x".repeat(8193))).toBe("value_too_long");
    expect(keychainValueProblem("K", "é".repeat(4097))).toBe("value_too_long");
    expect(keychainValueProblem("K", `${"x".repeat(12)}\0`)).toBe("invalid_value");
    expect(keychainValueProblem("K", "-----BEGIN KEY-----\nabc\n-----END KEY-----")).toBeNull();
  });

  test("a login username is 1 to 256 characters; its password keeps the 12-byte floor", () => {
    expect(keychainValueProblem("STAGING_ADMIN_USERNAME", "admin")).toBeNull();
    expect(keychainValueProblem("STAGING_ADMIN_USERNAME", "a")).toBeNull();
    expect(keychainValueProblem("STAGING_ADMIN_USERNAME", "")).toBe("value_too_short");
    expect(keychainValueProblem("STAGING_ADMIN_USERNAME", "u".repeat(256))).toBeNull();
    expect(keychainValueProblem("STAGING_ADMIN_USERNAME", "u".repeat(257))).toBe("value_too_long");
    expect(keychainValueProblem("STAGING_ADMIN_USERNAME", "adm\0n")).toBe("invalid_value");
    expect(keychainValueProblem("STAGING_ADMIN_PASSWORD", "short")).toBe("value_too_short");
    expect(keychainMaskedTail("admin")).toBeNull();
  });

  test("only values of 16 characters or more show a four-character tail", () => {
    expect(keychainMaskedTail("x".repeat(15))).toBeNull();
    expect(keychainMaskedTail("fake-test-value-4f2a")).toBe("4f2a");
    expect(keychainMaskedTail(`${"x".repeat(14)}😀😀`)).toBe("xx😀😀");
  });
});

describe("isKeychainSettingName", () => {
  test("names of plain settings let chat show the value", () => {
    for (const name of [
      "TEAM_SLUG",
      "MYSQL_USER",
      "MYSQL_HOST",
      "MYSQL_PORT",
      "VERCEL_TEAM_ID",
      "GITHUB_ORG",
      "smtp_email",
    ]) {
      expect(isKeychainSettingName(name)).toBe(true);
    }
  });

  test("credential names stay masked even when they end like a setting", () => {
    for (const name of [
      "DB_PASSWORD",
      "ADMIN_PIN",
      "SPACES_KEY_ID",
      "SESSION_ID",
      "AUTH_USER",
      "DATABASE_URL",
      "API_TOKEN",
      "PASSCODE",
      "PROD_HOST_SECRET",
    ]) {
      expect(isKeychainSettingName(name)).toBe(false);
    }
  });
});
