import { BASE_AGENT_ENV_KEYS, PROVIDER_AGENT_ENV_KEYS } from "../agent/providers/agent-env.ts";
import { gitCredentialEnvironment } from "../agent/providers/git-credential-env.ts";
import { CLAUDE_CONFIG_DIR_ENV, CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV } from "../agent/providers/provider.ts";
import type { KeychainScopeType } from "../keychain/resolve.ts";
import { CLOUD_RUNNER_RESERVED_KEYCHAIN_NAME } from "./config.ts";

/**
 * Name and value policy for keychain entries, applied when a key is saved and
 * again when a turn resolves its keys. A keychain entry becomes an environment
 * variable in the agent's runtime, laid underneath the runtime's own variables.
 */

export const KEYCHAIN_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
export const KEYCHAIN_NAME_MAX_LENGTH = 64;
export const KEYCHAIN_VALUE_MIN_BYTES = 12;
export const KEYCHAIN_VALUE_MAX_BYTES = 8 * 1024;
/** Names a saved login's username goes under, e.g. `STAGING_ADMIN_USERNAME`. */
const KEYCHAIN_USERNAME_SUFFIX = "_USERNAME";
const KEYCHAIN_USERNAME_MAX_LENGTH = 256;
/** Values shorter than this show no tail at all. */
const MASKED_TAIL_MIN_LENGTH = 16;

/**
 * Names that change how the shell, a loader, an interpreter, git, ssh, TLS or
 * the network behave for everything the agent runs. The runtime does not set
 * all of them itself, so the underlay alone would not stop a keychain entry
 * from setting one.
 */
const RESERVED_EXACT_NAMES: ReadonlySet<string> = new Set([
  CLOUD_RUNNER_RESERVED_KEYCHAIN_NAME,
  "PATH",
  "HOME",
  "SHELL",
  "TMPDIR",
  "ENV",
  "BASH_ENV",
  "IFS",
  "PS4",
  "PROMPT_COMMAND",
  "SHELLOPTS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "RUBYLIB",
  "PERL5OPT",
  "PERL5LIB",
  "SSH_AUTH_SOCK",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "NO_PROXY",
  "BROWSER",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "MANPAGER",
  "GCONV_PATH",
  "GLIBC_TUNABLES",
  "LOCPATH",
  "GOPROXY",
  "GOFLAGS",
  "GOPATH",
  "GONOSUMDB",
  "GOPRIVATE",
  // less(1) reads these; a bare `LESS` prefix would also block names like `LESSON_KEY`.
  "LESS",
  "LESSOPEN",
  "LESSCLOSE",
  "LESSKEY",
  "LESSSECURE",
  "LESSCHARSET",
  "LESSHISTFILE",
]);
const RESERVED_PREFIXES = [
  "LD_",
  "DYLD_",
  "BASH_FUNC_",
  "GIT_",
  "SSL_CERT_",
  "XDG_",
  "PIP_",
  "UV_",
  "PUB_",
  "CARGO_",
  "RUSTUP_",
  "GEM_",
  "BUNDLE_",
  "COMPOSER_",
  "JAVA_",
  "JDK_",
  "MAVEN_",
  "GRADLE_",
  "PYTHON",
] as const;
const RESERVED_SUFFIXES = ["_PROXY"] as const;

export type KeychainNameProblem = "invalid_name" | "reserved_name" | "engine_reserved_name";
export type KeychainValueProblem = "value_too_short" | "value_too_long" | "invalid_value";

