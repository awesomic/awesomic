import { describe, expect, test } from "bun:test";
import type { ProjectEventEnvelope, ProjectFileReadyEvent } from "../../hooks/useProjectEvents";

const { reconcileProjectFileReadyHint } = await import("../../lib/agent-v2-project-file-ready");
const { nextProjectFileReadySignal } = await import("../../hooks/use-project-file-ready-signal");

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

function readyEvent(overrides: Partial<ProjectEventEnvelope["payload"]> = {}): ProjectEventEnvelope {
  return {
    type: "project_file_ready",
    payload: {
      task_id: TASK_ID,
      session_id: SESSION_ID,
      paths: ["deleted.html"],
      ...overrides,
    },
    ts: "2026-08-02T00:00:00.000Z",
  };
}

function dispatch(envelope: ProjectEventEnvelope, taskId = TASK_ID, sessionId = SESSION_ID) {
  let reconciles = 0;
  let folderReconciles = 0;
  const signals: ProjectFileReadyEvent[] = [];
  const ready = reconcileProjectFileReadyHint({
    envelope,
    taskId,
    sessionId,
    reconcileProjectFiles: () => {
      reconciles++;
    },
    reconcileProjectFolders: () => {
      folderReconciles++;
    },
  });
  if (ready) signals.push(ready);
  return { reconciles, folderReconciles, signals };
}

describe("AgentV2Page project_file_ready behavior", () => {
  test("a valid sibling-chat event reconciles project files without mutating this chat's preview readiness", () => {
    const result = dispatch(readyEvent(), "33333333-3333-4333-8333-333333333333", SESSION_ID);

    expect(result.reconciles).toBe(1);
    expect(result.signals).toEqual([]);
  });

  test("a matching-chat event reconciles project files and signals preview readiness", () => {
    const result = dispatch(readyEvent());

    expect(result.reconciles).toBe(1);
    expect(result.signals).toEqual([{ taskId: TASK_ID, sessionId: SESSION_ID, paths: ["deleted.html"] }]);
  });

  test("every valid event also reconciles the cached folder tree (agent rmdir tombstones folders)", () => {
    // Same-chat and sibling-chat events both refresh folders; a malformed one does not.
    expect(dispatch(readyEvent()).folderReconciles).toBe(1);
    expect(dispatch(readyEvent(), "33333333-3333-4333-8333-333333333333", SESSION_ID).folderReconciles).toBe(1);
    expect(dispatch(readyEvent({ paths: ["../escape.html"] })).folderReconciles).toBe(0);
  });

  test("the extracted signal owner advances nonce and preserves exact session paths", () => {
    expect(
      nextProjectFileReadySignal(
        { nonce: 4, sessionId: "old-session", paths: ["old.png"] },
        { sessionId: SESSION_ID, paths: ["images/new.png"] },
      ),
    ).toEqual({ nonce: 5, sessionId: SESSION_ID, paths: ["images/new.png"] });
  });

  test("a malformed event neither reconciles nor signals preview readiness", () => {
    const result = dispatch(readyEvent({ paths: ["../escape.html"] }));

    expect(result.reconciles).toBe(0);
    expect(result.signals).toEqual([]);
  });
});
