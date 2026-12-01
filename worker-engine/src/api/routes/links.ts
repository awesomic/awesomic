/**
 * Links routes — FINAL-PLAN §3.3.3.
 *
 *   POST /api/projects/:project_id/links            — create, queues OG fetch
 *   POST /api/files/:id/refresh-link                 — re-fetch OG (10/min/project)
 *
 * Links are `project_files` rows with `kind='link'` + `external_url`.
 * The polymorphic CHECK on the table guarantees `storage_path IS NULL`
 * (migration 056).
 *
 * OG fetch is intentionally direct HTTPS → HTML parse (no browser MCP in
 * v1 per FINAL-PLAN §3.3.3 note). Rate-limited per-project by `ioredis`.
 * Robust to bot-walls + redirects: on any non-200 we fall back to just
 * the favicon + domain and mark `metadata.og.error`.
 */

import { randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import type Redis from "ioredis";
import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromFileId,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { isReservedIp } from "@/security/egress-policy.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { incrementFixedWindow } from "@/shared/redis-rate-limit.ts";

const log = createLogger("links");

const OG_TIMEOUT_MS = 8_000;
const OG_RATE_LIMIT_WINDOW_SEC = 60;
const OG_RATE_LIMIT_MAX = 10;

// ────────────────────────────────────────────────────────────────────
// URL validation + SSRF guard
// ────────────────────────────────────────────────────────────────────

// The reserved-IP classifier lives in security/egress-policy.ts so leaf
// processes (the browser MCP stdio server) can share it without pulling this
// route's DB/middleware graph. Re-exported here for existing consumers
// (imports.ts + links.test.ts) — one source of truth, no parallel copy (§14).
export { isReservedIp };

function parseAndValidateUrl(raw: unknown): URL {
  if (typeof raw !== "string") throw new ValidationError("url must be a string");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ValidationError("url must be a valid absolute URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ValidationError("url protocol must be http or https");
  }
  // URL preserves brackets on IPv6 hostnames — strip before checking.
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "localhost") throw new ValidationError("url host not permitted");
  if (isIP(host)) {
    if (isReservedIp(host)) throw new ValidationError("url host not permitted");
  }
  return u;
}

/**
 * Resolve the URL's hostname and reject if ANY resolved address is reserved.
 * Runs before every fetch hop to close the parseAndValidateUrl string-check
 * gap (hostname that DNS-resolves to 169.254.169.254 / RFC1918 / loopback).
 * Note: the DNS lookup `fetch()` does later is still independent, so a fast
 * rebinder can race us — cloud egress filtering handles that tail risk.
 */
async function assertResolvesToPublicIp(u: URL): Promise<void> {
  const host = u.hostname.toLowerCase();
  // Literal IP hosts were already checked in parseAndValidateUrl.
  if (isIP(host)) return;
  let addrs: { address: string }[] = [];
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new ValidationError("url host could not be resolved");
  }
  if (addrs.length === 0) throw new ValidationError("url host could not be resolved");
  for (const a of addrs) {
    if (isReservedIp(a.address)) throw new ValidationError("url host not permitted");
  }
}

// ────────────────────────────────────────────────────────────────────
// OG parse — small + dependency-free
// ────────────────────────────────────────────────────────────────────

interface OgData {
  title?: string;
  description?: string;
  image?: string;
  domain: string;
  favicon?: string;
  brand_identity?: BrandIdentityData;
  fetched_at: string;
  error?: string;
}

interface BrandIdentityData {
  theme_color?: string;
  typography?: string[];
  logo?: string;
  icons?: string[];
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function pickMeta(html: string, property: string): string | undefined {
  // Match <meta ... property|name="property" ... content="..."> in any order.
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${property}["']`, "i"),
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m?.[1]) return decodeEntities(m[1]);
  }
  return undefined;
}

function pickTitle(html: string): string | undefined {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m?.[1] ? decodeEntities(m[1].trim()) : undefined;
}

function pickAttribute(tag: string, attr: string): string | undefined {
  const m = tag.match(new RegExp(`${attr}\\s*=\\s*["']([^"']+)["']`, "i"));
  return m?.[1] ? decodeEntities(m[1].trim()) : undefined;
}

function resolveAssetUrl(raw: string | undefined, baseUrl: URL): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return undefined;
  }
}

function pushUnique(values: string[], value: string | undefined, max = 8): void {
  if (!value) return;
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean || values.some((v) => v.toLowerCase() === clean.toLowerCase())) return;
  if (values.length < max) values.push(clean);
}

