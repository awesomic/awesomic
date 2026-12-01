/**
 * The brand lookup (AWE-244).
 *
 * One pure reader and one guarded call:
 *
 *   - `readBrandFacts` turns the crawler's result into the brand the brief
 *     carries: the site's name, its logo, its colours and its tagline. It is
 *     pure on purpose, so no test ever opens a browser.
 *   - `lookupBrand` is the call that fetches: it runs the URL through the
 *     SSRF guard first, then through the existing crawler (no new fetcher),
 *     under a time box.
 *
 * The crawler is injected (`crawlUrl`), the same way the planner's model
 * client is: the production path crawls, the tests hand over a fixture.
 *
 * The lookup never blocks a build: the plan carries `brand.status` and the
 * caller decides when to look.
 */

import { wrapUntrustedData } from "@/agent/studio-voice-prompt.ts";
import { TEAM_LOGO_CONTENT_TYPES } from "@/api/routes/team-logo.ts";
import type { BrandFacts, BrandLookup, BriefBrandReason } from "@/shared/types/brief-plan.ts";
import { SsrfGuardRejectionError, validateUrl } from "@/tools/browser-utils.ts";

/** How long one lookup may take before it is given up on. */
const BRAND_LOOKUP_TIMEOUT_MS = 30_000;

/**
 * The crawl's navigation timeout.
 *
 * It bounds the page load only: the crawl's later stages (the settle, the
 * manifest and the logo fetches) carry their own timeouts and can run past the
 * lookup's time box. The lookup then stops waiting, but the crawl's Chromium
 * keeps its concurrency slot (`gate`) until the crawl itself settles, so the
 * cap on live browsers holds.
 */
const BRAND_CRAWL_TIMEOUT_MS = 20_000;

/** The most colours a brand carries into the brief. */
export const MAX_BRAND_COLORS = 6;
/** The longest a name or a tagline may be. */
export const MAX_BRAND_TEXT = 120;

/** A hex colour the brief may carry: #rgb or #rrggbb. */
export const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** The part of the crawler's result the brand reader needs. */
export interface BrandCrawlResult {
  title: string;
  metaDescription: string;
  designTokens: { colors: { backgrounds?: string[]; text?: string[]; accents?: string[] } };
  logoAssets?: Array<{ contentType: string; bytes: Uint8Array }>;
}

/**
 * The text a page says about itself, on one line.
 *
 * The whitespace is collapsed on purpose: a title or a meta description that
 * carries a newline could forge a line in the planner's prompt or in the
 * build's brief, and the brand reaches both.
 */
function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_BRAND_TEXT ? trimmed.slice(0, MAX_BRAND_TEXT - 1).trimEnd() : trimmed;
}

/** The site's name: the page's title, or its meta description as a fallback. */
function siteName(crawl: BrandCrawlResult): string | null {
  return text(crawl.title) ?? text(crawl.metaDescription);
}

/**
 * The site's tagline: the meta description, which is the one line the site
 * writes about itself. It is never the name — a site that repeats its title
 * in the description has no tagline.
 */
function siteTagline(crawl: BrandCrawlResult): string | null {
  const description = text(crawl.metaDescription);
  const name = text(crawl.title);
  if (!description) return null;
  if (name && description.toLowerCase() === name.toLowerCase()) return null;
  return description;
}

/** The site's colours: the accents first, then the backgrounds, then the text. */
function siteColors(crawl: BrandCrawlResult): string[] {
  const colors = crawl.designTokens?.colors ?? {};
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of [colors.accents, colors.backgrounds, colors.text]) {
    for (const raw of group ?? []) {
      if (typeof raw !== "string") continue;
      const value = raw.trim().toLowerCase();
      if (!HEX_COLOR.test(value)) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      out.push(value);
      if (out.length >= MAX_BRAND_COLORS) return out;
    }
  }
  return out;
}

/**
 * The logo types the lookup picks: exactly the ones the logo store keeps
 * (the team logo's raster types), so the lookup never picks a file the store
 * would always refuse while a usable one sits behind it. SVG is never taken —
 * the app serves it on Studio's origin, and an SVG is markup, not an image.
 */
const SERVABLE_BRAND_LOGO_TYPES: ReadonlySet<string> = new Set(TEAM_LOGO_CONTENT_TYPES);

/**
 * The brand the crawler found, or null when the site gave nothing usable.
 *
 * A site is usable when it says what it is called: without a name there is
 * no brand to show, and the planner moves on.
 *
 * The logo comes back as bytes: the caller stores them as a team asset and
 * puts the Studio URL in `facts.logoUrl`. The bytes never enter the plan.
 */
