/**
 * imports-store — covers staging (pre-task chips), real attach (FM1
 * server-confirmed with rollback), idempotent add, optimistic remove
 * with restore, and commitStagedImports for the draft → real-task
 * transition.
 *
 * Mocks the `../api/imports` module so the store can be exercised
 * without a fetch round-trip. Matches the existing pattern in other
 * store tests under this directory.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const mockListImports = mock<(taskId: string) => Promise<unknown[]>>(async () => []);
const mockCreateImport = mock<(input: unknown) => Promise<unknown>>(async () => ({}));
const mockDeleteImport = mock<(id: string) => Promise<void>>(async () => {});

mock.module("../../api/imports", () => ({
  listImports: (taskId: string) => mockListImports(taskId),
  createImport: (input: unknown) => mockCreateImport(input),
  deleteImport: (id: string) => mockDeleteImport(id),
}));

// 3-phase upload — let `commitStagedImports` test the partial-failure
// post-commit signal without spinning up real fetch.
const mockInitImportUpload = mock<(id: string) => Promise<unknown>>(async () => ({ ok: true }));
const mockCompleteImportUpload = mock<(id: string) => Promise<unknown>>(async () => ({ ok: true }));
const mockUploadImportFile = mock<(id: string, path: string, blob: Blob) => Promise<unknown>>(async () => ({}));

mock.module("../../api/import-uploads", () => ({
  initImportUpload: (id: string) => mockInitImportUpload(id),
  completeImportUpload: (id: string) => mockCompleteImportUpload(id),
  uploadImportFile: (id: string, path: string, blob: Blob) => mockUploadImportFile(id, path, blob),
  encodeImportPath: (p: string) => p,
}));

import type { ImportRow } from "../../api/imports";
import { useImportsStore } from "../imports-store";

function makeRow(overrides: Partial<ImportRow> = {}): ImportRow {
  return {
    id: "imp-1",
    taskId: "task-1",
    type: "project",
    label: "Acme",
    payload: {},
    sizeBytes: 0,
    status: "ready",
    statusMessage: null,
    createdAt: "2026-04-29T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  useImportsStore.setState({ importsByKey: {}, stagedByKey: {}, inFlight: {} });
  mockListImports.mockReset();
  mockCreateImport.mockReset();
  mockDeleteImport.mockReset();
  mockInitImportUpload.mockReset();
  mockCompleteImportUpload.mockReset();
  mockUploadImportFile.mockReset();
});

afterEach(() => {
  useImportsStore.setState({ importsByKey: {}, stagedByKey: {}, inFlight: {} });
});

describe("attachImport — real task key (server-confirmed)", () => {
  test("commits chip on POST 201 and returns kind=real", async () => {
    const row = makeRow({ id: "imp-new" });
    mockCreateImport.mockResolvedValueOnce(row);

    const result = await useImportsStore.getState().attachImport("task-1", {
      taskId: "task-1",
      type: "project",
      label: "Acme",
      payload: {},
    });

    expect(result).toEqual({ kind: "real", id: "imp-new" });
    const chips = useImportsStore.getState().chipsForKey("task-1");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toEqual({ kind: "real", row });
  });

  test("does NOT add chip when POST fails (FM1 rollback)", async () => {
    mockCreateImport.mockRejectedValueOnce(new Error("server says nope"));

    const result = await useImportsStore.getState().attachImport("task-1", {
      taskId: "task-1",
      type: "project",
      label: "Acme",
      payload: {},
    });

    expect(result).toBeNull();
    expect(useImportsStore.getState().chipsForKey("task-1")).toEqual([]);
  });

  test("idempotent on duplicate id (double-click guard)", async () => {
    const row = makeRow({ id: "imp-x" });
    mockCreateImport.mockResolvedValue(row);

    await useImportsStore.getState().attachImport("task-1", {
      taskId: "task-1",
      type: "project",
      label: "Acme",
      payload: {},
    });
    await useImportsStore.getState().attachImport("task-1", {
      taskId: "task-1",
      type: "project",
      label: "Acme",
      payload: {},
    });

    const chips = useImportsStore.getState().chipsForKey("task-1");
    expect(chips).toHaveLength(1);
  });
});

describe("attachImport — draft key (staged locally)", () => {
  test("stages without calling the server", async () => {
    const result = await useImportsStore.getState().attachImport("draft:current", {
      taskId: "draft:current",
      type: "project",
      label: "Acme",
      payload: { project_id: "p-1" },
    });

    expect(result?.kind).toBe("staged");
    expect(mockCreateImport).not.toHaveBeenCalled();

    const chips = useImportsStore.getState().chipsForKey("draft:current");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.kind).toBe("staged");
  });

  test("unstageImport drops the local chip", async () => {
    const result = await useImportsStore.getState().attachImport("draft:current", {
      taskId: "draft:current",
      type: "file_folder",
      label: "src",
      payload: { files: [] },
      sizeBytes: 0,
    });
    const localId = result?.id as string;

    useImportsStore.getState().unstageImport("draft:current", localId);

    expect(useImportsStore.getState().chipsForKey("draft:current")).toEqual([]);
  });
});

describe("commitStagedImports", () => {
  test("posts each staged import to the new task and replaces with real rows", async () => {
    // Stage two imports under the draft key. Both `project` type — that's
    // the original intent of this test (commit fan-out + taskId rewrite).
    // PR2 D5 split the file_folder commit path into a separate flow that
    // requires File handles in the sidecar map; use that flow's dedicated
    // tests for file_folder.
    await useImportsStore.getState().attachImport("draft:recents", {
      taskId: "draft:recents",
      type: "project",
      label: "Acme",
      payload: { project_id: "p-1" },
    });
    await useImportsStore.getState().attachImport("draft:recents", {
      taskId: "draft:recents",
      type: "project",
      label: "Beta",
      payload: { project_id: "p-2" },
    });
    expect(useImportsStore.getState().chipsForKey("draft:recents")).toHaveLength(2);

    const realRows = [makeRow({ id: "real-a" }), makeRow({ id: "real-b" })];
    mockCreateImport.mockResolvedValueOnce(realRows[0]).mockResolvedValueOnce(realRows[1]);

    const counts = await useImportsStore.getState().commitStagedImports("draft:recents", "task-real");

    expect(counts).toEqual({ committed: 2, failed: 0 });
    expect(mockCreateImport).toHaveBeenCalledTimes(2);
    // POST body's taskId should be the real task — staged inputs were
    // built with the draft key so commit must rewrite it.
    const firstCall = mockCreateImport.mock.calls[0]?.[0] as { taskId: string };
    expect(firstCall.taskId).toBe("task-real");

    const chips = useImportsStore.getState().chipsForKey("task-real");
    expect(chips).toHaveLength(2);
    expect(chips.every((c) => c.kind === "real")).toBe(true);
    // Draft bucket is cleared.
    expect(useImportsStore.getState().chipsForKey("draft:recents")).toEqual([]);
  });

  test("failed staged moves under destination key for retry visibility (no silent loss)", async () => {
    await useImportsStore.getState().attachImport("draft:recents", {
      taskId: "draft:recents",
      type: "project",
      label: "ok",
      payload: {},
    });
    await useImportsStore.getState().attachImport("draft:recents", {
      taskId: "draft:recents",
      type: "project",
      label: "fails",
      payload: {},
    });

    mockCreateImport.mockResolvedValueOnce(makeRow({ id: "ok" })).mockRejectedValueOnce(new Error("nope"));

    const counts = await useImportsStore.getState().commitStagedImports("draft:recents", "task-real");
    expect(counts).toEqual({ committed: 1, failed: 1 });

    const chips = useImportsStore.getState().chipsForKey("task-real");
    expect(chips).toHaveLength(2);
    const real = chips.filter((c) => c.kind === "real");
    const staged = chips.filter((c) => c.kind === "staged");
    expect(real).toHaveLength(1);
    expect(staged).toHaveLength(1);
  });

  test("no-op when no staged imports under fromKey", async () => {
    const counts = await useImportsStore.getState().commitStagedImports("draft:never-staged", "task-real");
    expect(counts).toEqual({ committed: 0, failed: 0 });
    expect(mockCreateImport).not.toHaveBeenCalled();
  });

  test("file_folder partial upload counts as failed in the post-commit signal (Codex review #2)", async () => {
    // Stage a file_folder chip so `commitStagedImports` drives the
    // 3-phase upload. Two files, one upload throws → uploadCodeFolderBytes
    // returns `failedFiles.length === 1`, which previously was ignored:
    // commit returned { committed:1, failed:0 } and the post-commit guard
    // let generation start with missing reference files.
    const f1 = new File(["one"], "a.txt", { type: "text/plain" });
    const f2 = new File(["two"], "b.txt", { type: "text/plain" });
    useImportsStore.getState().stageCodeFolder(
      "draft:recents",
      {
        taskId: "draft:recents",
        type: "file_folder",
        label: "evil-folder",
        payload: {
          files: [
            { path: "a.txt", size: 3 },
            { path: "b.txt", size: 3 },
          ],
        },
      },
      [f1, f2],
    );

    mockCreateImport.mockResolvedValueOnce({ id: "imp-cf", taskId: "task-real", type: "file_folder" });
    // First file succeeds, second fails.
    mockUploadImportFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("boom"));

    const counts = await useImportsStore.getState().commitStagedImports("draft:recents", "task-real");
    // Row may have landed `ready` or `failed` server-side, but the
    // post-commit guard MUST see `failed >= 1` so the post-commit
    // policy can warn or block instead of silently shipping a
    // half-uploaded folder into the run.
    expect(counts.failed).toBeGreaterThanOrEqual(1);
    // Partial-upload chip must NOT count as committed: AGENTS.md § Git, review, and completion 🩹.
    // The post-commit guard would otherwise treat `committed:1, failed:1`
    // as "warn + send" (Codex review 6, 2026-05-06).
    expect(counts.committed).toBe(0);
  });

  test("server-settled status='failed' does not count as committed (Codex review 6)", async () => {
    // Single file_folder chip with all bytes uploaded successfully, but
    // /complete demoted the row to `failed` (e.g. manifest-vs-disk size
    // mismatch detected after `1c5785bb`). With one staged folder and
    // server settling it as failed, the store MUST return committed=0
    // so `decidePostCommitImportGuard` blocks the run.
    const f1 = new File(["one"], "a.txt", { type: "text/plain" });
    useImportsStore.getState().stageCodeFolder(
      "draft:recents",
      {
        taskId: "draft:recents",
        type: "file_folder",
        label: "demoted-folder",
        payload: { files: [{ path: "a.txt", size: 3 }] },
      },
      [f1],
    );

    mockCreateImport.mockResolvedValueOnce({
      id: "imp-demoted",
      taskId: "task-real",
      type: "file_folder",
      status: "pending",
    });
    // All client-side bytes uploaded fine.
    mockUploadImportFile.mockResolvedValueOnce(undefined);
    mockCompleteImportUpload.mockResolvedValueOnce({ ok: false, status: "failed" });
    // Server-side refresh reports the row as failed — authoritative.
    mockListImports.mockResolvedValueOnce([
      makeRow({ id: "imp-demoted", taskId: "task-real", type: "file_folder", status: "failed" }),
    ]);

    const counts = await useImportsStore.getState().commitStagedImports("draft:recents", "task-real");
    expect(counts).toEqual({ committed: 0, failed: 1 });
  });

  test("re-keys real imports already living under the draft key", async () => {
    // Edge case: a real import was somehow loaded into the draft bucket.
    // commitStagedImports should still move it to the destination.
    useImportsStore.setState({
      importsByKey: { "draft:recents": [makeRow({ id: "pre-existing" })] },
      stagedByKey: {},
      inFlight: {},
    });

    const counts = await useImportsStore.getState().commitStagedImports("draft:recents", "task-real");
    expect(counts).toEqual({ committed: 0, failed: 0 });
    const chips = useImportsStore.getState().chipsForKey("task-real");
    expect(chips).toHaveLength(1);
    expect(useImportsStore.getState().chipsForKey("draft:recents")).toEqual([]);
  });
});

describe("removeImport — server-side delete with rollback", () => {
  test("optimistically removes chip then resolves with DELETE", async () => {
    const row = makeRow({ id: "imp-1" });
    useImportsStore.setState({ importsByKey: { "task-1": [row] }, stagedByKey: {}, inFlight: {} });
    mockDeleteImport.mockResolvedValueOnce(undefined);

    await useImportsStore.getState().removeImport("task-1", "imp-1");

    expect(useImportsStore.getState().chipsForKey("task-1")).toEqual([]);
    expect(mockDeleteImport).toHaveBeenCalledTimes(1);
  });

  test("restores chip on DELETE failure (no silent loss)", async () => {
    const row = makeRow({ id: "imp-2" });
    useImportsStore.setState({ importsByKey: { "task-1": [row] }, stagedByKey: {}, inFlight: {} });
    mockDeleteImport.mockRejectedValueOnce(new Error("network down"));

    await useImportsStore.getState().removeImport("task-1", "imp-2");

    const chips = useImportsStore.getState().chipsForKey("task-1");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.kind).toBe("real");
  });
});

describe("loadImports", () => {
  test("hydrates the bucket for the given task", async () => {
    const rows = [makeRow({ id: "a" }), makeRow({ id: "b" })];
    mockListImports.mockResolvedValueOnce(rows);

    await useImportsStore.getState().loadImports("task-7");
    const chips = useImportsStore.getState().chipsForKey("task-7");
    expect(chips.map((c) => c.kind)).toEqual(["real", "real"]);
  });

  test("logs a toast on failure but doesn't throw", async () => {
    mockListImports.mockRejectedValueOnce(new Error("boom"));
    await useImportsStore.getState().loadImports("task-9");
    expect(useImportsStore.getState().chipsForKey("task-9")).toEqual([]);
  });
});

describe("clearKey", () => {
  test("removes both real and staged buckets for a key", async () => {
    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow()] },
      stagedByKey: {
        "task-1": [{ localId: "l1", input: { taskId: "task-1", type: "project", label: "x", payload: {} } }],
      },
      inFlight: {},
    });
    useImportsStore.getState().clearKey("task-1");
    expect(useImportsStore.getState().chipsForKey("task-1")).toEqual([]);
  });
});

// ── Fix-A.4 — getBlockingChipState ────────────────────────────────

describe("getBlockingChipState", () => {
  function withStatus(o: { id: string; status: ImportRow["status"] }): ImportRow {
    return makeRow({ id: o.id, status: o.status, statusMessage: null });
  }

  test("empty key returns all zeros", () => {
    const s = useImportsStore.getState().getBlockingChipState("nonexistent-key");
    expect(s).toEqual({ pending: 0, failed: 0, staged: 0, total: 0 });
  });

  test("counts pending, failed, staged independently", () => {
    useImportsStore.setState({
      importsByKey: {
        "task-1": [
          withStatus({ id: "ready-1", status: "ready" }),
          withStatus({ id: "ready-2", status: "ready" }),
          withStatus({ id: "pend-1", status: "pending" }),
          withStatus({ id: "fail-1", status: "failed" }),
          withStatus({ id: "fail-2", status: "failed" }),
        ],
      },
      stagedByKey: {
        "task-1": [
          { localId: "s1", input: { taskId: "task-1", type: "file_folder", label: "draft", payload: {} } },
          { localId: "s2", input: { taskId: "task-1", type: "project", label: "draft2", payload: {} } },
        ],
      },
      inFlight: {},
    });

    const s = useImportsStore.getState().getBlockingChipState("task-1");
    expect(s).toEqual({ pending: 1, failed: 2, staged: 2, total: 7 });
  });

  test("ready-only chips → no pending or failed, total tracks rows", () => {
    useImportsStore.setState({
      importsByKey: {
        "task-1": [withStatus({ id: "r", status: "ready" })],
      },
      stagedByKey: {},
      inFlight: {},
    });
    expect(useImportsStore.getState().getBlockingChipState("task-1")).toEqual({
      pending: 0,
      failed: 0,
      staged: 0,
      total: 1,
    });
  });

  test("staged-only (draft pre-task) → staged count, no pending/failed", () => {
    useImportsStore.setState({
      importsByKey: {},
      stagedByKey: {
        "draft:recents": [
          { localId: "s1", input: { taskId: "draft:recents", type: "project", label: "x", payload: {} } },
        ],
      },
      inFlight: {},
    });
    expect(useImportsStore.getState().getBlockingChipState("draft:recents")).toEqual({
      pending: 0,
      failed: 0,
      staged: 1,
      total: 1,
    });
  });
});
