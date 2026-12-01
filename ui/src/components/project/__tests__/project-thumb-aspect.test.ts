/**
 * Project and video tiles flatten their thumbnail to 16:9 only on a short phone
 * screen: every phone held sideways and the iPhone Duo's cover screen held
 * upright. Every other screen — every other upright phone (an iPhone SE
 * included), the wide phone shell, iPads, a desktop window driven by a mouse —
 * keeps 4:3.
 */

import { describe, expect, test } from "bun:test";
import { PROJECT_THUMB_ASPECT_CLASS } from "../project-thumb-aspect";

const CSS = await Bun.file(new URL("../../../index.css", import.meta.url)).text();

/** The media query behind each `…:aspect-video` token, the custom variant's read from index.css. */
function flattenQueries(): string[] {
  return PROJECT_THUMB_ASPECT_CLASS.split(/\s+/)
    .filter((token) => token.endsWith(":aspect-video"))
    .map((token) => {
      const variant = token.slice(0, -":aspect-video".length);
      const arbitrary = variant.match(/^\[@media(.+)\]$/);
      if (arbitrary) return (arbitrary[1] as string).replaceAll("_", " ");
      const block = CSS.match(new RegExp(`@custom-variant ${variant} \\{\\s*@media ([^{]+)\\{`));
      if (!block) throw new Error(`no @custom-variant ${variant}`);
      return (block[1] as string).trim();
    });
}

type Pointer = "coarse" | "fine";

function matches(query: string, width: number, height: number, pointer: Pointer): boolean {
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

const queries = flattenQueries();
const flattens = (width: number, height: number, pointer: Pointer = "coarse") =>
  queries.some((query) => matches(query, width, height, pointer));

describe("project thumbnail aspect", () => {
  test("starts from 4:3 and flattens through a sideways-phone and a Duo cover-screen query", () => {
    expect(PROJECT_THUMB_ASPECT_CLASS.split(/\s+/)[0]).toBe("aspect-[4/3]");
    expect(queries).toHaveLength(2);
  });

  test("flattens on short phone screens", () => {
    for (const [w, h] of [
      [466, 678],
      [678, 466],
      [852, 393],
      [956, 440],
    ] as const) {
      expect(flattens(w, h), `${w}x${h}`).toBe(true);
    }
  });

  test("keeps 4:3 on tall phones, the wide phone shell, iPads and mouse-driven windows", () => {
    for (const [w, h] of [
      [320, 568],
      [375, 667],
      [390, 844],
      [402, 874],
      [440, 956],
      [669, 951],
      [951, 669],
      [744, 1133],
      [1133, 744],
    ] as const) {
      expect(flattens(w, h), `${w}x${h}`).toBe(false);
    }
    expect(flattens(500, 650, "fine")).toBe(false);
    expect(flattens(956, 440, "fine")).toBe(false);
  });
});
