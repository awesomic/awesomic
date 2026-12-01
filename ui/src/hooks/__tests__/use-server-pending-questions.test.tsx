import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentSessionStatus, PendingAgentQuestion } from "../../api/agent-session";
import * as agentSessionModule from "../../api/agent-session";

const listPendingAgentQuestions = mock(async (_sessionId: string): Promise<PendingAgentQuestion[]> => []);
const realAgentSessionModule = { ...agentSessionModule };
mock.module("../../api/agent-session", () => ({ ...realAgentSessionModule, listPendingAgentQuestions }));

const { useServerPendingQuestions } = await import("../use-server-pending-questions");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const latest: { value: readonly PendingAgentQuestion[] } = { value: [] };

function Probe({ sessionId, status }: { sessionId: string | null; status: AgentSessionStatus | null }) {
  latest.value = useServerPendingQuestions(sessionId, status);
  return null;
}

async function render(sessionId: string | null, status: AgentSessionStatus | null): Promise<void> {
  await act(async () => {
    root?.render(<Probe sessionId={sessionId} status={status} />);
  });
}

const pending: PendingAgentQuestion = {
  id: "question-1",
  sessionId: "session-1",
  header: "Approval",
  question: "Approve the plan?",
  options: [],
  multiSelect: false,
  allowFreeText: true,
  status: "pending",
  askedMessageId: "message-1",
  createdAt: "2026-10-25T19:55:22.767Z",
};

beforeEach(() => {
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
  root = createRoot(container);
  listPendingAgentQuestions.mockReset();
  listPendingAgentQuestions.mockImplementation(async () => [pending]);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("useServerPendingQuestions", () => {
  test("reads the session's pending questions only while it waits on the user", async () => {
    await render("session-1", "running");
    expect(listPendingAgentQuestions).not.toHaveBeenCalled();
    expect(latest.value).toEqual([]);

    await render("session-1", "awaiting_user");
    expect(listPendingAgentQuestions).toHaveBeenCalledWith("session-1");
    expect(latest.value).toEqual([pending]);

    await render("session-1", "running");
    expect(latest.value).toEqual([]);
  });

  test("a new wait never shows the list read during the previous one", async () => {
    await render("session-1", "awaiting_user");
    expect(latest.value).toEqual([pending]);
    await render("session-1", "running");

    let resolveSecond: (items: PendingAgentQuestion[]) => void = () => undefined;
    listPendingAgentQuestions.mockImplementation(
      () => new Promise<PendingAgentQuestion[]>((resolve) => (resolveSecond = resolve)),
    );
    await render("session-1", "awaiting_user");
    expect(latest.value).toEqual([]);

    const next = { ...pending, id: "question-2", askedMessageId: "message-2" };
    await act(async () => resolveSecond([next]));
    expect(latest.value).toEqual([next]);
  });

  test("retries a failed read before giving up on the fallback", async () => {
    let calls = 0;
    listPendingAgentQuestions.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error("offline");
      return [pending];
    });
    await render("session-1", "awaiting_user");
    expect(latest.value).toEqual([]);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    });
    expect(calls).toBe(2);
    expect(latest.value).toEqual([pending]);
  });
});
