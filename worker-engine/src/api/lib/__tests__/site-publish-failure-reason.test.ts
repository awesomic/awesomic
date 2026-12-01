/**
 * The classifier's contract: the two reasons with a live producer map to their
 * code, everything else degrades to `unknown`, and no raw path ever leaves.
 *
 * The inputs are real `site_publishes.error` shapes (file names replaced). The
 * `unknown` cases matter as much as the classified ones: the classes whose
 * plumbing was removed on 2026-09-02 still have rows in the column, and this
 * suite pins that they are reported as `unknown` rather than through a dead
 * branch kept "in case it returns".
 */
import { describe, expect, test } from "bun:test";
import { classifySitePublishFailure } from "../site-publish-failure-reason.ts";

describe("classifySitePublishFailure", () => {
  test("classifies the ambiguous-assets shape and counts its distinct paths", () => {
    // The one class still produced: 6 of its 7 production rows in the last
    // 40 days landed AFTER the other classes' plumbing was removed.
    const summary = classifySitePublishFailure(
      'ambiguous_assets: ["/assets/fonts/archivo-var-latin.woff2","/assets/fonts/archivo-var.woff2"]',
    );

    expect(summary).toEqual({ reason: "ambiguous_assets", asset_count: 2 });
  });

  test("counts a repeated path once", () => {
    expect(classifySitePublishFailure('ambiguous_assets: ["/a.woff2","/a.woff2"]')?.asset_count).toBe(1);
  });

  test("classifies an infrastructure failure the owner cannot act on", () => {
    expect(classifySitePublishFailure("timeout exceeded when trying to connect")).toEqual({
      reason: "infrastructure",
      asset_count: null,
    });
  });

  test("reports a removed-plumbing class as unknown, not through a dead branch", () => {
    // `f28b0f55d` (missing-asset) and `3a3e1d905` (private-ref) removed these
    // producers; #2226 fixed undurable uploads at source. Historical rows stay
    // readable, but no branch pretends to own them.
    for (const historical of [
      'missing_assets: ["_next/static/chunks/255-d999a7d6.js"]',
      "User-uploaded workspace file has no verified durable version: avatar.png",
      "PRIVATE_ATTACHMENT_SITE_REF",
    ]) {
      expect(classifySitePublishFailure(historical)?.reason).toBe("unknown");
    }
  });

  test("never lets a file name out, whichever branch it takes", () => {
    const summary = classifySitePublishFailure(
      "User-uploaded workspace file has no verified durable version: Sofia-avatar.png",
    );

    expect(JSON.stringify(summary)).not.toContain("Sofia-avatar");
    expect(summary).toEqual({ reason: "unknown", asset_count: null });
  });

  test("reports nothing for a superseded attempt", () => {
    // A newer publish already replaced it and carries its own outcome, so
    // surfacing this one would show a stale failure over a live site.
    expect(classifySitePublishFailure("publish superseded by newer publish")).toBeNull();
  });

  test("reports nothing when there is no error at all", () => {
    expect(classifySitePublishFailure(null)).toBeNull();
    expect(classifySitePublishFailure("")).toBeNull();
    expect(classifySitePublishFailure("   ")).toBeNull();
  });

  test("does not fabricate a count when the message names no paths", () => {
    expect(classifySitePublishFailure("ambiguous_assets: []")?.asset_count).toBeNull();
    expect(classifySitePublishFailure("ambiguous_assets")?.asset_count).toBeNull();
  });

  test("uses a snake_case wire key, since this object is embedded verbatim in the API response", () => {
    // `snakeToCamelKey` is a no-op on keys without an underscore, so a
    // camelCase key here would ship through the boundary unconverted and only
    // LOOK compliant. The UI's case converter maps this back to `assetCount`.
    const summary = classifySitePublishFailure('ambiguous_assets: ["/a.woff2"]');

    expect(Object.keys(summary ?? {}).sort()).toEqual(["asset_count", "reason"]);
  });
});
