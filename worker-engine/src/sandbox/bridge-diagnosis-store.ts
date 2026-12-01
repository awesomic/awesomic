/**
 * Durable per-turn store for the bounded workspace-bridge diagnosis.
 *
 * Turn identity is the replay fence's identity: (session_id, turn_id). One row
 * per turn, retained with the owning session.
 *
 * The two writers are deliberately asymmetric. The primary cause is written at
 * most once — the FIRST bridge failure of the turn is the one an operator needs,
 * and every later write leaves it untouched. A provider replay refusal is a
 * safety action taken *because* the turn already failed, so it accumulates a
 * bounded secondary counter and can never become the turn's stated cause.
 */

import type { PgPool } from "@/db/pool.ts";
import {
  newBridgeDiagnosisSupportId,
  WORKSPACE_BRIDGE_DIAGNOSIS_VERSION,
  WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT,
  type WorkspaceBridgeDiagnosis,
  type WorkspaceBridgeDirection,
  type WorkspaceBridgeFailureReason,
  type WorkspaceBridgePhase,
  type WorkspaceBridgeSecondaryAction,
  workspaceBridgeDiagnosisOf,
} from "@/sandbox/bridge-diagnosis.ts";

export type WorkspaceBridgePrimaryWrite =
  /** This turn had no primary cause yet; the diagnosis is now durable. */
  | { outcome: "recorded"; supportId: string }
  /** An earlier primary cause exists and was left exactly as it was. */
  | { outcome: "preserved_existing" };

export interface StoredWorkspaceBridgeDiagnosis {
  supportId: string;
  diagnosisVersion: number;
  primary: {
    direction: WorkspaceBridgeDirection;
    phase: WorkspaceBridgePhase;
    reason: WorkspaceBridgeFailureReason;
    selectedFiles: number | null;
    selectedBytes: number | null;
    failedPaths: number | null;
  } | null;
  secondary: {
    action: WorkspaceBridgeSecondaryAction;
    count: number;
  } | null;
}

interface StoredRow {
  support_id: string;
  diagnosis_version: number;
  direction: string | null;
  phase: string | null;
  reason: string | null;
  selected_files: string | number | null;
  selected_bytes: string | number | null;
  failed_paths: string | number | null;
  secondary_action: string | null;
  secondary_count: string | number | null;
}

