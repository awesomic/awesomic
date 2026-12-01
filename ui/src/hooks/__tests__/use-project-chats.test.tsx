import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import * as projectsApi from "../../api/projects";
import type { ServerTask } from "../../api/types";
import { serverTaskToTask } from "../../lib/server-task-to-task";
import { useChatPinsStore } from "../../stores/chat-pins-store";
import { useTaskStore } from "../../stores/task-store";
import { useProjectChats } from "../use-project-chats";

const originalState = useTaskStore.getState();

function serverChat(id: string, teamId: string, title: string): ServerTask {
  return {
    id,
    title,
    brief: "",
    status: "draft",
    createdAt: "2026-10-05T16:00:00.000Z",
    updatedAt: "2026-10-05T16:00:00.000Z",
    teamId,
    createdBy: "talent",
    projectId: "shared",
  } as unknown as ServerTask;
}

async function chatsFor(projectId: string | null) {
  let result!: ReturnType<typeof useProjectChats>;
  function Probe() {
    result = useProjectChats(projectId);
    return null;
  }
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<Probe />));
  await act(async () => root.unmount());
  return result;
}

afterEach(() => {
  useTaskStore.setState(originalState, true);
  useChatPinsStore.getState().reset();
});

describe("useProjectChats", () => {
  test("lists a shared project's chats that the viewer's team list does not carry", async () => {
    const listProjectTasks = spyOn(projectsApi, "listProjectTasks").mockResolvedValue([
      serverChat("talent-chat", "client-team", "Talent chat"),
    ]);
    useTaskStore.setState({ tasks: [] });
    try {
      const chats = await chatsFor("shared");
      expect(chats.settled).toBe(true);
      expect(chats.tasks.map((task) => task.title)).toEqual(["Talent chat"]);
      expect(listProjectTasks).toHaveBeenCalledWith("shared");
    } finally {
      listProjectTasks.mockRestore();
    }
  });

  test("keeps the live store copy of a chat both lists hold", async () => {
    const listProjectTasks = spyOn(projectsApi, "listProjectTasks").mockResolvedValue([
      serverChat("own-chat", "client-team", "Stale title"),
    ]);
    useTaskStore.setState({ tasks: [{ ...serverTaskToTask(serverChat("own-chat", "client-team", "Renamed")) }] });
    try {
      expect((await chatsFor("shared")).tasks.map((task) => task.title)).toEqual(["Renamed"]);
    } finally {
      listProjectTasks.mockRestore();
    }
  });

  test("settles with the store's chats when the project list cannot be read", async () => {
    const listProjectTasks = spyOn(projectsApi, "listProjectTasks").mockRejectedValue(new Error("offline"));
    useTaskStore.setState({ tasks: [serverTaskToTask(serverChat("own-chat", "client-team", "Mine"))] });
    try {
      const chats = await chatsFor("shared");
      expect(chats.settled).toBe(true);
      expect(chats.tasks.map((task) => task.title)).toEqual(["Mine"]);
    } finally {
      listProjectTasks.mockRestore();
    }
  });

  test("puts the viewer's starred chats first, and a star toggled here wins until a newer list", async () => {
    const older = { ...serverChat("older", "team", "Older"), updatedAt: "2026-10-01T00:00:00.000Z", pinned: true };
    const newer = { ...serverChat("newer", "team", "Newer"), updatedAt: "2026-10-05T00:00:00.000Z", pinned: false };
    const listProjectTasks = spyOn(projectsApi, "listProjectTasks").mockResolvedValue([
      { ...older, createdAt: "2026-10-01T00:00:00.000Z" },
      newer,
    ] as ServerTask[]);
    useTaskStore.setState({ tasks: [] });
    try {
      const loaded = await chatsFor("shared");
      expect(loaded.tasks.map((task) => [task.id, task.pinned])).toEqual([
        ["older", true],
        ["newer", false],
      ]);

      const pending = Number.POSITIVE_INFINITY;
      useChatPinsStore.setState({
        overrides: { older: { pinned: false, settledAt: pending }, newer: { pinned: true, settledAt: pending } },
      });
      const toggled = await chatsFor("shared");
      expect(toggled.tasks.map((task) => [task.id, task.pinned])).toEqual([
        ["newer", true],
        ["older", false],
      ]);

      // A list requested after the toggles settled is newer than them: a star
      // changed on another device since then shows here.
      useChatPinsStore.setState({
        overrides: { older: { pinned: false, settledAt: 0 }, newer: { pinned: true, settledAt: 0 } },
      });
      const reloaded = await chatsFor("shared");
      expect(reloaded.tasks.map((task) => [task.id, task.pinned])).toEqual([
        ["older", true],
        ["newer", false],
      ]);
    } finally {
      listProjectTasks.mockRestore();
    }
  });
});
