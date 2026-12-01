import { describe, expect, test } from "bun:test";
import { renderDesignMdBlock, renderDesignMdChainBlocks } from "../design-md-helpers.ts";

describe("renderDesignMdBlock", () => {
  test("wraps effective content with source comment", () => {
    const out = renderDesignMdBlock({
      effective: "# Brand\nUse Satoshi.",
      chain: [{ level: "project", content: "# Brand\nUse Satoshi.", updated_at: "2026-04-21", etag: "abc" }],
    });
    expect(out).toContain("<!-- source: project-level DESIGN.md -->");
    expect(out).toContain("# Brand");
  });

  test("empty resolution → empty output (no noise in prompt)", () => {
    expect(renderDesignMdBlock({ effective: "", chain: [] })).toBe("");
  });

  test("falls back to team-level label when that's the most specific", () => {
    const out = renderDesignMdBlock({
      effective: "team brand",
      chain: [{ level: "team", content: "team brand", updated_at: "2026-04-21", etag: "t-1" }],
    });
    expect(out).toContain("<!-- source: team-level DESIGN.md -->");
  });
});

describe("renderDesignMdChainBlocks", () => {
  test("renders all chain sources without truncation", () => {
    const out = renderDesignMdChainBlocks({
      effective: "project brand",
      chain: [
        { level: "project", content: "project brand", updated_at: "2026-04-21", etag: "p-1" },
        { level: "team", content: "team brand", updated_at: "2026-04-21", etag: "t-1" },
      ],
    });

    expect(out).toContain("<!-- source: project-level DESIGN.md -->");
    expect(out).toContain("project brand");
    expect(out).toContain("<!-- source: team-level DESIGN.md -->");
    expect(out).toContain("team brand");
  });

  test("empty chain returns empty output", () => {
    expect(renderDesignMdChainBlocks({ effective: "", chain: [] })).toBe("");
  });
});