function numberOrNull(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Write the turn's primary cause if it does not have one yet. Returns the
 * durable support id, which is the row's — not necessarily the candidate the
 * failing turn generated, because a secondary action may have created the row
 * first.
 */
export async function recordPrimaryWorkspaceBridgeDiagnosis(
  pool: PgPool,
  input: { sessionId: string; turnId: string; diagnosis: WorkspaceBridgeDiagnosis },
): Promise<WorkspaceBridgePrimaryWrite> {
  const { diagnosis } = input;
  const result = await pool.query<{ support_id: string }>(
    `INSERT INTO agent_turn_bridge_diagnoses (
       session_id, turn_id, support_id, diagnosis_version, primary_recorded_at,
       direction, phase, reason,
       selected_files, selected_bytes, failed_paths,
       limit_max_files, limit_max_bytes, limit_max_file_bytes, limit_enumeration_timeout_ms
     )
     VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (session_id, turn_id) DO UPDATE
        SET primary_recorded_at = NOW(),
            diagnosis_version = EXCLUDED.diagnosis_version,
            direction = EXCLUDED.direction,
            phase = EXCLUDED.phase,
            reason = EXCLUDED.reason,
            selected_files = EXCLUDED.selected_files,
            selected_bytes = EXCLUDED.selected_bytes,
            failed_paths = EXCLUDED.failed_paths,
            limit_max_files = EXCLUDED.limit_max_files,
            limit_max_bytes = EXCLUDED.limit_max_bytes,
            limit_max_file_bytes = EXCLUDED.limit_max_file_bytes,
            limit_enumeration_timeout_ms = EXCLUDED.limit_enumeration_timeout_ms
      WHERE agent_turn_bridge_diagnoses.primary_recorded_at IS NULL
     RETURNING support_id`,
    [
      input.sessionId,
      input.turnId,
      diagnosis.supportId,
      diagnosis.version,
      diagnosis.direction,
      diagnosis.phase,
      diagnosis.reason,
      diagnosis.counts.selectedFiles,
      diagnosis.counts.selectedBytes,
      diagnosis.counts.failedPaths,
      diagnosis.limits.maxFiles,
      diagnosis.limits.maxBytes,
      diagnosis.limits.maxFileBytes,
      diagnosis.limits.enumerationTimeoutMs,
    ],
  );
  const supportId = result.rows[0]?.support_id;
  return supportId ? { outcome: "recorded", supportId } : { outcome: "preserved_existing" };
}

/**
 * Record a post-failure safety action. It never touches the primary cause, and
 * its counter saturates so a redelivery storm cannot grow the row without bound.
 */
export async function recordWorkspaceBridgeSecondaryAction(
  pool: PgPool,
  input: { sessionId: string; turnId: string; action: WorkspaceBridgeSecondaryAction },
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_turn_bridge_diagnoses (
       session_id, turn_id, support_id, diagnosis_version,
       secondary_action, secondary_first_at, secondary_count
     )
     VALUES ($1, $2, $3, $4, $5, NOW(), 1)
     ON CONFLICT (session_id, turn_id) DO UPDATE
        SET secondary_action = COALESCE(agent_turn_bridge_diagnoses.secondary_action, EXCLUDED.secondary_action),
            secondary_first_at = COALESCE(agent_turn_bridge_diagnoses.secondary_first_at, EXCLUDED.secondary_first_at),
            secondary_count = LEAST(agent_turn_bridge_diagnoses.secondary_count + 1, $6::integer)`,
    [
      input.sessionId,
      input.turnId,
      newBridgeDiagnosisSupportId(),
      WORKSPACE_BRIDGE_DIAGNOSIS_VERSION,
      input.action,
      WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT,
    ],
  );
}

/**
 * Record whatever classification a rejected bridge call carried. A rejection
 * that is not a bridge context failure, and a worker without a pool, are both
 * no-ops: diagnostics are observability, and must never turn a failing turn
 * into a differently failing turn.
 */
export async function recordTurnBridgeDiagnosis(
  pool: PgPool | null | undefined,
  input: { sessionId: string; turnId: string; error: unknown },
): Promise<WorkspaceBridgePrimaryWrite | null> {
  const diagnosis = workspaceBridgeDiagnosisOf(input.error);
  if (!pool || !diagnosis) return null;
  return recordPrimaryWorkspaceBridgeDiagnosis(pool, {
    sessionId: input.sessionId,
    turnId: input.turnId,
    diagnosis,
  });
}

/** Read one turn's durable diagnosis. */
export async function loadWorkspaceBridgeDiagnosis(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<StoredWorkspaceBridgeDiagnosis | null> {
  const result = await pool.query<StoredRow>(
    `SELECT support_id, diagnosis_version, direction, phase, reason,
            selected_files, selected_bytes, failed_paths,
            secondary_action, secondary_count
       FROM agent_turn_bridge_diagnoses
      WHERE session_id = $1
        AND turn_id = $2`,
    [input.sessionId, input.turnId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const secondaryCount = numberOrNull(row.secondary_count) ?? 0;
  return {
    supportId: row.support_id,
    diagnosisVersion: row.diagnosis_version,
    primary:
      row.direction && row.phase && row.reason
        ? {
            direction: row.direction as WorkspaceBridgeDirection,
            phase: row.phase as WorkspaceBridgePhase,
            reason: row.reason as WorkspaceBridgeFailureReason,
            selectedFiles: numberOrNull(row.selected_files),
            selectedBytes: numberOrNull(row.selected_bytes),
            failedPaths: numberOrNull(row.failed_paths),
          }
        : null,
    secondary: row.secondary_action
      ? { action: row.secondary_action as WorkspaceBridgeSecondaryAction, count: secondaryCount }
      : null,
  };
}
