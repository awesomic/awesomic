/**
 * Pure utility functions extracted from mcp-browser.ts for testability.
 */

import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { URL } from "node:url";
import { isReservedIp } from "@/security/egress-policy.ts";

// ────────────────────────────────────────────────────────────────────
// WAF / bot-block detection (Fix-D follow-up, 2026-05-01)
// ────────────────────────────────────────────────────────────────────
//
// `browse_url` was silently saving Cloudflare WAF challenge pages as if
// they were the user's intended content — design-tokens.json ended up
// containing Cloudflare's link blue (#0051c3), error-page typography
// samples ("Sorry, you have been blocked"), and `cf-wrapper` classes.
// ui_designer read those as a legitimate reference and produced a design
// that had nothing to do with the user's URL. Seen in a dogfood run,
// 2026-05-01.
//
// The detector is conservative: title patterns first (most reliable),
// then HTML markers (cheap substring scans on the head of the body),
// then status-code + body-size heuristic for generic blocks. Anything
// that fires here means downstream agents WILL be misled — better to
// surface the failure to the agent and let it fall back to web search.

// Cloudflare error codes first — they're more informative than the
// generic "access denied" fallback, so surface them by name.
const WAF_TITLE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /error\s*1020/i, reason: "Cloudflare error 1020 (access denied by zone owner)" },
  { pattern: /error\s*1015/i, reason: "Cloudflare error 1015 (rate limited)" },
  { pattern: /error\s*1010/i, reason: "Cloudflare error 1010 (browser signature blocked)" },
  { pattern: /error\s*1006/i, reason: "Cloudflare error 1006 (IP banned)" },
  // Cloudflare wording — "Attention Required" is unique enough to skip
  // the trailing "| Cloudflare" matcher (the literal pipe + arbitrary
  // separators between is fragile across page variants).
  { pattern: /attention\s*required/i, reason: "Cloudflare WAF block" },
  { pattern: /just\s*a\s*moment/i, reason: "Cloudflare challenge page" },
  { pattern: /verifying\s*you\s*are\s*human/i, reason: "Cloudflare Turnstile / challenge" },
  { pattern: /you\s*have\s*been\s*blocked/i, reason: "Cloudflare WAF block" },
  // Other common WAFs.
  { pattern: /pardon\s*our\s*interruption/i, reason: "Imperva / Distil block" },
  { pattern: /are\s*you\s*a\s*robot/i, reason: "anti-bot challenge" },
  { pattern: /request\s*unsuccessful/i, reason: "AWS WAF / generic block" },
  { pattern: /sucuri\s*website\s*firewall/i, reason: "Sucuri WAF block" },
  // Generic access-denied — last so the more specific patterns above win.
  { pattern: /access\s*denied/i, reason: "generic WAF / access denied" },
];

// Markers are matched case-insensitively (head of body lowercased once
// before the loop). Marker strings stored lowercase to keep that explicit.
const WAF_HTML_MARKERS: Array<{ marker: string; reason: string }> = [
  { marker: "cloudflare ray id", reason: "Cloudflare WAF block" },
  { marker: "cf-error-overview", reason: "Cloudflare error page" },
  { marker: "cf-wrapper cf-header", reason: "Cloudflare error page" },
  { marker: "cf-cookie-error", reason: "Cloudflare cookie challenge" },
  { marker: "challenge-platform", reason: "Cloudflare challenge platform" },
  { marker: "incapsula_resource", reason: "Imperva Incapsula block" },
  { marker: "akamai-grn", reason: "Akamai bot detection" },
  { marker: "data-akamai-grn", reason: "Akamai bot detection" },
];

/**
 * Body bytes scanned for HTML markers — bound the work even when a real
 * page returns megabytes. WAF block pages are tiny (the Cloudflare one is
 * ~3.6 KB), so 32 KB is plenty.
 */
const HTML_SCAN_BYTES = 32_000;

/**
 * Body size threshold for the status-code heuristic. A 403/429/503 with
 * a body smaller than this is almost certainly a WAF block, not a real
 * application error page (which usually carries layout shell).
 */
