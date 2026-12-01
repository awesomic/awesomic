/**
 * Logic-only tests for use-consistency-panel-data — exercises the pure
 * helpers (chain derivation + source list build). The hook itself wires
 * these to async fetches; the testable bug-prone pieces are the helpers.
 */

import { describe, expect, it } from "bun:test";
import type { DesignMdResolution } from "@/api/design-md";
import { buildDesignMdChain, buildSources, toConsistencyUsedFiles } from "../use-consistency-panel-data";

describe("buildDesignMdChain", () => {
  it("emits a 'project missing' entry when the resolution chain is empty", () => {
    const empty: DesignMdResolution = { effective: "", chain: [] };
    expect(buildDesignMdChain(empty)).toEqual([{ level: "project", hasContent: false }]);
  });

  it("marks project entry active when API returns project-level row", () => {
    const resolved: DesignMdResolution = {
      effective: "# brand",
      chain: [{ level: "project", content: "# brand", updatedAt: "2026-05-03T00:00:00Z", etag: "v1" }],
    };
    const chain = buildDesignMdChain(resolved);
    expect(chain).toEqual([{ level: "project", hasContent: true, updatedAt: "2026-05-03T00:00:00Z" }]);
  });

  it("appends team entry when team-level row present alongside project miss", () => {
    const resolved: DesignMdResolution = {
      effective: "team brand",
      chain: [{ level: "team", content: "team brand", updatedAt: "2026-04-01T00:00:00Z", etag: "t-1" }],
    };
    const chain = buildDesignMdChain(resolved);
    expect(chain).toEqual([
      { level: "project", hasContent: false },
      { level: "team", hasContent: true, updatedAt: "2026-04-01T00:00:00Z" },
    ]);
  });

  it("preserves both entries when project + team are both present (most-specific first)", () => {
    const resolved: DesignMdResolution = {
      effective: "# project brand",
      chain: [
        { level: "project", content: "# project brand", updatedAt: "2026-05-03T00:00:00Z", etag: "p-1" },
        { level: "team", content: "team brand", updatedAt: "2026-04-01T00:00:00Z", etag: "t-1" },
      ],
    };
    const chain = buildDesignMdChain(resolved);
    expect(chain.map((c) => c.level)).toEqual(["project", "team"]);
    expect(chain[0]?.hasContent).toBe(true);
    expect(chain[1]?.hasContent).toBe(true);
  });

  it("ignores folder-level rows (panel collapses them — v1.1 backend, v1 panel)", () => {
    const resolved: DesignMdResolution = {
      effective: "folder brand",
      chain: [
        { level: "folder", content: "folder brand", updatedAt: "2026-05-03T00:00:00Z", etag: "f-1" },
        { level: "project", content: "# project", updatedAt: "2026-05-03T00:00:00Z", etag: "p-1" },
      ],
    };
    const chain = buildDesignMdChain(resolved);
    expect(chain.map((c) => c.level)).toEqual(["project"]);
  });
});

describe("buildSources", () => {
  it("emits 'missing' when project has no DESIGN.md and no auxiliary sources", () => {
    const sources = buildSources([{ level: "project", hasContent: false }], false, 0);
    expect(sources).toEqual([{ kind: "project_design_md", label: "Project DESIGN.md", state: "missing" }]);
  });

  it("emits all four source kinds when project + team md, assets, and facts are present", () => {
    const sources = buildSources(
      [
        { level: "project", hasContent: true },
        { level: "team", hasContent: true },
      ],
      true,
      3,
    );
    expect(sources.map((s) => s.kind)).toEqual([
      "project_design_md",
      "team_design_md",
      "consistency_asset",
      "memory_facts",
    ]);
    expect(sources[0]?.state).toBe("active");
    expect(sources[3]?.label).toContain("3 proposed facts");
  });

  it("singular vs plural fact label", () => {
    const single = buildSources([{ level: "project", hasContent: false }], false, 1);
    expect(single.find((s) => s.kind === "memory_facts")?.label).toBe("1 proposed fact");
    const many = buildSources([{ level: "project", hasContent: false }], false, 5);
    expect(many.find((s) => s.kind === "memory_facts")?.label).toBe("5 proposed facts");
  });

  it("omits team / asset / fact sources when none present (clean panel for empty project)", () => {
    const sources = buildSources([{ level: "project", hasContent: false }], false, 0);
    expect(sources.map((s) => s.kind)).toEqual(["project_design_md"]);
  });
});

describe("toConsistencyUsedFiles", () => {
  it("maps API file usage rows into the panel renderer shape", () => {
    expect(
      toConsistencyUsedFiles([
        {
          fileId: "file-1",
          fileName: "brand-logo.svg",
          usageType: "reused_asset",
          phase: "ui_design",
          role: "ui_designer",
          recordedAt: "2026-05-03T12:00:00.000Z",
        },
      ]),
    ).toEqual([
      {
        fileId: "file-1",
        fileName: "brand-logo.svg",
        usageType: "reused_asset",
        phase: "ui_design",
        role: "ui_designer",
      },
    ]);
  });

  it("preserves multiple usage rows for the same file when phases differ", () => {
    const rows = toConsistencyUsedFiles([
      {
        fileId: "file-1",
        fileName: "brand-logo.svg",
        usageType: "reference_only",
        phase: "ux_design",
        role: "ux_designer",
        recordedAt: "2026-05-03T12:00:00.000Z",
      },
      {
        fileId: "file-1",
        fileName: "brand-logo.svg",
        usageType: "reused_asset",
        phase: "ui_design",
        role: "ui_designer",
        recordedAt: "2026-05-03T12:05:00.000Z",
      },
    ]);

    expect(rows.map((row) => row.phase)).toEqual(["ux_design", "ui_design"]);
  });
});
