/**
 * Open Graph / Twitter-card route for shared Awesomic links.
 *
 * The SPA is served as a static shell by Caddy and sets its meta tags
 * client-side, so social crawlers (which don't run JS) see nothing. Caddy
 * rewrites crawler requests on share paths to `/og/<path>` and proxies them
 * here; this route emits a minimal HTML document with the OG/Twitter tags a
 * crawler needs, plus a redirect so a human who lands on the shell ends up in
 * the real app.
 *
 * Privacy: tasks and projects have no public visibility, so chat links ALWAYS
 * get the neutral brand card — no title/detail lookup, nothing to leak. Only
 * a `public`-shared preview file or a published+approved showcase item yields
 * real metadata; anything else falls back to the default brand image.
 */

import { createHash } from "node:crypto";
import type { RouteHandler } from "@/api/route-registry.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;
export const OG_SITE_NAME = "Awesomic";
/** The instance's share image (`instance-defaults.ts`): absolute, or a path on the request origin. */
export const DEFAULT_OG_IMAGE_URL = instanceDefaults.defaultOgImageUrl;
export const OG_ROUTE_PREFIX = "/og";
export const OG_SCREENSHOT_DIR = "og";
export const API_ARTIFACT_PREFIX = "/api";

export const NEUTRAL_TITLE = "Awesomic";
export const NEUTRAL_DESCRIPTION =
  "Frontier AI models and agents on multiplayer computer. Describe a site, app, deck, image or video — your agents build it, production-ready. With real Awesomic designers on standby when you need them.";

// Kept in sync with the Caddy `@bot_share` User-Agent matcher. Routing is done
// by Caddy; this list backs a defensive in-handler check and its tests.
export const CRAWLER_USER_AGENTS = [
  "facebookexternalhit",
  "Twitterbot",
  "Slackbot",
  "LinkedInBot",
  "WhatsApp",
  "Discordbot",
  "TelegramBot",
  "Applebot",
  "SkypeUriPreview",
  "Pinterest",
  "redditbot",
  "vkShare",
  "bingbot",
  "Google-InspectionTool",
  "Embedly",
  "Iframely",
] as const;

export function isCrawlerUserAgent(ua: string | null | undefined): boolean {
  if (!ua) return false;
  const lower = ua.toLowerCase();
  return CRAWLER_USER_AGENTS.some((bot) => lower.includes(bot.toLowerCase()));
}

export type OgTarget =
  | { kind: "chat"; realPath: string }
  | { kind: "showcase"; itemId: string; realPath: string }
  | { kind: "preview"; sessionId: string; file: string; realPath: string }
  | { kind: "unknown"; realPath: string };

const CHAT_PATTERN = /^\/(?:tasks|projects)\/[^/]+/;
const SHOWCASE_PATTERN = /^\/showcase\/([^/]+)/;
const PREVIEW_PATTERN = /^\/share\/agent\/([^/]+)\/preview\/?$/;

export function stripOgPrefix(pathname: string): string {
  if (pathname === OG_ROUTE_PREFIX) return "/";
  if (pathname.startsWith(`${OG_ROUTE_PREFIX}/`)) return pathname.slice(OG_ROUTE_PREFIX.length);
  return pathname;
}

export function parseOgTarget(pathname: string, search: string): OgTarget {
  const realPath = stripOgPrefix(pathname);

  const preview = PREVIEW_PATTERN.exec(realPath);
  if (preview) {
    const params = new URLSearchParams(search);
    const file = params.get("file") ?? "";
    return { kind: "preview", sessionId: preview[1] ?? "", file, realPath: realPath + search };
  }

  const showcase = SHOWCASE_PATTERN.exec(realPath);
  if (showcase) {
    return { kind: "showcase", itemId: showcase[1] ?? "", realPath };
  }

  if (CHAT_PATTERN.test(realPath)) {
    return { kind: "chat", realPath };
  }

  return { kind: "unknown", realPath };
}

export function isOgSharePath(pathname: string): boolean {
  return parseOgTarget(pathname, "").kind !== "unknown";
}

