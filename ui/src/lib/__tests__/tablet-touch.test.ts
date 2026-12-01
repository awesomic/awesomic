import { describe, expect, test } from "bun:test";
import * as tabletTouch from "../tablet-touch";

// Every tablet touch class must be gated on a finger wider than a phone: an ungated token would
// change a desktop with a mouse, or a phone, which both have to stay exactly as they were.
describe("tablet touch classes", () => {
  const entries = Object.entries(tabletTouch).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );

  test("exports the class sets the pages use", () => {
    expect(entries.map(([name]) => name).sort()).toEqual([
      "TABLET_TOUCH_BUTTON",
      "TABLET_TOUCH_ICON_BUTTON",
      "TABLET_TOUCH_PANEL_CONTROLS",
      "TABLET_TOUCH_REVEAL",
      "TABLET_TOUCH_TOOLBAR",
    ]);
  });

  for (const [name, classes] of entries) {
    test(`${name} only applies under a coarse pointer outside the phone layout`, () => {
      const tokens = classes.split(/\s+/).filter(Boolean);
      expect(tokens.length).toBeGreaterThan(0);
      for (const token of tokens) expect(token.startsWith("not-phone:pointer-coarse:")).toBe(true);
    });
  }

  test("every touch target the helpers set is at least 40px", () => {
    for (const [name, classes] of entries) {
      for (const size of classes.matchAll(/(?:^|[:\]])(?:min-h|min-w|size|h)-(\d+(?:\.\d+)?)!?(?=\s|$)/g)) {
        const step = Number(size[1]);
        // `size-4` is a glyph, not a target.
        if (size[0].includes("size-") && step < 5) continue;
        expect(step, `${name}: ${size[0]}`).toBeGreaterThanOrEqual(10);
      }
    }
  });
});
