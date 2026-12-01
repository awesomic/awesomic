import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentSessionStatus } from "../../api/agent-session";
import {
  PROJECT_CHATS_CHANGED_EVENT_TYPE,
  type ProjectEventEnvelope,
  type ProjectFileReadyEvent,
} from "../../hooks/useProjectEvents";
// Relative imports per AGENTS.md § Conditional gotchas.
import { useFoldersStore } from "../../stores/folders-store";
import { type Task, useTaskStore } from "../../stores/task-store";
import {
  type AgentV2ProjectEventsInput,
  chatRowOutlivedTurn,
  handleAgentV2ProjectEvent,
  refreshSettledChatRow,
} from "../use-agent-v2-project-events";

const PROJECT_ID = "00000000-0000-4000-8000-000000000000";
const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

function readyEnvelope(paths: string[] = ["images/a.png"]): ProjectEventEnvelope {
  return {
    type: "project_file_ready",
    payload: { task_id: TASK_ID, session_id: SESSION_ID, paths },
    ts: "2026-08-05T00:00:00.000Z",
  };
}

function harness(overrides: Partial<AgentV2ProjectEventsInput> = {}) {
  const calls = { comments: [] as string[], fileReconciles: 0, ready: [] as ProjectFileReadyEvent[] };
  const input: AgentV2ProjectEventsInput = {
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    sessionId: SESSION_ID,
    fetchComments: async (taskId) => {
      calls.comments.push(taskId);
    },
    catalogLoaded: true,
    reconcileProjectFiles: () => {
      calls.fileReconciles++;
    },
    onProjectFileReady: (ready) => {
      calls.ready.push(ready);
    },
    ...overrides,
  };
  return { calls, input };
}

let folderFetches: string[] = [];
let projectTaskFetches: string[] = [];

beforeEach(() => {
  folderFetches = [];
  projectTaskFetches = [];
  useTaskStore.setState({
    fetchProjectTasks: async (projectId: string) => {
      projectTaskFetches.push(projectId);
    },
  });
  useFoldersStore.setState({
    fetchFolders: async (projectId: string) => {
      folderFetches.push(projectId);
    },
  } as Partial<ReturnType<typeof useFoldersStore.getState>> as never);
});

describe("handleAgentV2ProjectEvent", () => {
  test("a chats-changed event re-reads this project's chats, not the whole list", () => {
    const { input } = harness();

    handleAgentV2ProjectEvent(input, { type: PROJECT_CHATS_CHANGED_EVENT_TYPE, ts: "2026-08-05T00:00:00.000Z" });

    expect(projectTaskFetches).toEqual([PROJECT_ID]);
  });

  test("a chats-changed event with no project reads nothing", () => {
    const { input } = harness({ projectId: null });

    handleAgentV2ProjectEvent(input, { type: PROJECT_CHATS_CHANGED_EVENT_TYPE, ts: "2026-08-05T00:00:00.000Z" });

    expect(projectTaskFetches).toEqual([]);
  });

  test("a matching file-ready event reconciles files AND the cached folder tree, then signals", () => {
    const { calls, input } = harness();

    handleAgentV2ProjectEvent(input, readyEnvelope());

    expect(calls.fileReconciles).toBe(1);
    expect(folderFetches).toEqual([PROJECT_ID]);
    expect(calls.ready).toEqual([{ taskId: TASK_ID, sessionId: SESSION_ID, paths: ["images/a.png"] }]);
  });

  test("a sibling-chat event reconciles files and folders without signaling this chat", () => {
    const { calls, input } = harness({ taskId: "33333333-3333-4333-8333-333333333333" });

    handleAgentV2ProjectEvent(input, readyEnvelope());

    expect(calls.fileReconciles).toBe(1);
    expect(folderFetches).toEqual([PROJECT_ID]);
    expect(calls.ready).toEqual([]);
  });

  test("a file-ready event skips the folder catalog while it is unloaded", () => {
    const { calls, input } = harness({ catalogLoaded: false });

    handleAgentV2ProjectEvent(input, readyEnvelope());

    expect(calls.fileReconciles).toBe(1);
    expect(folderFetches).toEqual([]);
    expect(calls.ready).toHaveLength(1);
  });

  test("a comment event for this task refetches comments and touches nothing else", () => {
    const { calls, input } = harness();

    handleAgentV2ProjectEvent(input, {
      type: "comment",
      payload: { task_id: TASK_ID },
      ts: "2026-08-05T00:00:00.000Z",
    });

    expect(calls.comments).toEqual([TASK_ID]);
    expect(calls.fileReconciles).toBe(0);
    expect(folderFetches).toEqual([]);
  });

  test("a malformed ready event reconciles nothing", () => {
    const { calls, input } = harness();

    handleAgentV2ProjectEvent(input, readyEnvelope(["../escape.html"]));

    expect(calls.fileReconciles).toBe(0);
    expect(folderFetches).toEqual([]);
    expect(calls.ready).toEqual([]);
  });
});

describe("chatRowOutlivedTurn", () => {
  test("a row still marked working after the turn finished, failed or was stopped has outlived it", () => {
    expect(chatRowOutlivedTurn(true, "idle")).toBe(true);
    expect(chatRowOutlivedTurn(true, "error")).toBe(true);
    expect(chatRowOutlivedTurn(true, "interrupted")).toBe(true);
  });

  test("a turn still under way, a session still loading, or a row already settled is left alone", () => {
    expect(chatRowOutlivedTurn(true, "running")).toBe(false);
    expect(chatRowOutlivedTurn(true, "queued")).toBe(false);
    expect(chatRowOutlivedTurn(true, "compacting")).toBe(false);
    expect(chatRowOutlivedTurn(true, "awaiting_user")).toBe(false);
    expect(chatRowOutlivedTurn(true, null)).toBe(false);
    expect(chatRowOutlivedTurn(false, "idle")).toBe(false);
  });
});

describe("refreshSettledChatRow", () => {
  function row(sessionStatus: AgentSessionStatus, status: string): Task {
    return { id: TASK_ID, projectId: PROJECT_ID, sessionStatus, status } as Task;
  }

  test("re-reads the chat's project once when that read already shows the turn finished", async () => {
    useTaskStore.setState({
      tasks: [row("running", "running")],
      fetchProjectTasks: async (projectId: string) => {
        projectTaskFetches.push(projectId);
        useTaskStore.setState({ tasks: [row("idle", "completed")] });
      },
    });

    await refreshSettledChatRow(PROJECT_ID, TASK_ID);

    expect(projectTaskFetches).toEqual([PROJECT_ID]);
    expect(useTaskStore.getState().tasks[0]?.sessionStatus).toBe("idle");
  });

  test("reads once more when the shared read left before the turn ended and still says working", async () => {
    // The first call joins the chats-changed refresh a new title started mid-turn.
    const answers = [row("running", "running"), row("idle", "completed")];
    useTaskStore.setState({
      tasks: [row("running", "running")],
      fetchProjectTasks: async (projectId: string) => {
        projectTaskFetches.push(projectId);
        const next = answers.shift();
        if (next) useTaskStore.setState({ tasks: [next] });
      },
    });

    await refreshSettledChatRow(PROJECT_ID, TASK_ID);

    expect(projectTaskFetches).toEqual([PROJECT_ID, PROJECT_ID]);
    expect(useTaskStore.getState().tasks[0]?.sessionStatus).toBe("idle");
  });
});
