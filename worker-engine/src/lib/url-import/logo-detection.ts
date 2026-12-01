/**
 * Logo / favicon detection for the URL import pipeline.
 *
 * Pure function — runs against a DOM snapshot extracted by the crawler in
 * `page.evaluate`, returns ranked logo candidates without touching the
 * network. Detection signal sources, in priority order:
 *
 *   1. JSON-LD `Organization.logo` — sites that publish structured data
 *      give us the brand's canonical mark URL directly.
 *   2. PWA `manifest.json` icons[] — same content, often higher resolution
 *      than the `<link rel="icon">` chain, since manifest is opt-in.
 *   3. `<meta property="og:logo">` — non-standard but increasingly common
 *      on marketing sites with explicit branding.
 *   4. `<meta name="msapplication-TileImage">` — Microsoft Windows tile
 *      image; usually a high-res square brand mark.
 *   5. <link rel="mask-icon"> — Safari pinned-tab monochrome SVG; lower
 *      priority than colour logos but useful as a vector fallback.
 *   6. <link rel="icon" sizes="..."> — apple-touch-icon, alternate icon,
 *      the implicit /favicon.ico. Pick the largest declared size.
 *   7. <header>/<nav> top-level <img> with alt~=/logo|brand|wordmark/i OR
 *      class containing 'logo' / 'brand' / 'wordmark'.
 *   8. Inline <svg> inside <header>/<nav> — modern marketing sites embed
 *      logos as inline SVG to avoid extra HTTP roundtrips.
 *   9. CSS `background-image: url(...)` on elements whose class/id matches
 *      the logo regex — common on Squarespace/Wix templates.
 *  10. <a href="/"> first child <img> — the universal "click logo to go
 *      home" pattern; high-precision when nothing else matches.
 *
 * Caps at 4 candidates: more than that and we pollute strict_reuse with
 * non-logo imagery (sponsor strips, partner badges, awards rows).
 */

export type LogoSource =
  | "json_ld"
  | "favicon"
  | "header_img"
  | "home_anchor"
  | "manifest_icon"
  | "tile_image"
  | "mask_icon"
  | "og_logo"
  | "inline_svg"
  | "css_background";

export interface DomImageSnapshot {
  src: string;
  alt: string;
  className: string;
  width: number;
  height: number;
  /** "header" | "nav" | "body" | "footer" — closest semantic ancestor. */
  region: string;
  /** True when the closest <a> ancestor's href resolves to the site root. */
  insideHomeAnchor: boolean;
}

export interface DomLinkIconSnapshot {
  rel: string;
  href: string;
  sizes: string;
}

export interface DomMetaTagSnapshot {
  /** Lowercased `name` or `property` attribute. */
  key: string;
  content: string;
}

export interface DomManifestIconSnapshot {
  src: string;
  /** Raw value of the manifest icon's `sizes` field (e.g. "192x192"). */
  sizes: string;
  /** MIME hint from the manifest entry, when present. */
  type: string;
}

export interface DomInlineSvgSnapshot {
  /** Serialised `<svg>...</svg>` ready to write to disk. */
  outerHtml: string;
  region: string;
  /** `aria-label`, `<title>` text content, or empty. */
  alt: string;
  className: string;
  width: number;
  height: number;
  insideHomeAnchor: boolean;
}

export interface DomCssBackgroundSnapshot {
  /** Resolved absolute URL extracted from `background-image: url(...)`. */
  url: string;
  region: string;
  /** Element class+id concatenated, lowercase, used to validate "is this a logo container". */
  classOrId: string;
  width: number;
  height: number;
}

