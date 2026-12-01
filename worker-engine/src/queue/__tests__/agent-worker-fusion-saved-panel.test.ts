// The worker side of an Agent Fusion panel a stopped turn saved (#2181): the
// next turn reads the chat's saved panels and hands them to the loop, and the
// loop's launch of the parent clears them, so they are combined once. A failed
// read lets the turn run and leaves the panel saved for a later turn.
import { expect, test } from "bun:test";
import type { RunAgentTurnInput, RunAgentTurnResult } from "../../agent/loop.ts";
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
  TEAM_ID,
  USER_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

const SAVED_PANEL = {
  prompt: "User request:\nthe pricing page\n\n### Proposal A\nStatus: completed\nOutput:\na grid",
  panel: [{ tag: "claude" as const, model: "claude-opus-5-5" }],
};
const TEAM_ALLOWLIST = ["claude-haiku-5-5", "claude-opus-5-5"];

function poolWithSavedPanel(read: "saved" | "fails") {
  const clears: unknown[][] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("FROM tasks") && sql.includes("WHERE id = $1")) {
        return {
          rows: [
            {
              sandbox_name: null,
              use_sandbox: false,
              team_id: TEAM_ID,
              created_by: USER_ID,
              project_id: null,
              workspace_model_enabled: false,
              is_test: false,
            },
          ],
        };
      }
      if (sql.includes("fusionSynthesisPending") && sql.trimStart().startsWith("SELECT")) {
        if (read === "fails") throw new Error("connection reset");
        return {
          rows: [
            { content: { type: "message", role: "assistant", text: "saved", fusionSynthesisPending: SAVED_PANEL } },
          ],
        };
      }
      if (sql.includes("allowed_agent_models")) {
        return { rows: [{ allowlist: TEAM_ALLOWLIST, member_allowlist: null, on_trial: false }] };
      }
      if (sql.includes("fusionSynthesisPending") && sql.trimStart().startsWith("UPDATE")) {
        clears.push(params);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  return { pool: pool as never, clears };
}

async function runTurn(read: "saved" | "fails") {
  const s = fakeStore();
  const q = fakeQueue();
  const { pool, clears } = poolWithSavedPanel(read);
  const inputs: RunAgentTurnInput[] = [];
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    pool,
    resolvePrompt: async () => "The user answered your pending question.\n\nSelected: Continue",
    runAgentTurn: (input) => {
      inputs.push(input);
      return {
        events: (async function* () {})(),
        // The loop launches the parent with the saved panel.
        done: (async () => {
          await input.onSavedFusionPanelDelivered?.();
          return {
            providerSessionId: "root-session",
            sdkSessionId: "root-session",
            error: null,
            usage: null,
            budgetPaused: false,
            settlement: {
              productOutcome: "completed",
              safetyGuardOutcome: "clear",
              providerOperational: { observed: true, runStarted: true, failureKind: null },
            },
            touchedFiles: [],
            turnContextTokens: null,
          };
        })(),
      } satisfies RunAgentTurnResult;
    },
    pollMs: 5,
  });
  q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  try {
    await waitFor(() => worker.processed >= 1, 5000);
  } finally {
    await worker.stop();
  }
  return { inputs, clears };
}

test("hands the chat's saved panel to the parent run and clears it once the parent launched", async () => {
  const { inputs, clears } = await runTurn("saved");
  expect(inputs).toHaveLength(1);
  // The panel's proposers travel with the prompt, judged against the team's allowlist for this sender.
  expect(inputs[0]?.pendingFusionSynthesis).toEqual({ ...SAVED_PANEL, teamModelAllowlist: TEAM_ALLOWLIST });
  expect(clears).toEqual([[TASK_ID]]);
});

test("a failed read still runs the turn and leaves the saved panel for a later one", async () => {
  const { inputs, clears } = await runTurn("fails");
  expect(inputs).toHaveLength(1);
  expect(inputs[0]?.pendingFusionSynthesis).toBeNull();
  expect(inputs[0]?.onSavedFusionPanelDelivered).toBeUndefined();
  expect(clears).toEqual([]);
});
