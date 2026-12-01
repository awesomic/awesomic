/**
 * Tests for the consistency-facts API client.
 *
 * Pattern parity (AGENTS.md): URL builder + Valibot schema + ApiError
 * type guard happy/edge cases. The shared request() transport has its own
 * fetch suite, so this file stays free of fetch globals.
 */

import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { ApiError } from "../client";
import { buildListFactsPath, ConsistencyFactSchema, isFactInvalidTransitionError } from "../consistency-facts";

describe("buildListFactsPath", () => {
  it("returns the bare list path when no status filter is passed", () => {
    expect(buildListFactsPath("p-1")).toBe("/projects/p-1/consistency-facts");
  });

  it("appends a `status=` query when filtering", () => {
    expect(buildListFactsPath("p-1", "proposed")).toBe("/projects/p-1/consistency-facts?status=proposed");
  });
});

describe("ConsistencyFactSchema", () => {
  it("accepts a fully populated proposed fact", () => {
    const result = v.safeParse(ConsistencyFactSchema, {
      id: "00000000-0000-0000-0000-000000000001",
      projectId: "00000000-0000-0000-0000-000000000010",
      scope: "project",
      category: "brand",
      fact: "Always use the warm orange #F4B78D for primary CTAs",
      sourceRefs: [{ type: "run", id: "run-42" }],
      confidence: 0.78,
      status: "proposed",
      proposedBy: "agent",
      reviewedBy: null,
      createdAt: "2026-04-30T12:00:00Z",
      updatedAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a fact with null confidence (manual user entry)", () => {
    const result = v.safeParse(ConsistencyFactSchema, {
      id: "f1",
      projectId: "p1",
      scope: "team",
      category: "voice",
      fact: "Plain English, no jargon",
      sourceRefs: [],
      confidence: null,
      status: "active",
      proposedBy: "user",
      reviewedBy: "u1",
      createdAt: "2026-04-30T12:00:00Z",
      updatedAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an unknown category (silent enum drift would mask backend bug)", () => {
    const result = v.safeParse(ConsistencyFactSchema, {
      id: "f1",
      projectId: "p1",
      scope: "project",
      category: "vibes",
      fact: "x",
      sourceRefs: [],
      confidence: null,
      status: "proposed",
      proposedBy: "user",
      reviewedBy: null,
      createdAt: "2026-04-30",
      updatedAt: "2026-04-30",
    });
    expect(result.success).toBe(false);
  });

  it("rejects malformed source_refs entries", () => {
    const result = v.safeParse(ConsistencyFactSchema, {
      id: "f1",
      projectId: "p1",
      scope: "project",
      category: "brand",
      fact: "x",
      sourceRefs: [{ type: "run" }],
      confidence: null,
      status: "proposed",
      proposedBy: "user",
      reviewedBy: null,
      createdAt: "2026-04-30",
      updatedAt: "2026-04-30",
    });
    expect(result.success).toBe(false);
  });
});

describe("isFactInvalidTransitionError", () => {
  it("matches a 409 with body.error=invalid_transition", () => {
    const err = new ApiError({
      status: 409,
      body: { error: "invalid_transition", reason: "fact status is 'active'" },
    });
    expect(isFactInvalidTransitionError(err)).toBe(true);
  });

  it("rejects a 409 with a different error code (so consumers don't auto-refetch on slug collisions)", () => {
    expect(isFactInvalidTransitionError(new ApiError({ status: 409, body: { error: "slug_taken" } }))).toBe(false);
  });

  it("rejects non-ApiError values and other statuses", () => {
    expect(isFactInvalidTransitionError(new Error("boom"))).toBe(false);
    expect(isFactInvalidTransitionError(null)).toBe(false);
    expect(isFactInvalidTransitionError(new ApiError({ status: 403, body: { error: "invalid_transition" } }))).toBe(
      false,
    );
  });
});
