import { describe, expect, test } from "bun:test";
import { mapManagedItemRow, mapPublicItemRow, publicGalleryItemSelect } from "./gallery-public-item-query.ts";

describe("public gallery item projection", () => {
  test("selects counts and the models list, and reads the viewer only when one is bound", () => {
    const anonymous = publicGalleryItemSelect();
    expect(anonymous).toContain("gi.models");
    expect(anonymous).not.toContain("gi.prompt");
    expect(anonymous).toContain("FROM gallery_likes item_like");
    expect(anonymous).toContain("FROM gallery_item_copies item_copy");
    expect(anonymous).toContain("FALSE AS liked_by_me");
    expect(anonymous).not.toContain("$");
    expect(anonymous).not.toContain("WHERE gi.");

    const viewer = publicGalleryItemSelect(3);
    expect(viewer).toContain("viewer_like.user_id = $3::uuid");
    expect(viewer).not.toContain("FALSE AS liked_by_me");
  });

  test("maps the social fields to snake_case wire names with safe defaults", () => {
    expect(
      mapPublicItemRow({ id: "a", models: ["claude-code", 7], like_count: 4, liked_by_me: true, copy_count: "2" }),
    ).toMatchObject({ models: ["claude-code"], like_count: 4, liked_by_me: true, copy_count: 2 });
    expect(mapPublicItemRow({ id: "b" })).toMatchObject({
      models: [],
      like_count: 0,
      liked_by_me: false,
      copy_count: 0,
    });
  });

  test("never maps a maker prompt into the public item response", () => {
    const item = mapPublicItemRow({ id: "private", prompt: "maker-only instructions" });
    expect(item).not.toHaveProperty("prompt");
  });

  const LEAKY_ROW = {
    id: "11111111-1111-4111-8111-111111111111",
    title: "Nebulon",
    category: "landing-page",
    thumbnail_url: "/artifacts/gallery/11111111-1111-4111-8111-111111111111.jpg",
    access_type: "free",
    sort_order: 3,
    created_at: "2026-10-01T00:00:00Z",
    run_id: "22222222-2222-4222-8222-222222222222",
    submitted_url:
      "https://studio.example.test/share/agent/33333333-3333-4333-8333-333333333333/preview?file=index.html",
    active_publish_id: "44444444-4444-4444-8444-444444444444",
    active_publish_bundle_digest: "a".repeat(64),
    active_publish_entry_path: "index.html",
    unrecoverable_reason: null,
    is_published: true,
    status: "approved",
    submitted_by: "55555555-5555-4555-8555-555555555555",
    submitted_by_name: "Jordan",
    submitted_by_email: "maker@example.test",
    reviewed_by: "66666666-6666-4666-8666-666666666666",
    reviewed_by_name: "Admin",
    added_by: "66666666-6666-4666-8666-666666666666",
    author_profile_public: true,
    author_disabled: false,
    active_copy_ready: true,
    metadata: { description: "A calm landing page", source_notes: "internal", reviewer_note: "keep private" },
    prompt: "maker-only instructions",
  };

  test("a public card carries exactly the allow-listed keys", () => {
    expect(Object.keys(mapPublicItemRow(LEAKY_ROW)).sort()).toEqual(
      [
        "id",
        "title",
        "category",
        "thumbnailUrl",
        "motionUrl",
        "asset_url",
        "asset_kind",
        "cover_video_url",
        "cover_poster_url",
        "cover_generation",
        "tags",
        "metadata",
        "models",
        "accessType",
        "sortOrder",
        "createdAt",
        "like_count",
        "liked_by_me",
        "copy_count",
        "submitted_by_viewer",
        "author",
        "authorPrivate",
        "remixable",
      ].sort(),
    );
  });

  test("no public value leads to the trend's real files or its reviewers", () => {
    const wire = JSON.stringify(mapPublicItemRow(LEAKY_ROW));
    for (const leak of [
      "/share/agent/",
      "/bundles/",
      LEAKY_ROW.run_id,
      LEAKY_ROW.active_publish_id,
      LEAKY_ROW.active_publish_bundle_digest,
      LEAKY_ROW.submitted_by_email,
      LEAKY_ROW.reviewed_by,
      "maker-only",
    ]) {
      expect(wire).not.toContain(leak);
    }
    for (const removed of [
      "runId",
      "submittedUrl",
      "frozenPreviewUrl",
      "activePublishId",
      "submittedBy",
      "submittedByName",
      "submittedByEmail",
      "reviewedBy",
      "reviewedByName",
      "reviewedAt",
      "addedBy",
      "isPublished",
      "status",
      "unrecoverableReason",
    ]) {
      expect(mapPublicItemRow(LEAKY_ROW)).not.toHaveProperty(removed);
    }
    // The public author is the profile card, nothing more.
    expect(mapPublicItemRow(LEAKY_ROW).author).toEqual({
      id: LEAKY_ROW.submitted_by,
      displayName: "Jordan",
      handle: null,
      avatarUrl: null,
      profileUrl: `/u/${LEAKY_ROW.submitted_by}`,
    });
  });

  test("remixable needs a free, non-upload trend with a ready frozen copy or a legacy run", () => {
    expect(mapPublicItemRow(LEAKY_ROW).remixable).toBe(true);
    expect(mapPublicItemRow({ ...LEAKY_ROW, access_type: "premium" }).remixable).toBe(false);
    const upload = `/trends/${LEAKY_ROW.id}/uploads/77777777-7777-4777-8777-777777777777.mp4`;
    expect(mapPublicItemRow({ ...LEAKY_ROW, submitted_url: upload }).remixable).toBe(false);
    // A share-link trend whose copy is not ready: Clone refuses it, so Remix is not offered.
    expect(mapPublicItemRow({ ...LEAKY_ROW, active_copy_ready: false }).remixable).toBe(false);
    expect(mapPublicItemRow({ ...LEAKY_ROW, active_copy_ready: null }).remixable).toBe(false);
    // A legacy run-based trend (no share link) remains copyable without a frozen copy.
    expect(
      mapPublicItemRow({ ...LEAKY_ROW, active_copy_ready: false, submitted_url: "/artifacts/run/index.html" })
        .remixable,
    ).toBe(true);
    expect(
      mapPublicItemRow({ ...LEAKY_ROW, active_copy_ready: false, run_id: null, submitted_url: null }).remixable,
    ).toBe(false);
  });

  test("the managed shape computes the same remixable verdict for owners and admins", () => {
    expect(mapManagedItemRow(LEAKY_ROW).remixable).toBe(true);
    expect(mapManagedItemRow({ ...LEAKY_ROW, active_copy_ready: false }).remixable).toBe(false);
  });

  test("the SQL selects whether the active publish is a ready copy", () => {
    expect(publicGalleryItemSelect()).toContain(
      "COALESCE(gp.status = 'ready' AND gp.manifest_hash IS NOT NULL, FALSE) AS active_copy_ready",
    );
  });

  test("public metadata carries only the description; the managed shape keeps it all", () => {
    expect(mapPublicItemRow(LEAKY_ROW).metadata).toEqual({ description: "A calm landing page" });
    expect(mapPublicItemRow({ ...LEAKY_ROW, metadata: null }).metadata).toBeNull();
    expect(mapPublicItemRow({ ...LEAKY_ROW, metadata: { source_notes: "x" } }).metadata).toEqual({});
    expect(mapManagedItemRow(LEAKY_ROW).metadata).toEqual(LEAKY_ROW.metadata);
  });

  test("the managed shape keeps provenance for owners and admins, but no frozen-copy URL", () => {
    const managed = mapManagedItemRow(LEAKY_ROW);
    expect(managed).toMatchObject({
      runId: LEAKY_ROW.run_id,
      submittedUrl: LEAKY_ROW.submitted_url,
      activePublishId: LEAKY_ROW.active_publish_id,
      status: "approved",
      isPublished: true,
      submittedByEmail: LEAKY_ROW.submitted_by_email,
    });
    expect(managed).not.toHaveProperty("frozenPreviewUrl");
    expect(JSON.stringify(managed)).not.toContain("/bundles/");
  });
});
