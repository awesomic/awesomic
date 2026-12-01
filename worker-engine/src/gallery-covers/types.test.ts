import { describe, expect, test } from "bun:test";
import {
  GALLERY_COVER_RENDER_STATUSES,
  galleryCoverPosterUrl,
  galleryCoverVideoUrl,
  parseGalleryCoverCompletion,
  parseGalleryCoverIdempotencyKey,
  projectGalleryCoverFields,
} from "./types.ts";

describe("gallery cover wire contract", () => {
  test("pins the complete lifecycle status vocabulary", () => {
    expect(GALLERY_COVER_RENDER_STATUSES).toEqual([
      "queued",
      "running",
      "ready",
      "failed",
      "cancelled",
      "superseded",
      "ambiguous",
    ]);
  });

  test("projects public media only from the active ready render", () => {
    expect(
      projectGalleryCoverFields({
        active_cover_render_id: "11111111-1111-4111-8111-111111111111",
        active_cover_render_status: "ready",
        active_cover_generation: 3,
      }),
    ).toEqual({
      cover_video_url: galleryCoverVideoUrl("11111111-1111-4111-8111-111111111111"),
      cover_poster_url: galleryCoverPosterUrl("11111111-1111-4111-8111-111111111111"),
      cover_generation: 3,
    });
    expect(
      projectGalleryCoverFields({
        active_cover_render_id: "11111111-1111-4111-8111-111111111111",
        active_cover_render_status: "running",
        active_cover_generation: 4,
      }),
    ).toEqual({ cover_video_url: null, cover_poster_url: null, cover_generation: null });
  });

  test("accepts bounded opaque idempotency keys and rejects missing or oversized keys", () => {
    expect(parseGalleryCoverIdempotencyKey(" rerun-1 ")).toBe("rerun-1");
    expect(() => parseGalleryCoverIdempotencyKey(null)).toThrow("Idempotency-Key header is required");
    expect(() => parseGalleryCoverIdempotencyKey("x".repeat(129))).toThrow("at most 128 characters");
  });

  test("strictly parses the validated completion contract and its hard byte caps", () => {
    const completion = {
      renderId: "11111111-1111-4111-8111-111111111111",
      leaseToken: "22222222-2222-4222-8222-222222222222",
      videoStorageKey: "gallery-covers/11/cover.mp4",
      posterStorageKey: "gallery-covers/11/poster.jpg",
      videoSha256: "a".repeat(64),
      posterSha256: "b".repeat(64),
      videoBytes: 2 * 1024 * 1024,
      posterBytes: 180 * 1024,
      renderDurationMs: 300_000,
    };
    expect(parseGalleryCoverCompletion(completion)).toEqual(completion);
    expect(() => parseGalleryCoverCompletion({ ...completion, videoBytes: 2 * 1024 * 1024 + 1 })).toThrow(
      "Invalid gallery cover completion",
    );
    expect(() => parseGalleryCoverCompletion({ ...completion, videoStorageKey: "../cover.mp4" })).toThrow(
      "Invalid gallery cover completion",
    );
  });
});
