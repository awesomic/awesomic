/**
 * E2E test for clone mode extraction (design tokens + CSS inlining).
 *
 * Launches real Playwright browser, navigates to a public site,
 * and verifies that design-tokens.json and clone.html are produced
 * with correct structure.
 *
 * Manual: bun test ./src/tools/__tests__/clone-extraction.e2e.live.ts
 * Requires Chromium (system or CHROMIUM_PATH) and network access to example.com.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { sanitizeHtml } from "../browser-utils.js";
import { launchHeadlessChromium } from "../playwright-launch.ts";

let browser: Browser;
let tmpDir: string;

beforeAll(async () => {
  browser = await launchHeadlessChromium();
  tmpDir = await mkdtemp(join(tmpdir(), "clone-test-"));
});

afterAll(async () => {
  await browser?.close();
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Helpers — mirror the logic from mcp-browser.ts browse_url
// ---------------------------------------------------------------------------

async function extractDesignTokens(page: Page) {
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
    const isChromatic = (hex: string) => {
      if (!hex.startsWith("#") || hex.length < 7) return false;
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      return Math.max(r, g, b) - Math.min(r, g, b) > 30;
    };
    const accents = unique(bgColors.filter(isChromatic));

    // Typography — capture ALL unique style combinations per tag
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

    // CSS custom properties from :root / html / body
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
        /* CORS */
      }
    }

    // Font URLs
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

    // Gradients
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
    };
  });
}

async function extractSectionManifest(page: Page) {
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

    return sections.slice(0, 20).map((el, i) => {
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
        imageCount: imgCount,
        backgroundColor: rgbToHex(s.backgroundColor),
        layout,
      };
    });
  });
}