export function readBrandFacts(crawl: BrandCrawlResult): BrandLookup | null {
  const name = siteName(crawl);
  if (!name) return null;
  const logoAsset = (crawl.logoAssets ?? []).find(
    (asset) =>
      SERVABLE_BRAND_LOGO_TYPES.has(asset.contentType.split(";")[0]?.trim().toLowerCase() ?? "") &&
      asset.bytes.byteLength > 0,
  );
  return {
    facts: {
      name,
      logoUrl: null,
      colors: siteColors(crawl),
      tagline: siteTagline(crawl),
    },
    logo: logoAsset?.bytes ?? null,
  };
}

/**
 * The brand as one untrusted block, for the planner's prompt and for the
 * build's first message, or null when there is nothing to say.
 *
 * The facts came from a third-party page (or a team that saved them from
 * one), so they travel the repository's untrusted-data way: inside one
 * `<untrusted_data>` block whose closing tag the text cannot forge
 * (`wrapUntrustedData`). The block is bounded here too, whoever wrote the
 * facts: each text fact is one line of at most `MAX_BRAND_TEXT` characters,
 * and only hex colours pass.
 */
export function brandFactsBlock(brand: BrandFacts | null): string | null {
  if (!brand) return null;
  const lines: string[] = [];
  const name = text(brand.name);
  if (name) lines.push(`name: ${name}`);
  const tagline = text(brand.tagline);
  if (tagline) lines.push(`tagline: ${tagline}`);
  const colors = brand.colors.filter((color) => HEX_COLOR.test(color)).slice(0, MAX_BRAND_COLORS);
  if (colors.length > 0) lines.push(`colors: ${colors.join(", ")}`);
  if (brand.logoUrl) lines.push(`logo: ${brand.logoUrl}`);
  return lines.length > 0 ? wrapUntrustedData("brand", lines.join("\n")) : null;
}

/**
 * A URL with a scheme: whatever follows it, up to the first space.
 */
const EXPLICIT_URL = /https?:\/\/[^\s"'<>()]+/i;

/**
 * A domain with a TLD the planner knows. These are the endings a client's own
 * site realistically has; a word that ends in something else ("logo.png",
 * "Mr.Smith") is not a site.
 *
 * A country code may follow the known ending ("roastery.co.uk",
 * "roastery.com.br"), and the match must end where the hostname ends: a
 * shorter prefix of a longer hostname is a different site.
 */
const KNOWN_TLD =
  /(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|ai|dev|app|xyz|site|shop|studio|agency)(?:\.[a-z]{2})?(?![a-z0-9-]|\.[a-z0-9])/i;

/**
 * A domain on its own, the way a person types it into the answer field.
 * Lowercase only: a capital letter in the last part is a name, not a domain.
 */
const WHOLE_DOMAIN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?$/;

/** The endings that are a file, not a site. */
const FILE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "pdf",
  "css",
  "js",
  "mjs",
  "json",
  "txt",
  "html",
  "htm",
  "xml",
  "zip",
  "mp4",
  "webm",
  "mp3",
  "wav",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
]);

/** The trailing punctuation a sentence leaves on a URL. */
function trimTail(url: string): string {
  return url.replace(/[.,;:!?)]+$/, "");
}

/**
 * The first URL in the client's own words, or null when there is none.
 *
 * A URL with a scheme is always one. A bare domain is one when it stands
 * alone in the answer field, or when it ends with a TLD the planner knows.
 * Anything else is a word: the caller never crawls one.
 */
export function extractUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const explicit = trimmed.match(EXPLICIT_URL);
  if (explicit) return trimTail(explicit[0]);

  const known = trimmed.match(KNOWN_TLD);
  if (known) return trimTail(`https://${known[0]}`);

  if (WHOLE_DOMAIN.test(trimmed)) {
    const extension = trimmed.split(".").pop()?.toLowerCase() ?? "";
    if (!FILE_EXTENSIONS.has(extension)) return trimTail(`https://${trimmed}`);
  }
  return null;
}

/** One URL in the client's words, and where it sits. */
export interface UrlMatch {
  url: string;
  start: number;
  end: number;
}

/**
 * A bare domain with an optional path, for the lists of sites a client types.
 * It reuses `KNOWN_TLD`'s ending rule and may not be an address (`@acme.com`).
 */
