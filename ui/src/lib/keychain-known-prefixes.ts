/**
 * Recognizes a pasted key by its public prefix so the add sheet can propose a
 * name, the API host, and the header the provider expects. Pure; no network.
 */

/** Header name sent on the wire; `authorization` means `Authorization: Bearer <value>`. */
export const BEARER_HEADER = "authorization";

export interface InferredKeychainEntry {
  name: string;
  /** Null when the firewall can't add the provider's auth header, so the key stays readable. */
  host: string | null;
  header: string;
}

interface KnownKeyFamily {
  prefixes: readonly string[];
  name: string;
  host: string | null;
  header: string;
}

// Prefixes and auth headers follow each provider's public API docs.
const KNOWN_KEY_FAMILIES: readonly KnownKeyFamily[] = [
  {
    prefixes: ["sk_live_", "sk_test_", "rk_live_", "rk_test_"],
    name: "STRIPE_KEY",
    host: "api.stripe.com",
    header: BEARER_HEADER,
  },
  // The runtime itself talks to GitHub (the connected account's pushes), so the server refuses github.com hosts: readable only.
  { prefixes: ["ghp_", "github_pat_", "gho_"], name: "GITHUB_TOKEN", host: null, header: BEARER_HEADER },
  // Some engine lanes call the model APIs directly from the shared project VM, so the server refuses these hosts: readable only.
  { prefixes: ["sk-ant-"], name: "ANTHROPIC_API_KEY", host: null, header: "x-api-key" },
  { prefixes: ["sk-proj-", "sk-"], name: "OPENAI_API_KEY", host: null, header: BEARER_HEADER },
  { prefixes: ["xoxb-", "xoxp-", "xapp-"], name: "SLACK_TOKEN", host: "slack.com", header: BEARER_HEADER },
  // Figma personal access tokens authenticate with X-Figma-Token; Bearer is for OAuth tokens only.
  { prefixes: ["figd_"], name: "FIGMA_TOKEN", host: "api.figma.com", header: "x-figma-token" },
  { prefixes: ["re_"], name: "RESEND_API_KEY", host: "api.resend.com", header: BEARER_HEADER },
  { prefixes: ["sbp_"], name: "SUPABASE_ACCESS_TOKEN", host: "api.supabase.com", header: BEARER_HEADER },
  // Linear personal keys go raw in Authorization (no Bearer), which a hidden key can't express: readable only.
  { prefixes: ["lin_api_"], name: "LINEAR_API_KEY", host: null, header: BEARER_HEADER },
  { prefixes: ["ntn_", "secret_"], name: "NOTION_TOKEN", host: "api.notion.com", header: BEARER_HEADER },
];

/** Longest prefix first, so `sk-ant-` wins over `sk-` and `sk-proj-` over `sk-`. */
const PREFIX_TABLE = KNOWN_KEY_FAMILIES.flatMap((family) => family.prefixes.map((prefix) => ({ prefix, family }))).sort(
  (left, right) => right.prefix.length - left.prefix.length,
);

export function inferKeychainEntryFromValue(value: string): InferredKeychainEntry | null {
  const trimmed = value.trim();
  const match = PREFIX_TABLE.find(({ prefix }) => trimmed.startsWith(prefix) && trimmed.length > prefix.length);
  if (!match) return null;
  return { name: match.family.name, host: match.family.host, header: match.family.header };
}

/**
 * Mirrors the engine's own env names (worker-engine `agent-env.ts` provider keys and
 * `git-credential-env.ts`), plus the reserved prefixes below. A keychain entry with one of these names would be shadowed
 * by the engine, so the server rejects it with `engine_reserved_name`; the sheet
 * proposes `MY_<NAME>` up front instead. The server stays the authority.
 */
export const ENGINE_RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_AGENT_SDK_CLIENT_APP",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CURSOR_API_KEY",
  "CURSOR_API_ENDPOINT",
  "CURSOR_API_URL",
  "CURSOR_CONFIG_DIR",
  "GH_TOKEN",
  "PLAYWRIGHT_BROWSERS_PATH",
]);

/** Mirrors the server: any name starting with one of these engine/runtime prefixes is reserved too. */
export const ENGINE_RESERVED_ENV_PREFIXES: readonly string[] = [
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
];

export function isEngineReservedName(name: string): boolean {
  return ENGINE_RESERVED_ENV_NAMES.has(name) || ENGINE_RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface ProposedKeychainName {
  name: string;
  /** Why the proposal differs from the obvious name; null when it does not. */
  reason: string | null;
}

export function proposeKeychainName(name: string): ProposedKeychainName {
  if (!isEngineReservedName(name)) return { name, reason: null };
  const renamed = `MY_${name}`;
  return { name: renamed, reason: `${name} is used by the agent's engine, so this key is saved as ${renamed}.` };
}

export const KEYCHAIN_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Mirrors the server: a project or team key's name must end in one of these. Personal keys may use any name. */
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

export function hasSharedKeychainNameSuffix(name: string): boolean {
  return SHARED_KEYCHAIN_NAME_SUFFIXES.some((suffix) => name.endsWith(suffix));
}
export const KEYCHAIN_VALUE_MIN_LENGTH = 12;

/** Turns free text ("Stripe dashboard") into an env-style name ("STRIPE_DASHBOARD"). */
export function toKeychainName(text: string): string {
  return text
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^[^A-Z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 64);
}