async function inlineExternalCss(page: Page): Promise<string> {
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Clone mode extraction (e2e)", () => {
  it("extracts design tokens with correct structure from example.com", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    try {
      await page.goto("https://example.com", { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForTimeout(1_000);

      const tokens = await extractDesignTokens(page);

      // Structure validation — existing fields
      expect(tokens).toHaveProperty("colors");
      expect(tokens).toHaveProperty("typography");
      expect(tokens).toHaveProperty("spacing");
      expect(tokens).toHaveProperty("components");
      expect(tokens).toHaveProperty("layout");
      expect(tokens).toHaveProperty("images");

      // New fields
      expect(tokens).toHaveProperty("cssVariables");
      expect(tokens).toHaveProperty("fontUrls");
      expect(tokens).toHaveProperty("gradients");
      expect(typeof tokens.cssVariables).toBe("object");
      expect(Array.isArray(tokens.fontUrls)).toBe(true);
      expect(Array.isArray(tokens.gradients)).toBe(true);

      // Colors
      expect(tokens.colors).toHaveProperty("backgrounds");
      expect(tokens.colors).toHaveProperty("text");
      expect(tokens.colors).toHaveProperty("borders");
      expect(tokens.colors).toHaveProperty("accents");
      expect(Array.isArray(tokens.colors.backgrounds)).toBe(true);
      expect(Array.isArray(tokens.colors.text)).toBe(true);

      // example.com has text — should extract at least one text color
      expect(tokens.colors.text.length).toBeGreaterThan(0);

      // Typography — example.com has h1 and p
      expect(tokens.typography.length).toBeGreaterThan(0);
      const h1 = tokens.typography.find((t) => t.tag === "h1");
      expect(h1).toBeDefined();
      expect(h1?.fontFamily).toBeTruthy();
      expect(h1?.fontSize).toBeTruthy();
      expect(h1?.fontWeight).toBeTruthy();
      expect(h1?.sample).toBeTruthy();

      // Spacing
      expect(tokens.spacing).toHaveProperty("containerMaxWidth");
      expect(tokens.spacing).toHaveProperty("sectionPaddings");
      expect(tokens.spacing).toHaveProperty("gaps");

      // Layout
      expect(tokens.layout).toHaveProperty("maxWidth");
      expect(tokens.layout).toHaveProperty("bodyBackground");

      // All color values should be valid hex or CSS color
      for (const color of tokens.colors.text) {
        expect(color).toMatch(/^#[0-9a-f]{6}$|^rgb/i);
      }

      // Typography entries should have all required fields
      for (const entry of tokens.typography) {
        expect(entry).toHaveProperty("tag");
        expect(entry).toHaveProperty("fontFamily");
        expect(entry).toHaveProperty("fontSize");
        expect(entry).toHaveProperty("fontWeight");
        expect(entry).toHaveProperty("lineHeight");
        expect(entry).toHaveProperty("letterSpacing");
        expect(entry).toHaveProperty("color");
      }

      // JSON serialization should work
      const json = JSON.stringify(tokens, null, 2);
      expect(json.length).toBeGreaterThan(100);
      const parsed = JSON.parse(json);
      expect(parsed.colors.text).toEqual(tokens.colors.text);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("inlines external CSS and produces self-contained HTML", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    try {
      await page.goto("https://example.com", { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForTimeout(1_000);

      const cloneHtml = await inlineExternalCss(page);
      const sanitized = sanitizeHtml(cloneHtml);

      // Should be valid HTML
      expect(sanitized).toContain("<html");
      expect(sanitized).toContain("</html>");
      expect(sanitized).toContain("<body");

      // Should NOT contain scripts (sanitizeHtml strips them)
      expect(sanitized).not.toContain("<script");

      // Should preserve text content
      expect(sanitized).toContain("Example Domain");

      // HTML should be substantial
      expect(sanitized.length).toBeGreaterThan(200);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("extracts design tokens from a more complex site (httpbin.org)", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    try {
      await page.goto("https://httpbin.org", { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForTimeout(2_000);

      const tokens = await extractDesignTokens(page);

      // httpbin.org has more elements — should extract richer data
      expect(tokens.colors.backgrounds.length).toBeGreaterThan(0);
      expect(tokens.colors.text.length).toBeGreaterThan(0);
      expect(tokens.typography.length).toBeGreaterThan(0);

      // New fields should exist
      expect(typeof tokens.cssVariables).toBe("object");
      expect(Array.isArray(tokens.fontUrls)).toBe(true);
      expect(Array.isArray(tokens.gradients)).toBe(true);

      // Should have images array (may be empty)
      expect(Array.isArray(tokens.images)).toBe(true);

      // Images should have correct shape if present
      for (const img of tokens.images) {
        expect(img).toHaveProperty("src");
        expect(img).toHaveProperty("width");
        expect(img).toHaveProperty("height");
        expect(typeof img.width).toBe("number");
        expect(typeof img.height).toBe("number");
      }
    } finally {
      await context.close();
    }
  }, 30_000);

  it("handles full browse_url-like flow end to end", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const { writeFile } = await import("node:fs/promises");

    try {
      const url = "https://example.com";
      const domain = new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "_");

      // Navigate
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForTimeout(1_000);

      // 1. Save reference HTML (existing behavior)
      const rawHtml = await page.content();
      const referenceHtml = sanitizeHtml(rawHtml);
      const htmlPath = join(tmpDir, `${domain}-reference.html`);
      await writeFile(htmlPath, referenceHtml, "utf-8");

      // 2. Extract design tokens (new)
      const tokens = await extractDesignTokens(page);
      const tokensPath = join(tmpDir, `${domain}-design-tokens.json`);
      await writeFile(tokensPath, JSON.stringify(tokens, null, 2), "utf-8");

      // 3. Inline CSS and save clone HTML (new)
      const cloneHtml = await inlineExternalCss(page);
      const sanitizedClone = sanitizeHtml(cloneHtml);
      const clonePath = join(tmpDir, `${domain}-clone.html`);
      await writeFile(clonePath, sanitizedClone, "utf-8");

      // 4. Extract section manifest (new)
      const sectionManifest = await extractSectionManifest(page);
      const manifestPath = join(tmpDir, `${domain}-section-manifest.json`);
      await writeFile(manifestPath, JSON.stringify({ sections: sectionManifest }, null, 2), "utf-8");

      // Verify all files exist and have content
      const refContent = await readFile(htmlPath, "utf-8");
      expect(refContent.length).toBeGreaterThan(100);
      expect(refContent).toContain("Example Domain");

      const tokensContent = await readFile(tokensPath, "utf-8");
      const parsedTokens = JSON.parse(tokensContent);
      expect(parsedTokens.colors).toBeDefined();
      expect(parsedTokens.typography).toBeDefined();
      expect(parsedTokens.spacing).toBeDefined();
      expect(parsedTokens.layout).toBeDefined();

      const cloneContent = await readFile(clonePath, "utf-8");
      expect(cloneContent.length).toBeGreaterThan(100);
      expect(cloneContent).toContain("Example Domain");
      expect(cloneContent).not.toContain("<script");

      // New token fields should be present
      expect(parsedTokens.cssVariables).toBeDefined();
      expect(typeof parsedTokens.cssVariables).toBe("object");
      expect(Array.isArray(parsedTokens.fontUrls)).toBe(true);
      expect(Array.isArray(parsedTokens.gradients)).toBe(true);

      // Section manifest should exist and have sections array
      const manifestContent = await readFile(manifestPath, "utf-8");
      const parsedManifest = JSON.parse(manifestContent);
      expect(parsedManifest.sections).toBeDefined();
      expect(Array.isArray(parsedManifest.sections)).toBe(true);
      // example.com has at least one section-like element
      for (const section of parsedManifest.sections) {
        expect(section).toHaveProperty("index");
        expect(section).toHaveProperty("tag");
        expect(section).toHaveProperty("boundingBox");
        expect(typeof section.boundingBox.y).toBe("number");
        expect(typeof section.boundingBox.height).toBe("number");
      }

      // Design tokens should be valid JSON that round-trips
      const roundTripped = JSON.parse(JSON.stringify(parsedTokens));
      expect(roundTripped).toEqual(parsedTokens);
    } finally {
      await context.close();
    }
  }, 30_000);
});
