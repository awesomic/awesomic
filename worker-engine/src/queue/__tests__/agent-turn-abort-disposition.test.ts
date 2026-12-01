import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { ProjectVmLockLostError, ProjectVmSessionLimitError } from "@/sandbox/project-vm-errors.ts";
import {
  AGENT_INTERRUPT_REASONS,
  AGENT_RUNTIME_PREPARATIONS,
  type AgentEventEnvelope,
  type AgentEventPayload,
} from "@/shared/types/events.ts";
import {
  AGENT_TURN_ABORT_REASONS,
  abortAgentTurn,
  interruptReasonForAbort,
  isIntentionalAgentTurnInterruption,
  latestInterruptionWasStudioCut,
  workerShutdownSignal,
} from "../agent-turn-abort-disposition.ts";

function lifecycle(seq: number, content: Extract<AgentEventPayload, { type: "lifecycle" }>): AgentEventEnvelope {
  return {
    id: `lifecycle-${seq}`,
    session_id: "session",
    seq,
    role: "system",
    message_type: "lifecycle",
    content,
    parent_id: null,
    subagent_id: null,
    created_at: new Date(0),
  };
}

describe("agent turn abort disposition", () => {
  test("does not relabel an operational abort as an interruption", () => {
    const controller = new AbortController();
    controller.abort(new Error("Cursor sandbox output stream failed"));

    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(false);
  });

  test.each([
    AGENT_TURN_ABORT_REASONS.UserStop,
    AGENT_TURN_ABORT_REASONS.TaskDrain,
    AGENT_TURN_ABORT_REASONS.WorkerShutdown,
    AGENT_TURN_ABORT_REASONS.BudgetPause,
  ])("keeps %s as an explicit interruption", (reason) => {
    const controller = new AbortController();
    abortAgentTurn(controller, reason);

    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(true);
  });

  // Production 06–08.11: 7 chats ended in an error when their project computer
  // reached its 24-hour session limit mid-turn. Studio restarted the computer,
  // the person did nothing wrong, so the cut is an interruption Studio names.
  test("a project computer's session-limit restart is a Studio interruption, not a failure", () => {
    const controller = new AbortController();
    controller.abort(new ProjectVmSessionLimitError());

    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(true);
    expect(interruptReasonForAbort(controller.signal)).toBe("project_vm_session_limit");
  });

  test("a lost project VM lock stays a failure with no interrupt reason", () => {
    const controller = new AbortController();
    controller.abort(new ProjectVmLockLostError());

    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(false);
    expect(interruptReasonForAbort(controller.signal)).toBeUndefined();
  });

  test("keeps a durable budget pause interrupted even if its abort has not arrived", () => {
    expect(isIntentionalAgentTurnInterruption(new AbortController().signal, true)).toBe(true);
  });

  test("keeps a bare abort() an interruption, despite the platform reason being an Error", () => {
    // `runAgentTurn` exports `abortSignal` as a cancellation contract, and a
    // reason-less abort()' fills it with a DOMException named AbortError — which
    // `instanceof Error` accepts. Reading that as an operational failure turns
    // every plain cancellation into a failed task.
    const controller = new AbortController();
    controller.abort();

    expect(controller.signal.reason).toBeInstanceOf(Error);
    expect(controller.signal.reason.name).toBe("AbortError");
    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(true);
  });

  test("a provider-account disconnect is a failure, not a cancellation the user chose", () => {
    // `interruptProviderAccount` aborts live turns when the user's provider
    // subscription drops mid-turn. The loop has always settled that with
    // `done.error`; the worker used to call the same turn interrupted, so the
    // task mirrored `completed` over a turn that died. Same untruth as #1888.
    const controller = new AbortController();
    controller.abort(new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.DisconnectedMidTurn));

    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(false);
  });

  test("an untagged non-error reason stays an interruption", () => {
    const controller = new AbortController();
    controller.abort("some caller's own marker");

    expect(isIntentionalAgentTurnInterruption(controller.signal, false)).toBe(true);
  });

  test("pins the interrupt reasons the UI mirrors", () => {
    expect(AGENT_INTERRUPT_REASONS).toEqual(["worker_restart", "project_vm_session_limit"]);
  });

  test("pins the runtime preparations the UI mirrors", () => {
    expect(AGENT_RUNTIME_PREPARATIONS).toEqual(["project_computer"]);
  });

  test("of the named reasons, only a worker shutdown names an interrupt reason", () => {
    for (const reason of Object.values(AGENT_TURN_ABORT_REASONS)) {
      const controller = new AbortController();
      abortAgentTurn(controller, reason);
      expect(interruptReasonForAbort(controller.signal)).toBe(
        reason === AGENT_TURN_ABORT_REASONS.WorkerShutdown ? "worker_restart" : undefined,
      );
    }
    expect(interruptReasonForAbort(new AbortController().signal)).toBeUndefined();
  });

  test("reads only the latest interruption, and a missing reason as the user's Stop", () => {
    const restart = lifecycle(2, { type: "lifecycle", status: "interrupted", interrupt_reason: "worker_restart" });
    const stop = lifecycle(3, { type: "lifecycle", status: "interrupted" });
    const idle = lifecycle(4, { type: "lifecycle", status: "idle" });
    const vmRestart = lifecycle(5, {
      type: "lifecycle",
      status: "interrupted",
      interrupt_reason: "project_vm_session_limit",
    });

    expect(latestInterruptionWasStudioCut([])).toBe(false);
    expect(latestInterruptionWasStudioCut([restart])).toBe(true);
    expect(latestInterruptionWasStudioCut([restart, idle])).toBe(true);
    expect(latestInterruptionWasStudioCut([restart, stop])).toBe(false);
    expect(latestInterruptionWasStudioCut([stop, restart])).toBe(true);
    expect(latestInterruptionWasStudioCut([stop, vmRestart])).toBe(true);
    expect(latestInterruptionWasStudioCut([vmRestart, stop])).toBe(false);
  });
});

describe("workerShutdownSignal", () => {
  test("aborts only for a worker shutdown, whether it came before or after", () => {
    for (const reason of Object.values(AGENT_TURN_ABORT_REASONS)) {
      const before = new AbortController();
      abortAgentTurn(before, reason);
      const after = new AbortController();
      const signal = workerShutdownSignal(after.signal);
      expect(signal.aborted).toBe(false);
      abortAgentTurn(after, reason);
      const expected = reason === AGENT_TURN_ABORT_REASONS.WorkerShutdown;
      expect(workerShutdownSignal(before.signal).aborted).toBe(expected);
      expect(signal.aborted).toBe(expected);
    }
  });
});