function collectTypography(html: string): string[] {
  const fonts: string[] = [];
  const generic = new Set([
    "arial",
    "blinkmacsystemfont",
    "cursive",
    "emoji",
    "fantasy",
    "monospace",
    "sans-serif",
    "serif",
    "system-ui",
    "-apple-system",
  ]);
  const addFamilyList = (raw: string | undefined) => {
    if (!raw) return;
    for (const part of raw.split(",")) {
      const clean = decodeEntities(part)
        .replace(/!important/gi, "")
        .replace(/["']/g, "")
        .trim();
      if (!clean || clean.startsWith("var(") || generic.has(clean.toLowerCase())) continue;
      pushUnique(fonts, clean, 8);
    }
  };

  for (const m of html.matchAll(/font-family\s*:\s*([^;}\n]+)/gi)) addFamilyList(m[1]);
  for (const m of html.matchAll(/--[^:]*font[^:]*:\s*([^;}\n]+)/gi)) addFamilyList(m[1]);
  for (const m of html.matchAll(/fonts\.googleapis\.com\/css2?\?[^"']*family=([^&"':]+)/gi)) {
    if (m[1]) pushUnique(fonts, decodeURIComponent(m[1].replace(/\+/g, " ")), 8);
  }

  return fonts;
}

function collectIconUrls(html: string, baseUrl: URL): string[] {
  const icons: string[] = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = pickAttribute(tag, "rel")?.toLowerCase();
    if (!rel || (!rel.includes("icon") && !rel.includes("mask-icon"))) continue;
    pushUnique(icons, resolveAssetUrl(pickAttribute(tag, "href"), baseUrl), 8);
  }
  return icons;
}

function jsonLdScriptBodies(html: string): string[] {
  const bodies: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    if (m[1]) bodies.push(decodeEntities(m[1].trim()));
  }
  return bodies;
}

function jsonLdTypeMatches(value: unknown): boolean {
  const allowed = new Set(["brand", "corporation", "localbusiness", "organization", "website"]);
  const values = Array.isArray(value) ? value : [value];
  return values.some((item) => typeof item === "string" && allowed.has(item.toLowerCase()));
}

function logoUrlFromJsonLdNode(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const logo = logoUrlFromJsonLdNode(item);
      if (logo) return logo;
    }
    return undefined;
  }

  const obj = node as Record<string, unknown>;
  if (!jsonLdTypeMatches(obj["@type"])) return undefined;
  const logo = obj.logo;
  if (typeof logo === "string") return logo;
  if (logo && typeof logo === "object" && !Array.isArray(logo)) {
    const url = (logo as Record<string, unknown>).url;
    if (typeof url === "string") return url;
  }
  return undefined;
}

function collectLogoUrl(html: string, baseUrl: URL): string | undefined {
  for (const body of jsonLdScriptBodies(html)) {
    try {
      const resolved = resolveAssetUrl(logoUrlFromJsonLdNode(JSON.parse(body)), baseUrl);
      if (resolved) return resolved;
    } catch {
      // Ignore invalid JSON-LD. Many production sites include comments,
      // partial hydration payloads, or truncated script bodies in the
      // first 512KB fetch window.
    }
  }
  return undefined;
}

function parseBrandIdentity(html: string, baseUrl: URL, fallbackIcon?: string): BrandIdentityData | undefined {
  // Note: brand colours are intentionally NOT extracted here. The
  // sync HTTP path runs on raw HTML, where a naive hex-frequency scan
  // surfaces framework-default palettes (Gutenberg / Wix / Squarespace
  // presets) as if they were the brand. The full Playwright crawl
  // (queue/crawl-worker.ts -> lib/url-import/llm-design-md.ts) is the
  // canonical palette source — it reads the rendered DOM with vision +
  // computed styles and replaces this draft DESIGN.md once it lands.
  const themeColor = pickMeta(html, "theme-color");
  const icons = collectIconUrls(html, baseUrl);
  pushUnique(icons, fallbackIcon, 8);
  const identity: BrandIdentityData = {
    theme_color: themeColor,
    typography: collectTypography(html),
    logo: collectLogoUrl(html, baseUrl),
    icons,
  };

  if (
    !identity.theme_color &&
    !identity.logo &&
    (identity.typography?.length ?? 0) === 0 &&
    (identity.icons?.length ?? 0) === 0
  ) {
    return undefined;
  }
  return identity;
}

