/**
 * Checks a provider API key an admin pasted in Settings → Models before it is
 * stored: a local format check, then ONE read-only call to the provider's own
 * fixed host. The URL never depends on input, redirects are refused, and neither
 * the key nor the provider's reply body is logged or returned.
 */

import type { ServerKeyProvider } from "@/shared/server-provider-keys.ts";

export const PROVIDER_KEY_MAX_LENGTH = 512;
export const PROVIDER_KEY_CHECK_TIMEOUT_MS = 10_000;

/** The prefix each provider's keys carry. */
export const PROVIDER_KEY_PREFIX: Readonly<Record<ServerKeyProvider, string>> = Object.freeze({
  anthropic: "sk-ant-",
  openai: "sk-",
  openrouter: "sk-or-",
});

/**
 * Prefixes that mark a key as another provider's even though it carries this
 * provider's prefix: an Anthropic or OpenRouter key also starts with `sk-`.
 */
const FOREIGN_PREFIXES: Readonly<Record<ServerKeyProvider, readonly string[]>> = Object.freeze({
  anthropic: [],
  openai: [PROVIDER_KEY_PREFIX.anthropic, PROVIDER_KEY_PREFIX.openrouter],
  openrouter: [],
});

/** The one URL each provider's key is checked against. */
export const PROVIDER_KEY_CHECK_URL: Readonly<Record<ServerKeyProvider, string>> = Object.freeze({
  anthropic: "https://api.anthropic.com/v1/models",
  openai: "https://api.openai.com/v1/models",
  openrouter: "https://openrouter.ai/api/v1/key",
});

const ANTHROPIC_VERSION = "2023-06-01";

export type ProviderKeyCheck =
  | { ok: true }
  /** `format`: refused locally; `invalid`: the provider said 401/403; `unavailable`: no verdict (network, timeout, 5xx, other). */
  | { ok: false; reason: "format" | "invalid" | "unavailable" };

export function isWellFormedProviderKey(provider: ServerKeyProvider, key: string): boolean {
  if (key.length === 0 || key.length > PROVIDER_KEY_MAX_LENGTH || /\s/.test(key)) return false;
  if (!key.startsWith(PROVIDER_KEY_PREFIX[provider])) return false;
  return !FOREIGN_PREFIXES[provider].some((prefix) => key.startsWith(prefix));
}

function checkHeaders(provider: ServerKeyProvider, key: string): Record<string, string> {
  return provider === "anthropic"
    ? { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION }
    : { Authorization: `Bearer ${key}` };
}

export type ProviderKeyFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function validateProviderKey(
  provider: ServerKeyProvider,
  key: string,
  options: { fetch?: ProviderKeyFetch; timeoutMs?: number } = {},
): Promise<ProviderKeyCheck> {
  if (!isWellFormedProviderKey(provider, key)) return { ok: false, reason: "format" };
  const fetchImpl: ProviderKeyFetch = options.fetch ?? ((url, init) => fetch(url, init));
  let response: Response;
  try {
    response = await fetchImpl(PROVIDER_KEY_CHECK_URL[provider], {
      method: "GET",
      headers: checkHeaders(provider, key),
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? PROVIDER_KEY_CHECK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  // The body is never read: a verdict needs only the status.
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return { ok: true };
  if (response.status === 401 || response.status === 403) return { ok: false, reason: "invalid" };
  return { ok: false, reason: "unavailable" };
}
