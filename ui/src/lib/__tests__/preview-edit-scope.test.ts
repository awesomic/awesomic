import { describe, expect, it } from "bun:test";
import { resolveEditScope } from "../preview-edit-scope";

describe("resolveEditScope", () => {
  it("uses the scope the page reported, whatever the preview size", () => {
    expect(resolveEditScope("mobile", "desktop")).toBe("mobile");
    expect(resolveEditScope("desktop", "tablet")).toBe("desktop");
  });

  it("before the first report, maps Tablet to the phone scope because it renders at 768px", () => {
    expect(resolveEditScope(null, "tablet")).toBe("mobile");
    expect(resolveEditScope(null, "mobile")).toBe("mobile");
    expect(resolveEditScope(null, "desktop")).toBe("desktop");
  });
});
