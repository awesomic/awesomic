import { describe, expect, it } from "bun:test";
import {
  AgentPreviewAssetUnavailableError,
  isTransientAssetFailure,
  PREVIEW_ASSET_FETCH_TIMEOUT_MS,
  PREVIEW_ASSET_MAX_INLINE_BYTES,
  PREVIEW_ASSET_UNAVAILABLE_REASONS,
  PREVIEW_LAZY_ASSET_FETCH_TIMEOUT_MS,
  PREVIEW_LAZY_ASSET_MAX_BYTES,
  PREVIEW_LAZY_ASSET_MAX_CONCURRENT_FETCHES,
  PREVIEW_LAZY_ASSET_MAX_TOTAL_BYTES,
  PREVIEW_RESOURCE_BUDGET,
  resolvePreviewRuntimeFetchUrl,
} from "../agent-preview-resource-policy";

describe("preview resource policy wire constants", () => {
  it("pins eager srcDoc preparation limits", () => {
    expect(PREVIEW_ASSET_FETCH_TIMEOUT_MS).toBe(12_000);
    expect(PREVIEW_ASSET_MAX_INLINE_BYTES).toBe(2_000_000);
    expect(PREVIEW_RESOURCE_BUDGET).toEqual({
      maxOriginalHtmlBytes: 2_000_000,
      maxAssetCount: 64,
      maxFetchedBytes: 12_000_000,
      maxConcurrentFetches: 6,
      maxSrcDocBytes: 14_000_000,
      deadlineMs: 20_000,
    });
  });

  it("pins post-mount lazy media transfer limits", () => {
    expect(PREVIEW_LAZY_ASSET_FETCH_TIMEOUT_MS).toBe(30_000);
    expect(PREVIEW_LAZY_ASSET_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(PREVIEW_LAZY_ASSET_MAX_TOTAL_BYTES).toBe(128 * 1024 * 1024);
    expect(PREVIEW_LAZY_ASSET_MAX_CONCURRENT_FETCHES).toBe(6);
  });
});

describe("resolvePreviewRuntimeFetchUrl", () => {
  const studio = "https://studio.awesomic.com";
  const sharePage = `${studio}/share/agent/s-1/preview?file=site%2Findex.html`;
  const taskPage = `${studio}/tasks/t-1?view=settings`;
  const documentUrl = `${studio}/api/agent/sessions/s-1/files/site/index.html?v=3`;

  it("maps a page-relative fetch from the share page onto the page's own folder", () => {
    // `fetch("./assets/statue.glb")` inside the srcDoc frame resolves against the host page.
    expect(resolvePreviewRuntimeFetchUrl(`${studio}/share/agent/s-1/assets/statue.glb`, sharePage, documentUrl)).toBe(
      `${studio}/api/agent/sessions/s-1/files/site/assets/statue.glb`,
    );
  });

  it("maps the same fetch from the task page, keeping its query", () => {
    expect(resolvePreviewRuntimeFetchUrl(`${studio}/tasks/data/points.json?v=2`, taskPage, documentUrl)).toBe(
      `${studio}/api/agent/sessions/s-1/files/site/data/points.json?v=2`,
    );
  });

  it("refuses a URL outside the host page folder, on another origin, or escaping the session files", () => {
    expect(resolvePreviewRuntimeFetchUrl(`${studio}/assets/index.js`, sharePage, documentUrl)).toBeNull();
    expect(resolvePreviewRuntimeFetchUrl("https://cdn.example.com/a.glb", sharePage, documentUrl)).toBeNull();
    expect(resolvePreviewRuntimeFetchUrl(`${studio}/share/agent/s-1/`, sharePage, documentUrl)).toBeNull();
    expect(
      resolvePreviewRuntimeFetchUrl(
        `${studio}/share/agent/s-1/%2e%2e/%2e%2e/%2e%2e/s-2/files/a.glb`,
        sharePage,
        documentUrl,
      ),
    ).toBeNull();
  });

  it("drops Studio credentials a page puts in the query", () => {
    expect(resolvePreviewRuntimeFetchUrl(`${studio}/share/agent/s-1/a.glb?token=x`, sharePage, documentUrl)).toBe(
      `${studio}/api/agent/sessions/s-1/files/site/a.glb`,
    );
  });
});

describe("isTransientAssetFailure", () => {
  it("retries a timeout — the sheet may simply have lost a race for the shared budget", () => {
    expect(isTransientAssetFailure(new AgentPreviewAssetUnavailableError("timeout"))).toBe(true);
  });

  it("retries a network failure", () => {
    expect(isTransientAssetFailure(new AgentPreviewAssetUnavailableError("network"))).toBe(true);
  });

  it("does not retry a missing file — a second fetch returns the same 404", () => {
    expect(isTransientAssetFailure(new AgentPreviewAssetUnavailableError("not_found"))).toBe(false);
  });

  it("does not retry an oversized asset — the size will not change on retry", () => {
    expect(isTransientAssetFailure(new AgentPreviewAssetUnavailableError("oversized"))).toBe(false);
  });

  it("does not retry lost access — retrying cannot restore authorization", () => {
    expect(isTransientAssetFailure(new AgentPreviewAssetUnavailableError("access_lost"))).toBe(false);
  });

  it("does not treat a non-preview error as retryable", () => {
    expect(isTransientAssetFailure(new Error("boom"))).toBe(false);
  });

  // The expectation is written out INDEPENDENTLY of the exported list, so a new
  // reason cannot satisfy it by appearing on both sides. Test files are excluded
  // from `tsc` (ui/tsconfig.app.json), so a type-level Record would never be
  // checked — this comparison is what actually forces a decision.
  it("classifies exactly the reasons that exist, and no others", () => {
    const classification: Record<string, boolean> = {
      timeout: true,
      network: true,
      not_found: false,
      access_lost: false,
      oversized: false,
      malformed_or_unsafe: false,
      unsupported_dependency: false,
    };

    // Adding a reason without classifying it fails here, by name.
    expect([...PREVIEW_ASSET_UNAVAILABLE_REASONS].sort()).toEqual(Object.keys(classification).sort());

    for (const [reason, transient] of Object.entries(classification)) {
      expect({
        reason,
        transient: isTransientAssetFailure(
          new AgentPreviewAssetUnavailableError(reason as (typeof PREVIEW_ASSET_UNAVAILABLE_REASONS)[number]),
        ),
      }).toEqual({ reason, transient });
    }
  });
});
