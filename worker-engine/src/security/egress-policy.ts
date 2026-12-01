import { isIP } from "node:net";

export interface EgressPolicyResult {
  ok: boolean;
  reason?: string;
  hostname?: string;
}

const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain"]);
const PUSH_ENDPOINT_MAX_LENGTH = 2048;
const PUSH_ENDPOINT_EXACT_HOSTS = new Set([
  "fcm.googleapis.com",
  // Chromium's staging channel uses this exact Web Push service host. Keep it
  // exact: a wildcard google.com allowance would widen the SSRF boundary.
  "jmt17.google.com",
  "web.push.apple.com",
]);
const PUSH_ENDPOINT_SUBDOMAIN_HOSTS = ["push.services.mozilla.com", "notify.windows.com"] as const;

/**
 * Single source of truth for "is this a reserved/internal destination we must
 * never fetch on a user's behalf". `isReservedIp` fails CLOSED on a non-IP
 * string (callers that resolve DNS pass real addresses; a malformed value must
 * be rejected). Shared by api/routes/links.ts (OG fetch / url-import enqueue)
 * and tools/browser-utils.ts (researcher browse_url + the Playwright crawler)
 * so the egress validators cannot drift apart (AGENTS.md § Large-file rule — a weaker
 * parallel copy in browser-utils was how the researcher/url-import SSRF gap
 * happened). Covers IPv4 (loopback/private/link-local/CGNAT/multicast/reserved,
 * incl. cloud IMDS 169.254.169.254 + 100.100.100.200) and IPv6 (loopback/
 * unspecified/IPv4-mapped/ULA/link-local/site-local/multicast).
 */
export function isReservedIp(ip: string): boolean {
  // Strip IPv6 brackets if the caller passed a URL hostname directly.
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const fam = isIP(bare);
  if (!fam) return true; // not an IP → treat as reserved (caller will reject)
  if (fam === 4) return isReservedV4(bare);
  return isReservedV6(bare.toLowerCase());
}

export function isReservedV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local (incl. 169.254.169.254 metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10 (incl. 100.100.100.200 IMDS)
  // IANA special-purpose ranges: protocol assignments, documentation,
  // deprecated 6to4 relay and benchmark networks are not public media hosts.
  if (a === 192 && ((b === 0 && (parts[2] === 0 || parts[2] === 2)) || (b === 88 && parts[2] === 99))) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && parts[2] === 100))) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true; // multicast (224/4) + reserved (240/4) + broadcast
  return false;
}

export function isReservedV6(ip: string): boolean {
  if (isIP(ip) !== 6 || ip.includes("%")) return true;
  // Canonicalize expanded spellings before classifying prefixes. Admit only
  // current global unicast (2000::/3), then exclude its special-purpose ranges.
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [first = "", second = "0"] = canonical.split(":");
  const prefix = Number.parseInt(first, 16);
  const subnet = Number.parseInt(second || "0", 16);
  if (prefix < 0x2000 || prefix > 0x3fff || !Number.isFinite(prefix)) return true;
  if (prefix === 0x2001 && (subnet <= 0x1ff || subnet === 0xdb8)) return true; // Special assignments / documentation.
  if (prefix === 0x2002) return true; // 6to4 embeds arbitrary IPv4 destinations.
  if (prefix === 0x3fff && subnet <= 0x0fff) return true; // Documentation 3fff::/20.
  return false;
}

export function validateRemoteMcpUrl(rawUrl: string, allowedDomains: readonly string[] = []): EgressPolicyResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (url.protocol !== "https:") return { ok: false, reason: "https_required" };
  if (url.username || url.password) return { ok: false, reason: "credentials_not_allowed" };

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) return { ok: false, reason: "invalid_hostname" };
  if (BLOCKED_HOSTS.has(hostname) || hostname.endsWith(".localhost")) {
    return { ok: false, reason: "localhost_blocked", hostname };
  }
  if (isBlockedIp(hostname)) return { ok: false, reason: "private_ip_blocked", hostname };
  if (
    allowedDomains.length > 0 &&
    !allowedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
  ) {
    return { ok: false, reason: "domain_not_allowed", hostname };
  }
  return { ok: true, hostname };
}

/** Validate the public browser capability URL accepted by the push API. */
export function validatePushEndpointUrl(rawUrl: string): EgressPolicyResult {
  if (rawUrl.length === 0 || rawUrl.length > PUSH_ENDPOINT_MAX_LENGTH) {
    return { ok: false, reason: "invalid_url" };
  }
  if (/[^\x21-\x7e]/.test(rawUrl) || rawUrl.includes("\\")) return { ok: false, reason: "invalid_url" };
  if (/^https:\/\/[^/?#]*%/i.test(rawUrl)) return { ok: false, reason: "invalid_url" };
  // WHATWG URL accepts malformed percent escapes in paths; reject them before
  // the one URL parse so producers and consumers cannot disagree on identity.
  if (/%(?![0-9a-f]{2})/i.test(rawUrl)) return { ok: false, reason: "invalid_url" };

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "https_required" };
  if (url.username || url.password) return { ok: false, reason: "credentials_not_allowed" };
  if (url.port) return { ok: false, reason: "port_not_allowed" };
  if (url.hash) return { ok: false, reason: "fragment_not_allowed" };

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) return { ok: false, reason: "invalid_hostname" };
  if (BLOCKED_HOSTS.has(hostname) || hostname.endsWith(".localhost")) {
    return { ok: false, reason: "localhost_blocked", hostname };
  }
  if (isIP(hostname) !== 0 || isBlockedIp(hostname)) {
    return { ok: false, reason: "private_ip_blocked", hostname };
  }
  const allowed =
    PUSH_ENDPOINT_EXACT_HOSTS.has(hostname) ||
    PUSH_ENDPOINT_SUBDOMAIN_HOSTS.some((suffix) => hostname.length > suffix.length && hostname.endsWith(`.${suffix}`));
  if (!allowed) return { ok: false, reason: "domain_not_allowed", hostname };
  return { ok: true, hostname };
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

function isBlockedIp(hostname: string): boolean {
  // A bare hostname (non-IP) is gated by the domain allowlist below, not here,
  // so only literal IPs are classified — reuse the shared reserved-IP
  // classifier so this validator can't drift from links.ts / browser-utils.ts.
  const ipv4Mapped = hostname.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  const candidate = ipv4Mapped ?? hostname;
  const family = isIP(candidate);
  if (family === 4) return isReservedV4(candidate);
  if (family === 6) return isReservedV6(candidate);
  return false;
}
