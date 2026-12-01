/**
 * Tests for the folders API request builders. The shared request() transport
 * has its own fetch-mocking suite; keep this file pure so full-suite runs do
 * not race on globalThis.fetch.
 */

import { describe, expect, it } from "bun:test";
import { buildCreateFolderRequest, buildListChildFoldersPath, buildListFoldersPath } from "../folders";

describe("buildListFoldersPath", () => {
  it("passes parent_folder_id as URLSearchParams (no raw interpolation)", () => {
    expect(buildListFoldersPath("p-1", "folder-id-with-special&chars")).toBe(
      "/projects/p-1/folders?parent_folder_id=folder-id-with-special%26chars",
    );
  });

  it("omits the query string when parentFolderId is null", () => {
    expect(buildListFoldersPath("p-1", null)).toBe("/projects/p-1/folders");
  });
});

describe("buildListChildFoldersPath", () => {
  it("always scopes the request, including at the root", () => {
    expect(buildListChildFoldersPath("p-1", null)).toBe("/projects/p-1/folders?parent_folder_id=null");
    expect(buildListChildFoldersPath("p-1", "folder&1")).toBe("/projects/p-1/folders?parent_folder_id=folder%261");
  });
});

describe("buildCreateFolderRequest", () => {
  it("uses the project folder endpoint and preserves the camelCase body for request()", () => {
    expect(buildCreateFolderRequest("p-1", { name: "Assets", parentFolderId: "root" })).toEqual({
      path: "/projects/p-1/folders",
      body: { name: "Assets", parentFolderId: "root" },
    });
  });
});
