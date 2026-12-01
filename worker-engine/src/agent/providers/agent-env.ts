import {
  CLAUDE_CONFIG_DIR_ENV,
  CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV,
  PROVIDER_AUTH_HOME_ENV,
  type ProviderAuthInput,
} from "./provider.ts";

type AgentProviderId = "claude" | "codex" | "opencode" | "cursor";
/**
 * Exported as names only: `shared/keychain-name.ts` reserves every name here and
 * in `PROVIDER_AGENT_ENV_KEYS`, because the engine's own value would shadow a
 * keychain entry of the same name.
 */
export const BASE_AGENT_ENV_KEYS: ReadonlySet<string> = new Set([
  "CI",
  "CODEX_SANDBOX_MODE",
  "FORCE_COLOR",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NODE_EXTRA_CA_CERTS",
  "NO_COLOR",
  "PATH",
  // Where Playwright keeps browsers (on a Vercel VM the chat launcher sets the
  // chat's own folder, see SANDBOX_AGENT_PLAYWRIGHT_BROWSERS_PATH in
  // sandbox/image/manifest.ts). Every provider's
  // agent writes and runs scripts that may call Playwright directly (not just
  // through the browser/quality MCP servers, which already get this var on
  // their own subprocess env in sandbox-mcp.ts / cursor/mcp-registry.ts), so
  // this belongs in the shared base rather than duplicated per provider. The
  // value is a browser directory — not a secret — so allowlisting it
  // carries no credential-exposure risk.
  "PLAYWRIGHT_BROWSERS_PATH",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SHELL",
  "TERM",
  "TMP",
  "TMPDIR",
  "TEMP",
  "USER",
]);

export const PROVIDER_AGENT_ENV_KEYS: Record<AgentProviderId, ReadonlySet<string>> = {
  claude: new Set([
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_AGENT_SDK_CLIENT_APP",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
  ]),
  codex: new Set(["CODEX_API_KEY", "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"]),
  // cursor-agent CLI auth. CURSOR_API_KEY is the user API key (Cursor dashboard →
  // Integrations → User API Keys). CURSOR_API_ENDPOINT overrides the control-plane
  // base endpoint (verified against `cursor-agent --help`; default api2.cursor.sh) —
  // this is what the isolated-runtime broker sets to /proxy/cursor. `CURSOR_API_URL`
  // is kept only for backward-compat with any older config that set it; the CLI
  // itself reads CURSOR_API_ENDPOINT. The Admin API key (spend reconciliation) is
  // NEVER in this set — it stays host-side, never forwarded into the agent subprocess.
  cursor: new Set(["CURSOR_API_KEY", "CURSOR_API_ENDPOINT", "CURSOR_API_URL", "CURSOR_CONFIG_DIR"]),
  opencode: new Set([
    "OPENCODE_AUTO_SHARE",
    "OPENCODE_CLIENT",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_DISABLE_AUTOUPDATE",
    "OPENCODE_DISABLE_DEFAULT_PLUGINS",
    "OPENCODE_DISABLE_MODELS_FETCH",
    "OPENCODE_DISABLE_PRUNE",
    "OPENCODE_DISABLE_TERMINAL_TITLE",
    "OPENCODE_PERMISSION",
  ]),
};

const DENIED_AGENT_ENV_PREFIXES = ["SPACES_"] as const;

/**
 * Platform credentials a `custom_proxy` turn must never carry: the child talks to
 * a user-controlled endpoint, so only the user's own proxy token (supplied by the
 * call site through `extra`) may authenticate it. Config-dir keys stay.
 */
const PLATFORM_CREDENTIAL_ENV_KEYS: Record<"claude" | "codex", readonly string[]> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
  ],
  codex: ["CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
};

function isDeniedAgentEnvKey(key: string): boolean {
  return DENIED_AGENT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function agentProcessEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
  provider: AgentProviderId,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  const allowed = PROVIDER_AGENT_ENV_KEYS[provider];
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") continue;
    if (isDeniedAgentEnvKey(key)) continue;
    if (BASE_AGENT_ENV_KEYS.has(key) || allowed.has(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (isDeniedAgentEnvKey(key)) continue;
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

export function agentProcessEnvForAuth(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
  provider: AgentProviderId,
  auth: ProviderAuthInput | undefined,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  if (auth?.source === "custom_proxy") {
    if (auth.provider !== provider) throw new Error("Provider auth input mismatch");
    const scrubbed: Record<string, string | undefined> = { ...source };
    for (const key of PLATFORM_CREDENTIAL_ENV_KEYS[provider]) delete scrubbed[key];
    return agentProcessEnv(scrubbed, provider, extra);
  }
  const out = agentProcessEnv(source, provider, extra);
  if (!auth || auth.source !== "user_subscription") return out;
  if (auth.provider !== provider || (provider !== "claude" && provider !== "codex")) {
    throw new Error("Provider auth input mismatch");
  }
  if (provider === "claude") {
    delete out.ANTHROPIC_API_KEY;
    delete out.ANTHROPIC_AUTH_TOKEN;
    delete out.ANTHROPIC_BASE_URL;
    delete out.ANTHROPIC_CUSTOM_HEADERS;
    delete out.CLAUDE_CODE_USE_BEDROCK;
    delete out.CLAUDE_CODE_USE_VERTEX;
    const tokenFile = auth.providerEnv[CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV];
    const token = auth.providerEnv.CLAUDE_CODE_OAUTH_TOKEN;
    const authHome = auth.providerEnv[PROVIDER_AUTH_HOME_ENV];
    const configDir = auth.providerEnv[CLAUDE_CONFIG_DIR_ENV];
    if ((authHome && !configDir) || (!authHome && configDir) || (tokenFile && (!authHome || !configDir))) {
      throw new Error("Claude subscription auth isolation input is incomplete");
    }
    if (authHome && configDir) {
      out[PROVIDER_AUTH_HOME_ENV] = authHome;
      out[CLAUDE_CONFIG_DIR_ENV] = configDir;
    }
    if (tokenFile) {
      out[CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV] = tokenFile;
      delete out.CLAUDE_CODE_OAUTH_TOKEN;
    } else if (token) {
      out.CLAUDE_CODE_OAUTH_TOKEN = token;
    } else {
      throw new Error("Claude subscription auth input is incomplete");
    }
  } else {
    delete out.CODEX_API_KEY;
    delete out.OPENAI_API_KEY;
    delete out.OPENAI_BASE_URL;
    const codexHome = auth.providerEnv.CODEX_HOME;
    if (!codexHome) throw new Error("Codex subscription auth input is incomplete");
    out.CODEX_HOME = codexHome;
  }
  return out;
}
