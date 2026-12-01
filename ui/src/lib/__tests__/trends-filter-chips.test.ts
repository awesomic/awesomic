import { describe, expect, test } from "bun:test";
import { trendsFilterTagOptions } from "../trends-filter-chips";

describe("trendsFilterTagOptions", () => {
  test("orders tags by how many trends carry them", () => {
    const tags = trendsFilterTagOptions(
      [{ tags: ["saas", "hero"] }, { tags: ["hero", " "] }, { tags: null }, { tags: undefined }],
      "",
    );
    expect(tags).toEqual(["hero", "saas"]);
  });

  test("keeps the active tag visible when no loaded trend carries it", () => {
    expect(trendsFilterTagOptions([{ tags: ["hero"] }], "retro")).toEqual(["retro", "hero"]);
  });

  test("offers no agent or model chips, even with nothing loaded", () => {
    expect(trendsFilterTagOptions([], "")).toEqual([]);
  });

  test("caps the row at ten tags, the active one included", () => {
    const tags = Array.from({ length: 15 }, (_, i) => `t${i}`);
    expect(trendsFilterTagOptions([{ tags }], "")).toHaveLength(10);
    const withActive = trendsFilterTagOptions([{ tags }], "retro");
    expect(withActive).toHaveLength(10);
    expect(withActive[0]).toBe("retro");
  });
});