export function parseOg(html: string, baseUrl: URL): Omit<OgData, "fetched_at"> {
  const ogTitle = pickMeta(html, "og:title") ?? pickMeta(html, "twitter:title") ?? pickTitle(html);
  const ogDesc =
    pickMeta(html, "og:description") ?? pickMeta(html, "twitter:description") ?? pickMeta(html, "description");
  const ogImage = pickMeta(html, "og:image") ?? pickMeta(html, "twitter:image");

  let favicon: string | undefined;
  const iconMatch = html.match(/<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]*href=["']([^"']+)["']/i);
  if (iconMatch?.[1]) {
    try {
      favicon = new URL(iconMatch[1], baseUrl).toString();
    } catch {
      // ignore bad favicon URL
    }
  }
  if (!favicon) favicon = `${baseUrl.origin}/favicon.ico`;

  let image: string | undefined;
  if (ogImage) {
    try {
      image = new URL(ogImage, baseUrl).toString();
    } catch {
      // ignore bad og:image URL
    }
  }

  return {
    title: ogTitle?.slice(0, 300),
    description: ogDesc?.slice(0, 600),
    image,
    domain: baseUrl.hostname,
    favicon,
    brand_identity: parseBrandIdentity(html, baseUrl, favicon),
  };
}

async function fetchOg(url: URL): Promise<OgData> {
  const now = new Date().toISOString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OG_TIMEOUT_MS);
  try {
    // SSRF defence: with `redirect: "follow"`, fetch silently chases a 302
    // into 169.254.169.254 / RFC1918 / loopback. Walk the redirect chain
    // ourselves and re-validate each hop — first the URL string shape, then
    // a DNS lookup to catch attacker domains that resolve to internal IPs.
    // Cap hops at 5 (Codex /review P0 — 2026-04-22).
    let current = url;
    let res: Response | null = null;
    for (let hop = 0; hop < 5; hop++) {
      // Throws ValidationError on private/loopback host — bubbles to caller's catch.
      parseAndValidateUrl(current.toString());
      await assertResolvesToPublicIp(current);
      res = await fetch(current.toString(), {
        signal: controller.signal,
        redirect: "manual",
        headers: {
          // Some sites require a UA; Pinterest/Figma are forgiving but Twitter is strict.
          "User-Agent": "AwesomicStudioBot/1.0 (+https://awesomic.com)",
          Accept: "text/html,application/xhtml+xml",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("Location");
        if (!loc) break;
        try {
          current = new URL(loc, current);
        } catch {
          break;
        }
        continue;
      }
      break;
    }
    if (!res) {
      return {
        domain: url.hostname,
        favicon: `${url.origin}/favicon.ico`,
        fetched_at: now,
        error: "no_response",
      };
    }
    if (!res.ok) {
      return {
        domain: url.hostname,
        favicon: `${url.origin}/favicon.ico`,
        fetched_at: now,
        error: `http_${res.status}`,
      };
    }
    // Cap at 512KB — OG meta lives in <head>, no need to slurp a 10MB page.
    const reader = res.body?.getReader();
    if (!reader) {
      return { domain: url.hostname, favicon: `${url.origin}/favicon.ico`, fetched_at: now };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < 524_288) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
    try {
      reader.cancel();
    } catch {
      // ignore cancel error
    }
    const buffer = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buffer.set(c, offset);
      offset += c.byteLength;
    }
    const html = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    // Resolve relative `og:image` / favicon URLs against the FINAL URL
    // after redirects, not the original. Shortlinks / vanity domains that
    // 302 to a different path otherwise produce broken metadata (Codex
    // /review round-14 — 2026-04-22).
    return { ...parseOg(html, current), fetched_at: now };
  } catch (err) {
    return {
      domain: url.hostname,
      favicon: `${url.origin}/favicon.ico`,
      fetched_at: now,
      error: err instanceof Error ? err.name : "fetch_error",
    };
  } finally {
    clearTimeout(timer);
  }
}

// ────────────────────────────────────────────────────────────────────
// Rate limiting (ioredis)
// ────────────────────────────────────────────────────────────────────

export async function checkOgRateLimit(redis: Redis, projectId: string): Promise<boolean> {
  const key = `rl:og:${projectId}`;
  try {
    const n = await incrementFixedWindow(redis, key, OG_RATE_LIMIT_WINDOW_SEC);
    return n <= OG_RATE_LIMIT_MAX;
  } catch (err) {
    // Fail open, matching `api/middleware/rate-limit.ts`: a Redis outage must
    // not turn "create a link" into a 500. The caller is still bounded by
    // project-edit authorization, the URL validator, and the OG fetch timeout.
    log.warn("Redis unavailable, OG rate limiting disabled for this request", { error: String(err) });
    return true;
  }
}

