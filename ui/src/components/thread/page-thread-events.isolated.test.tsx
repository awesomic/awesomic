import { expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { RunSummary } from "../../api/chat-v1-types";

let listener: (event: { type: string; payload: { task_id: string; rev: number } }) => void = () => {};
const requests: string[] = [];
mock.module("../../hooks/useProjectEvents", () => ({
  useProjectEvents: (_id: string, next: typeof listener) => {
    listener = next;
  },
}));
mock.module("../../stores/auth-store", () => ({ useAuthStore: () => 1 }));
mock.module("../../api/chat-agent", () => ({
  getRunSummary: async (id: string) => {
    requests.push(id);
    return null;
  },
}));
const { usePageThreadEvents } = await import("./use-page-thread-events");
test("new thread invalidates parent once per revision without fetching foreign summary", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  let invalidations = 0;
  function Harness() {
    usePageThreadEvents("project", [{ taskId: "known", rev: 1 } as RunSummary], null, () => invalidations++);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness />));
  await act(async () => {
    listener({ type: "thread_summary", payload: { task_id: "new", rev: 1 } });
    listener({ type: "thread_summary", payload: { task_id: "new", rev: 1 } });
  });
  expect(invalidations).toBe(1);
  expect(requests).toEqual([]);
  await act(async () => {
    listener({ type: "thread_summary", payload: { task_id: "known", rev: 2 } });
  });
  expect(requests).toEqual(["known"]);
  await act(async () => root.unmount());
});
