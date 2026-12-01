/**
 * A turn that reaches its project computer while it restarts waits for the
 * restart instead of spending its delivery attempts.
 *
 * Production 2026-11-02 14:00:15 / :21 / :26 (one task): the turn's
 * attachment copy went through the Files write boundary, which turns the
 * project VM's typed restart refusal into a 503 `WorkerError`. The worker's
 * restart deferral only recognised the typed error, so each refusal was a
 * crash, nacked with no delay, and three of them five seconds apart exhausted
 * the turn as `unclassified`. Kept focused so this contract runs independently
 * in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import { StoredFileStreamError } from "../../project-files/drive-stored-file-fetch.ts";
import { PROJECT_COMPUTER_BUSY_MESSAGE } from "../../project-files/drive-write-through.ts";
import { DrainInProgressError, PROJECT_DRIVE_ERROR_CODES } from "../../sandbox/project-drive-access.ts";
import { WorkerError } from "../../shared/errors.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  createAgentWorker,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

/** The exact 503 `openFilesWrite` throws while the project VM drains. */
function restartingFilesWrite(): WorkerError {
  return new WorkerError(PROJECT_COMPUTER_BUSY_MESSAGE, PROJECT_DRIVE_ERROR_CODES.DrainInProgress, 503);
}

async function runTurnRefusedWhileRestarting(refusals: readonly Error[]) {
  const s = fakeStore();
  const b = fakeBus();
  // A nack here re-delivers the job with its attempt counted, exactly as the real queue does.
  const q = fakeQueue({ requeueOnNack: true });
  let attachmentCalls = 0;
  let providerRuns = 0;
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: b.bus,
    resolvePrompt: async () => "use the attached brief",
    // Runs before the runtime is checked out, as the production attachment copy does.
    resolvePromptAttachments: async () => {
      const refusal = refusals[attachmentCalls];
      attachmentCalls += 1;
      if (refusal) throw refusal;
      return [];
    },
    providerRegistry: {
      select: () => ({
        id: "claude",
        run: () => {
          providerRuns += 1;
          return {
            events: (async function* () {
              yield { type: "session.started", provider: "claude", providerSessionId: null } as const;
              yield { type: "session.completed" } as const;
            })(),
            async interrupt() {},
          };
        },
      }),
    },
    pollMs: 5,
    maxDeliveryAttempts: 3,
    useVercelSandbox: false,
  });
  q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  try {
    await waitFor(() => q.acked.length >= 1, 10_000);
  } finally {
    await worker.stop();
  }
  return { s, q, attachmentCalls, providerRuns };
}

describe("a turn refused while its project computer restarts", () => {
  test("three restart refusals within seconds wait for the restart and never exhaust the turn", async () => {
    const { s, q, attachmentCalls, providerRuns } = await runTurnRefusedWhileRestarting([
      restartingFilesWrite(),
      restartingFilesWrite(),
      restartingFilesWrite(),
    ]);

    // Each refusal is deferred with the restart delay and uncharged; the fourth delivery runs.
    expect(q.deferDelays).toEqual([5_000, 5_000, 5_000]);
    expect(q.nacked).toEqual([]);
    expect(attachmentCalls).toBe(4);
    expect(providerRuns).toBe(1);
    const errors = s.messages.filter((message) => message.message_type === "error");
    expect(errors).toEqual([]);
  });

  test("the typed refusal and a wrapped Files-write refusal take the same wait", async () => {
    const { q, providerRuns } = await runTurnRefusedWhileRestarting([
      new DrainInProgressError(),
      new Error("attachment projection failed", { cause: restartingFilesWrite() }),
    ]);

    expect(q.deferDelays).toEqual([5_000, 5_000]);
    expect(q.nacked).toEqual([]);
    expect(providerRuns).toBe(1);
  });

  test("an ordinary crash is still counted and exhausts the turn with its own cause", async () => {
    const { s, q, providerRuns } = await runTurnRefusedWhileRestarting([
      new StoredFileStreamError(28),
      new StoredFileStreamError(56),
      new StoredFileStreamError(28),
    ]);

    // A real failure keeps its retry budget: two redeliveries, then the turn settles on the last cause.
    expect(q.deferDelays).toEqual([]);
    expect(q.nacked).toHaveLength(2);
    expect(providerRuns).toBe(0);
    const errors = s.messages.filter((message) => message.message_type === "error");
    expect(errors.map((message) => message.content)).toEqual([
      expect.objectContaining({
        type: "error",
        cause_code: "workspace_restore_failed",
        message: expect.stringContaining("a file could not be copied onto this project's computer"),
        recoverable: true,
      }),
    ]);
  });
});