export interface LogoDomSnapshot {
  pageUrl: string;
  /** Body of every JSON-LD <script type="application/ld+json"> tag. */
  jsonLd: string[];
  linkIcons: DomLinkIconSnapshot[];
  images: DomImageSnapshot[];
  /** All `<meta>` tags relevant to brand identity (og:*, twitter:*, msapplication-*). */
  metaTags: DomMetaTagSnapshot[];
  /** Resolved URL of `<link rel="manifest">` or null. The crawler fetches and parses it. */
  manifestUrl: string | null;
  /** Pre-fetched manifest icons. Empty when no manifest or fetch failed. */
  manifestIcons: DomManifestIconSnapshot[];
  /** `<svg>` elements inlined inside `<header>` / `<nav>` regions. */
  inlineSvgs: DomInlineSvgSnapshot[];
  /** Elements with logo-class/id and a non-empty computed `background-image`. */
  cssBackgrounds: DomCssBackgroundSnapshot[];
}

export interface LogoCandidate {
  url: string;
  source: LogoSource;
  /** Higher = more confident. Used to dedupe to the top N. */
  score: number;
  alt?: string;
}

const MAX_CANDIDATES = 6;
/**
 * Favicons get capped to this many entries inside the candidate list,
 * regardless of how many `<link rel="icon" sizes="...">` the page declares.
 * Sites that ship 8+ apple-touch-icon sizes were filling the entire budget
 * with favicon variants and crowding out the actual brand mark — exactly
 * what happened on one WordPress-theme site during a URL import. Two slots
 * is enough to retain the largest + a backup; the rest of the budget
 * goes to header_img / home_anchor / json_ld matches.
 */
const MAX_FAVICON_CANDIDATES = 2;
const LOGO_TEXT_RE = /\b(logo|wordmark|brand|brandmark)\b/i;
/**
 * `<link rel>` values that identify favicon-family icons. `mask-icon` is
 * intentionally excluded — it's split into its own source because Safari
 * pinned-tab masks are monochrome SVGs that need different downstream
 * handling (they're a fallback, not the primary brand colour reference).
 */
const FAVICON_REL_RE = /\b(?:icon|shortcut icon|apple-touch-icon)\b/i;
const MASK_ICON_REL_RE = /\bmask-icon\b/i;
/**
 * <img> dimensions ≤ this on either axis are treated as tracking pixels /
 * spacers. Real logos render ≥ 24×24 even at the smallest favicon size.
 */
const MIN_LOGO_DIMENSION = 16;

function resolveUrl(raw: string, baseUrl: string): string | null {
  if (!raw) return null;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return null;
  }
}

function parseSizes(sizes: string): number {
  // sizes="any" → unknown; sizes="32x32 16x16" → 32; "192x192" → 192.
  if (!sizes) return 0;
  let max = 0;
  for (const m of sizes.matchAll(/(\d+)x\d+/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  return max;
}

function extractOrganizationLogo(jsonLdBodies: string[], baseUrl: string): string[] {
  const out: string[] = [];
  for (const body of jsonLdBodies) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    visit(parsed);
  }
  return out;

  function visit(node: unknown): void {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const v of node) visit(v);
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const t = obj["@type"];
    const isOrg =
      (typeof t === "string" && /^(organization|brand|website)$/i.test(t)) ||
      (Array.isArray(t) && t.some((x) => typeof x === "string" && /^(organization|brand|website)$/i.test(x)));
    if (isOrg) {
      pushLogo(obj.logo);
      pushLogo(obj.image);
    }
    // recurse — sites nest Organization inside graph[] / itemListElement[]
    for (const v of Object.values(obj)) visit(v);
  }

  function pushLogo(value: unknown): void {
    if (typeof value === "string") {
      const u = resolveUrl(value, baseUrl);
      if (u) out.push(u);
      return;
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (typeof obj.url === "string") {
        const u = resolveUrl(obj.url, baseUrl);
        if (u) out.push(u);
      }
      if (typeof obj["@id"] === "string") {
        const u = resolveUrl(obj["@id"] as string, baseUrl);
        if (u) out.push(u);
      }
    }
  }
}

