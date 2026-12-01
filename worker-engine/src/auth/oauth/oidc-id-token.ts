/**
 * OpenID Connect ID-token verification for the direct login providers (Google, LinkedIn):
 * an RS256 signature checked against the provider's published JWKS, then the claims the
 * login ladder trusts — issuer, audience, expiry, issued-at and, when the flow sent one,
 * the nonce. Anything malformed, unsigned, mis-signed or out of policy is null: the
 * caller refuses the sign-in, it never falls back to the unverified payload.
 *
 * WebCrypto only (no JWT dependency). The JWKS is cached per provider, refreshed hourly and when a
 * token names a key the cache does not hold (provider key rotation), at most once a minute.
 */

import { createLogger } from "@/shared/logger.ts";

const log = createLogger("oidc-id-token");

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Clock skew tolerated on `exp` / `iat`, in seconds. */
const CLOCK_SKEW_SECONDS = 60;
/** How long a fetched key set is reused before a refresh. */
const JWKS_TTL_MS = 60 * 60 * 1000;
/** The oldest key set that may still verify a token while refreshes fail. */
const JWKS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Floor between two fetches triggered by an unknown `kid`, so a forged kid cannot hammer the provider. */
const JWKS_REFETCH_FLOOR_MS = 60 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 10_000;

/** Resolves a token's `kid` to the provider's RSA public key, or null when no such key is published. */
export type JwksKeySource = (kid: string) => Promise<CryptoKey | null>;

interface RsaJwk {
  kty: "RSA";
  kid: string;
  n: string;
  e: string;
}

function isRsaJwk(value: unknown): value is RsaJwk {
  if (!value || typeof value !== "object") return false;
  const key = value as Record<string, unknown>;
  // A key published for another purpose (`use: "enc"`) or algorithm never verifies a signature.
  if (key.use !== undefined && key.use !== "sig") return false;
  if (key.alg !== undefined && key.alg !== "RS256") return false;
  return (
    key.kty === "RSA" &&
    typeof key.kid === "string" &&
    key.kid.length > 0 &&
    typeof key.n === "string" &&
    typeof key.e === "string"
  );
}

function importRsaKey(jwk: RsaJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

/**
 * A cached key source over `jwksUri`. Concurrent lookups share one in-flight fetch, so a cold
 * cache (every process start) never refuses the sign-ins that arrive while the first fetch runs.
 * A failed refresh keeps the last good set until it is `JWKS_MAX_AGE_MS` old — a short provider
 * outage does not stop sign-ins — and past that age every kid is refused until a fetch succeeds.
 * A kid the set does not hold is always refused.
 */
export function createJwksKeySource(
  jwksUri: string,
  // Late-bound so a key source created once per process uses the `fetch` of the moment it refreshes.
  doFetch: FetchLike = (input, init) => fetch(input, init),
  now: () => number = Date.now,
): JwksKeySource {
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<void> | null = null;

  async function fetchKeys(): Promise<void> {
    try {
      const res = await doFetch(jwksUri, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        await res.body?.cancel();
        log.warn("jwks fetch non-2xx", { jwks_uri: jwksUri, status: res.status });
        return;
      }
      const body = (await res.json().catch(() => null)) as { keys?: unknown } | null;
      const published = Array.isArray(body?.keys) ? body.keys.filter(isRsaJwk) : [];
      const next = new Map<string, CryptoKey>();
      for (const jwk of published) {
        try {
          next.set(jwk.kid, await importRsaKey(jwk));
        } catch {
          // One unusable key must not hide the others.
        }
      }
      if (next.size === 0) {
        log.warn("jwks has no usable signing keys", { jwks_uri: jwksUri });
        return;
      }
      keys = next;
      fetchedAt = now();
    } catch (err) {
      log.warn("jwks fetch failed", { jwks_uri: jwksUri, error: String(err) });
    }
  }

  /** One fetch at a time; every caller that arrives meanwhile awaits the same one. */
  function refresh(): Promise<void> {
    if (!inflight) {
      lastAttemptAt = now();
      inflight = fetchKeys().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  function usableKey(kid: string): CryptoKey | null {
    return now() - fetchedAt <= JWKS_MAX_AGE_MS ? (keys.get(kid) ?? null) : null;
  }

  return async (kid) => {
    if (inflight) await inflight;
    if (now() - fetchedAt > JWKS_TTL_MS && now() - lastAttemptAt >= JWKS_REFETCH_FLOOR_MS) await refresh();
    const cached = usableKey(kid);
    if (cached) return cached;
    if (now() - lastAttemptAt < JWKS_REFETCH_FLOOR_MS) return null;
    await refresh();
    return usableKey(kid);
  };
}

interface IdTokenPolicy {
  /** Exact `iss` values the provider signs with (Google uses two spellings). */
  issuers: readonly string[];
  /** This deployment's client id: `aud` must name it. */
  audience: string;
  /** The nonce this flow sent on the authorize URL; required in the token when set. */
  nonce?: string;
  keys: JwksKeySource;
  /** Seconds since the epoch; injectable for tests. */
  nowSeconds?: number;
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const json = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
    return json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The `aud`/`azp` rules of OIDC Core 3.1.3.7: our client id is an audience, with several the `azp`
 * is ours, and an `azp` that is present always names us (a token issued to another client is refused).
 */
function audienceMatches(claims: Record<string, unknown>, audience: string): boolean {
  if (claims.azp !== undefined && claims.azp !== audience) return false;
  const aud = claims.aud;
  if (typeof aud === "string") return aud === audience;
  if (!Array.isArray(aud) || !aud.includes(audience)) return false;
  return aud.length === 1 || claims.azp === audience;
}

/** The verified claims of `idToken`, or null when any check fails. */
export async function verifyOidcIdToken(
  idToken: string,
  policy: IdTokenPolicy,
): Promise<Record<string, unknown> | null> {
  const parts = idToken.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
  const header = decodeSegment(headerSegment);
  // Pinning RS256 rejects `none` and the HS256-with-the-public-key confusion.
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string") return null;
  const claims = decodeSegment(payloadSegment);
  if (!claims) return null;

  const key = await policy.keys(header.kid);
  if (!key) return null;
  let signatureOk = false;
  try {
    signatureOk = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      Buffer.from(signatureSegment, "base64url"),
      new TextEncoder().encode(`${headerSegment}.${payloadSegment}`),
    );
  } catch {
    return null;
  }
  if (!signatureOk) return null;

  const now = policy.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof claims.iss !== "string" || !policy.issuers.includes(claims.iss)) return null;
  if (!audienceMatches(claims, policy.audience)) return null;
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= now) return null;
  if (typeof claims.iat !== "number" || claims.iat - CLOCK_SKEW_SECONDS > now) return null;
  if (policy.nonce !== undefined && claims.nonce !== policy.nonce) return null;
  if (typeof claims.sub !== "string" || claims.sub.length === 0) return null;
  return claims;
}
