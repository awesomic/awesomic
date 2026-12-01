/**
 * Regression coverage for `use-agent-task-resolution.ts`, extracted from
 * `AgentV2Page.tsx` so that page (already past the AGENTS.md large-file
 * threshold) does not grow a new state machine inline.
 *
 * The load-bearing behaviour is the 404-vs-transient split. A definitive 404
 * means the task is gone and the caller may render a terminal not-found view;
 * ANY other failure must stay retryable, because a flaky connection is not
 * "gone" and must never render not-found.
 */
// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError } from "../../api/client";
import type { TaskDetail } from "../../api/tasks";
import * as tasksModule from "../../api/tasks";

const fetchTaskDetail = mock(async (_taskId: string): Promise<TaskDetail> => {
  throw new Error("fetchTaskDetail not mocked for this call");
});
const realTasksModule = { ...tasksModule };
mock.module("../../api/tasks", () => ({ ...realTasksModule, fetchTaskDetail }));

const { useAgentTaskResolution } = await import("../use-agent-task-resolution");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

function setupDom(): void {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
}

interface Observed {
  directTaskDetail: TaskDetail | null;
  taskConfirmedAbsent: boolean;
  taskLookupSettled: boolean;
}

const latest: { value: Observed | null } = { value: null };

function Probe({ taskId, taskInStore }: { taskId: string; taskInStore: unknown }) {
  latest.value = useAgentTaskResolution(taskId, taskInStore);
  return null;
}

async function render(taskId: string, taskInStore: unknown): Promise<void> {
  await act(async () => {
    mountedRoot?.render(<Probe taskId={taskId} taskInStore={taskInStore} />);
  });
  // let the fetch promise settle
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  latest.value = null;
  fetchTaskDetail.mockReset();
  setupDom();
});

afterEach(() => {
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("useAgentTaskResolution", () => {
  test("a task already in the store is never fetched", async () => {
    await render("11111111-1111-4111-8111-111111111111", { id: "t1" });
    expect(fetchTaskDetail).not.toHaveBeenCalled();
    expect(latest.value?.taskConfirmedAbsent).toBe(false);
  });

  test("a malformed id is answered locally, with no request at all", async () => {
    // The API returns 400 (not 404) for a malformed id, and a 400 can never
    // become valid. Verified against the real API: valid-but-missing -> 404,
    // trailing-typo -> 400. Before this guard the page waited forever.
    await render("00000000-0000-4000-8000-00000000099x", null);

    expect(fetchTaskDetail).not.toHaveBeenCalled();
    expect(latest.value?.taskConfirmedAbsent).toBe(true);
    expect(latest.value?.directTaskDetail).toBeNull();
  });

  test("an empty id is treated the same way", async () => {
    await render("", null);
    expect(fetchTaskDetail).not.toHaveBeenCalled();
    expect(latest.value?.taskConfirmedAbsent).toBe(true);
  });

  test("a definitive 404 confirms absence, with exactly one request", async () => {
    fetchTaskDetail.mockImplementation(async () => {
      throw new ApiError({ status: 404 });
    });

    await render("22222222-2222-4222-8222-222222222222", null);

    expect(latest.value?.taskConfirmedAbsent).toBe(true);
    expect(latest.value?.directTaskDetail).toBeNull();
    // The production bug was an unbounded refetch loop: one definitive answer
    // must mean exactly one request.
    expect(fetchTaskDetail).toHaveBeenCalledTimes(1);
  });

  test("a transient network failure stays retryable and never confirms absence", async () => {
    fetchTaskDetail.mockImplementation(async () => {
      throw new Error("network down");
    });

    await render("33333333-3333-4333-8333-333333333333", null);

    // The assertion that matters: a flaky connection is not "gone".
    expect(latest.value?.taskConfirmedAbsent).toBe(false);
    expect(latest.value?.directTaskDetail).toBeNull();
  });

  test("a 500 is transient too, not absence", async () => {
    fetchTaskDetail.mockImplementation(async () => {
      throw new ApiError({ status: 500 });
    });

    await render("44444444-4444-4444-8444-444444444444", null);

    expect(latest.value?.taskConfirmedAbsent).toBe(false);
    // Settled without metadata, so a caller waiting on it stops waiting (no skeleton forever).
    expect(latest.value?.taskLookupSettled).toBe(true);
  });

  test("the lookup is unsettled while the fetch is in flight, settled once it answers", async () => {
    let resolveFetch: (detail: TaskDetail) => void = () => {};
    fetchTaskDetail.mockImplementation(
      () =>
        new Promise<TaskDetail>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    await render("55555555-5555-4555-8555-555555555555", null);
    expect(latest.value?.taskLookupSettled).toBe(false);
    await act(async () => {
      resolveFetch({ id: "t5" } as unknown as TaskDetail);
      await Promise.resolve();
    });
    expect(latest.value?.taskLookupSettled).toBe(true);
    expect(latest.value?.directTaskDetail).not.toBeNull();
  });

  test("a task in the store is settled at once", async () => {
    await render("66666666-6666-4666-8666-666666666666", { id: "t6" });
    expect(latest.value?.taskLookupSettled).toBe(true);
  });

  test("a successful hydration exposes the detail and confirms nothing absent", async () => {
    fetchTaskDetail.mockImplementation(async () => ({ id: "t9" }) as unknown as TaskDetail);

    await render("99999999-9999-4999-8999-999999999999", null);

    expect(latest.value?.directTaskDetail).not.toBeNull();
    expect(latest.value?.taskConfirmedAbsent).toBe(false);
  });
});
