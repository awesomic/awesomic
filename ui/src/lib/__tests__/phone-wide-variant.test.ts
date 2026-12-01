/**
 * `phone-wide` styles the phone shell on an iPad mini held upright or an iPad
 * Split View pane. It must never reach a real phone — upright or sideways — and
 * never reach a screen that does not get the phone shell at all. The gutter rule
 * that centers the page column asks the same question and must stay in step.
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

describe("phone-wide", () => {
  const phoneWide = variantBlock("phone-wide");
  const phone = variantBlock("phone");

  test("never matches a phone, upright or sideways", () => {
    const phones: Array<[number, number]> = [
      [320, 568],
      [375, 667],
      [390, 844],
      [393, 852],
      [402, 874],
      [430, 932],
      [440, 956],
    ];
    for (const [w, h] of phones) {
      expect(matchesBlock(phoneWide, w, h), `${w}x${h}`).toBe(false);
      expect(matchesBlock(phoneWide, h, w), `${h}x${w}`).toBe(false);
    }
  });

  test("matches the upright iPad mini and the iPad Split View panes that get the phone shell", () => {
    for (const [w, h] of [
      [744, 1133],
      [694, 1024],
      [678, 1024],
      [639, 1194],
    ] as const) {
      expect(matchesBlock(phoneWide, w, h), `${w}x${h}`).toBe(true);
    }
  });

  test("never matches a mouse-driven desktop window, at any size", () => {
    for (const query of mediaQueries(phoneWide)) expect(query).toContain("(pointer: coarse)");
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        expect(matchesBlock(phoneWide, w, h, "fine"), `${w}x${h}`).toBe(false);
      }
    }
    // The windows a reviewer would drag a desktop browser to.
    expect(matchesBlock(phoneWide, 744, 900, "fine")).toBe(false);
    expect(matchesBlock(phoneWide, 700, 1000, "fine")).toBe(false);
  });

  test("is a strict subset of the phone shell", () => {
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        if (matchesBlock(phoneWide, w, h)) expect(matchesBlock(phone, w, h), `${w}x${h}`).toBe(true);
      }
    }
  });

  test("the centered page-column rule asks the same question as the variant", () => {
    const [variantQuery] = mediaQueries(phoneWide);
    const gutterRule = CSS.slice(CSS.lastIndexOf(`@media ${variantQuery}`));
    expect(gutterRule).toContain(".recents-mobile-gutters");
    expect(gutterRule).toContain('[data-slot="sheet-overlay"]');
    expect(CSS.lastIndexOf(`@media ${variantQuery}`)).toBeGreaterThan(CSS.indexOf("@custom-variant phone-wide"));
  });

  test("every wide phone shell under a finger gets the one bottom-sheet cap (mira-touch.css)", async () => {
    const touchCss = await Bun.file(new URL("../../styles/mira-touch.css", import.meta.url)).text();
    const capAt = touchCss.indexOf('[data-vaul-drawer-direction="bottom"]');
    // The cap is a query list (a phone held sideways gets it too), so it matches when any query does.
    const capQueries = (mediaQueries(touchCss.slice(touchCss.lastIndexOf("@media", capAt), capAt)).at(-1) ?? "")
      .split(",")
      .map((query) => query.trim());
    expect(capQueries.length).toBeGreaterThan(0);
    for (const query of capQueries) expect(query).toContain("(pointer: coarse)");
    const capped = (w: number, h: number, pointer: Pointer = "coarse") =>
      capQueries.some((query) => matches(query, w, h, pointer));
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        if (matchesBlock(phoneWide, w, h)) expect(capped(w, h), `${w}x${h}`).toBe(true);
        expect(capped(w, h, "fine"), `${w}x${h} mouse`).toBe(false);
      }
    }
  });
});
