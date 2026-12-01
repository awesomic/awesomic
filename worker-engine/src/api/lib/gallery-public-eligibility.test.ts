import { describe, expect, test } from "bun:test";
import {
  publicGalleryItemVisible,
  publicGalleryMediaEligibilityExists,
  publicGalleryReadyCoverExists,
} from "./gallery-public-eligibility.ts";

describe("public Gallery ready-cover eligibility SQL", () => {
  test("binds the active ready positive-generation render to the current source publish", () => {
    const sql = publicGalleryReadyCoverExists("gallery_items");
    expect(sql).toContain("active_cover_render_id");
    expect(sql).toContain("gallery_item_id");
    expect(sql).toContain("source_publish_id");
    expect(sql).toContain("active_publish_id");
    expect(sql).toContain("status = 'ready'");
    expect(sql).toContain("generation >= 1");
  });

  test("admits only a row-bound direct upload in addition to the ready-cover gate", () => {
    const sql = publicGalleryMediaEligibilityExists("gi");
    expect(sql).toContain("gi.submitted_url ~");
    expect(sql).toContain("'^/trends/'");
    expect(sql).toContain("gi.id::text");
    expect(sql).toContain("/uploads/");
    expect(sql).not.toContain("jpeg");
    expect(sql).toContain("OR EXISTS");
  });

  test("public visibility is published, approved and media-eligible together", () => {
    const sql = publicGalleryItemVisible("gi");
    expect(sql).toStartWith("(gi.is_published = TRUE AND gi.status = 'approved' AND ");
    expect(sql).toContain(publicGalleryMediaEligibilityExists("gi"));
    expect(publicGalleryItemVisible("gallery_items")).toContain("gallery_items.status = 'approved'");
  });
});
