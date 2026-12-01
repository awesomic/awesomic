// A sleeping project wakes when a Files upload or save reaches it; the worker
// says so on the project channel (`project_computer_status`) and the Files
// upload tray shows it instead of a silent "Verifying file…".
import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { UploadState } from "../../../hooks/use-file-upload";
import { parseProjectComputerStatusEvent } from "../../../hooks/useProjectEvents";
import { PROJECT_COMPUTER_STARTING_LABEL } from "../../../lib/runtime-preparation";
import {
  recordProjectComputerEvent,
  useProjectComputerStarting,
  useProjectComputerStore,
} from "../../../stores/project-computer-store";
import { FileUploadStatusPanel } from "../FileUploadStatusPanel";

const PROJECT_ID = "00000000-0000-4000-8000-000000000000";
const OTHER_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const status = (value: unknown) => ({ type: "project_computer_status", payload: { status: value }, ts: "now" });
const verifying: Record<string, UploadState> = {
  "upload-1": { status: "processing", file: new File([new Uint8Array([1])], "brief.pdf"), progress: 0.99 },
};

function Tray({ projectId }: { projectId: string }) {
  const computerStarting = useProjectComputerStarting(projectId);
  return (
    <FileUploadStatusPanel
      uploads={verifying}
      onCancel={() => {}}
      onClearDone={() => {}}
      computerStarting={computerStarting}
    />
  );
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Client render: the store is read through a live subscription, not a server snapshot. */
async function renderTray(projectId: string): Promise<string> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  const root = createRoot(container);
  await act(async () => root.render(<Tray projectId={projectId} />));
  const html = container.innerHTML;
  await act(async () => root.unmount());
  return html;
}

afterEach(() => useProjectComputerStore.getState().reset());

describe("project computer status on the Files page", () => {
  test("parses only the worker's three statuses", () => {
    expect(parseProjectComputerStatusEvent(status("starting"))).toBe("starting");
    expect(parseProjectComputerStatusEvent(status("ready"))).toBe("ready");
    expect(parseProjectComputerStatusEvent(status("failed"))).toBe("failed");
    expect(parseProjectComputerStatusEvent(status("rebooting"))).toBeNull();
    expect(parseProjectComputerStatusEvent({ ...status("starting"), type: "project_file_ready" })).toBeNull();
  });

  test("a verifying upload says the project computer is starting until it is ready", async () => {
    recordProjectComputerEvent(PROJECT_ID, status("starting"));
    const starting = await renderTray(PROJECT_ID);
    expect(starting).toContain(PROJECT_COMPUTER_STARTING_LABEL);
    expect(starting).not.toContain("Verifying file…");
    // Another project's computer says nothing about this one.
    expect(await renderTray(OTHER_PROJECT_ID)).toContain("Verifying file…");

    recordProjectComputerEvent(PROJECT_ID, status("ready"));
    const ready = await renderTray(PROJECT_ID);
    expect(ready).toContain("Verifying file…");
    expect(ready).not.toContain(PROJECT_COMPUTER_STARTING_LABEL);
  });
});
