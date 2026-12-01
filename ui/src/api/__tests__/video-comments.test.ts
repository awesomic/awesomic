import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { VideoCommentSchema } from "../video-comments";

describe("VideoCommentSchema", () => {
  const base = {
    id: "00000000-0000-0000-0000-000000000001",
    videoProjectId: "00000000-0000-0000-0000-000000000010",
    videoAssetId: "00000000-0000-0000-0000-000000000020",
    frameX: 0.25,
    frameY: 0.75,
    timecodeSeconds: 2.5,
    text: "scene two too blue",
    status: "open",
    authorId: "00000000-0000-0000-0000-000000000030",
    authorName: "VC User",
    authorDetachedReason: null,
    createdAt: "2026-05-19T12:00:00Z",
    resolvedAt: null,
    updatedAt: "2026-05-19T12:00:00Z",
  };

  it("accepts a well-formed comment (camelCase, post-conversion)", () => {
    expect(v.safeParse(VideoCommentSchema, base).success).toBe(true);
  });

  it("accepts a null author (the user was deleted)", () => {
    expect(v.safeParse(VideoCommentSchema, { ...base, authorId: null, authorName: null }).success).toBe(true);
  });

  it("accepts the explicit account-deleted author marker", () => {
    expect(
      v.safeParse(VideoCommentSchema, {
        ...base,
        authorId: null,
        authorName: "Former teammate",
        authorDetachedReason: "account_deleted",
      }).success,
    ).toBe(true);
  });

  it("rejects an unknown status — silent enum drift would mask a backend bug", () => {
    expect(v.safeParse(VideoCommentSchema, { ...base, status: "archived" }).success).toBe(false);
  });

  it("rejects a non-numeric timecode", () => {
    expect(v.safeParse(VideoCommentSchema, { ...base, timecodeSeconds: "2.5" }).success).toBe(false);
  });

  it("rejects a missing frame coordinate", () => {
    const { frameX: _omit, ...noFrameX } = base;
    expect(v.safeParse(VideoCommentSchema, noFrameX).success).toBe(false);
  });
});