function isTrackingPixel(img: DomImageSnapshot): boolean {
  if (img.width > 0 && img.width < MIN_LOGO_DIMENSION) return true;
  if (img.height > 0 && img.height < MIN_LOGO_DIMENSION) return true;
  return false;
}

export function pickLogoCandidates(snapshot: LogoDomSnapshot): LogoCandidate[] {
  const { pageUrl, jsonLd, linkIcons, images, metaTags, manifestIcons, cssBackgrounds } = snapshot;
  const seen = new Set<string>();
  const all: LogoCandidate[] = [];

  function push(url: string | null, source: LogoSource, score: number, alt?: string): void {
    if (!url || seen.has(url)) return;
    seen.add(url);
    all.push(alt ? { url, source, score, alt } : { url, source, score });
  }

  // 1. JSON-LD organization logo — strongest signal. A marketer wrote it,
  //    not a build tool. Score sits above the manifest_icon ceiling so
  //    even a 512×512 manifest entry can't dethrone an explicit
  //    Organization.logo URL.
  for (const url of extractOrganizationLogo(jsonLd, pageUrl)) {
    push(url, "json_ld", 1100);
  }

  // 2. PWA manifest.json icons[]. Pre-fetched by the crawler — we just
  //    rank them here. Larger declared sizes win within the source, but
  //    the size bonus is capped at 200 so the band stays under JSON-LD
  //    (1100). Order inside this band still ranks 512 above 192.
  for (const icon of manifestIcons) {
    const url = resolveUrl(icon.src, pageUrl);
    const size = parseSizes(icon.sizes);
    push(url, "manifest_icon", 850 + Math.min(size, 200));
  }

  // 3. <meta property="og:logo"> — non-standard but increasingly common.
  for (const meta of metaTags) {
    if (meta.key !== "og:logo") continue;
    push(resolveUrl(meta.content, pageUrl), "og_logo", 920);
  }

  // 4. <meta name="msapplication-TileImage"> — Microsoft Windows tile.
  //    Often a high-res square brand mark (270×270 or larger).
  for (const meta of metaTags) {
    if (meta.key !== "msapplication-tileimage") continue;
    push(resolveUrl(meta.content, pageUrl), "tile_image", 880);
  }

  // 5. <link rel="mask-icon"> — Safari pinned tab. Monochrome SVG, but a
  //    canonical brand vector when present. Lower than favicon because
  //    monochrome strips brand colour info.
  for (const link of linkIcons) {
    if (!MASK_ICON_REL_RE.test(link.rel)) continue;
    push(resolveUrl(link.href, pageUrl), "mask_icon", 820);
  }

  // 6. Favicon-family <link> tags. Prefer larger declared sizes.
  for (const link of linkIcons) {
    if (!FAVICON_REL_RE.test(link.rel)) continue;
    const url = resolveUrl(link.href, pageUrl);
    const size = parseSizes(link.sizes);
    push(url, "favicon", 800 + size);
  }

  // 7. Header / nav <img>. Three confidence tiers:
  //    - explicit logo text in alt OR class                  → 700+width
  //    - inside <a href="/"> (universal home-link pattern)   → 650+width
  //    - any non-tracking img in header/nav at the top level → 550+width
  // The third tier catches sites where the brand mark `<img alt="">` has
  // no recognisable identifier — common on WordPress/Squarespace themes
  // (a WordPress charity theme among them) where the alt text is empty and the
  // class is a generic `attachment-full`.
  for (const img of images) {
    if (!img.src) continue;
    if (img.region !== "header" && img.region !== "nav") continue;
    if (isTrackingPixel(img)) continue;
    const matchesText = LOGO_TEXT_RE.test(img.alt) || LOGO_TEXT_RE.test(img.className);
    const widthBonus = Math.min(img.width || 0, 400);
    let score: number;
    if (matchesText) {
      score = 700 + widthBonus;
    } else if (img.insideHomeAnchor) {
      score = 650 + widthBonus;
    } else {
      // Last-resort: keep but rank below explicit favicon entries so
      // false positives (a hero image inside <header>) don't dominate.
      score = 550 + widthBonus;
    }
    push(resolveUrl(img.src, pageUrl), "header_img", score, img.alt);
  }

  // 8. CSS `background-image: url(...)` on elements whose class/id matches
  //    the logo regex. Covers Squarespace/Wix/Webflow templates that
  //    render the brand mark as a styled `<div>` rather than an `<img>`.
  for (const bg of cssBackgrounds) {
    if (!LOGO_TEXT_RE.test(bg.classOrId)) continue;
    const widthBonus = Math.min(bg.width || 0, 400);
    push(resolveUrl(bg.url, pageUrl), "css_background", 600 + widthBonus, bg.classOrId);
  }

  // 9. First <img> inside an <a href="/"> ANYWHERE on the page — covers
  // sites where the home-link logo lives outside <header> (footer-only
  // brand mark, mega-nav inside <body>).
  for (const img of images) {
    if (!img.src || !img.insideHomeAnchor) continue;
    if (isTrackingPixel(img)) continue;
    push(resolveUrl(img.src, pageUrl), "home_anchor", 500, img.alt);
  }

  all.sort((a, b) => b.score - a.score);

  // Per-source caps: keep favicon variants from crowding out brand marks
  // when a site ships many apple-touch-icon sizes. Other sources are
  // already self-limiting — JSON-LD gives 0-2 entries, header_img / home_anchor
  // share the candidate list naturally.
  const out: LogoCandidate[] = [];
  let faviconCount = 0;
  for (const c of all) {
    if (out.length >= MAX_CANDIDATES) break;
    if (c.source === "favicon") {
      if (faviconCount >= MAX_FAVICON_CANDIDATES) continue;
      faviconCount += 1;
    }
    out.push(c);
  }
  return out;
}