const SMALL_BODY_BYTES = 10_000;

/**
 * Thrown by `validateUrl` / `validateResolvedUrl` when a URL is rejected by
 * browse_url's safety guard: a disallowed scheme, or a hostname/redirect
 * target that resolves to a private/reserved/loopback IP (SSRF). An agent
 * reaching for internal infrastructure is a security signal, not an
 * "expected failure" like a dead link or a timeout — callers MUST classify
 * this as error-level. Check `instanceof SsrfGuardRejectionError` first,
 * ahead of any message-string classification, so a future rewording of these
 * guard messages can never accidentally reclassify a real SSRF attempt as
 * routine noise.
 */
export class SsrfGuardRejectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfGuardRejectionError";
  }
}

export interface BotBlockResult {
  blocked: boolean;
  /** Empty when not blocked. Set to a short human-readable phrase otherwise. */
  reason: string;
}

/**
 * Heuristic detector for WAF / bot-blocking responses. Returns
 * `{ blocked: true, reason }` when the input looks like a challenge page,
 * `{ blocked: false, reason: "" }` otherwise.
 *
 * Pure — no IO, no Playwright dependency. Driven entirely by the title +
 * HTML + status the caller hands in. Safe to test in isolation.
 */
export function detectBotBlock(input: { title: string; html: string; statusCode: number | null }): BotBlockResult {
  // Title check — strongest single signal.
  for (const { pattern, reason } of WAF_TITLE_PATTERNS) {
    if (pattern.test(input.title)) {
      return { blocked: true, reason };
    }
  }
  // HTML markers — substring scan on the head of the body (bounded).
  // Lower-case both sides so casing variants (Cloudflare's mixed-case
  // markup, Incapsula's _Incapsula_Resource) all match.
  const head = (input.html.length > HTML_SCAN_BYTES ? input.html.slice(0, HTML_SCAN_BYTES) : input.html).toLowerCase();
  for (const { marker, reason } of WAF_HTML_MARKERS) {
    if (head.includes(marker)) {
      return { blocked: true, reason };
    }
  }
  // Status + body size heuristic — generic catch-all for unknown WAFs.
  if (
    (input.statusCode === 403 || input.statusCode === 429 || input.statusCode === 503) &&
    input.html.length < SMALL_BODY_BYTES
  ) {
    return {
      blocked: true,
      reason: `HTTP ${input.statusCode} with small body — likely WAF block`,
    };
  }
  return { blocked: false, reason: "" };
}

/**
 * Check if an IP address is private / reserved. Delegates to the shared
 * egress-policy classifier so this SSRF gate covers the same ranges as the
 * links.ts / MCP validators (CGNAT, 0.0.0.0/8, cloud-IMDS 100.100.100.200,
 * multicast, IPv6) — a weaker local copy here was the researcher/url-import
 * SSRF gap. Malformed / non-IP input fails closed (returns true).
 */
export function isPrivateIp(ip: string): boolean {
  return isReservedIp(ip);
}

/**
 * Strip unwanted tags from HTML string.
 */
export function sanitizeHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<img[^>]+src=["'][^"']*(?:pixel|tracking|beacon|analytics)[^"']*["'][^>]*\/?>/gi, "");
}

/** Max bytes of sanitized HTML inlined into a browse_url result when it is NOT persisted to disk (no re-read fallback). */
export const BROWSE_HTML_INLINE_MAX_BYTES = 100 * 1024;

/**
 * When the full sanitized HTML is persisted to disk (browse_url `save_dir`),
 * only a small head excerpt is inlined into the model context; the complete
 * source lives on disk and the agent re-reads it on demand. A full ~100KB
 * (~25K-token) inline dump is otherwise re-read on every inference of every
 * later turn in a resumed agent session — an unbounded driver of cache_read /
 * input cost on long sessions (prod cost analysis 2026-06-13).
 */
export const BROWSE_HTML_INLINE_PERSISTED_BYTES = 8 * 1024;

