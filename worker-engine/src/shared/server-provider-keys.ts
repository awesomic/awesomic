/**
 * The one reader of Studio's own provider API keys (Anthropic, OpenAI, OpenRouter).
 *
 * A key reaches Studio two ways: the worker's environment (Production, every `.env`
 * install), or an admin pasting it in Settings → Models, which stores it encrypted in
 * `instance_provider_keys` (`integrations/instance-provider-keys.ts`). A non-empty env
 * value always wins, so an operator's explicit configuration is never overridden by a
 * stored row. "Set" means non-empty after trimming.
 *
 * Stored keys are a boot snapshot: the worker loads them once at boot and the write
 * route replaces the snapshot in-process after every save or delete. There is no
 * polling; the self-host compose runs exactly one worker, and a multi-worker deployment
 * configures its keys through env, which always wins.
 *
 * Every other module reads a key through `serverProviderKey`; the guard test
 * `__tests__/server-provider-keys-guard.test.ts` rejects a new bare
 * `process.env.*_API_KEY` read for these providers.
 */

export const SERVER_KEY_PROVIDERS = ["anthropic", "openai", "openrouter"] as const;
export type ServerKeyProvider = (typeof SERVER_KEY_PROVIDERS)[number];

/** The env var that configures each provider's key. */
export const SERVER_KEY_ENV: Readonly<Record<ServerKeyProvider, string>> = Object.freeze({
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
});

export type ServerKeySource = "env" | "stored";

export function isServerKeyProvider(value: unknown): value is ServerKeyProvider {
  return typeof value === "string" && (SERVER_KEY_PROVIDERS as readonly string[]).includes(value);
}

type Env = Readonly<Record<string, string | undefined>>;

let storedKeys: Partial<Record<ServerKeyProvider, string>> = {};
const listeners = new Set<(provider: ServerKeyProvider) => void>();

function envKey(provider: ServerKeyProvider, env: Env): string | undefined {
  const value = env[SERVER_KEY_ENV[provider]]?.trim();
  return value ? value : undefined;
}

/** The key Studio uses for this provider: env first, then the stored key; `undefined` when neither is set. */
export function serverProviderKey(provider: ServerKeyProvider, env: Env = process.env): string | undefined {
  return envKey(provider, env) ?? storedKeys[provider];
}

/** Where the effective key comes from, or `null` when the provider has none. Never the value. */
export function serverProviderKeySource(provider: ServerKeyProvider, env: Env = process.env): ServerKeySource | null {
  if (envKey(provider, env)) return "env";
  return storedKeys[provider] ? "stored" : null;
}

/**
 * The env-shaped overlay a child process or env-keyed helper receives: every provider
 * with a stored key and no env value, under its env var name. Env-configured keys are
 * left out because the caller's own env allowlist already carries them.
 */
export function storedServerProviderKeyEnv(env: Env = process.env): Record<string, string> {
  const overlay: Record<string, string> = {};
  for (const provider of SERVER_KEY_PROVIDERS) {
    const stored = storedKeys[provider];
    if (stored && !envKey(provider, env)) overlay[SERVER_KEY_ENV[provider]] = stored;
  }
  return overlay;
}

/**
 * `env` plus every stored-only key under its env var name: the env a child process or an
 * env-keyed check would see had the admin put the key in `.env`. Use it where `process.env`
 * is the *source* of an allowlisted child env, so a stored key reaches exactly the children
 * the env key reaches and every scrub that drops the env key (custom proxy, personal plan)
 * drops it too. Never hand it to a child wholesale.
 */
export function withStoredServerProviderKeys(env: Env = process.env): Record<string, string | undefined> {
  return { ...env, ...storedServerProviderKeyEnv(env) };
}

/** Replace the whole stored snapshot (boot load). */
export function replaceStoredServerProviderKeys(keys: Partial<Record<ServerKeyProvider, string>>): void {
  const next: Partial<Record<ServerKeyProvider, string>> = {};
  for (const provider of SERVER_KEY_PROVIDERS) {
    const value = keys[provider]?.trim();
    if (value) next[provider] = value;
  }
  const changed = SERVER_KEY_PROVIDERS.filter((provider) => next[provider] !== storedKeys[provider]);
  storedKeys = next;
  for (const provider of changed) notify(provider);
}

/** Set or clear one stored key after a save or delete (`null` clears). */
export function setStoredServerProviderKey(provider: ServerKeyProvider, value: string | null): void {
  const trimmed = value?.trim() || undefined;
  if (trimmed === storedKeys[provider]) return;
  const next = { ...storedKeys };
  if (trimmed) next[provider] = trimmed;
  else delete next[provider];
  storedKeys = next;
  notify(provider);
}

/**
 * Subscribe to stored-key changes (boot feature switches that depend on a key re-check
 * here). Returns the unsubscribe function.
 */
export function onServerProviderKeyChange(listener: (provider: ServerKeyProvider) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(provider: ServerKeyProvider): void {
  for (const listener of listeners) {
    try {
      listener(provider);
    } catch {
      // A listener's failure never blocks a key save; each listener logs its own errors.
    }
  }
}