/**
 * Inline `<svg>` logos cannot live in `LogoCandidate` (no URL) — they're
 * materialised straight from the DOM serialisation. Returns the SVG bodies
 * with metadata for the crawler to write as `.svg` reference assets.
 *
 * Heuristics mirror `header_img` ranking: prefer SVGs in <header>/<nav>
 * with logo-class or logo-alt; fall back to home-anchor; cap at 2 to
 * avoid pulling in inline icon-set SVGs (sprite sheets) that some pages
 * ship in the header for performance.
 */
export interface InlineSvgLogo {
  outerHtml: string;
  source: "inline_svg";
  score: number;
  alt?: string;
  region: string;
}

const MAX_INLINE_SVG_LOGOS = 2;

export function pickInlineSvgLogos(snapshot: LogoDomSnapshot): InlineSvgLogo[] {
  const out: InlineSvgLogo[] = [];
  const ranked: Array<{ svg: (typeof snapshot.inlineSvgs)[number]; score: number }> = [];

  for (const svg of snapshot.inlineSvgs) {
    if (svg.region !== "header" && svg.region !== "nav") continue;
    if (svg.width > 0 && svg.width < MIN_LOGO_DIMENSION) continue;
    if (svg.height > 0 && svg.height < MIN_LOGO_DIMENSION) continue;
    const matchesText = LOGO_TEXT_RE.test(svg.alt) || LOGO_TEXT_RE.test(svg.className);
    const widthBonus = Math.min(svg.width || 0, 400);
    let score: number;
    if (matchesText) {
      score = 720 + widthBonus;
    } else if (svg.insideHomeAnchor) {
      score = 660 + widthBonus;
    } else {
      score = 560 + widthBonus;
    }
    ranked.push({ svg, score });
  }

  ranked.sort((a, b) => b.score - a.score);
  for (const { svg, score } of ranked) {
    if (out.length >= MAX_INLINE_SVG_LOGOS) break;
    out.push({
      outerHtml: svg.outerHtml,
      source: "inline_svg",
      score,
      alt: svg.alt || undefined,
      region: svg.region,
    });
  }
  return out;
}
