import { parseWorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import type { PgPool } from "@/db/pool.ts";
import type { SandboxPersistentReplacementAuthorization } from "@/sandbox/backend.ts";
import { chatSandboxName } from "@/sandbox/chat-sandbox-name.ts";
import { SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES } from "./sandbox-turn-provider-admission.ts";

interface RetirementProofRow {
  task_owns_name: boolean;
  current_turn_unadmitted: boolean;
  pending_settlement_absent: boolean;
  latest_admission_count: number | string;
  settlement_state: string | null;
  settlement_receipt: unknown;
}

export interface StaleSandboxRetirementProof {
  taskOwnsName: boolean;
  currentTurnUnadmitted: boolean;
  pendingSettlementAbsent: boolean;
  latestAdmissionCount: number;
  settlementState: string | null;
  settlementStage: string | null;
}

/**
 * Read the durable facts that make a previous-base VM safe to retire.
 *
 * The caller already holds the task-scoped runtime lock. A completed receipt
 * belongs to the last turn that actually received provider authority across
 * every session of the task. A newer settled turn subsumes every earlier remote
 * file effect because its final pull starts from the same task VM. Equal latest
 * admission timestamps are ambiguous and fail closed. Legacy admission evidence
 * remains readable from agent_messages during the rolling-deploy compatibility
 * window.
 */
export async function readStaleSandboxRetirementProof(input: {
  pool: PgPool;
  taskId: string;
  sessionId: string;
  turnId: string;
}): Promise<StaleSandboxRetirementProof> {
  const sandboxName = chatSandboxName(input.taskId);
  const result = await input.pool.query<RetirementProofRow>(
    `WITH task_identity AS (
       SELECT task.id
         FROM tasks AS task
        WHERE task.id = $1::uuid
          AND task.sandbox_name = $4::text
     ), current_turn AS (
       SELECT admission.session_id, admission.turn_id
         FROM sandbox_turn_admissions AS admission
         JOIN agent_sessions AS session ON session.id = admission.session_id
         LEFT JOIN agent_messages AS message
           ON message.session_id = admission.session_id
          AND message.id = admission.turn_id
        WHERE admission.session_id = $2::uuid
          AND admission.turn_id = $3::uuid
          AND session.task_id = $1::uuid
          AND admission.admitted_at IS NULL
          AND message.sandbox_provider_admitted_at IS NULL
     ), provider_admissions AS MATERIALIZED (
       SELECT admission.session_id,
              admission.turn_id,
              COALESCE(admission.admitted_at, message.sandbox_provider_admitted_at) AS admitted_at
         FROM sandbox_turn_admissions AS admission
         JOIN agent_sessions AS session ON session.id = admission.session_id
         LEFT JOIN agent_messages AS message
           ON message.session_id = admission.session_id
          AND message.id = admission.turn_id
        WHERE session.task_id = $1::uuid
          AND COALESCE(admission.admitted_at, message.sandbox_provider_admitted_at) IS NOT NULL
       UNION ALL
       SELECT message.session_id,
              message.id AS turn_id,
              message.sandbox_provider_admitted_at AS admitted_at
         FROM agent_messages AS message
         JOIN agent_sessions AS session ON session.id = message.session_id
         LEFT JOIN sandbox_turn_admissions AS admission
           ON admission.session_id = message.session_id
          AND admission.turn_id = message.id
        WHERE session.task_id = $1::uuid
          AND admission.session_id IS NULL
          AND message.role = 'user'
          AND message.message_type = ANY($5::text[])
          AND message.sandbox_provider_admitted_at IS NOT NULL
     ), latest_admissions AS MATERIALIZED (
       SELECT admission.session_id, admission.turn_id
         FROM provider_admissions AS admission
        WHERE admission.admitted_at = (SELECT MAX(candidate.admitted_at) FROM provider_admissions AS candidate)
     ), latest_settlement AS (
       SELECT settlement.state, settlement.receipt
         FROM latest_admissions AS admission
         JOIN agent_turn_settlements AS settlement
           ON settlement.session_id = admission.session_id
          AND settlement.turn_id = admission.turn_id
        WHERE (SELECT COUNT(*) FROM latest_admissions) = 1
     )
     SELECT
       EXISTS (SELECT 1 FROM task_identity) AS task_owns_name,
       EXISTS (SELECT 1 FROM current_turn) AS current_turn_unadmitted,
       NOT EXISTS (
         SELECT 1
           FROM agent_turn_settlements AS settlement
           JOIN agent_sessions AS session ON session.id = settlement.session_id
          WHERE session.task_id = $1::uuid
            AND settlement.state = 'settlement_pending'
       ) AS pending_settlement_absent,
       (SELECT COUNT(*) FROM latest_admissions) AS latest_admission_count,
       (SELECT state FROM latest_settlement LIMIT 1) AS settlement_state,
       (SELECT receipt FROM latest_settlement LIMIT 1) AS settlement_receipt`,
    [input.taskId, input.sessionId, input.turnId, sandboxName, SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES],
  );
  const row = result.rows[0];
  const receipt = row ? parseWorkspaceSettlementReceipt(row.settlement_receipt) : null;
  return {
    taskOwnsName: row?.task_owns_name === true,
    currentTurnUnadmitted: row?.current_turn_unadmitted === true,
    pendingSettlementAbsent: row?.pending_settlement_absent === true,
    latestAdmissionCount: Number(row?.latest_admission_count ?? 0),
    settlementState: row?.settlement_state ?? null,
    settlementStage: receipt?.stage ?? null,
  };
}

export async function authorizeStaleSandboxRetirement(input: {
  pool: PgPool;
  taskId: string;
  sessionId: string;
  turnId: string;
  runtimeTaskLockHeld: boolean;
  withAppRuntimeLock: <T>(operation: () => Promise<T>) => Promise<T>;
}): Promise<SandboxPersistentReplacementAuthorization | null> {
  if (!input.runtimeTaskLockHeld) return null;
  const sandboxName = chatSandboxName(input.taskId);
  const proof = await readStaleSandboxRetirementProof(input);
  if (
    !proof.taskOwnsName ||
    !proof.currentTurnUnadmitted ||
    !proof.pendingSettlementAbsent ||
    proof.latestAdmissionCount !== 1 ||
    proof.settlementState !== "settled" ||
    proof.settlementStage !== "complete"
  ) {
    return null;
  }
  return {
    taskId: input.taskId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    sandboxName,
    canonicalWorkspaceSettled: true,
    providerAdmissionAbsent: true,
    runtimeTaskLockHeld: true,
    withAppRuntimeLock: input.withAppRuntimeLock,
  };
}
