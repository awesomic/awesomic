/**
 * In-page DOM extractors shared between the import-time crawler and the
 * MCP browse_url tool. Each function below is a SELF-CONTAINED Playwright
 * `page.evaluate` body — it cannot reference module-level helpers because
 * Chromium serialises the function and runs it in the page context.
 *
 * Centralising them here lets us evolve the extractor schema in one
 * place rather than have mcp-browser.ts and url-crawler.ts drift apart.
 * The cost is verbosity (every helper redeclares cs/rgbToHex/isVisible
 * inline), which is the price of `evaluate`'s sandbox.
 */

import type { Page } from "playwright-core";

export interface ExtractedDesignTokens {
  colors: { backgrounds: string[]; text: string[]; borders?: string[]; accents?: string[] };
  typography: Array<{
    tag: string;
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight?: string;
    letterSpacing?: string;
    color: string;
    sample: string;
  }>;
  spacing?: { sectionPaddings: string[]; containerMaxWidth: string; gaps: string[] };
  components?: Array<{ type: string; tag: string; classes: string; styles: Record<string, string> }>;
  layout?: { maxWidth: string; bodyBackground: string };
  images?: Array<{ src: string; width: number; height: number; alt: string; objectFit: string }>;
  cssVariables?: Record<string, string>;
  fontUrls?: string[];
  gradients?: string[];
  bodyBackground?: string;
}

export interface ExtractedSection {
  index: number;
  tag: string;
  id?: string;
  classes?: string;
  boundingBox: { y: number; height: number };
  headings: string[];
  ctaButtons?: string[];
  ctas?: string[];
  imageCount: number;
  backgroundColor?: string;
  layout?: string;
}

export interface ExtractedSectionManifest {
  sections: ExtractedSection[];
}

/**
 * Full design-tokens extraction — colours, typography variations, spacing,
 * components, gradients, css custom properties, font URLs, and image
 * inventory. Used by mcp-browser.ts in clone mode and (compact mode) by
 * the import-time url-crawler.
 */
