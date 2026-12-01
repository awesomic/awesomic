import { describe, expect, test } from "bun:test";

import { type LogoDomSnapshot, pickInlineSvgLogos, pickLogoCandidates } from "../logo-detection.ts";

const PAGE = "https://acme.test/products";

function snapshot(overrides: Partial<LogoDomSnapshot> = {}): LogoDomSnapshot {
  return {
    pageUrl: PAGE,
    jsonLd: [],
    linkIcons: [],
    images: [],
    metaTags: [],
    manifestUrl: null,
    manifestIcons: [],
    inlineSvgs: [],
    cssBackgrounds: [],
    ...overrides,
  };
}

describe("pickLogoCandidates", () => {
  test("JSON-LD Organization.logo string wins over everything", () => {
    const result = pickLogoCandidates(
      snapshot({
        jsonLd: [
          JSON.stringify({
            "@type": "Organization",
            name: "ACME",
            logo: "https://cdn.acme.test/brand/mark.svg",
          }),
        ],
        linkIcons: [{ rel: "icon", href: "/favicon.ico", sizes: "32x32" }],
      }),
    );
    expect(result[0]?.url).toBe("https://cdn.acme.test/brand/mark.svg");
    expect(result[0]?.source).toBe("json_ld");
  });

  test("nested @graph with Organization is reached", () => {
    const result = pickLogoCandidates(
      snapshot({
        jsonLd: [
          JSON.stringify({
            "@graph": [
              { "@type": "WebPage" },
              { "@type": ["Organization"], logo: { url: "https://acme.test/logo.png" } },
            ],
          }),
        ],
      }),
    );
    expect(result[0]?.url).toBe("https://acme.test/logo.png");
    expect(result[0]?.source).toBe("json_ld");
  });

  test("largest favicon size beats smaller ones", () => {
    const result = pickLogoCandidates(
      snapshot({
        linkIcons: [
          { rel: "icon", href: "/favicon.ico", sizes: "16x16" },
          { rel: "apple-touch-icon", href: "/apple.png", sizes: "180x180" },
          { rel: "icon", href: "/icon-32.png", sizes: "32x32" },
        ],
      }),
    );
    expect(result[0]?.url).toBe("https://acme.test/apple.png");
  });

  test("header img with alt='ACME logo' is detected", () => {
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/static/logo.svg",
            alt: "ACME logo",
            className: "site-logo",
            width: 120,
            height: 40,
            region: "header",
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    expect(result[0]?.url).toBe("https://acme.test/static/logo.svg");
    expect(result[0]?.source).toBe("header_img");
  });

  test("body-region img with logo class is NOT picked (avoid sponsor strips)", () => {
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/sponsor.png",
            alt: "ACME logo",
            className: "logo",
            width: 200,
            height: 100,
            region: "body",
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    expect(result).toHaveLength(0);
  });

  test("home-anchor child img is captured even without logo alt (body region)", () => {
    // Outside <header>/<nav>: only the home_anchor pass picks it up.
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/img/mark.png",
            alt: "",
            className: "",
            width: 32,
            height: 32,
            region: "body",
            insideHomeAnchor: true,
          },
        ],
      }),
    );
    expect(result[0]?.source).toBe("home_anchor");
    expect(result[0]?.url).toBe("https://acme.test/img/mark.png");
  });

  test("home-anchor img inside <header> is picked as header_img with home-anchor boost", () => {
    // Combined signal: header region + home anchor → tier-2 score (650+).
    // Was tier-1 home_anchor only; this is the WordPress-theme case where
    // <header><a href="/"><img></a></header> is the universal logo pattern.
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/img/mark.png",
            alt: "",
            className: "attachment-full",
            width: 180,
            height: 60,
            region: "header",
            insideHomeAnchor: true,
          },
        ],
      }),
    );
    expect(result[0]?.source).toBe("header_img");
    expect(result[0]?.url).toBe("https://acme.test/img/mark.png");
  });

  test("dedupes identical URLs across signal sources", () => {
    const result = pickLogoCandidates(
      snapshot({
        jsonLd: [JSON.stringify({ "@type": "Organization", logo: "https://acme.test/logo.svg" })],
        images: [
          {
            src: "https://acme.test/logo.svg",
            alt: "ACME logo",
            className: "logo",
            width: 80,
            height: 24,
            region: "header",
            insideHomeAnchor: true,
          },
        ],
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.source).toBe("json_ld");
  });

  test("caps favicons at 2 — even when 8 are declared (preserves slots for brand marks)", () => {
    // Regression: 8 apple-touch-icon variants ate every slot
    // and the brand mark <img> never made the cut. Cap forces favicons
    // to share the budget so other sources can compete.
    const links = Array.from({ length: 8 }, (_, i) => ({
      rel: "icon",
      href: `/icon-${i}.png`,
      sizes: `${(i + 1) * 16}x${(i + 1) * 16}`,
    }));
    const result = pickLogoCandidates(snapshot({ linkIcons: links }));
    expect(result).toHaveLength(2);
    // Largest two win — biggest first, then second-biggest.
    expect(result[0]?.url).toBe("https://acme.test/icon-7.png");
    expect(result[1]?.url).toBe("https://acme.test/icon-6.png");
  });

  test("brand mark <img> survives 8-favicon site (the WordPress-theme scenario)", () => {
    // 8 apple-touch-icons + 1 header logo → favicon cap leaves room for
    // the brand mark. Ranking: favicon (largest) > header_img > favicon (2nd).
    const links = Array.from({ length: 8 }, (_, i) => ({
      rel: "icon",
      href: `/icon-${i}.png`,
      sizes: `${(i + 1) * 16}x${(i + 1) * 16}`,
    }));
    const result = pickLogoCandidates(
      snapshot({
        linkIcons: links,
        images: [
          {
            src: "/wp-content/uploads/logo.png",
            alt: "",
            className: "attachment-full",
            width: 180,
            height: 60,
            region: "header",
            insideHomeAnchor: true,
          },
        ],
      }),
    );
    const sources = result.map((c) => c.source);
    expect(sources).toContain("header_img");
    expect(sources.filter((s) => s === "favicon").length).toBeLessThanOrEqual(2);
    expect(result.some((c) => c.url === "https://acme.test/wp-content/uploads/logo.png")).toBe(true);
  });

  test("rejects tracking pixels (1x1, 8x8) inside header", () => {
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/track.gif",
            alt: "",
            className: "",
            width: 1,
            height: 1,
            region: "header",
            insideHomeAnchor: false,
          },
          {
            src: "/spacer.png",
            alt: "",
            className: "",
            width: 8,
            height: 8,
            region: "nav",
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    expect(result).toHaveLength(0);
  });

  test("plain <img> in <header> with no logo text — captured as tier-3 header_img", () => {
    // Many WordPress themes render the brand as <img alt=""
    // class="custom-logo"> with no "logo"-keyword text we'd recognise.
    // Tier-3 catches it so we don't ship 0 logo candidates.
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/img/brand.png",
            alt: "",
            className: "custom-logo",
            width: 220,
            height: 50,
            region: "header",
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    // custom-logo class contains "logo" — matches LOGO_TEXT_RE → tier 1.
    expect(result[0]?.source).toBe("header_img");
    expect(result[0]?.url).toBe("https://acme.test/img/brand.png");
  });

  test("oversized header hero img does NOT push out a legitimate favicon (PR #332 informational #3)", () => {
    // Tier-3 header_img scores 550 + min(width, 400) = up to 950. A 400px
    // hero in <header> would otherwise outrank a 128px apple-touch-icon
    // (favicon score 800 + 128 = 928). The favicon cap (MAX_FAVICON_CANDIDATES)
    // and the 4-slot total cap together must still keep the favicon in the
    // candidate set when both compete.
    const result = pickLogoCandidates(
      snapshot({
        linkIcons: [
          { rel: "apple-touch-icon", href: "/apple-180.png", sizes: "180x180" },
          { rel: "icon", href: "/icon-32.png", sizes: "32x32" },
        ],
        images: [
          {
            // Hero-sized image inside <header> — no logo text, no home-anchor.
            // Tier-3 score: 550 + 400 = 950, beats the 32px favicon (832) but
            // not the 180px apple-touch-icon (980).
            src: "/hero/hero-banner.jpg",
            alt: "",
            className: "hero-banner",
            width: 1200,
            height: 600,
            region: "header",
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    const sources = result.map((c) => c.source);
    // Favicons must keep at least one slot (the largest apple-touch-icon).
    expect(sources).toContain("favicon");
    expect(result.some((c) => c.url === "https://acme.test/apple-180.png")).toBe(true);
    // Hero gets included as a low-confidence header_img candidate.
    expect(result.some((c) => c.url === "https://acme.test/hero/hero-banner.jpg")).toBe(true);
  });

  test("plain <img> in <header> with no recognisable text and no home-anchor — still tier-3 candidate", () => {
    const result = pickLogoCandidates(
      snapshot({
        images: [
          {
            src: "/img/mystery-mark.svg",
            alt: "",
            className: "site-mark", // no /logo|brand|wordmark/
            width: 140,
            height: 40,
            region: "header",
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    // Tier-3 fallback so we ship at least one brand-mark candidate.
    expect(result).toHaveLength(1);
    expect(result[0]?.source).toBe("header_img");
  });

  test("malformed JSON-LD does not throw", () => {
    expect(() =>
      pickLogoCandidates(
        snapshot({
          jsonLd: ["{not valid", "[also broken"],
          linkIcons: [{ rel: "icon", href: "/favicon.ico", sizes: "" }],
        }),
      ),
    ).not.toThrow();
  });

  test("unparseable href is skipped, not crash", () => {
    const result = pickLogoCandidates(
      snapshot({
        linkIcons: [{ rel: "icon", href: "javascript:void(0)", sizes: "" }],
      }),
    );
    // resolveUrl returns the absolute javascript: URL — but it cannot be
    // fetched. Detection layer's job is not to filter schemes; downstream
    // SSRF guard does that. Just ensure we didn't throw.
    expect(Array.isArray(result)).toBe(true);
  });
});

describe("pickLogoCandidates — extended sources", () => {
  test("manifest_icon ranks just below JSON-LD and prefers larger sizes", () => {
    const result = pickLogoCandidates(
      snapshot({
        manifestIcons: [
          { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
        ],
      }),
    );
    expect(result[0]?.source).toBe("manifest_icon");
    expect(result[0]?.url).toBe("https://acme.test/icon-512.png");
    expect(result[1]?.url).toBe("https://acme.test/icon-192.png");
  });

  test("og:logo meta tag is detected", () => {
    const result = pickLogoCandidates(
      snapshot({
        metaTags: [{ key: "og:logo", content: "https://cdn.acme.test/og-logo.png" }],
      }),
    );
    expect(result.find((c) => c.source === "og_logo")?.url).toBe("https://cdn.acme.test/og-logo.png");
  });

  test("msapplication-TileImage is detected (key already lowercased by extractor)", () => {
    const result = pickLogoCandidates(
      snapshot({
        metaTags: [{ key: "msapplication-tileimage", content: "/mstile-310x310.png" }],
      }),
    );
    expect(result.find((c) => c.source === "tile_image")?.url).toBe("https://acme.test/mstile-310x310.png");
  });

  test("mask_icon is split out from the favicon family (different downstream handling)", () => {
    const result = pickLogoCandidates(
      snapshot({
        linkIcons: [
          { rel: "icon", href: "/favicon.ico", sizes: "" },
          { rel: "mask-icon", href: "/safari-pinned.svg", sizes: "" },
        ],
      }),
    );
    const sources = result.map((c) => c.source);
    expect(sources).toContain("mask_icon");
    expect(sources).toContain("favicon");
    // Same href would be deduped — different hrefs both survive.
    expect(result.find((c) => c.source === "mask_icon")?.url).toBe("https://acme.test/safari-pinned.svg");
  });

  test("css_background only fires when class/id explicitly mentions logo-family token", () => {
    const result = pickLogoCandidates(
      snapshot({
        cssBackgrounds: [
          {
            url: "/site-logo.png",
            region: "header",
            classOrId: "site-logo header-brand",
            width: 180,
            height: 40,
          },
          {
            // Decorative banner — no logo hint, must NOT be picked up.
            url: "/hero-bg.jpg",
            region: "header",
            classOrId: "hero-banner",
            width: 1200,
            height: 600,
          },
        ],
      }),
    );
    const cssMatches = result.filter((c) => c.source === "css_background");
    expect(cssMatches).toHaveLength(1);
    expect(cssMatches[0]?.url).toBe("https://acme.test/site-logo.png");
  });

  test("source priority — JSON-LD > manifest > og:logo > tile > mask > favicon", () => {
    const result = pickLogoCandidates(
      snapshot({
        jsonLd: [JSON.stringify({ "@type": "Organization", logo: "https://acme.test/jsonld.svg" })],
        manifestIcons: [{ src: "/manifest.png", sizes: "192x192", type: "image/png" }],
        metaTags: [
          { key: "og:logo", content: "/og-logo.png" },
          { key: "msapplication-tileimage", content: "/tile.png" },
        ],
        linkIcons: [
          { rel: "mask-icon", href: "/mask.svg", sizes: "" },
          { rel: "icon", href: "/favicon.ico", sizes: "" },
        ],
      }),
    );
    const sources = result.map((c) => c.source);
    expect(sources[0]).toBe("json_ld");
    expect(sources[1]).toBe("manifest_icon");
    expect(sources[2]).toBe("og_logo");
    expect(sources[3]).toBe("tile_image");
    expect(sources[4]).toBe("mask_icon");
    expect(sources[5]).toBe("favicon");
  });
});

describe("pickInlineSvgLogos", () => {
  test("returns SVGs from header/nav with logo-class, ranked by alt+class hints", () => {
    const result = pickInlineSvgLogos(
      snapshot({
        inlineSvgs: [
          {
            outerHtml: "<svg class='site-logo'><title>ACME</title></svg>",
            region: "header",
            alt: "ACME logo",
            className: "site-logo",
            width: 120,
            height: 40,
            insideHomeAnchor: false,
          },
          {
            // Footer SVG — ignored regardless of class.
            outerHtml: "<svg class='footer-logo'></svg>",
            region: "footer",
            alt: "",
            className: "footer-logo",
            width: 80,
            height: 24,
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.outerHtml).toContain("ACME");
    expect(result[0]?.region).toBe("header");
  });

  test("drops sub-16px SVGs as tracking glyphs", () => {
    const result = pickInlineSvgLogos(
      snapshot({
        inlineSvgs: [
          {
            outerHtml: "<svg></svg>",
            region: "header",
            alt: "",
            className: "icon",
            width: 12,
            height: 12,
            insideHomeAnchor: false,
          },
        ],
      }),
    );
    expect(result).toHaveLength(0);
  });

  test("caps at 2 even when many candidates qualify", () => {
    const candidate = (i: number) => ({
      outerHtml: `<svg id='svg-${i}'></svg>`,
      region: "header" as const,
      alt: "logo",
      className: "logo",
      width: 100 + i,
      height: 40,
      insideHomeAnchor: false,
    });
    const result = pickInlineSvgLogos(
      snapshot({
        inlineSvgs: [candidate(0), candidate(1), candidate(2), candidate(3)],
      }),
    );
    expect(result).toHaveLength(2);
  });
});
