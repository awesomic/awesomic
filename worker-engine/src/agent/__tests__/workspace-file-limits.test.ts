import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORKSPACE_FILE_MAX_BYTES,
  GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
  maxWorkspaceFileBytes,
} from "../workspace-file-limits.ts";

describe("maxWorkspaceFileBytes", () => {
  test("accepts generated videos through 512 MiB without raising the ordinary-file bound", () => {
    const videoLimit = 512 * 1024 * 1024;

    expect(GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES).toBe(videoLimit);
    expect(videoLimit).toBeLessThanOrEqual(maxWorkspaceFileBytes({ path: "renders/final.mp4", mimeType: "video/mp4" }));
    expect(maxWorkspaceFileBytes({ path: "renders/final.mp4", mimeType: "application/octet-stream" })).toBe(videoLimit);
    expect(maxWorkspaceFileBytes({ path: "renders/final.bin", mimeType: "video/mp4" })).toBe(videoLimit);
    expect(videoLimit + 1).toBeGreaterThan(maxWorkspaceFileBytes({ path: "renders/final.mp4", mimeType: "video/mp4" }));
    expect(maxWorkspaceFileBytes({ path: "renders/final.bin", mimeType: "application/octet-stream" })).toBe(
      DEFAULT_WORKSPACE_FILE_MAX_BYTES,
    );
    expect(DEFAULT_WORKSPACE_FILE_MAX_BYTES).toBe(20 * 1024 * 1024);
  });
});
