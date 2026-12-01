/**
 * Logic-only tests for useProjectUrlCrawl. The render lifecycle (SSE +
 * REST reconcile + state setters) needs a DOM; the load-bearing
 * decisions live in the two pure helpers `toCrawlState` and
 * `reduceCrawlEvent` which gate every banner-state change.
 */

import { describe, expect, it } from "bun:test";

import type { ProjectUrlImport } from "../../api/design-md";
import { isTerminalCrawlStatus, reduceCrawlEvent, toCrawlState } from "../useProjectUrlCrawl";

const baseImport: ProjectUrlImport = {
  id: "imp-1",
  sourceUrl: "https://acme.test/",
  sourceDomain: "acme.test",
  status: "done",
  assetCount: 12,
  error: null,
  createdAt: "2026-05-04T00:00:00Z",
  completedAt: "2026-05-04T00:00:30Z",
};

describe("toCrawlState", () => {
  it("returns null for a null input (no historical imports)", () => {
    expect(toCrawlState(null)).toBeNull();
  });

  it("projects domain / status / error / assetCount onto the banner shape", () => {
    expect(toCrawlState(baseImport)).toEqual({
      domain: "acme.test",
      status: "done",
      error: null,
      assetCount: 12,
    });
  });

  it("preserves the failure error message", () => {
    const failed: ProjectUrlImport = { ...baseImport, status: "failed", error: "Timed out before settle." };
    expect(toCrawlState(failed)).toEqual({
      domain: "acme.test",
      status: "failed",
      error: "Timed out before settle.",
      assetCount: 12,
    });
  });
});

describe("isTerminalCrawlStatus", () => {
  it("treats done, failed, and partial as terminal (the outcomes the crawl-worker writes)", () => {
    expect(isTerminalCrawlStatus("done")).toBe(true);
    expect(isTerminalCrawlStatus("failed")).toBe(true);
    expect(isTerminalCrawlStatus("partial")).toBe(true);
  });

  it("treats queued and running as in-flight (spinner stays up)", () => {
    expect(isTerminalCrawlStatus("queued")).toBe(false);
    expect(isTerminalCrawlStatus("running")).toBe(false);
  });

  it("treats null/undefined as in-flight (no historical row yet)", () => {
    expect(isTerminalCrawlStatus(null)).toBe(false);
    expect(isTerminalCrawlStatus(undefined)).toBe(false);
  });
});

describe("reduceCrawlEvent", () => {
  it("ignores unrelated event types", () => {
    expect(reduceCrawlEvent("project_renamed", { source_domain: "acme.test" })).toBeNull();
    expect(reduceCrawlEvent("file_uploaded", { source_domain: "acme.test" })).toBeNull();
  });

  it("ignores payloads without a source_domain (cannot label the banner)", () => {
    expect(reduceCrawlEvent("project_url_crawled", { status: "done" })).toBeNull();
    expect(reduceCrawlEvent("project_url_crawled", { source_domain: 42 })).toBeNull();
  });

  it("maps a done event to a done banner with asset count", () => {
    expect(
      reduceCrawlEvent("project_url_crawled", {
        source_domain: "acme.test",
        status: "done",
        asset_count: 12,
      }),
    ).toEqual({ domain: "acme.test", status: "done", error: null, assetCount: 12 });
  });

  it("defaults missing status to 'done' and missing asset_count to 0", () => {
    expect(reduceCrawlEvent("project_url_crawled", { source_domain: "acme.test" })).toEqual({
      domain: "acme.test",
      status: "done",
      error: null,
      assetCount: 0,
    });
  });

  it("preserves a failure error string", () => {
    expect(
      reduceCrawlEvent("project_url_crawl_failed", {
        source_domain: "acme.test",
        status: "failed",
        error: "Source page returned an error response.",
      }),
    ).toEqual({
      domain: "acme.test",
      status: "failed",
      error: "Source page returned an error response.",
      assetCount: 0,
    });
  });

  it("preserves a partial outcome with non-zero assetCount (some assets persisted before crash)", () => {
    expect(
      reduceCrawlEvent("project_url_crawl_failed", {
        source_domain: "acme.test",
        status: "partial",
        asset_count: 4,
        error: "Screenshot save failed after 4 assets persisted.",
      }),
    ).toEqual({
      domain: "acme.test",
      status: "partial",
      error: "Screenshot save failed after 4 assets persisted.",
      assetCount: 4,
    });
  });
});
