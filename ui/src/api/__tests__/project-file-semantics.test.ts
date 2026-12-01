/**
 * Tests for the project-file-semantics API client.
 *
 * Pattern parity (AGENTS.md): Valibot schema accept/reject + happy +
 * error edge case. The shared request() transport has its own fetch suite,
 * so this file stays free of fetch globals. The PUT/DELETE wrappers are
 * exercised through their schema + URL path; runtime fetch coverage lives
 * in the integration suite.
 */

import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { ProjectFileSemanticsSchema } from "../project-file-semantics";

describe("ProjectFileSemanticsSchema", () => {
  it("accepts a typical user-classified row", () => {
    const result = v.safeParse(ProjectFileSemanticsSchema, {
      fileId: "00000000-0000-0000-0000-000000000001",
      assetClass: "logo",
      authority: "strict_reuse",
      reusePolicy: "strict_reuse",
      classifiedBy: "user",
      classifiedAt: "2026-04-30T12:00:00Z",
      metadata: {},
      updatedAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("accepts metadata with arbitrary nested shape", () => {
    const result = v.safeParse(ProjectFileSemanticsSchema, {
      fileId: "f1",
      assetClass: "font",
      authority: "canonical",
      reusePolicy: "reusable",
      classifiedBy: "heuristic",
      classifiedAt: "2026-04-30T12:00:00Z",
      metadata: { family: "Cosmica", weights: [300, 400, 500] },
      updatedAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an unknown asset_class value (silent enum drift would mask backend bug)", () => {
    const result = v.safeParse(ProjectFileSemanticsSchema, {
      fileId: "f1",
      assetClass: "vibes",
      authority: "canonical",
      reusePolicy: "reusable",
      classifiedBy: "heuristic",
      classifiedAt: "2026-04-30",
      metadata: {},
      updatedAt: "2026-04-30",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an unknown authority value", () => {
    const result = v.safeParse(ProjectFileSemanticsSchema, {
      fileId: "f1",
      assetClass: "logo",
      authority: "preferred",
      reusePolicy: "reusable",
      classifiedBy: "heuristic",
      classifiedAt: "2026-04-30",
      metadata: {},
      updatedAt: "2026-04-30",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a missing reusePolicy", () => {
    const result = v.safeParse(ProjectFileSemanticsSchema, {
      fileId: "f1",
      assetClass: "logo",
      authority: "canonical",
      classifiedBy: "user",
      classifiedAt: "2026-04-30",
      metadata: {},
      updatedAt: "2026-04-30",
    });
    expect(result.success).toBe(false);
  });
});

describe("ClassifiedFileSchema", () => {
  it("accepts a heuristic-classified file with folder", async () => {
    const { ClassifiedFileSchema } = await import("../project-file-semantics");
    const result = v.safeParse(ClassifiedFileSchema, {
      fileId: "f1",
      fileName: "logo.png",
      folderName: "Logo",
      assetClass: "logo",
      authority: "strict_reuse",
      reusePolicy: "strict_reuse",
      classifiedBy: "heuristic",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a file without parent folder", async () => {
    const { ClassifiedFileSchema } = await import("../project-file-semantics");
    const result = v.safeParse(ClassifiedFileSchema, {
      fileId: "f2",
      fileName: "raw.png",
      folderName: null,
      assetClass: "graphic",
      authority: "inspiration",
      reusePolicy: "ask_first",
      classifiedBy: "user",
    });
    expect(result.success).toBe(true);
  });

  it("rejects unknown authority", async () => {
    const { ClassifiedFileSchema } = await import("../project-file-semantics");
    const result = v.safeParse(ClassifiedFileSchema, {
      fileId: "f1",
      fileName: "x",
      folderName: null,
      assetClass: "logo",
      authority: "supercanonical",
      reusePolicy: "strict_reuse",
      classifiedBy: "user",
    });
    expect(result.success).toBe(false);
  });
});
