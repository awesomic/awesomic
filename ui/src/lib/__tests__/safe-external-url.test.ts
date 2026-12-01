import { describe, expect, it } from "bun:test";
import { safeHttpsUrl } from "../safe-external-url";

describe("safeHttpsUrl", () => {
  it("accepts absolute HTTPS URLs", () => {
    expect(safeHttpsUrl("https://github.com/blader/humanizer/blob/main/SKILL.md")).toBe(
      "https://github.com/blader/humanizer/blob/main/SKILL.md",
    );
  });

  it("rejects unsafe or non-absolute hrefs", () => {
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("http://github.com/blader/humanizer")).toBeNull();
    expect(safeHttpsUrl("/skills/humanizer")).toBeNull();
    expect(safeHttpsUrl("not a url")).toBeNull();
  });
});
