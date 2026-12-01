/**
 * Overlays on short and sideways phones: a dialog never grows past a phone's
 * screen, a full-screen phone dialog stays full screen while the phone shell is
 * up (a sideways phone is wider than `sm`), and every bottom drawer on a phone
 * held sideways rises as the same centred card an iPad gets. Each rule must stay
 * in step with the variant that decides the shell, and none may reach a mouse.
 */

import { describe, expect, test } from "bun:test";

import { dialogContentVariants, PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS } from "../dialog";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();
const INDEX_CSS = await read("../../../index.css");
const PHONE_CSS = await read("../../../styles/mira-phone.css");
const TOUCH_CSS = await read("../../../styles/mira-touch.css");

function block(css: string, start: number): string {
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  throw new Error("unterminated block");
}

/** Every comma-separated query of every `@media` in `css`, in order. */
function queriesOf(css: string): string[][] {
  return [...css.matchAll(/@media ([^{]+)\{/g)].map((m) => (m[1] as string).split(",").map((query) => query.trim()));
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

const variantQueries = (name: string) =>
  queriesOf(block(INDEX_CSS, INDEX_CSS.indexOf(`@custom-variant ${name} {`))).flat();

/** The query list of the innermost `@media` that wraps the first `selector` at or after `from`. */
function queriesAround(css: string, selector: string, from = 0): string[] {
  const at = css.indexOf(selector, from);
  if (at === -1) throw new Error(`no ${selector}`);
  return queriesOf(css.slice(css.lastIndexOf("@media", at), at)).at(-1) ?? [];
}

const anyMatch = (queries: string[], w: number, h: number, pointer: Pointer = "coarse") =>
  queries.some((query) => matches(query, w, h, pointer));

describe("phone dialog height cap (mira-phone.css)", () => {
  const layer = PHONE_CSS.indexOf("@layer components");
  const capQueries = queriesAround(PHONE_CSS, ".cn-alert-dialog-content", layer);

  test("is layered, so a call site's own height cap and overflow still decide", () => {
    expect(layer).toBeGreaterThan(-1);
    expect(PHONE_CSS.indexOf(".cn-alert-dialog-content", layer)).toBeGreaterThan(layer);
  });

  test("asks exactly the phone shell's question", () => {
    expect(capQueries).toEqual(variantQueries("phone"));
  });

  test("caps the height to the screen inside the safe area and scrolls the overflow", () => {
    const rule = block(PHONE_CSS, PHONE_CSS.indexOf(".cn-dialog-content", layer));
    expect(rule).toContain(".cn-alert-dialog-content");
    expect(rule).toContain("100dvh - 2rem - var(--app-inset-top) - var(--app-inset-bottom)");
    expect(rule).toContain("overflow-y: auto");
    expect(rule).toContain("overscroll-behavior: contain");
  });
});

describe("bottom drawer cap (mira-touch.css)", () => {
  const capQueries = queriesAround(TOUCH_CSS, '[data-vaul-drawer-direction="bottom"]');

  test("reaches every phone held sideways and the iPhone Duo's inner screen", () => {
    for (const [w, h] of [
      [678, 466],
      [844, 390],
      [852, 393],
      [932, 430],
      [956, 440],
      [669, 951],
      [951, 669],
    ] as const) {
      expect(anyMatch(capQueries, w, h), `${w}x${h}`).toBe(true);
    }
  });

  test("leaves upright phones (the Duo's cover screen included) edge to edge", () => {
    for (const [w, h] of [
      [390, 844],
      [402, 874],
      [440, 956],
      [466, 678],
    ] as const) {
      expect(anyMatch(capQueries, w, h), `${w}x${h}`).toBe(false);
    }
  });

  test("covers every phone-landscape screen and never a mouse", () => {
    const landscape = variantQueries("phone-landscape");
    for (let w = 300; w <= 1400; w += 7) {
      for (let h = 300; h <= 1400; h += 11) {
        if (anyMatch(landscape, w, h)) expect(anyMatch(capQueries, w, h), `${w}x${h}`).toBe(true);
        expect(anyMatch(capQueries, w, h, "fine"), `${w}x${h} mouse`).toBe(false);
      }
    }
  });

  test("keeps the card clear of both side insets", () => {
    const rule = block(TOUCH_CSS, TOUCH_CSS.indexOf('.style-mira [data-slot="drawer-content"]'));
    expect(rule).toContain("min(36rem, calc(100% - 1rem - var(--app-inset-left) - var(--app-inset-right)))");
    expect(rule).toContain("margin-inline: auto");
  });
});

describe("dialog presentation on a sideways phone (dialog.tsx)", () => {
  const fullscreen = dialogContentVariants({ size: "fullscreen-phone" });

  test("a full-screen phone dialog turns into a centred card only where the phone shell is gone", () => {
    expect(fullscreen).not.toMatch(/(^|\s)sm:/);
    for (const cls of ["not-phone:inset-auto!", "not-phone:top-1/2!", "not-phone:max-w-lg", "not-phone:rounded-xl!"]) {
      expect(fullscreen.split(" ")).toContain(cls);
    }
  });

  test("a centred dialog shrinks inside the side insets on a sideways phone, and only there", () => {
    expect(dialogContentVariants()).toBe(PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS);
    expect(PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS).toMatch(/^phone-landscape:w-\[/);
    expect(PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS).toContain("var(--app-inset-left)-var(--app-inset-right)");
    expect(fullscreen).not.toContain(PHONE_LANDSCAPE_DIALOG_WIDTH_CLASS);
  });
});
