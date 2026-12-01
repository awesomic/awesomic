import { describe, expect, it } from "bun:test";
import { buildLegacyArtifactDownloadUrl, buildLegacyArtifactPreviewUrl } from "../legacy-artifact-url";

describe("buildLegacyArtifactPreviewUrl", () => {
  it("always composes a credential-free parent-fetch URL", () => {
    expect(buildLegacyArtifactPreviewUrl("run-123", "ui_design")).toBe("/api/artifacts/run-123/ui_design/index.html");
  });

  it("URL-encodes phase and runId segments", () => {
    expect(buildLegacyArtifactPreviewUrl("run/123", "ui design")).toBe(
      "/api/artifacts/run%2F123/ui%20design/index.html",
    );
  });
});

describe("buildLegacyArtifactDownloadUrl", () => {
  it("always composes a credential-free parent-fetch URL", () => {
    expect(buildLegacyArtifactDownloadUrl("run-123", "ui_design")).toBe("/api/artifacts/run-123/ui_design/archive.zip");
  });
});
