import { describe, expect, test } from "bun:test";
import { parseAgentEventEnvelope } from "../../api/agent-session";
import { snakeToCamel } from "../../api/case";
import { isPreparingProjectComputer } from "../runtime-preparation";

function envelope(seq: number, content: Record<string, unknown>) {
  const parsed = parseAgentEventEnvelope(
    snakeToCamel({
      id: `e-${seq}`,
      session_id: "S",
      seq,
      role: content.type === "message" ? content.role : "system",
      message_type: content.type,
      content,
      parent_id: null,
      subagent_id: null,
      created_at: "2026-10-03T00:00:00.000Z",
    }),
  );
  if (!parsed) throw new Error("envelope did not parse");
  return parsed;
}

const user = envelope(1, { type: "message", role: "user", text: "hi" });
const preparing = envelope(2, { type: "lifecycle", status: "running", runtime_preparation: "project_computer" });

describe("isPreparingProjectComputer", () => {
  test("keeps the wire field through the parser", () => {
    expect(preparing.content).toMatchObject({ type: "lifecycle", runtimePreparation: "project_computer" });
  });

  test("is true while the latest lifecycle row since the user's message names the wait", () => {
    expect(isPreparingProjectComputer([user, preparing])).toBe(true);
  });

  test("ends at the next lifecycle row or the first assistant output", () => {
    expect(isPreparingProjectComputer([user, preparing, envelope(3, { type: "lifecycle", status: "running" })])).toBe(
      false,
    );
    expect(
      isPreparingProjectComputer([user, preparing, envelope(3, { type: "message", role: "assistant", text: "ok" })]),
    ).toBe(false);
  });

  test("is false without the signal or before a new user turn", () => {
    expect(isPreparingProjectComputer([user])).toBe(false);
    expect(isPreparingProjectComputer([preparing, envelope(3, { type: "message", role: "user", text: "again" })])).toBe(
      false,
    );
  });
});