const BARE_DOMAIN_WITH_PATH = new RegExp(`(?<![@a-z0-9-./])${KNOWN_TLD.source}(?:/[^\\s"'<>()]*)?`, "gi");

/**
 * Every URL in the client's own words, in order of appearance (#4462).
 *
 * The rules are `extractUrl`'s: a scheme makes a URL, a bare domain needs a
 * TLD the planner knows or to stand alone, and a file name is not a site. Each
 * match keeps its position, so the caller can read the words that came before
 * it. A bare domain keeps the path typed after it.
 */
export function extractUrlMatches(text: string): UrlMatch[] {
  const matches: UrlMatch[] = [];
  const masked = text.replace(new RegExp(EXPLICIT_URL.source, "gi"), (found, offset: number) => {
    const url = trimTail(found);
    matches.push({ url, start: offset, end: offset + url.length });
    return " ".repeat(found.length);
  });
  for (const found of masked.matchAll(BARE_DOMAIN_WITH_PATH)) {
    const url = trimTail(found[0]);
    const start = found.index ?? 0;
    matches.push({ url: `https://${url}`, start, end: start + url.length });
  }
  // A domain that stands alone in the field ("acme.dev") has no known ending to match.
  if (matches.length === 0 && !/\s/.test(text.trim())) {
    const whole = extractUrl(text);
    if (whole) matches.push({ url: whole, start: text.indexOf(text.trim()), end: text.trimEnd().length });
  }
  return matches.sort((a, b) => a.start - b.start);
}

/** Runs a crawl once a concurrency slot is free, and holds it until the crawl settles. */
export type BrandCrawlGate = <T>(task: () => Promise<T>) => Promise<T>;

interface BrandLookupDeps {
  /** The crawler. Defaults to the repo's crawler; tests hand over a fixture. */
  crawl?: (url: string) => Promise<BrandCrawlResult>;
  /**
   * The concurrency gate the crawl runs under. It wraps the crawl, not the
   * lookup: a lookup that times out stops waiting, but the slot stays taken
   * until the crawl's own promise settles. Defaults to no gate.
   */
  gate?: BrandCrawlGate;
  /** The time box of one lookup. */
  timeoutMs?: number;
  /** The URL guard. Defaults to the repository's own SSRF guard. */
  validate?: (url: string) => Promise<void>;
}

class BrandLookupTimeoutError extends Error {}

/** What one lookup found, or why it found nothing. */
export type BrandLookupOutcome = { found: true; lookup: BrandLookup } | { found: false; reason: BriefBrandReason };

/**
 * Looks the brand up on a URL.
 *
 * The URL goes through the SSRF guard before anything else: a private or
 * loopback address is refused without a browser ever being launched. The
 * crawl then runs under a time box, so a slow site cannot hold the lookup
 * open forever.
 *
 * The outcome says what happened: a site that gave nothing usable, an address
 * the guard refused, a site that took too long, a site that could not be
 * reached. The caller shows that, instead of telling the client "not found"
 * for all four.
 */
export async function lookupBrand(url: string, deps: BrandLookupDeps = {}): Promise<BrandLookupOutcome> {
  const validate = deps.validate ?? validateUrl;
  try {
    await validate(url);
  } catch (error) {
    if (error instanceof SsrfGuardRejectionError) return { found: false, reason: "blocked" };
    // A name that does not resolve is a site that could not be reached.
    return { found: false, reason: "error" };
  }
  const crawl =
    deps.crawl ??
    (async (target: string) =>
      (await import("@/lib/url-import/url-crawler.ts")).crawlUrl(target, {
        mode: "brand",
        timeoutMs: BRAND_CRAWL_TIMEOUT_MS,
      }));
  const timeoutMs = deps.timeoutMs ?? BRAND_LOOKUP_TIMEOUT_MS;
  const gate: BrandCrawlGate = deps.gate ?? ((task) => task());

  // The time box covers the wait for a slot too. A lookup that gave up while
  // it was still waiting never starts its crawl: nobody would read it.
  let gaveUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      gate(() => (gaveUp ? Promise.reject(new BrandLookupTimeoutError("the lookup gave up first")) : crawl(url))),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new BrandLookupTimeoutError(`the brand lookup timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    const lookup = readBrandFacts(result);
    return lookup ? { found: true, lookup } : { found: false, reason: "no_brand" };
  } catch (error) {
    if (error instanceof BrandLookupTimeoutError) return { found: false, reason: "timeout" };
    return { found: false, reason: "error" };
  } finally {
    gaveUp = true;
    if (timer) clearTimeout(timer);
  }
}
