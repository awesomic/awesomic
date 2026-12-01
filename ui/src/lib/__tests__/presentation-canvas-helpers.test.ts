import { describe, expect, test } from "bun:test";
import { commentMatchesOverlayTarget } from "../presentation-canvas-helpers";

describe("commentMatchesOverlayTarget", () => {
  test("a pin belongs to the device width it was left on", () => {
    const pin = { viewport: "mobile" as const, targetPath: "index.html" };
    expect(commentMatchesOverlayTarget(pin, "mobile", null, null, "index.html")).toBe(true);
    expect(commentMatchesOverlayTarget(pin, "desktop", null, null, "index.html")).toBe(false);
  });

  test("a comment on a passage shows at every device width, on its own document only", () => {
    const passage = { viewport: "mobile" as const, targetPath: "docs/plan.md", anchorQuote: "Ship on Friday" };
    expect(commentMatchesOverlayTarget(passage, "desktop", null, null, "docs/plan.md")).toBe(true);
    expect(commentMatchesOverlayTarget(passage, "tablet", null, null, "docs/plan.md")).toBe(true);
    expect(commentMatchesOverlayTarget(passage, "desktop", null, null, "README.md")).toBe(false);
  });
});