export async function extractDesignTokens(page: Page): Promise<ExtractedDesignTokens> {
  return page.evaluate(() => {
    const cs = (el: Element) => getComputedStyle(el);
    const rgbToHex = (rgb: string): string => {
      const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return rgb;
      const hex = (n: number) => n.toString(16).padStart(2, "0");
      return `#${hex(+m[1]!)}${hex(+m[2]!)}${hex(+m[3]!)}`;
    };
    const isVisible = (el: Element): boolean => {
      const s = cs(el);
      return s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0";
    };
    const unique = (arr: string[]) => [...new Set(arr)].filter(Boolean);
    const isChromatic = (hex: string) => {
      if (!hex.startsWith("#") || hex.length < 7) return false;
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      return Math.max(r, g, b) - Math.min(r, g, b) > 30;
    };

    const all = Array.from(document.querySelectorAll("body *")).filter(isVisible);

    const bgColors: string[] = [];
    const textColors: string[] = [];
    const borderColors: string[] = [];
    for (const el of all) {
      const s = cs(el);
      const bg = rgbToHex(s.backgroundColor);
      if (bg && !s.backgroundColor.includes("rgba(0, 0, 0, 0)")) bgColors.push(bg);
      textColors.push(rgbToHex(s.color));
      const bc = rgbToHex(s.borderColor);
      if (s.borderWidth !== "0px" && bc) borderColors.push(bc);
    }
    const accents = unique(bgColors.filter(isChromatic));

    type TypoEntry = {
      tag: string;
      fontFamily: string;
      fontSize: string;
      fontWeight: string;
      lineHeight: string;
      letterSpacing: string;
      color: string;
      sample: string;
    };
    const typographyMap = new Map<string, TypoEntry>();
    for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6", "p", "a", "li", "span", "blockquote"]) {
      const els = document.querySelectorAll(tag);
      for (const el of Array.from(els)) {
        if (!isVisible(el)) continue;
        const s = cs(el);
        const key = `${tag}-${s.fontSize}-${s.fontWeight}-${s.fontFamily.split(",")[0]}`;
        if (!typographyMap.has(key)) {
          typographyMap.set(key, {
            tag,
            fontFamily: s.fontFamily,
            fontSize: s.fontSize,
            fontWeight: s.fontWeight,
            lineHeight: s.lineHeight,
            letterSpacing: s.letterSpacing,
            color: rgbToHex(s.color),
            sample: (el.textContent || "").trim().slice(0, 80),
          });
        }
        if (typographyMap.size >= 50) break;
      }
    }

    const cssVariables: Record<string, string> = {};
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        for (const rule of Array.from(sheet.cssRules)) {
          if (rule instanceof CSSStyleRule) {
            const sel = rule.selectorText;
            if (sel === ":root" || sel === "html" || sel === "body") {
              for (let i = 0; i < rule.style.length; i++) {
                const prop = rule.style[i]!;
                if (prop.startsWith("--")) {
                  cssVariables[prop] = rule.style.getPropertyValue(prop).trim();
                }
              }
            }
          }
        }
      } catch {
        /* CORS stylesheet — skip */
      }
    }

    const fontUrls: string[] = [];
    const fontLinks = document.querySelectorAll(
      'link[href*="fonts.googleapis.com"], link[href*="fonts.gstatic.com"], link[href*="typekit"]',
    );
    for (const link of Array.from(fontLinks)) {
      const href = (link as HTMLLinkElement).href;
      if (href) fontUrls.push(href);
    }
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        for (const rule of Array.from(sheet.cssRules)) {
          if (rule instanceof CSSFontFaceRule) {
            const src = rule.style.getPropertyValue("src");
            const urlMatches = src.match(/url\(["']?([^"')]+)["']?\)/g);
            if (urlMatches) {
              for (const u of urlMatches) {
                const extracted = u.replace(/url\(["']?/, "").replace(/["']?\)/, "");
                if (extracted.startsWith("http")) fontUrls.push(extracted);
              }
            }
          }
        }
      } catch {
        /* CORS */
      }
    }

    const gradients: string[] = [];
    const seenGradient = new Set<string>();
    for (const el of all.slice(0, 300)) {
      const bg = cs(el).backgroundImage;
      if (bg && bg !== "none" && (bg.includes("gradient") || bg.includes("linear-") || bg.includes("radial-"))) {
        if (!seenGradient.has(bg)) {
          seenGradient.add(bg);
          gradients.push(bg);
        }
      }
      if (gradients.length >= 10) break;
    }

    const sections = Array.from(
      document.querySelectorAll("section, [class*='section'], main > div, .container"),
    ).filter(isVisible);
    const sectionPaddings = sections.map((sec) => {
      const s = cs(sec);
      return `${s.paddingTop} ${s.paddingRight} ${s.paddingBottom} ${s.paddingLeft}`;
    });
    const container = document.querySelector(
      ".container, [class*='container'], [class*='wrapper'], main",
    ) as HTMLElement | null;
    const containerMaxWidth = container ? cs(container).maxWidth : "none";
    const gaps: string[] = [];
    for (const el of all.slice(0, 200)) {
      const s = cs(el);
      if ((s.display.includes("flex") || s.display.includes("grid")) && s.gap && s.gap !== "normal" && s.gap !== "0px")
        gaps.push(s.gap);
    }

    const components: Array<{ type: string; tag: string; classes: string; styles: Record<string, string> }> = [];
    const buttons = Array.from(
      document.querySelectorAll("button, a[class*='btn'], a[class*='button'], [class*='cta'], [role='button']"),
    ).filter(isVisible);
    const seenBtn = new Set<string>();
    for (const btn of buttons.slice(0, 6)) {
      const s = cs(btn);
      const key = `${s.backgroundColor}-${s.fontSize}-${s.padding}-${s.borderRadius}`;
      if (seenBtn.has(key)) continue;
      seenBtn.add(key);
      components.push({
        type: "button",
        tag: btn.tagName.toLowerCase(),
        classes: (btn.className?.toString() || "").slice(0, 120),
        styles: {
          background: rgbToHex(s.backgroundColor),
          color: rgbToHex(s.color),
          padding: s.padding,
          borderRadius: s.borderRadius,
          fontSize: s.fontSize,
          fontWeight: s.fontWeight,
          border: s.border,
          boxShadow: s.boxShadow === "none" ? "" : s.boxShadow,
        },
      });
    }
    for (const card of Array.from(document.querySelectorAll("[class*='card'], [class*='Card']"))
      .filter(isVisible)
      .slice(0, 4)) {
      const s = cs(card);
      components.push({
        type: "card",
        tag: card.tagName.toLowerCase(),
        classes: (card.className?.toString() || "").slice(0, 120),
        styles: {
          background: rgbToHex(s.backgroundColor),
          padding: s.padding,
          borderRadius: s.borderRadius,
          border: s.border,
          boxShadow: s.boxShadow === "none" ? "" : s.boxShadow,
        },
      });
    }
    const nav = document.querySelector("nav, header, [class*='navbar'], [class*='header']");
    if (nav && isVisible(nav)) {
      const s = cs(nav);
      components.push({
        type: "navbar",
        tag: nav.tagName.toLowerCase(),
        classes: (nav.className?.toString() || "").slice(0, 120),
        styles: {
          background: rgbToHex(s.backgroundColor),
          padding: s.padding,
          height: s.height,
          position: s.position,
          borderBottom: s.borderBottom,
          boxShadow: s.boxShadow === "none" ? "" : s.boxShadow,
        },
      });
    }

    const images = Array.from(document.querySelectorAll("img"))
      .filter(isVisible)
      .slice(0, 30)
      .map((img) => {
        const rect = img.getBoundingClientRect();
        const s = cs(img);
        return {
          src: img.src,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          alt: img.alt || "",
          objectFit: s.objectFit,
        };
      });

    const bodyS = cs(document.body);
    return {
      colors: {
        backgrounds: unique(bgColors).slice(0, 15),
        text: unique(textColors).slice(0, 10),
        borders: unique(borderColors).slice(0, 10),
        accents: accents.slice(0, 8),
      },
      typography: [...typographyMap.values()],
      spacing: {
        sectionPaddings: unique(sectionPaddings).slice(0, 10),
        containerMaxWidth,
        gaps: unique(gaps).slice(0, 10),
      },
      components,
      layout: { maxWidth: containerMaxWidth, bodyBackground: rgbToHex(bodyS.backgroundColor) },
      images,
      cssVariables,
      fontUrls: unique(fontUrls),
      gradients,
      bodyBackground: rgbToHex(bodyS.backgroundColor),
    };
  });
}

