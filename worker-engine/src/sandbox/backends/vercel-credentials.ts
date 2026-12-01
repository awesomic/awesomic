const VERCEL_COMMAND_LOGS_PATH = /^\/api\/v2\/sandboxes\/sessions\/[^/]+\/cmd\/[^/]+\/logs$/;
type FetchInput = Parameters<typeof globalThis.fetch>[0];
type FetchInit = Parameters<typeof globalThis.fetch>[1];

/**
 * Vercel API credentials for self-hosted (non-OIDC) auth. The SDK's
 * `getCredentials` only reads a token from explicit `Sandbox.create/get`
 * params (`{ token, teamId, projectId }`, all-or-none) — it never reads
 * `VERCEL_TOKEN` from the environment. Returns only the shared fetch wrapper
 * when not fully configured so the SDK falls back to its OIDC path
 * (`VERCEL_OIDC_TOKEN`).
 */
export function vercelCredentials():
  | { token: string; teamId: string; projectId: string; fetch: typeof globalThis.fetch }
  | { fetch: typeof globalThis.fetch } {
  const token = process.env.VERCEL_TOKEN;
  const teamId = process.env.VERCEL_TEAM_ID;
  const projectId = process.env.VERCEL_PROJECT_ID;
  if (token && teamId && projectId) return { token, teamId, projectId, fetch: vercelApiFetch };
  return { fetch: vercelApiFetch };
}

/** Retention cleanup is credential-driven, not runtime-flag-driven. */
export function hasVercelCredentials(): boolean {
  return Boolean(
    process.env.VERCEL_OIDC_TOKEN ||
      (process.env.VERCEL_TOKEN && process.env.VERCEL_TEAM_ID && process.env.VERCEL_PROJECT_ID),
  );
}

export function isVercelCommandLogsUrl(input: FetchInput): boolean {
  const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
  try {
    return VERCEL_COMMAND_LOGS_PATH.test(new URL(rawUrl).pathname);
  } catch {
    return false;
  }
}

/**
 * Bun can throw `BrotliDecompressionError` while streaming Vercel's command-log
 * endpoint. Ask that endpoint for an identity body so a transient bad Brotli
 * frame cannot kill the whole agent turn. Other sandbox API calls keep the SDK's
 * default content negotiation.
 */
async function vercelApiFetchImpl(input: FetchInput, init?: FetchInit): Promise<Response> {
  if (!isVercelCommandLogsUrl(input)) return globalThis.fetch(input, init);
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => {
    headers.set(key, value);
  });
  headers.set("accept-encoding", "identity");
  return globalThis.fetch(input, { ...init, headers });
}

export const vercelApiFetch = Object.assign(vercelApiFetchImpl, {
  preconnect: globalThis.fetch.preconnect.bind(globalThis.fetch),
}) as typeof globalThis.fetch;
