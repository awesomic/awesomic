/**
 * Tests for the export-store — UI-side job-state machine.
 *
 * The store is thin: it dispatches the API call, mirrors the response into
 * `jobs[runId:format]`, and exposes selectors. The HTTP request itself is
 * stubbed via `mock.module` so we exercise state transitions deterministically.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

const startExportApi = mock(async () => ({
  exportId: "11111111-1111-1111-1111-111111111111",
  status: "done" as const,
  format: "zip" as const,
  downloadUrl: "/api/export/r/zip/file",
  sizeBytes: 1234,
  expiresAt: null,
  error: null,
  cached: false,
  metadata: { kind: "landing_page" },
}));

const realExportsApi = await import("../../api/exports");

// Mock the whole module: when other test files in the same `bun test` run
// dynamic-import `../exports` they hit Bun's module cache and would get this
// mock. Preserve the public surface so unrelated tests don't break.
mock.module("../../api/exports", () => ({
  ...realExportsApi,
  startExport: startExportApi,
}));

const { selectExportJob, useExportStore } = await import("../export-store");

beforeEach(() => {
  useExportStore.setState({ jobs: {} });
  startExportApi.mockClear();
});

afterEach(() => {
  useExportStore.setState({ jobs: {} });
});

describe("export-store", () => {
  it("transitions idle → rendering → done on success", async () => {
    const runId = "abc";
    let snapshotMidFlight: string | null = null;

    startExportApi.mockImplementationOnce(async () => {
      // Capture state while the request is in flight.
      snapshotMidFlight = useExportStore.getState().jobs[`${runId}:zip`]?.status ?? null;
      return {
        exportId: "e1",
        status: "done" as const,
        format: "zip" as const,
        downloadUrl: "/api/export/abc/zip/file",
        sizeBytes: 100,
        expiresAt: null,
        error: null,
        cached: false,
        metadata: {},
      };
    });

    await useExportStore.getState().startExport(runId, "zip");

    expect(snapshotMidFlight).toBe("rendering");
    const job = useExportStore.getState().jobs[`${runId}:zip`];
    expect(job?.status).toBe("done");
    expect(job?.downloadUrl).toBe("/api/export/abc/zip/file");
    expect(job?.sizeBytes).toBe(100);
  });

  it("transitions to failed on API error and rethrows", async () => {
    startExportApi.mockImplementationOnce(async () => {
      throw new Error("boom");
    });

    await expect(useExportStore.getState().startExport("x", "pdf")).rejects.toThrow("boom");
    const job = useExportStore.getState().jobs["x:pdf"];
    expect(job?.status).toBe("failed");
    expect(job?.error).toBe("boom");
    expect(job?.downloadUrl).toBeNull();
  });

  it("clearExport removes the entry", async () => {
    await useExportStore.getState().startExport("y", "zip");
    expect(useExportStore.getState().jobs["y:zip"]).toBeDefined();

    useExportStore.getState().clearExport("y", "zip");
    expect(useExportStore.getState().jobs["y:zip"]).toBeUndefined();
  });

  it("selectExportJob returns the IDLE sentinel for a missing key — never undefined", () => {
    const idle = selectExportJob("nope", "zip")(useExportStore.getState());
    expect(idle.status).toBe("idle");
    expect(idle.downloadUrl).toBeNull();
    expect(idle.metadata).toEqual({});
  });

  it("selectExportJob returns the IDLE sentinel when runId is null", () => {
    const idle = selectExportJob(null, "zip")(useExportStore.getState());
    expect(idle.status).toBe("idle");
  });

  it("the IDLE sentinel reference is stable across calls (avoid Zustand re-render loops)", () => {
    // AGENTS §4 #4: returning a fresh `[]` on every selector call causes
    // infinite re-renders. The same applies here — returning `{...EMPTY_JOB}`
    // would defeat React's referential equality. Asserting reference equality.
    const a = selectExportJob("none-1", "zip")(useExportStore.getState());
    const b = selectExportJob("none-2", "pdf")(useExportStore.getState());
    expect(a).toBe(b);
  });

  it("two consecutive starts on the same key — last one wins", async () => {
    startExportApi.mockImplementationOnce(async () => ({
      exportId: "e1",
      status: "done" as const,
      format: "zip" as const,
      downloadUrl: "/first",
      sizeBytes: 1,
      expiresAt: null,
      error: null,
      cached: false,
      metadata: {},
    }));
    startExportApi.mockImplementationOnce(async () => ({
      exportId: "e2",
      status: "done" as const,
      format: "zip" as const,
      downloadUrl: "/second",
      sizeBytes: 2,
      expiresAt: null,
      error: null,
      cached: false,
      metadata: {},
    }));

    await useExportStore.getState().startExport("k", "zip");
    await useExportStore.getState().startExport("k", "zip");
    expect(useExportStore.getState().jobs["k:zip"]?.downloadUrl).toBe("/second");
  });
});
