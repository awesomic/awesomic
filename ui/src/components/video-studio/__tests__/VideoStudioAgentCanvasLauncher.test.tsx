import { afterAll, afterEach, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as realRouter from "react-router-dom";
import * as realSonner from "sonner";
import * as realVideoStudioApi from "../../../api/video-studio";
import * as realVideoStudioStore from "../../../stores/video-studio-store";

// Snapshot the real modules before mock.module() replaces them: Bun's
// mock.module() is process-global with no per-file teardown, so afterAll must
// reinstall the originals or these stubs leak into sibling component tests
// (they corrupted VideoProductionPanel.test.tsx's real store/api imports).
const realRouterModule = { ...realRouter };
const realSonnerModule = { ...realSonner };
const realVideoStudioApiModule = { ...realVideoStudioApi };
const realVideoStudioStoreModule = { ...realVideoStudioStore };

const callOrder: string[] = [];
const getOrCreateVideoAgentTask = mock(async (_videoProjectId: string) => {
  callOrder.push("get-agent-task");
  return { taskId: "task-1", created: false };
});
const flushVideoCanvas = mock(async () => {
  callOrder.push("flush-canvas");
});
const navigate = mock((_href: string, _options?: { viewTransition?: boolean }) => {});
const toastError = mock((_message: string) => {});

mock.module("../../../api/video-studio", () => ({
  getOrCreateVideoAgentTask,
}));

mock.module("../../../stores/video-studio-store", () => ({
  useVideoStudioStore: {
    getState: () => ({ projectId: "video / 2", flush: flushVideoCanvas }),
  },
}));

mock.module("react-router-dom", () => ({
  useNavigate: () => navigate,
}));

mock.module("sonner", () => ({
  toast: { error: toastError },
}));

const { VideoStudioAgentCanvasLauncher } = await import("../VideoStudioAgentCanvasLauncher");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  getOrCreateVideoAgentTask.mockClear();
  flushVideoCanvas.mockClear();
  navigate.mockClear();
  toastError.mockClear();
  callOrder.length = 0;
});

afterAll(() => {
  mock.module("../../../api/video-studio", () => realVideoStudioApiModule);
  mock.module("../../../stores/video-studio-store", () => realVideoStudioStoreModule);
  mock.module("react-router-dom", () => realRouterModule);
  mock.module("sonner", () => realSonnerModule);
});

it("reuses the project's durable chat and opens the exact project in the task-side Agent Canvas", async () => {
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);

  act(() => {
    root?.render(<VideoStudioAgentCanvasLauncher videoProjectId="video / 2" videoTitle="Summer launch" />);
  });

  const button = container.querySelector("button") as HTMLButtonElement;
  expect(button.textContent).toContain("Open Agent Canvas");
  await act(async () => button.click());

  expect(callOrder).toEqual(["flush-canvas", "get-agent-task"]);
  expect(getOrCreateVideoAgentTask).toHaveBeenCalledWith("video / 2");
  expect(navigate).toHaveBeenCalledWith("/tasks/task-1?view=video&video=video+%2F+2", { viewTransition: true });
  expect(toastError).not.toHaveBeenCalled();
});

it("stays in Studio and explains when the project's chat cannot be opened", async () => {
  getOrCreateVideoAgentTask.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);

  act(() => {
    root?.render(<VideoStudioAgentCanvasLauncher videoProjectId="video / 2" videoTitle="Summer launch" />);
  });
  await act(async () => (container.querySelector("button") as HTMLButtonElement).click());

  expect(navigate).not.toHaveBeenCalled();
  expect(toastError).toHaveBeenCalledWith("Couldn't open Agent Canvas — offline");
});

it("keeps the user in Studio when the exact canvas cannot be saved", async () => {
  flushVideoCanvas.mockImplementationOnce(async () => {
    throw new Error("conflict");
  });
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);

  act(() => {
    root?.render(<VideoStudioAgentCanvasLauncher videoProjectId="video / 2" videoTitle="Summer launch" />);
  });
  await act(async () => (container.querySelector("button") as HTMLButtonElement).click());

  expect(getOrCreateVideoAgentTask).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(toastError).toHaveBeenCalledWith(
    "Couldn't open Agent Canvas — save or reload the canvas conflict, then try again.",
  );
});
