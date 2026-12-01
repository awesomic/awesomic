import { describe, expect, it } from "bun:test";
import { portalStyleClass } from "../style-scope";

describe("portalStyleClass", () => {
  it("keeps Mira portals exactly as before", () => {
    expect(portalStyleClass("mira")).toBe("style-mira");
  });

  it("puts Maia portals in light Maia, with Mira beside it for the phone sizes", () => {
    expect(portalStyleClass("maia")).toBe("style-mira style-maia");
    expect(portalStyleClass("maia")).not.toContain("dark");
  });
});
