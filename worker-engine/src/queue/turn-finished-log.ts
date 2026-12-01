/**
 * The log lines a settled live turn leaves behind: the `turn.finished` named event for every
 * outcome, and — for an operational failure — the detailed `agent-turn failed` error line
 * (unchanged fields; Production dashboards read its `event: "agent_turn_failure"`).
 */

import { describeWorkspaceSettlementForLog } from "@/agent/workspace-settlement-receipt.ts";
import { logEvent } from "@/shared/log-events.ts";
import { formatErrorChain, type Logger } from "@/shared/logger.ts";
import type { AgentSessionStatus } from "@/shared/types/events.ts";
import { classifyTurnFailureError } from "./turn-failure.ts";

export interface TurnFinishedInput {
  ids: { taskId: string; sessionId: string; userId: string | null; teamId: string | null };
  route: { provider: string; model: string | null; status: AgentSessionStatus };
  durationMs: number;
  costUsd?: number;
  outcome: {
    failed: boolean;
    streamErr: unknown;
    doneErr: unknown;
    postTurnErr: unknown;
    failureMessage: string | null;
  };
  receipt: Parameters<typeof describeWorkspaceSettlementForLog>[0];
}

export function logTurnFinished(log: Logger, turn: TurnFinishedInput): void {
  const { ids, route, outcome } = turn;
  const errorCategory = outcome.failed
    ? classifyTurnFailureError(
        outcome.streamErr ?? outcome.doneErr ?? outcome.postTurnErr,
        outcome.failureMessage ?? "",
      )
    : undefined;
  if (outcome.failed) {
    log.error("agent-turn failed", {
      event: "agent_turn_failure",
      session_id: ids.sessionId,
      task_id: ids.taskId,
      error_category: errorCategory,
      stream_err: outcome.streamErr ? formatErrorChain(outcome.streamErr) : null,
      done_err: outcome.doneErr ? formatErrorChain(outcome.doneErr) : null,
      post_turn_err: outcome.postTurnErr ? formatErrorChain(outcome.postTurnErr) : null,
      // "Workspace settlement did not complete" is derived from the receipt and says nothing
      // about which step stopped or which reason cost the user a file; these fields do.
      ...describeWorkspaceSettlementForLog(turn.receipt),
    });
  }
  log.info(
    "turn finished",
    logEvent("turn.finished", {
      task_id: ids.taskId,
      session_id: ids.sessionId,
      user_id: ids.userId,
      team_id: ids.teamId,
      provider: route.provider,
      model: route.model,
      status: route.status,
      ...(errorCategory ? { error_category: errorCategory } : {}),
      duration_ms: Math.max(0, Math.round(turn.durationMs)),
      ...(typeof turn.costUsd === "number" ? { cost_usd: turn.costUsd } : {}),
    }),
  );
}