export interface BrowseHtmlSnippet {
  /** Sanitized HTML inlined into the tool result returned to the model. */
  html_snippet: string;
  /** True when `html_snippet` is a truncated head of the full sanitized HTML. */
  html_truncated: boolean;
}

/**
 * Decide how much sanitized HTML to inline in a browse_url tool result.
 * `persistedToDisk` means the full HTML was written to `save_dir`, so a
 * truncated inline excerpt is loss-free — the agent Reads the saved file for
 * the rest. Slices by char against a byte budget (matches the prior inline
 * cap); HTML is overwhelmingly ASCII so the two coincide and the cap is soft.
 */
export function buildBrowseHtmlSnippet(sanitizedHtml: string, persistedToDisk: boolean): BrowseHtmlSnippet {
  const cap = persistedToDisk ? BROWSE_HTML_INLINE_PERSISTED_BYTES : BROWSE_HTML_INLINE_MAX_BYTES;
  if (Buffer.byteLength(sanitizedHtml, "utf-8") <= cap) {
    return { html_snippet: sanitizedHtml, html_truncated: false };
  }
  return { html_snippet: sanitizedHtml.slice(0, cap), html_truncated: true };
}

/**
 * Validate a URL for security: HTTPS-only, no private IPs.
 */
export async function validateUrl(urlStr: string): Promise<void> {
  const blocked = ["http://", "file://", "data:", "javascript:"];
  const lower = urlStr.toLowerCase();
  for (const prefix of blocked) {
    if (lower.startsWith(prefix)) {
      throw new SsrfGuardRejectionError(`Blocked URL scheme: ${prefix} — only https:// is allowed`);
    }
  }
  if (!lower.startsWith("https://")) {
    throw new SsrfGuardRejectionError("Only https:// URLs are allowed");
  }

  const parsed = new URL(urlStr);
  const hostname = parsed.hostname;

  // Reject IPv6 loopback directly in hostname
  if (hostname === "::1" || hostname === "[::1]") {
    throw new SsrfGuardRejectionError("Loopback addresses are not allowed");
  }

  // Literal IP host → classify directly, no DNS.
  const bareHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(bareHost)) {
    if (isReservedIp(bareHost)) {
      throw new SsrfGuardRejectionError(`Hostname ${hostname} resolves to private IP ${bareHost} — request blocked`);
    }
    return;
  }

  // DNS resolution check — resolve BOTH address families (A + AAAA). Chromium
  // and fetch do their own dual-stack lookup, so validating IPv4 only left an
  // AAAA-record bypass to an internal IPv6 target.
  const addrs = await dns.lookup(hostname, { all: true });
  for (const { address } of addrs) {
    if (isReservedIp(address)) {
      throw new SsrfGuardRejectionError(`Hostname ${hostname} resolves to private IP ${address} — request blocked`);
    }
  }
}

/**
 * Re-validate the final URL after page load (catch redirects to internal IPs).
 */
export async function validateResolvedUrl(finalUrl: string): Promise<void> {
  const parsed = new URL(finalUrl);
  const lower = finalUrl.toLowerCase();

  if (!lower.startsWith("https://")) {
    throw new SsrfGuardRejectionError(`Page redirected to non-HTTPS URL: ${finalUrl}`);
  }

  const hostname = parsed.hostname;
  if (hostname === "::1" || hostname === "[::1]") {
    throw new SsrfGuardRejectionError("Page redirected to loopback address");
  }

  const bareHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(bareHost)) {
    if (isReservedIp(bareHost)) {
      throw new SsrfGuardRejectionError(
        `Page redirected to hostname ${hostname} which resolves to private IP ${bareHost}`,
      );
    }
    return;
  }

  const addrs = await dns.lookup(hostname, { all: true });
  for (const { address } of addrs) {
    if (isReservedIp(address)) {
      throw new SsrfGuardRejectionError(
        `Page redirected to hostname ${hostname} which resolves to private IP ${address}`,
      );
    }
  }
}
