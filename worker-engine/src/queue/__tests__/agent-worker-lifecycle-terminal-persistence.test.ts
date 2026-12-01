import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { AgentSessionStore, TerminalMessageInput } from "@/agent/session.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  AGENT_WORKER_TERMINAL_MESSAGE_KEYS,
  createAgentWorkerLifecycle,
  terminalLifecycleMessageKey,
} from "../agent-worker-lifecycle.ts";

/**
 * Attempt-bound terminal rows use a durable delivery identity plus a semantic
 * key, and let the store allocate the transcript tail atomically. The lifecycle
 * layer publishes only the durable envelope returned by that operation.
 */
function harness(inserted = true) {
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const published: AgentEventEnvelope[] = [];
  const attempted: Array<{ turnId: string; idempotencyKey: string }> = [];
  const store = {
    appendMessage: async () => undefined,
    appendTerminalMessages: async (turnId: string, messages: readonly TerminalMessageInput[]) => {
      attempted.push({ turnId, idempotencyKey: messages[0]?.idempotencyKey ?? "" });
      return messages.map((message, index) => ({
        inserted,
        envelope: {
          ...message,
          id: "22222222-2222-4222-8222-222222222222",
          session_id: SESSION_ID,
          seq: 8 + index,
        } as AgentEventEnvelope,
      }));
    },
    loadMessages: async () => [],
  } as unknown as AgentSessionStore;

  const lifecycle = createAgentWorkerLifecycle({
    store,
    bus: { publish: (envelope: AgentEventEnvelope) => published.push(envelope) } as never,
    log: {
      warn: (message: string, fields: Record<string, unknown>) => warnings.push({ message, fields }),
      info: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    } as never,
  });

  return { lifecycle, warnings, published, attempted };
}

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

describe("terminal agent_message persistence", () => {
  test("persists and publishes a terminal error under the durable turn identity", async () => {
    const h = harness();

    await h.lifecycle.appendSyntheticWorkerError(SESSION_ID, "turn-a", "The turn failed.");

    expect(h.attempted).toEqual([{ turnId: "turn-a", idempotencyKey: "terminal-error" }]);
    expect(h.published.map((event) => event.seq)).toEqual([8]);
    expect(h.warnings).toEqual([]);
  });

  test("does not publish a redelivered terminal row twice", async () => {
    const h = harness(false);
    await h.lifecycle.appendSyntheticWorkerError(SESSION_ID, "turn-a", "agent stopped before finishing");
    expect(h.published).toEqual([]);
  });

  test("keeps two distinct diagnostics from the same delivery", async () => {
    const h = harness();
    await h.lifecycle.appendSyntheticWorkerError(
      SESSION_ID,
      "turn-a",
      "source probe",
      undefined,
      false,
      AGENT_WORKER_TERMINAL_MESSAGE_KEYS.cursorFakeSourceProbe,
    );
    await h.lifecycle.appendSyntheticWorkerError(
      SESSION_ID,
      "turn-a",
      "pull diagnostic",
      undefined,
      false,
      AGENT_WORKER_TERMINAL_MESSAGE_KEYS.cursorFakePullDiagnostic,
    );

    expect(h.attempted).toEqual([
      { turnId: "turn-a", idempotencyKey: AGENT_WORKER_TERMINAL_MESSAGE_KEYS.cursorFakeSourceProbe },
      { turnId: "turn-a", idempotencyKey: AGENT_WORKER_TERMINAL_MESSAGE_KEYS.cursorFakePullDiagnostic },
    ]);
    expect(h.published).toHaveLength(2);
  });

  test("uses a separate stable key for the terminal lifecycle row", async () => {
    const h = harness();

    await h.lifecycle.appendTerminalLifecycle(SESSION_ID, "turn-a", "error");

    expect(h.attempted).toEqual([{ turnId: "turn-a", idempotencyKey: "terminal-lifecycle:error" }]);
    expect(h.published.map((event) => event.seq)).toEqual([8]);
  });

  test("keeps queued attempt markers distinct when the same turn is retried", async () => {
    const h = harness();
    await h.lifecycle.appendTerminalLifecycle(
      SESSION_ID,
      "turn-a",
      "queued",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "terminal-lifecycle:queued:attempt:job-a:0",
    );
    await h.lifecycle.appendTerminalLifecycle(
      SESSION_ID,
      "turn-a",
      "queued",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "terminal-lifecycle:queued:attempt:job-a:1",
    );
    expect(h.attempted.map((row) => row.idempotencyKey)).toEqual([
      "terminal-lifecycle:queued:attempt:job-a:0",
      "terminal-lifecycle:queued:attempt:job-a:1",
    ]);
  });

  test("keeps provider-auth attempt markers distinct across delivery retries", async () => {
    const h = harness();
    const error = { code: "provider_limit", message: "limit" } as never;
    await h.lifecycle.appendProviderAuthTerminalFailure(
      SESSION_ID,
      "turn-a",
      null,
      error,
      "claude",
      undefined,
      "provider-auth-terminal:attempt:job-a:0",
    );
    await h.lifecycle.appendProviderAuthTerminalFailure(
      SESSION_ID,
      "turn-a",
      null,
      error,
      "claude",
      undefined,
      "provider-auth-terminal:attempt:job-a:1",
    );
    expect(h.attempted.map((row) => row.idempotencyKey)).toEqual([
      "provider-auth-terminal:attempt:job-a:0",
      "provider-auth-terminal:attempt:job-a:1",
    ]);
  });

  test("a provider limit settled on the crash path keeps its code", async () => {
    const h = harness();
    await h.lifecycle.appendProviderAuthTerminalFailure(
      SESSION_ID,
      "turn-a",
      null,
      new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit),
      "claude",
    );
    expect(h.published[0]?.content).toMatchObject({ error_code: "provider_limit" });
  });

  test("pins unique stable keys while keeping queued and terminal lifecycle rows distinct", () => {
    const fixed = Object.values(AGENT_WORKER_TERMINAL_MESSAGE_KEYS);
    expect(new Set(fixed).size).toBe(fixed.length);
    expect(terminalLifecycleMessageKey("queued")).toBe("terminal-lifecycle:queued");
    expect(terminalLifecycleMessageKey("error")).toBe("terminal-lifecycle:error");
    expect(terminalLifecycleMessageKey("queued")).not.toBe(terminalLifecycleMessageKey("error"));
  });
});