// ────────────────────────────────────────────────────────────────────
// Route handlers
// ────────────────────────────────────────────────────────────────────

export interface LinksDeps {
  pool: PgPool;
  redis: Redis;
}

export function createLinksRoutes({ pool, redis }: LinksDeps) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  // Patterns match the post-strip path (Caddy + vite strip `/api`).
  const projectLinksPattern = /^\/projects\/([a-f0-9-]{36})\/links/;
  const fileRefreshPattern = /^\/files\/([a-f0-9-]{36})\/refresh-link/;

  async function createLink(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const url = parseAndValidateUrl(body.url);
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 240) : url.hostname;
    const purpose = typeof body.purpose === "string" ? body.purpose.trim() || null : null;
    let parentFolderId: string | null = null;
    if (body.parent_folder_id != null) {
      if (typeof body.parent_folder_id !== "string" || !/^[a-f0-9-]{36}$/.test(body.parent_folder_id)) {
        throw new ValidationError("parent_folder_id must be a UUID or null");
      }
      parentFolderId = body.parent_folder_id;
    }

    // Cross-project parent_folder guard. A link in project A must not be
    // attached to a folder in project B (Codex /review P1 — 2026-04-22).
    if (parentFolderId !== null) {
      const folderCheck = await pool.query<{ project_id: string }>(
        `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
        [parentFolderId],
      );
      if (!folderCheck.rows[0] || folderCheck.rows[0].project_id !== ctx.projectId) {
        throw new NotFoundError("parent_folder", parentFolderId);
      }
    }

    if (!(await checkOgRateLimit(redis, ctx.projectId))) {
      return jsonResponse({ error: "rate_limited", retry_after_sec: OG_RATE_LIMIT_WINDOW_SEC }, 429);
    }

    const fileId = randomUUID();
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, external_url, purpose,
         upload_status, uploaded_by
       ) VALUES ($1, $2, $3, 'link', $4, $5, $6, 'active', $7)`,
      [fileId, ctx.projectId, parentFolderId, name, url.toString(), purpose, ctx.userId || null],
    );

    // Fetch OG inline (v1). If it gets slow (p99 > 3s) move to a bg queue.
    const og = await fetchOg(url);
    const fresh = await pool.query(
      `UPDATE project_files SET metadata = jsonb_set(
         coalesce(metadata, '{}'::jsonb), '{og}', $2::jsonb, true
       ) WHERE id = $1 RETURNING *`,
      [fileId, JSON.stringify(og)],
    );
    invalidateProjectContext(ctx.projectId);
    return jsonResponse({ file: fresh.rows[0] }, 201);
  }

  async function refreshLink(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = new URL(req.url).pathname.match(/^\/files\/([a-f0-9-]{36})/)?.[1];
    if (!fileId) throw new NotFoundError("file", "");
    const r = await pool.query<{ external_url: string | null; kind: string }>(
      `SELECT external_url, kind FROM project_files WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
      [fileId, ctx.projectId],
    );
    const row = r.rows[0];
    if (!row || row.kind !== "link" || !row.external_url) throw new NotFoundError("link", fileId);

    if (!(await checkOgRateLimit(redis, ctx.projectId))) {
      return jsonResponse({ error: "rate_limited", retry_after_sec: OG_RATE_LIMIT_WINDOW_SEC }, 429);
    }
    const og = await fetchOg(new URL(row.external_url));
    const fresh = await pool.query(
      `UPDATE project_files SET metadata = jsonb_set(
         coalesce(metadata, '{}'::jsonb), '{og}', $2::jsonb, true
       ) WHERE id = $1 RETURNING *`,
      [fileId, JSON.stringify(og)],
    );
    return jsonResponse({ file: fresh.rows[0] });
  }

  return {
    // Creating links / re-triggering the server-side OG fetch is a write
    // and expands the SSRF surface to viewers. Gate on "edit" (Codex
    // /review round-8 — 2026-04-22).
    createLink: withProjectAccess(projectIdFromPath(projectLinksPattern), "edit")(createLink),
    refreshLink: withProjectAccess(projectIdFromFileId(pool, fileRefreshPattern), "edit")(refreshLink),
    parseAndValidateUrl,
  };
}

export { fetchOg, parseAndValidateUrl };