export function isReservedEnvName(name: string): boolean {
  return (
    RESERVED_EXACT_NAMES.has(name) ||
    RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    RESERVED_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

/**
 * Whole families of variables the engine CLIs, their SDKs and the runtimes
 * they start read as configuration. The runtime sets only some of them, so an
 * exact-name list would let a keychain entry such as `CLAUDE_CODE_SHELL_PREFIX`
 * reach every engine through the underlay. One rule for every scope.
 */
const ENGINE_RESERVED_PREFIXES = [
  "CLAUDE_",
  "ANTHROPIC_",
  "OPENAI_",
  "CODEX_",
  "CURSOR_",
  "OPENCODE_",
  "OTEL_",
  "NODE_",
  "NPM_CONFIG_",
  "BUN_",
] as const;

let engineNames: ReadonlySet<string> | null = null;

/** Every name the git environment of a turn with a GitHub credential carries, read off the builder itself. */
function gitEnvironmentNames(): string[] {
  const placeholder = "keychain-policy-placeholder";
  return Object.keys(
    gitCredentialEnvironment({ token: placeholder, commitIdentity: { name: placeholder, email: placeholder } }),
  );
}

/**
 * Every exact name the runtime itself sets for an engine: the shared base, each
 * provider's allowlist, the git credential and the subscription auth paths. A
 * keychain entry with one of these names would be shadowed, and the agent's
 * code would receive the engine's credential instead of the user's key.
 * Derived, so a key added to an allowlist is reserved with no edit here.
 */
export function engineReservedEnvNames(): ReadonlySet<string> {
  engineNames ??= new Set([
    ...BASE_AGENT_ENV_KEYS,
    ...Object.values(PROVIDER_AGENT_ENV_KEYS).flatMap((keys) => [...keys]),
    ...gitEnvironmentNames(),
    CLAUDE_CONFIG_DIR_ENV,
    CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV,
  ]);
  return engineNames;
}

/** The rename offered for an engine-reserved name, e.g. `MY_OPENAI_API_KEY`. */
export function suggestKeychainRename(name: string): string {
  return `MY_${name}`.slice(0, KEYCHAIN_NAME_MAX_LENGTH);
}

/**
 * A project or team key runs in other people's turns, so a denylist of
 * behavior-changing names (`XDG_CONFIG_HOME`, `LESSOPEN`, `JAVA_TOOL_OPTIONS`…)
 * can never be complete. Shared names must instead end in a suffix that only
 * ever names a credential or an address, which no tool reads as configuration.
 */
export const SHARED_KEYCHAIN_NAME_SUFFIXES = [
  "_KEY",
  "_TOKEN",
  "_SECRET",
  "_PASSWORD",
  "_USERNAME",
  "_PAT",
  "_DSN",
  "_URL",
  "_ID",
] as const;

/** Any of these in a keychain name marks it a credential, whatever else it says. */
const CREDENTIAL_NAME_PART =
  /PASS|SECRET|TOKEN|KEY|PRIVATE|CRED|AUTH|SESSION|COOKIE|SIGN|SALT|PIN|DSN|CERT|URL|URI|CONN/;
/** A name ending in one of these names a plain setting (who, where, which), not a credential. */
const SETTING_NAME_SUFFIX =
  /(?:^|_)(?:USER|USERNAME|HOST|HOSTNAME|PORT|REGION|BUCKET|ENDPOINT|CDN|EMAIL|ID|SLUG|ORG|OWNER|TEAM|NAME|SSL|ENV|DOMAIN)$/;

/**
 * Whether a readable keychain entry is a plain setting by its name, so chat may
 * show its value. Keychain rows also hold settings (a team slug, a database
 * user, a port); masking those rewrites every ordinary mention of the word — a
 * repo owner in a GitHub link — into the label. The name decides, never the
 * value's shape: a credential's value stays masked however short or plain it is.
 */
export function isKeychainSettingName(name: string): boolean {
  const upper = name.toUpperCase();
  return SETTING_NAME_SUFFIX.test(upper) && !CREDENTIAL_NAME_PART.test(upper);
}

/**
 * `scope` is where the key is stored: `project` and `team` keys also need a
 * credential suffix; a personal (`user`) key only reaches its author's turns.
 */
export function keychainNameProblem(name: string, scope: KeychainScopeType): KeychainNameProblem | null {
  if (name.length > KEYCHAIN_NAME_MAX_LENGTH || !KEYCHAIN_NAME_RE.test(name)) return "invalid_name";
  if (isReservedEnvName(name)) return "reserved_name";
  if (engineReservedEnvNames().has(name) || ENGINE_RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return "engine_reserved_name";
  }
  if (scope === "user") return null;
  if (scope === "project" || scope === "team") {
    return SHARED_KEYCHAIN_NAME_SUFFIXES.some((suffix) => name.endsWith(suffix)) ? null : "invalid_name";
  }
  // A scope this policy does not know fails closed.
  return "invalid_name";
}

export function keychainValueProblem(name: string, value: string): KeychainValueProblem | null {
  if (name.endsWith(KEYCHAIN_USERNAME_SUFFIX)) {
    // A username is an identifier, not a secret, and logins like "admin" are short.
    // The per-turn output mask only covers values at or above the redactor floor anyway.
    const length = Array.from(value).length;
    if (length < 1) return "value_too_short";
    if (length > KEYCHAIN_USERNAME_MAX_LENGTH) return "value_too_long";
  } else {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes < KEYCHAIN_VALUE_MIN_BYTES) return "value_too_short";
    if (bytes > KEYCHAIN_VALUE_MAX_BYTES) return "value_too_long";
  }
  // An environment variable cannot carry a NUL byte; the process would not start.
  if (value.includes("\0")) return "invalid_value";
  return null;
}

/** The only part of a value ever shown again: its last four characters, for values of 16 or more. */
export function keychainMaskedTail(value: string): string | null {
  const chars = Array.from(value);
  return chars.length >= MASKED_TAIL_MIN_LENGTH ? chars.slice(-4).join("") : null;
}
