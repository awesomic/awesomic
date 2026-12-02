import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { WorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  buildTaskVmRecoveryPayload,
  buildTerminalLifecycleInput,
  createAgentWorkerLifecycle,
} from "../agent-worker-lifecycle.ts";

const receipt: WorkspaceSettlementReceipt = {
  version: 1,
  stage: "failed",
  pull: {
    status: "incomplete",
    manifestComplete: false,
    truncation: null,
    changedPaths: [],
    deletedPaths: [],
    skipped: [{ reason: "transfer_failed", count: 2, paths: ["a.txt"] }],
  },
  projectFiles: {
    status: "failed",
    mode: "failed",
    manifest: [],
    syncedPaths: ["saved.txt"],
    updatedPaths: ["saved.txt"],
    deletedPaths: [],
    skipped: [
      { reason: "save_incomplete", count: 3, paths: ["b.txt"] },
      { reason: "cleanup_failed", count: 7, unit: "operations", paths: [] },
    ],
  },
  publications: {
    status: "failed",
    artifacts: [
      { path: "index.html", status: "published", publishId: "publish-1", url: "https://example.com" },
      { path: "draft.html", status: "skipped_non_html" },
    ],
    failures: [],
  },
  loss: { certainty: "known", knownPaths: ["a.txt", "b.txt"] },
};

describe("task VM recovery lifecycle projection", () => {
  test("projects bounded settlement counts without operational counters", () => {
    expect(buildTaskVmRecoveryPayload("failed", receipt)).toEqual({
      state: "failed",
      published_count: 1,
      synced_count: 1,
      skipped_count: 5,
      loss: "known",
      known_loss_count: 2,
    });
  });

  test("reports absent recovery evidence as unknown rather than inventing loss", () => {
    expect(buildTaskVmRecoveryPayload("reconnecting", null)).toEqual({
      state: "reconnecting",
      published_count: 0,
      synced_count: 0,
      skipped_count: 0,
      loss: "unknown",
      known_loss_count: 0,
    });
  });
});

describe("project computer preparation rows", () => {
  test("a running row names the project computer while the turn waits; the plain row ends the wait", async () => {
    const rows: AgentEventEnvelope[] = [];
    const published: AgentEventEnvelope[] = [];
    const lifecycle = createAgentWorkerLifecycle({
      store: {
        latestSeq: async () => rows.length,
        appendMessage: async (row: AgentEventEnvelope) => void rows.push(row),
      } as unknown as AgentSessionStore,
      bus: { publish: (row: AgentEventEnvelope) => void published.push(row) } as unknown as ChatEventBus,
      log: createLogger("lifecycle-test"),
    });
    await lifecycle.appendRuntimePreparationLifecycle("s1", "project_computer");
    await lifecycle.appendRuntimePreparationLifecycle("s1", null);
    expect(rows.map((row) => [row.seq, row.message_type, row.content])).toEqual([
      [1, "lifecycle", { type: "lifecycle", status: "running", runtime_preparation: "project_computer" }],
      [2, "lifecycle", { type: "lifecycle", status: "running" }],
    ]);
    expect(published).toEqual(rows);
  });

  test("a running row goes through the session's sequence writer and lands above a reserved slot", async () => {
    const rows: AgentEventEnvelope[] = [];
    const serialized: string[] = [];
    const lifecycle = createAgentWorkerLifecycle({
      store: {
        latestSeq: async () => 3,
        appendMessage: async (row: AgentEventEnvelope) => void rows.push(row),
      } as unknown as AgentSessionStore,
      bus: { publish: () => {} } as unknown as ChatEventBus,
      log: createLogger("lifecycle-test"),
      // The Instant Read note holds seq 4 while it is still being written.
      serializeSeqWrite: (sessionId, write) => {
        serialized.push(sessionId);
        return write(4);
      },
    });

    await lifecycle.appendRuntimePreparationLifecycle("s1", "project_computer");

    expect(serialized).toEqual(["s1"]);
    expect(rows.map((row) => row.seq)).toEqual([5]);
  });

  test("a project VM turn with no turn of its project here opens the wait before acquire and closes it once its Drive is ready", () => {
    const source = readFileSync(new URL("../agent-worker.ts", import.meta.url), "utf8");
    const open = source.indexOf('appendRuntimePreparationLifecycle(sessionId, "project_computer")');
    const acquire = source.indexOf("const checkout = await acquireVercelTurnRuntime({");
    const drive = source.indexOf("projectDriveTurn = await startProjectDriveTurn({");
    const close = source.indexOf("appendRuntimePreparationLifecycle(sessionId, null)");
    expect(open).toBeGreaterThan(-1);
    expect(acquire).toBeGreaterThan(open);
    expect(drive).toBeGreaterThan(acquire);
    expect(close).toBeGreaterThan(drive);
    expect(source.slice(open - 300, open)).toContain("!projectVmLeases.hasAttachedTurn(projectVmProjectId)");
  });
});

describe("provider limit lifecycle rows", () => {
  test("a provider limit row names its code", () => {
    const { content } = buildTerminalLifecycleInput({
      sessionId: "00000000-0000-4000-8000-000000000001",
      status: "error",
      providerAuthError: new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit),
    });
    expect(content).toMatchObject({ error_code: "provider_limit" });
  });
});

describe("pre-run attempt marker cause", () => {
  // The pre-run settlement's `queued` marker is the only row a failed attempt
  // leaves while a redelivery remains, so the breaker reads its cause there.
  test("a streak marker carries the attempt's cause", () => {
    const { content } = buildTerminalLifecycleInput({
      sessionId: "00000000-0000-4000-8000-000000000001",
      status: "queued",
      failureStreak: "continued",
      causeCode: "workspace_restore_failed",
    });
    expect(content).toEqual({
      type: "lifecycle",
      status: "queued",
      failure_streak: "continued",
      cause_code: "workspace_restore_failed",
    });
  });

  test("a row that records no streak outcome carries no cause", () => {
    const { content } = buildTerminalLifecycleInput({
      sessionId: "00000000-0000-4000-8000-000000000001",
      status: "queued",
      causeCode: "workspace_restore_failed",
    });
    expect(content).toEqual({ type: "lifecycle", status: "queued" });
  });
});
