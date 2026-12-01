// A teammate's open project Files page refreshes live on `project_file_ready`.
// Relative imports: bun test's `@/*` alias resolution is unreliable next to mocked modules.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useFoldersStore } from "../../stores/folders-store";
import { useProjectComputerStore } from "../../stores/project-computer-store";
import type { ProjectEventEnvelope } from "../useProjectEvents";
import * as projectEventsModule from "../useProjectEvents";

const subscriptions: Array<{ projectId: string | null | undefined; enabled: boolean | undefined }> = [];
let onProjectEvent: ((envelope: ProjectEventEnvelope) => void) | null = null;
mock.module("../useProjectEvents", () => ({
  ...projectEventsModule,
  useProjectEvents: (
    projectId: string | null | undefined,
    onEvent: (envelope: ProjectEventEnvelope) => void,
    enabled?: boolean,
  ) => {
    subscriptions.push({ projectId, enabled });
    onProjectEvent = onEvent;
  },
}));

const { PROJECT_FILES_LIVE_REFRESH_DEBOUNCE_MS, useProjectFilesLiveRefresh } = await import(
  "../use-project-files-live-refresh"
);

/** Wait out the trailing debounce window. */
async function settle(): Promise<void> {
  await act(async () => {
    await Bun.sleep(PROJECT_FILES_LIVE_REFRESH_DEBOUNCE_MS + 50);
  });
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = "00000000-0000-4000-8000-000000000000";
const TEAMMATE_TASK_ID = "11111111-1111-4111-8111-111111111111";
const TEAMMATE_SESSION_ID = "22222222-2222-4222-8222-222222222222";

let root: Root | null = null;
let fileRefreshes = 0;
let folderFetches: string[] = [];
const refreshFiles = async () => {
  fileRefreshes++;
};

function Probe({ projectId }: { projectId: string | null }) {
  useProjectFilesLiveRefresh(projectId, refreshFiles);
  return null;
}

async function render(projectId: string | null): Promise<void> {
  await act(async () => {
    root?.render(<Probe projectId={projectId} />);
  });
}

function fileReady(paths: string[] = ["c.html"]): ProjectEventEnvelope {
  return {
    type: "project_file_ready",
    payload: { task_id: TEAMMATE_TASK_ID, session_id: TEAMMATE_SESSION_ID, paths },
    ts: "2026-10-02T00:00:00.000Z",
  };
}

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  subscriptions.length = 0;
  onProjectEvent = null;
  fileRefreshes = 0;
  folderFetches = [];
  useFoldersStore.setState({
    fetchFolders: async (projectId: string) => {
      folderFetches.push(projectId);
    },
  } as Partial<ReturnType<typeof useFoldersStore.getState>> as never);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("useProjectFilesLiveRefresh", () => {
  test("a teammate's file-ready event refreshes the files and the folder tree without a reload", async () => {
    await render(PROJECT_ID);
    expect(subscriptions.at(-1)).toEqual({ projectId: PROJECT_ID, enabled: true });

    await act(async () => onProjectEvent?.(fileReady()));
    await settle();

    expect(fileRefreshes).toBe(1);
    expect(folderFetches).toEqual([PROJECT_ID]);
  });

  test("a burst of file-ready events becomes one trailing refetch", async () => {
    await render(PROJECT_ID);

    await act(async () => {
      for (let i = 0; i < 5; i++) onProjectEvent?.(fileReady([`page-${i}.html`]));
    });
    expect(fileRefreshes).toBe(0);
    await settle();

    expect(fileRefreshes).toBe(1);
    expect(folderFetches).toEqual([PROJECT_ID]);
  });

  test("leaving the page drops a refetch still waiting for its window", async () => {
    await render(PROJECT_ID);
    await act(async () => onProjectEvent?.(fileReady()));
    await act(async () => root?.unmount());
    root = null;
    await settle();

    expect(fileRefreshes).toBe(0);
  });

  test("the project computer's status reaches the store the upload tray and save button read", async () => {
    await render(PROJECT_ID);
    await act(async () =>
      onProjectEvent?.({ type: "project_computer_status", payload: { status: "starting" }, ts: "now" }),
    );
    expect(useProjectComputerStore.getState().statuses[PROJECT_ID]).toBe("starting");
    useProjectComputerStore.getState().reset();
  });

  test("other project events and malformed file-ready events refresh nothing", async () => {
    await render(PROJECT_ID);

    await act(async () => {
      onProjectEvent?.({ type: "comment", payload: { task_id: TEAMMATE_TASK_ID }, ts: "2026-10-02T00:00:00.000Z" });
      onProjectEvent?.(fileReady(["../escape.html"]));
      onProjectEvent?.({ ...fileReady(), payload: { paths: ["c.html"] } });
    });

    await settle();

    expect(fileRefreshes).toBe(0);
    expect(folderFetches).toEqual([]);
  });

  test("without a project it does not subscribe", async () => {
    await render(null);
    expect(subscriptions.at(-1)).toEqual({ projectId: null, enabled: false });
  });
});
