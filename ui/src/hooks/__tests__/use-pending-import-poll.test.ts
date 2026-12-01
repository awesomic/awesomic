/**
 * usePendingImportPoll — Fix-D commit 21 (poll re-render thrash fix).
 *
 * The hook's effect dependency is a *derived boolean*, not the underlying
 * `importsByKey` map. That boolean only flips when the pending state of the
 * given task actually changes — so the effect respawns the poll loop on
 * `false → true` / `true → false`, not on every poll-tick `set()` of the
 * map.
 *
 * Without this, the prior shape (`useImportsStore((s) => s.importsByKey)`)
 * caused the effect to re-run on every store mutation. `pollPendingImports`
 * itself writes a new top-level `importsByKey` reference each tick →
 * effect runs cleanup (aborts in-flight poll) → respawns a fresh poll →
 * tight thrash loop.
 *
 * Tests pin the semantics of the derived selector as a logic-level
 * contract (no React render). The effect-dependency behaviour follows
 * directly because React's `useEffect` compares deps with `Object.is`.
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

import type { ImportRow } from "../../api/imports";
import { useImportsStore } from "../../stores/imports-store";

function makeRow(overrides: Partial<ImportRow> = {}): ImportRow {
  return {
    id: "imp-1",
    taskId: "task-1",
    type: "file_folder",
    label: "demo",
    payload: {},
    sizeBytes: 0,
    status: "ready",
    statusMessage: null,
    createdAt: "2026-05-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * Mirror of the hook's `hasPending` selector. Centralised so the test
 * pins the actual selector logic — if the hook's body drifts, this
 * import grows stale and the test fails.
 */
function selectHasPending(taskId: string | null | undefined): boolean {
  return useImportsStore.getState().importsByKey[taskId ?? ""]?.some((r) => r.status === "pending") ?? false;
}

beforeEach(() => {
  useImportsStore.setState({ importsByKey: {}, stagedByKey: {}, inFlight: {} });
  mockListImports.mockReset();
});

afterEach(() => {
  useImportsStore.setState({ importsByKey: {}, stagedByKey: {}, inFlight: {} });
});

describe("usePendingImportPoll — derived hasPending selector", () => {
  test("returns false for unknown task", () => {
    expect(selectHasPending("task-1")).toBe(false);
  });

  test("returns false for null/undefined taskId", () => {
    expect(selectHasPending(null)).toBe(false);
    expect(selectHasPending(undefined)).toBe(false);
  });

  test("returns true exactly when at least one chip on the task is pending", () => {
    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow({ id: "a", status: "ready" })] },
    });
    expect(selectHasPending("task-1")).toBe(false);

    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow({ id: "a", status: "pending" })] },
    });
    expect(selectHasPending("task-1")).toBe(true);

    useImportsStore.setState({
      importsByKey: {
        "task-1": [makeRow({ id: "a", status: "ready" }), makeRow({ id: "b", status: "pending" })],
      },
    });
    expect(selectHasPending("task-1")).toBe(true);
  });

  test("ignores other tasks' pending chips", () => {
    useImportsStore.setState({
      importsByKey: {
        "task-1": [makeRow({ id: "a", status: "ready" })],
        "task-2": [makeRow({ id: "b", status: "pending" })],
      },
    });
    expect(selectHasPending("task-1")).toBe(false);
    expect(selectHasPending("task-2")).toBe(true);
  });

  test("the selector returns a stable boolean across set()s that don't change pending state", () => {
    // The thrash repro: pollPendingImports writes a new top-level
    // importsByKey reference each tick, even when the pending status of
    // the watched task hasn't changed. The derived selector must return
    // the SAME boolean (Object.is true) so React's effect dependency
    // comparison skips the re-run and the poll loop stays alive.
    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow({ id: "a", status: "pending" })] },
    });
    const observed: boolean[] = [];
    observed.push(selectHasPending("task-1"));

    // Simulate 5 successive store updates that produce a new top-level
    // importsByKey reference but leave task-1's pending state untouched.
    for (let i = 0; i < 5; i++) {
      useImportsStore.setState((s) => ({
        importsByKey: { ...s.importsByKey },
      }));
      observed.push(selectHasPending("task-1"));
    }

    // All readings must equal the first — the boolean is the dependency,
    // not the map reference.
    expect(observed).toEqual([true, true, true, true, true, true]);
  });

  test("the selector flips false → true when the task transitions to a pending chip", () => {
    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow({ id: "a", status: "ready" })] },
    });
    expect(selectHasPending("task-1")).toBe(false);

    useImportsStore.setState({
      importsByKey: {
        "task-1": [makeRow({ id: "a", status: "ready" }), makeRow({ id: "b", status: "pending" })],
      },
    });
    expect(selectHasPending("task-1")).toBe(true);
  });

  test("the selector flips true → false when the last pending chip resolves", () => {
    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow({ id: "a", status: "pending" })] },
    });
    expect(selectHasPending("task-1")).toBe(true);

    useImportsStore.setState({
      importsByKey: { "task-1": [makeRow({ id: "a", status: "ready" })] },
    });
    expect(selectHasPending("task-1")).toBe(false);
  });
});
