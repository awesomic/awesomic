import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

const scheduledState = {
  schedules: [],
  executions: [],
  nextPendingFire: null,
  isLoading: false,
  error: null,
  projectId: null,
  fetchForProject: async () => {},
  pause: async () => {},
  resume: async () => {},
  runNow: async () => ({ status: "queued" as const, executionId: null }),
  remove: async () => {},
};

const projectState = {
  projects: [],
  activeProjectId: null,
  isLoading: false,
  error: null,
  fetchProjects: async () => {},
  createProject: async () => {
    throw new Error("not used in this test");
  },
  updateProject: async () => {
    throw new Error("not used in this test");
  },
  deleteProject: async () => {},
  setActiveProjectId: () => {},
};

mock.module("@/components/project/floating-new-chat-composer", () => ({
  FloatingNewChatComposer: ({ ariaLabel }: { ariaLabel: string }) => (
    <section aria-label={ariaLabel} data-testid="new-chat-composer">
      Project picker composer
    </section>
  ),
}));

mock.module("@/components/prompt/AgentPromptBar", () => ({
  AgentPromptBar: () => <div data-testid="bare-agent-prompt">Bare prompt</div>,
}));

mock.module("@/components/scheduled/ExecutionsTable", () => ({
  ExecutionsTable: () => <section data-testid="executions-table" />,
}));

mock.module("@/components/scheduled/SchedulesTable", () => ({
  SchedulesTable: () => <section data-testid="schedules-table" />,
}));

mock.module("@/stores/scheduled-runs-store", () => ({
  useScheduledRunsStore: <T,>(selector: (state: typeof scheduledState) => T): T => selector(scheduledState),
}));

mock.module("@/stores/project-store", () => ({
  useProjectStore: <T,>(selector: (state: typeof projectState) => T): T => selector(projectState),
}));

mock.module("@/stores/task-store", () => ({
  useTaskStore: <T,>(selector: (state: { createTask: () => Promise<never> }) => T): T =>
    selector({
      createTask: async () => {
        throw new Error("not used in this test");
      },
    }),
}));

mock.module("@/stores/user-preferences-store", () => ({
  useUserPreferencesStore: <T,>(
    selector: (state: {
      favoriteAgentModel: "gpt-5.5";
      defaultImageModel: "google/gemini-3.1-flash-image";
      agentReasoningEffort: "high";
      setAgentModel: () => void;
      setFavoriteAgentModel: () => void;
      setTaskAgentModel: () => void;
      setAgentReasoningEffort: () => void;
    }) => T,
  ): T =>
    selector({
      favoriteAgentModel: "gpt-5.5",
      defaultImageModel: "google/gemini-3.1-flash-image",
      agentReasoningEffort: "high",
      setAgentModel: () => {},
      setFavoriteAgentModel: () => {},
      setTaskAgentModel: () => {},
      setAgentReasoningEffort: () => {},
    }),
}));

mock.module("@/lib/active-project", () => ({
  useActiveProjectId: () => null,
}));

mock.module("@/api/agent-session", () => ({
  sendMessage: async () => ({ sessionId: "session-1", messageId: "message-1", queued: false }),
}));

mock.module("@/lib/agent-models", () => ({
  modelToProvider: () => "codex",
}));

const { ScheduledRunsPage } = await import("../ScheduledRunsPage");

afterAll(() => {
  mock.restore();
});

function setupDom(): { root: ReturnType<typeof createRoot>; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLDivElement: window.HTMLDivElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container: container as unknown as HTMLElement };
}

describe("ScheduledRunsPage", () => {
  test("uses the /new composer so scheduled prompts get the project picker", async () => {
    const { root, container } = setupDom();

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ScheduledRunsPage />
        </MemoryRouter>,
      );
    });

    expect(container.querySelector('[data-testid="new-chat-composer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="bare-agent-prompt"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
