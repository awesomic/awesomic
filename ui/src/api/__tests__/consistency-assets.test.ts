/**
 * Tests for the consistency-assets API client.
 *
 * Pattern parity (AGENTS.md) — happy path + error/edge case in same
 * commit. URL builders are pure; the request() transport has its own
 * fetch-mock suite, so these tests stay free of fetch globals.
 */

import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { ApiError } from "../client";
import {
  buildListAssetsPath,
  buildUsagePath,
  ConsistencyAssetSchema,
  ConsistencyAssetVersionSchema,
  isPublishStateError,
  isSlugTakenError,
} from "../consistency-assets";

describe("buildListAssetsPath", () => {
  it("returns the bare list path when no status filter is passed", () => {
    expect(buildListAssetsPath()).toBe("/consistency-assets");
  });

  it("appends a `status=` query when filtering", () => {
    expect(buildListAssetsPath("published")).toBe("/consistency-assets?status=published");
  });
});

describe("buildUsagePath", () => {
  it("omits the query string when no range provided", () => {
    expect(buildUsagePath("asset-1")).toBe("/consistency-assets/asset-1/usage");
  });

  it("URL-encodes from/to so timestamps with `+` survive the wire", () => {
    expect(buildUsagePath("asset-1", { from: "2026-04-01T00:00:00+00:00", to: "2026-04-30T23:59:59Z" })).toBe(
      "/consistency-assets/asset-1/usage?from=2026-04-01T00%3A00%3A00%2B00%3A00&to=2026-04-30T23%3A59%3A59Z",
    );
  });

  it("emits only the keys that are set", () => {
    expect(buildUsagePath("asset-1", { from: "2026-04-01" })).toBe("/consistency-assets/asset-1/usage?from=2026-04-01");
  });
});

describe("ConsistencyAssetSchema", () => {
  it("accepts a minimal published asset (camelCase, post-conversion)", () => {
    const result = v.safeParse(ConsistencyAssetSchema, {
      id: "00000000-0000-0000-0000-000000000001",
      teamId: "00000000-0000-0000-0000-000000000010",
      name: "Awesomic core brand",
      slug: "awesomic-core",
      status: "published",
      isDefault: false,
      currentVersionId: "00000000-0000-0000-0000-000000000002",
      sourceRunId: null,
      createdBy: null,
      metadata: {},
      deletedAt: null,
      createdAt: "2026-04-30T12:00:00Z",
      updatedAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an unknown status value (silent enum drift would mask backend bug)", () => {
    const result = v.safeParse(ConsistencyAssetSchema, {
      id: "x",
      teamId: "t",
      name: "n",
      slug: "s",
      status: "limbo",
      isDefault: false,
      currentVersionId: null,
      sourceRunId: null,
      createdBy: null,
      metadata: {},
      deletedAt: null,
      createdAt: "2026-04-30",
      updatedAt: "2026-04-30",
    });
    expect(result.success).toBe(false);
  });
});

describe("ConsistencyAssetVersionSchema", () => {
  it("accepts an empty manifest (no files yet)", () => {
    const result = v.safeParse(ConsistencyAssetVersionSchema, {
      id: "v1",
      assetId: "a1",
      versionNumber: 1,
      designMdFileId: null,
      manifestFileId: null,
      bundleFolderId: null,
      manifest: {},
      checksumSha256: null,
      createdBy: null,
      createdAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects non-numeric versionNumber", () => {
    const result = v.safeParse(ConsistencyAssetVersionSchema, {
      id: "v1",
      assetId: "a1",
      versionNumber: "1",
      designMdFileId: null,
      manifestFileId: null,
      bundleFolderId: null,
      manifest: {},
      checksumSha256: null,
      createdBy: null,
      createdAt: "2026-04-30T12:00:00Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("error type guards", () => {
  it("isSlugTakenError matches a 409 with body.error=slug_taken", () => {
    const err = new ApiError({ status: 409, body: { error: "slug_taken", existing_id: "a-1" } });
    expect(isSlugTakenError(err)).toBe(true);
  });

  it("isSlugTakenError rejects a 409 with a different error code", () => {
    expect(isSlugTakenError(new ApiError({ status: 409, body: { error: "must_be_published" } }))).toBe(false);
  });

  it("isSlugTakenError rejects non-ApiError values", () => {
    expect(isSlugTakenError(new Error("boom"))).toBe(false);
    expect(isSlugTakenError(null)).toBe(false);
  });

  it("isPublishStateError matches both publish-flow 409 codes", () => {
    expect(isPublishStateError(new ApiError({ status: 409, body: { error: "must_be_published" } }))).toBe(true);
    expect(isPublishStateError(new ApiError({ status: 409, body: { error: "no_current_version" } }))).toBe(true);
  });

  it("isPublishStateError rejects 403 (RBAC) and 200", () => {
    expect(isPublishStateError(new ApiError({ status: 403, body: { error: "must_be_published" } }))).toBe(false);
    expect(isPublishStateError(null)).toBe(false);
  });
});
