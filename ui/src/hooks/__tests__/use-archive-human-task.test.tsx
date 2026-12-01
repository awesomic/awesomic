// Relative imports, like the sibling hook tests: bun's `@/*` alias is unreliable for mocked modules.
import { afterEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as humanTaskModule from "../../api/human-task";

let archiveFails = false;
const archiveHumanTask = mock(async (_taskId: string) => {
  if (archiveFails) throw new Error("Marketplace refused");
});
const unarchiveHumanTask = mock(async (_taskId: string) => undefined);
type UndoAction = { label: string; onClick: () => void };
const toastSuccess = mock((_message: string, _options: { action: UndoAction }) => undefined);
const toastError = mock((_message: string) => undefined);
mock.module("../../api/human-task", () => ({ ...humanTaskModule, archiveHumanTask, unarchiveHumanTask }));
const realSonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...realSonner,
  toast: { ...realSonner.toast, success: toastSuccess, error: toastError },
}));

const announceHomeBoardStale = mock(() => undefined);
mock.module("../../lib/home-board-stale", () => ({
  HOME_BOARD_STALE_EVENT: "home-board-stale",
  announceHomeBoardStale,
}));

const { useArchiveHumanTask } = await import("../use-archive-human-task");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: string[] = [];
let root: Root | null = null;
let archive: ((task: { id: string; title: string }) => void) | null = null;

function Probe() {
  archive = useArchiveHumanTask({
    onArchiving: (id) => calls.push(`archiving:${id}`),
    onArchived: (id) => calls.push(`archived:${id}`),
    onRestore: (id) => calls.push(`restore:${id}`),
  }).archive;
  return null;
}

async function mount() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id=root></div></body></html>");
  Object.assign(globalThis, { document, window });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
}

const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  archiveFails = false;
  calls.length = 0;
  for (const fn of [archiveHumanTask, unarchiveHumanTask, toastSuccess, toastError, announceHomeBoardStale])
    fn.mockClear();
});

describe("useArchiveHumanTask", () => {
  test("archives, then Undo restores and refreshes My tasks even after the page that archived has unmounted", async () => {
    await mount();
    await act(async () => archive?.({ id: "t1", title: "Logo" }));
    await flush();
    expect(calls).toEqual(["archiving:t1", "archived:t1"]);
    const undo = toastSuccess.mock.calls[0]?.[1].action;
    expect(undo?.label).toBe("Undo");

    await act(async () => root?.unmount());
    root = null;
    await act(async () => undo?.onClick());
    await flush();
    expect(unarchiveHumanTask).toHaveBeenCalledWith("t1");
    expect(calls).toEqual(["archiving:t1", "archived:t1", "restore:t1"]);
    // An open board reads itself again at once instead of at its next poll.
    expect(announceHomeBoardStale).toHaveBeenCalledTimes(1);
  });

  test("a refused archive shows the card again and says so", async () => {
    archiveFails = true;
    await mount();
    await act(async () => archive?.({ id: "t1", title: "Logo" }));
    await flush();
    expect(calls).toEqual(["archiving:t1", "restore:t1"]);
    expect(toastError).toHaveBeenCalledWith("Couldn't archive the task. Try again.");
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
