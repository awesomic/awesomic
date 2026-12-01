/**
 * `phone-landscape` styles every phone held sideways and `phone-landscape-wide`
 * only a big one (Pro Max / Plus). Neither may reach an upright phone, an iPad,
 * the iPhone Duo's inner screen or a mouse-driven window, and both must stay
 * inside the phone shell the JS mounts (`components/ui/use-mobile`).
 */

import { describe, expect, test } from "bun:test";

const CSS = await Bun.file(new URL("../../index.css", import.meta.url)).text();

function variantBlock(name: string): string {
  const start = CSS.indexOf(`@custom-variant ${name} {`);
  if (start === -1) throw new Error(`no @custom-variant ${name}`);
  let depth = 0;
  for (let i = start; i < CSS.length; i += 1) {
    if (CSS[i] === "{") depth += 1;
    else if (CSS[i] === "}") {
      depth -= 1;
      if (depth === 0) return CSS.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated @custom-variant ${name}`);
}

function mediaQueries(block: string): string[] {
  return [...block.matchAll(/@media ([^{]+)\{/g)].map((m) => (m[1] as string).trim());
}

type Pointer = "coarse" | "fine";

function matches(query: string, width: number, height: number, pointer: Pointer = "coarse"): boolean {
  const wantsPointer = query.match(/\(pointer:\s*(coarse|fine)\)/)?.[1];
  if (wantsPointer && wantsPointer !== pointer) return false;
  return [...query.matchAll(/\((max-width|min-width|max-height|min-height):\s*(\d+)px\)/g)].every((m) => {
    const limit = Number(m[2]);
    if (m[1] === "max-width") return width <= limit;
    if (m[1] === "min-width") return width >= limit;
    if (m[1] === "max-height") return height <= limit;
    return height >= limit;
  });
}

const matchesBlock = (block: string, width: number, height: number, pointer: Pointer = "coarse") =>
  mediaQueries(block).some((query) => matches(query, width, height, pointer));

const landscape = variantBlock("phone-landscape");
const landscapeWide = variantBlock("phone-landscape-wide");
const phone = variantBlock("phone");

describe("phone-landscape", () => {
  test("matches every phone held sideways, including the iPhone Duo's outer screen", () => {
    for (const [w, h] of [
      [667, 375],
      [678, 466],
      [844, 390],
      [852, 393],
      [874, 402],
      [932, 430],
      [956, 440],
    ] as const) {
      expect(matchesBlock(landscape, w, h), `${w}x${h}`).toBe(true);
    }
  });

  test("never matches an upright phone, the Duo's inner screen or an iPad", () => {
    for (const [w, h] of [
      [393, 852],
      [440, 956],
      [466, 678],
      [669, 951],
      [951, 669],
      [744, 1133],
      [1133, 744],
      [820, 1180],
      [1024, 1366],
    ] as const) {
      expect(matchesBlock(landscape, w, h), `${w}x${h}`).toBe(false);
      expect(matchesBlock(landscapeWide, w, h), `${w}x${h}`).toBe(false);
    }
  });

  test("never matches a mouse-driven window, at any size", () => {
    for (const query of [...mediaQueries(landscape), ...mediaQueries(landscapeWide)]) {
      expect(query).toContain("(pointer: coarse)");
    }
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        expect(matchesBlock(landscape, w, h, "fine"), `${w}x${h}`).toBe(false);
      }
    }
  });

  test("is a strict subset of the phone shell", () => {
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        if (matchesBlock(landscape, w, h)) expect(matchesBlock(phone, w, h), `${w}x${h}`).toBe(true);
      }
    }
  });
});

describe("phone-landscape-wide", () => {
  test("matches a Pro Max or Plus held sideways", () => {
    expect(matchesBlock(landscapeWide, 932, 430)).toBe(true);
    expect(matchesBlock(landscapeWide, 956, 440)).toBe(true);
  });

  test("leaves a regular phone held sideways exactly as it was", () => {
    for (const [w, h] of [
      [667, 375],
      [678, 466],
      [844, 390],
      [852, 393],
      [874, 402],
    ] as const) {
      expect(matchesBlock(landscapeWide, w, h), `${w}x${h}`).toBe(false);
    }
  });

  test("is a strict subset of phone-landscape", () => {
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        if (matchesBlock(landscapeWide, w, h)) expect(matchesBlock(landscape, w, h), `${w}x${h}`).toBe(true);
      }
    }
  });
});

describe("rules written as plain @media blocks", () => {
  /** The body of the last top-level `@media <query> {…}` block in index.css. */
  function mediaRule(query: string): string {
    const start = CSS.lastIndexOf(`@media ${query} {`);
    if (start === -1) throw new Error(`no @media ${query}`);
    let depth = 0;
    for (let i = start; i < CSS.length; i += 1) {
      if (CSS[i] === "{") depth += 1;
      else if (CSS[i] === "}") {
        depth -= 1;
        if (depth === 0) return CSS.slice(start, i + 1);
      }
    }
    throw new Error(`unterminated @media ${query}`);
  }

  test("the menu side panel's scrim asks the same question as phone-landscape", () => {
    const [query] = mediaQueries(landscape);
    const rule = mediaRule(query as string);
    expect(rule).toContain('[data-slot="sheet-overlay"]:has(+ [data-slot="sidebar"][data-mobile="true"])');
    // The panel hugs the left edge, so it drops only the right inset.
    expect(rule).toContain("--app-inset-right: 0px");
    expect(rule).not.toContain("--app-inset-left: 0px");
  });

  test("the centered page column asks the same question as phone-landscape-wide", () => {
    const [query] = mediaQueries(landscapeWide);
    const rule = mediaRule(query as string);
    expect(rule).toContain(".recents-mobile-gutters");
    expect(rule).toContain("var(--container-2xl)");
    // After the base gutters, so it wins on source order at equal specificity.
    expect(CSS.lastIndexOf(`@media ${query}`)).toBeGreaterThan(
      CSS.lastIndexOf(".recents-mobile-gutters {\n    padding-left: max(0.75rem, var(--app-inset-left));"),
    );
  });

  describe("the phone chat type scale in the desktop shell", () => {
    const query =
      "(pointer: coarse) and (min-width: 768px) and (max-width: 1099px) and (min-height: 501px) and (max-height: 700px)";

    test("exists and steps the chat body up", () => {
      expect(mediaRule(query)).toContain("--text-studio-chat-body: 0.875rem");
    });

    test("asks the same question as the tablet-compact-short variant", () => {
      expect(mediaQueries(variantBlock("tablet-compact-short"))).toEqual([query]);
    });

    test("reaches the iPhone Duo's inner screen held sideways and nothing else", () => {
      expect(matches(query, 951, 669)).toBe(true);
      for (const [w, h] of [
        [669, 951],
        [956, 440],
        [852, 393],
        [744, 1133],
        [1133, 744],
        [1024, 768],
        [768, 1024],
        [820, 1180],
        [1180, 820],
        [1366, 1024],
      ] as const) {
        expect(matches(query, w, h), `${w}x${h}`).toBe(false);
      }
      expect(matches(query, 951, 669, "fine")).toBe(false);
    });

    test("stays inside tablet-compact, so the shell that mounts is the tablet one", () => {
      const tabletCompact = variantBlock("tablet-compact");
      for (let w = 300; w <= 1400; w += 7) {
        for (let h = 300; h <= 1400; h += 11) {
          if (matches(query, w, h)) expect(matchesBlock(tabletCompact, w, h), `${w}x${h}`).toBe(true);
        }
      }
    });
  });
});

describe("phone-cover", () => {
  const cover = variantBlock("phone-cover");

  test("matches the iPhone Duo's cover screen held upright", () => {
    expect(matchesBlock(cover, 466, 678)).toBe(true);
  });

  test("leaves every other upright phone, the Duo's inner screen and every sideways phone alone", () => {
    for (const [w, h] of [
      [320, 568],
      [375, 667],
      [390, 844],
      [393, 852],
      [440, 956],
      [669, 951],
      [678, 466],
      [956, 440],
      [744, 1133],
    ] as const) {
      expect(matchesBlock(cover, w, h), `${w}x${h}`).toBe(false);
    }
    expect(matchesBlock(cover, 466, 678, "fine")).toBe(false);
  });

  test("is a strict subset of the phone shell", () => {
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        if (matchesBlock(cover, w, h)) expect(matchesBlock(phone, w, h), `${w}x${h}`).toBe(true);
      }
    }
  });
});

describe("phone-cover-landscape", () => {
  const coverLandscape = variantBlock("phone-cover-landscape");

  test("matches the iPhone Duo's cover screen held sideways", () => {
    expect(matchesBlock(coverLandscape, 678, 466)).toBe(true);
  });

  test("leaves every other sideways phone, every upright phone and the Duo's inner screen alone", () => {
    for (const [w, h] of [
      [667, 375],
      [736, 414],
      [844, 390],
      [852, 393],
      [932, 430],
      [956, 440],
      [466, 678],
      [390, 844],
      [951, 669],
      [890, 626],
      [626, 890],
    ] as const) {
      expect(matchesBlock(coverLandscape, w, h), `${w}x${h}`).toBe(false);
    }
    expect(matchesBlock(coverLandscape, 678, 466, "fine")).toBe(false);
  });

  test("is a strict subset of phone-landscape", () => {
    const landscape = variantBlock("phone-landscape");
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 3) {
        if (matchesBlock(coverLandscape, w, h)) expect(matchesBlock(landscape, w, h), `${w}x${h}`).toBe(true);
      }
    }
  });
});
