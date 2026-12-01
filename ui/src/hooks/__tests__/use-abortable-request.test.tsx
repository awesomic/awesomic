import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type AbortableRequest, useAbortableRequest } from "../use-abortable-request";

/** One live request at a time (#4710): a newer request, another key, or leaving the page aborts the one left behind. */

let root: Root | null = null;
const latest: { requests: AbortableRequest | null } = { requests: null };

function Probe({ resetKey }: { resetKey: string }) {
  latest.requests = useAbortableRequest(resetKey);
  return null;
}

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  latest.requests = null;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

async function render(resetKey: string): Promise<void> {
  await act(async () => root?.render(<Probe resetKey={resetKey} />));
}

test("a newer request aborts the one before it, and the live one stays open", async () => {
  await render("task-1");
  const first = latest.requests?.begin();
  const second = latest.requests?.begin();
  expect(first?.aborted).toBe(true);
  expect(second?.aborted).toBe(false);
  expect(latest.requests?.signal()).toBe(second);
});

test("moving to another key aborts the live request; the same key keeps it", async () => {
  await render("task-1");
  const live = latest.requests?.begin();
  await render("task-1");
  expect(live?.aborted).toBe(false);
  await render("task-2");
  expect(live?.aborted).toBe(true);
  expect(latest.requests?.signal()).toBeUndefined();
});

test("leaving the page aborts the live request", async () => {
  await render("task-1");
  const live = latest.requests?.begin();
  await act(async () => root?.unmount());
  root = null;
  expect(live?.aborted).toBe(true);
});
