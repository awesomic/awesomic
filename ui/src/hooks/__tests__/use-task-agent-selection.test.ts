import { describe, expect, it } from "bun:test";
import { resolveTaskReasoningEffort } from "../use-task-agent-selection";

describe("resolveTaskReasoningEffort", () => {
  it("a chat another chat's agent created starts on the effort it chose", () => {
    expect(resolveTaskReasoningEffort({ taskEffort: undefined, requestedEffort: "low", globalEffort: "high" })).toBe(
      "low",
    );
  });

  it("the person's own pick in that chat wins over the chosen effort", () => {
    expect(resolveTaskReasoningEffort({ taskEffort: "xhigh", requestedEffort: "low", globalEffort: "high" })).toBe(
      "xhigh",
    );
  });

  it("every other chat follows the global choice", () => {
    expect(resolveTaskReasoningEffort({ taskEffort: undefined, requestedEffort: null, globalEffort: "medium" })).toBe(
      "medium",
    );
  });
});