/**
 * Section manifest — logical hero/features/footer breakdown of the page.
 */
export async function extractSectionManifest(page: Page): Promise<ExtractedSectionManifest> {
  return page.evaluate(() => {
    const cs = (el: Element) => getComputedStyle(el);
    const rgbToHex = (rgb: string): string => {
      const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return rgb;
      const hex = (n: number) => n.toString(16).padStart(2, "0");
      return `#${hex(+m[1]!)}${hex(+m[2]!)}${hex(+m[3]!)}`;
    };
    const isVisible = (el: Element): boolean => {
      const s = cs(el);
      return s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0";
    };

    const candidates = Array.from(
      document.querySelectorAll(
        "header, nav, section, footer, main > div, main > section, body > div, body > header, body > section, body > footer, [class*='section'], [class*='hero'], [class*='features'], [class*='testimonial'], [class*='pricing'], [class*='faq'], [class*='cta']",
      ),
    ).filter(isVisible);

    const seen = new Set<Element>();
    const sections: Element[] = [];
    for (const el of candidates) {
      let dominated = false;
      for (const parent of sections) {
        if (parent.contains(el) && parent !== el) {
          dominated = true;
          break;
        }
      }
      if (dominated || seen.has(el)) continue;
      seen.add(el);
      sections.push(el);
    }

    return {
      sections: sections.slice(0, 20).map((el, i) => {
        const rect = el.getBoundingClientRect();
        const s = cs(el);
        const headings = Array.from(el.querySelectorAll("h1, h2, h3, h4"))
          .map((h) => (h.textContent || "").trim().slice(0, 100))
          .filter(Boolean);
        const ctaButtons = Array.from(
          el.querySelectorAll("button, a[class*='btn'], a[class*='button'], [class*='cta'], [role='button']"),
        )
          .filter(isVisible)
          .map((b) => (b.textContent || "").trim().slice(0, 60))
          .filter(Boolean);
        const imgCount = el.querySelectorAll("img").length;

        let layout = "block";
        if (s.display.includes("flex")) layout = `flex ${s.flexDirection || "row"}`;
        else if (s.display.includes("grid")) layout = `grid`;

        return {
          index: i + 1,
          tag: el.tagName.toLowerCase(),
          id: el.id || undefined,
          classes: (el.className?.toString() || "").slice(0, 150) || undefined,
          boundingBox: { y: Math.round(rect.top + window.scrollY), height: Math.round(rect.height) },
          headings,
          ctaButtons,
          ctas: ctaButtons.slice(0, 6),
          imageCount: imgCount,
          backgroundColor: rgbToHex(s.backgroundColor),
          layout,
        };
      }),
    };
  });
}

/**
 * The page's `<meta name="description">` content, or `null` when it has none.
 *
 * Read once from the current DOM. A Playwright locator would instead wait its
 * whole action timeout (30 s) for a tag that most pages never have, which
 * stalled every URL import and browse of a page without a description.
 */
export async function readMetaDescription(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector('meta[name="description"]')?.getAttribute("content") ?? null);
}

/**
 * Self-contained clone HTML — every same-origin (or CORS-permitting)
 * <link rel=stylesheet> is replaced with <style data-inlined-from=...>.
 * Caller is expected to sanitizeHtml() the result.
 */
export async function extractCloneHtml(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]')) as HTMLLinkElement[];
    for (const link of links) {
      try {
        if (!link.href) continue;
        const resp = await fetch(link.href, { mode: "cors" });
        if (!resp.ok) continue;
        const css = await resp.text();
        const style = document.createElement("style");
        style.setAttribute("data-inlined-from", link.href);
        style.textContent = css;
        link.parentNode?.replaceChild(style, link);
      } catch {
        /* CORS — keep original <link> */
      }
    }
    return document.documentElement.outerHTML;
  });
}
