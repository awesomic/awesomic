// A loop of billed app reads meets the chat budget mid-turn, the way an image
// loop does: each persisted `apps_run` result settles the session's brokered
// spend ledger (where the apps service put the call's charge), the settled
// spend reaches the budget gate, and the worker pauses the turn before the
// agent's remaining reads run. The bound is either the chat's own budget or,
// with none, the payer's balance at turn start (every provider pauses there).
import { expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFn } from "../../agent/loop.ts";
import type { BrokeredMediaLedger, BrokeredMediaLedgerEntry } from "../../monitoring/brokered-media-ledger.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  agentWorkerArtifactsRoot,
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

const APP_CALL_USD = 0.0005;
const READS_THE_AGENT_WANTS = 10;

function sdk(message: Record<string, unknown>): SDKMessage {
  return { parent_tool_use_id: null, uuid: "u", session_id: "sdk-apps", ...message } as unknown as SDKMessage;
}

/** Room for three app reads, not four. */
const BOUND_USD = 0.0018;

/** Only the chat's task row: who pays (its creator) is whose balance bounds the turn. */
const poolWithTaskOwner = {
  async query(sql: string) {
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
    return { rows: [] };
  },
} as never;

async function runAppReadLoop(bound: "chat_budget" | "balance") {
  const s = fakeStore();
  const b = fakeBus();
  const q = fakeQueue();
  const pending: BrokeredMediaLedgerEntry[] = [];
  const ledger: BrokeredMediaLedger = {
    async append({ turnId, charge }) {
      pending.push({ turnId, charge });
    },
    async drain() {
      return pending.splice(0);
    },
  };
  let resultsDelivered = 0;
  let interrupted = false;
  const budgetDecisions: string[] = [];

  const queryFn: QueryFn = () => {
    async function* messages(): AsyncIterable<SDKMessage> {
      yield sdk({
        type: "system",
        subtype: "init",
        cwd: agentWorkerArtifactsRoot(),
        tools: [],
        mcp_servers: [],
        model: "m",
      });
      for (let i = 1; i <= READS_THE_AGENT_WANTS && !interrupted; i++) {
        const id = `tu-apps-${i}`;
        yield sdk({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id, name: "mcp__apps__apps_run", input: { tool_slug: "GMAIL_FETCH_EMAILS" } },
            ],
          },
        });
        // What the apps service does on the host before the result reaches the agent.
        await ledger.append({
          sessionId: SESSION_ID,
          turnId: MESSAGE_ID,
          charge: {
            occurrenceId: `composio:log_${i}`,
            kind: "connector_usage",
            model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
            costUsd: APP_CALL_USD,
          },
        });
        yield sdk({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: '{"status":"ok"}' }] }],
          },
        });
        resultsDelivered = i;
        // The next read starts only after the worker has seen this result.
        await Bun.sleep(20);
      }
      yield sdk({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        result: "done",
        total_cost_usd: 0,
        duration_ms: 1,
        duration_api_ms: 1,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    }
    const stream = messages() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    stream.interrupt = async () => {
      interrupted = true;
    };
    return stream;
  };

  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: b.bus,
    resolvePrompt: async () => "summarize every email I got this year",
    queryFn,
    brokeredMediaLedger: ledger,
    ...(bound === "balance"
      ? { checkQuota: async () => ({ allowed: true, remainingUsd: BOUND_USD }), pool: poolWithTaskOwner }
      : {}),
    sessionBudgetGuard: {
      async getState() {
        return bound === "chat_budget"
          ? { spentUsd: 0, budgetUsd: BOUND_USD, remainingUsd: BOUND_USD, paused: false }
          : { spentUsd: 0, budgetUsd: null, remainingUsd: null, paused: false };
      },
      async claimEstimatedSpendOccurrence() {
        return true;
      },
      async bump() {
        throw new Error("not used");
      },
      async recordEstimatedSpend() {
        throw new Error("not used");
      },
    },
    requestBudgetDecision: async (input) => {
      budgetDecisions.push(input.sessionId);
      await s.store.setStatus(input.sessionId, "awaiting_user");
    },
    pollMs: 5,
  });

  q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  await waitFor(() => worker.processed >= 1, 5000);
  await worker.stop();
  return { interrupted, budgetDecisions, resultsDelivered, statusHistory: s.statusHistory };
}

for (const bound of ["chat_budget", "balance"] as const) {
  test(`a loop of billed app reads crosses the ${bound === "chat_budget" ? "chat budget" : "payer's balance"} and pauses the turn mid-loop`, async () => {
    const { interrupted, budgetDecisions, resultsDelivered, statusHistory } = await runAppReadLoop(bound);
    expect(interrupted).toBe(true);
    expect(budgetDecisions).toEqual([SESSION_ID]);
    // Paused at the read that crossed the bound, not after all ten.
    expect(resultsDelivered).toBeGreaterThanOrEqual(4);
    expect(resultsDelivered).toBeLessThan(READS_THE_AGENT_WANTS);
    expect(statusHistory.at(-1)).toBe("awaiting_user");
  });
}