export function shouldServeOgCard(pathname: string, userAgent: string | null | undefined): boolean {
  return isCrawlerUserAgent(userAgent) && isOgSharePath(pathname);
}

export function ogScreenshotArtifactPath(sessionId: string, file: string): string {
  const hash = createHash("sha256").update(file).digest("hex").slice(0, 16);
  return `/artifacts/${OG_SCREENSHOT_DIR}/${sessionId}/${hash}.jpg`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface OgMeta {
  title: string;
  description: string;
  imageUrl: string;
  canonicalUrl: string;
  redirectUrl: string;
}

export function buildOgHtml(meta: OgMeta): string {
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description);
  const image = escapeHtml(meta.imageUrl);
  const canonical = escapeHtml(meta.canonicalUrl);
  const redirect = escapeHtml(meta.redirectUrl);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<meta name="description" content="${description}" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="${OG_SITE_NAME}" />
<meta property="og:title" content="${title}" />
<meta property="og:description" content="${description}" />
<meta property="og:url" content="${canonical}" />
<meta property="og:image" content="${image}" />
<meta property="og:image:width" content="${OG_IMAGE_WIDTH}" />
<meta property="og:image:height" content="${OG_IMAGE_HEIGHT}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${title}" />
<meta name="twitter:description" content="${description}" />
<meta name="twitter:image" content="${image}" />
<meta http-equiv="refresh" content="0; url=${redirect}" />
<link rel="canonical" href="${canonical}" />
</head>
<body>
<p><a href="${redirect}">Continue to ${OG_SITE_NAME}</a></p>
</body>
</html>`;
}

export interface OgGalleryItem {
  thumbnailUrl: string | null;
}

export interface OgRouteDeps {
  getGalleryItem: (itemId: string) => Promise<OgGalleryItem | null>;
  isPreviewPublic: (sessionId: string, file: string) => Promise<boolean>;
  previewScreenshotUrl?: (sessionId: string, file: string) => Promise<string | null>;
}

function absolute(origin: string, path: string): string {
  return path.startsWith("http") ? path : `${origin}${path}`;
}

function requestOrigin(req: Request): string {
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  const proto = req.headers.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

export function neutralOgMeta(origin: string, realPath: string): OgMeta {
  const canonicalUrl = `${origin}${realPath}`;
  return {
    title: NEUTRAL_TITLE,
    description: NEUTRAL_DESCRIPTION,
    imageUrl: absolute(origin, DEFAULT_OG_IMAGE_URL),
    canonicalUrl,
    redirectUrl: canonicalUrl,
  };
}

export async function resolveOgMeta(target: OgTarget, origin: string, deps: OgRouteDeps): Promise<OgMeta> {
  const neutral = neutralOgMeta(origin, target.realPath);

  if (target.kind === "showcase") {
    const item = await deps.getGalleryItem(target.itemId);
    if (!item) return neutral;
    return {
      ...neutral,
      imageUrl: item.thumbnailUrl ? absolute(origin, `${API_ARTIFACT_PREFIX}${item.thumbnailUrl}`) : neutral.imageUrl,
    };
  }

  if (target.kind === "preview") {
    const isPublic = await deps.isPreviewPublic(target.sessionId, target.file);
    if (!isPublic) return neutral;
    const shot = deps.previewScreenshotUrl ? await deps.previewScreenshotUrl(target.sessionId, target.file) : null;
    return {
      ...neutral,
      imageUrl: shot ? absolute(origin, `${API_ARTIFACT_PREFIX}${shot}`) : neutral.imageUrl,
    };
  }

  return neutral;
}

export function createOgRouteHandler(deps: OgRouteDeps): RouteHandler {
  return async (req) => {
    const url = new URL(req.url);
    const origin = requestOrigin(req);
    const target = parseOgTarget(url.pathname, url.search);
    let meta: OgMeta;
    try {
      meta = await resolveOgMeta(target, origin, deps);
    } catch {
      meta = neutralOgMeta(origin, target.realPath);
    }
    const html = buildOgHtml(meta);
    return new Response(req.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  };
}
