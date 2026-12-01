import { isIP } from "node:net";
import { isReservedV4, isReservedV6 } from "@/security/egress-policy.ts";
import { CUSTOM_PROXY_BASE_URL_MAX_LENGTH } from "./provider-subscription-contract.ts";

export type CustomProxyBaseUrlRejection =
  | "invalid_url"
  | "https_required"
  | "credentials_not_allowed"
  | "query_not_allowed"
  | "too_long"
  | "invalid_hostname";

export type NormalizedCustomProxyBaseUrl =
  | { ok: true; baseUrl: string; hostname: string }
  | { ok: false; reason: CustomProxyBaseUrlRejection };

/**
 * The CLIs that use a custom proxy run on Studio's worker/host or in the
 * sandbox, never on the user's machine, so a proxy on a private or special
 * address would aim bearer-carrying requests at Studio's own network. Every
 * such host is refused: localhost, and any IPv4/IPv6 literal the egress policy
 * classifies as reserved (loopback, RFC1918, CGNAT, link-local incl. IMDS, 0/8,
 * multicast, 240/4, documentation, ULA, IPv4-mapped, 6to4, unspecified).
 */
function isReservedHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  const family = isIP(hostname);
  if (family === 4) return isReservedV4(hostname);
  if (family === 6) return isReservedV6(hostname);
  return false;
}

/**
 * Validate and canonicalize a user-entered proxy root URL (D2). Pure: no DNS,
 * no network. Requires https, keeps the path (a proxy may live under
 * `/gateway`), strips trailing slashes, lower-cases the host, and rejects
 * anything that could smuggle credentials or extra request state into the
 * CLI's base URL.
 */
export function normalizeCustomProxyBaseUrl(raw: string): NormalizedCustomProxyBaseUrl {
  const input = raw.trim();
  if (input.length > CUSTOM_PROXY_BASE_URL_MAX_LENGTH) return { ok: false, reason: "too_long" };
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol === "http:") return { ok: false, reason: "https_required" };
  if (url.protocol !== "https:") return { ok: false, reason: "invalid_url" };
  if (url.username || url.password) return { ok: false, reason: "credentials_not_allowed" };
  // `new URL("https://h/?")` reports an empty search, so look at the raw text too.
  if (url.search || url.hash || input.includes("?") || input.includes("#")) {
    return { ok: false, reason: "query_not_allowed" };
  }
  // WHATWG URL keeps IPv6 literals bracketed in `hostname`; compare the bare address.
  // A trailing dot is the same name in DNS ("localhost." resolves like "localhost"), so
  // classify and store the canonical form without it.
  const hostname = (url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname)
    .toLowerCase()
    .replace(/\.+$/, "");
  if (hostname.length === 0) return { ok: false, reason: "invalid_hostname" };
  if (!hostname || isReservedHost(hostname)) return { ok: false, reason: "invalid_hostname" };
  const path = url.pathname.replace(/\/+$/, "");
  const baseUrl = `${url.protocol}//${url.host.toLowerCase()}${path}`;
  return { ok: true, baseUrl, hostname };
}

/** Codex speaks the Responses API under `<root>/v1`; the user enters the root (D4). */
export function customProxyCodexBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
}

/**
 * The proxy host handed to the sandbox egress lease. This is defence in depth,
 * not the control that protects the token, and it enforces less than its name
 * suggests: `allowProviderEgress` is a no-op whenever the sandbox already has
 * public egress (the product default on Vercel), so on a normal turn this list
 * adds nothing, and it matches domains by SNI, so it never pins an address and
 * cannot keep a hostname from resolving elsewhere.
 *
 * What stops a DNS rebind from delivering the token is TLS. The base URL keeps
 * the hostname, so the CLI validates the certificate against it, and an
 * internal or metadata address cannot present a valid one. Certificate validation,
 * not address pinning, is the control.
 */
export function customProxyEgressDomains(baseUrl: string): string[] {
  const { hostname } = new URL(baseUrl);
  return [hostname.startsWith("[") ? hostname.slice(1, -1) : hostname];
}
