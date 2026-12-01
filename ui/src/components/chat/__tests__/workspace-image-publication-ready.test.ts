import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { latestWorkspaceImageTurnEndSeq } from "../workspace-image-publication-ready";

function lifecycle(seq: number, status: string): AgentEventEnvelope {
  return { seq, content: { type: "lifecycle", status } } as unknown as AgentEventEnvelope;
}

function text(seq: number): AgentEventEnvelope {
  return { seq, content: { type: "message", text: "hi" } } as unknown as AgentEventEnvelope;
}

describe("latestWorkspaceImageTurnEndSeq", () => {
  test("no turn has ended yet", () => {
    expect(latestWorkspaceImageTurnEndSeq([])).toBeNull();
    expect(latestWorkspaceImageTurnEndSeq([lifecycle(1, "queued"), lifecycle(2, "running"), text(3)])).toBeNull();
  });

  test("idle, error, interrupted and a question's awaiting_user end a turn", () => {
    for (const status of ["idle", "error", "interrupted", "awaiting_user"]) {
      expect(latestWorkspaceImageTurnEndSeq([lifecycle(1, "running"), text(2), lifecycle(3, status), text(4)])).toBe(3);
    }
  });

  test("the settlement's event after an early question or Stop event is a later end", () => {
    for (const status of ["awaiting_user", "interrupted"]) {
      const early = [lifecycle(1, "running"), lifecycle(5, status)];
      expect(latestWorkspaceImageTurnEndSeq(early)).toBe(5);
      expect(latestWorkspaceImageTurnEndSeq([...early, text(6), lifecycle(7, status)])).toBe(7);
    }
  });

  test("a running turn keeps the previous end; compacting and archived are not ends", () => {
    expect(
      latestWorkspaceImageTurnEndSeq([
        lifecycle(3, "idle"),
        lifecycle(4, "running"),
        lifecycle(5, "compacting"),
        lifecycle(6, "archived"),
      ]),
    ).toBe(3);
  });
});
