// worker-engine/src/monitoring/connector-usage-store.ts
//
// The one writer of `connector_usage` rows (connected-app calls). Unlike every
// other usage kind, an app charge names its payer itself instead of reading it
// off the chat: the apps service writes it when the call returns, with the
// turn author and the chat's team it checked the balance against, and the
// daily reconciliation writes the calls live billing missed with the payer
// recorded for their Composio session (`app_session_payers`, migration 352).
// So a call is billed to the person whose turn made it even when another
// member's turn settles the chat next, and even after the chat is deleted.

import type { PgPool } from "@/db/pool.ts";

/** Namespace of connected-app usage keys; disjoint from every media key. */
const CONNECTOR_USAGE_KEY_PREFIX = "connector_usage:";

/**
 * Durable key for one connected-app charge, built from the host-generated,
 * globally unique occurrence id alone (`composio:<log_id>`). It is deliberately
 * turn- and session-independent: the live write and log reconciliation derive
 * the identical key, so one Composio charge can never be billed twice (unique
 * index, migration 346).
 */
export function connectorUsageIdempotencyKey(occurrenceId: string): string {
  return `${CONNECTOR_USAGE_KEY_PREFIX}${occurrenceId}`;
}

export interface ConnectorUsageCharge {
  /** The chat the call ran in. The row keeps no chat link when that chat no longer exists. */
  sessionId: string | null;
  /** Who pays: the turn's author (a scheduled run's owner). */
  userId: string;
  /** The chat's team, or null for the person's personal balance — the payer the balance check read. */
  teamId: string | null;
  model: string;
  /** Raw USD; the margin is applied at read time like every other cost. */
  costUsd: number;
  /** `connectorUsageIdempotencyKey(...)` of the call. */
  idempotencyKey: string;
  rawUsageJson?: unknown;
}

/**
 * Writes one app charge, at most once per key. Returns false when the key was
 * already billed. Studio-funded always: a personal provider subscription never
 * pays for Composio.
 */
export async function insertConnectorUsage(
  pool: Pick<PgPool, "query">,
  charge: ConnectorUsageCharge,
): Promise<boolean> {
  if (!charge.idempotencyKey.startsWith(CONNECTOR_USAGE_KEY_PREFIX)) {
    throw new Error("connector_usage requires a connector_usage idempotency key");
  }
  if (!Number.isFinite(charge.costUsd) || charge.costUsd < 0) {
    throw new Error("connector_usage requires a non-negative cost");
  }
  const result = await pool.query(
    `INSERT INTO usage_records (
        session_id, user_id, team_id, type, model,
        input_tokens, output_tokens, cost_usd, cost_usd_source, raw_usage_json,
        auth_source, funding_source, idempotency_key
     )
     VALUES (
        (SELECT id FROM agent_sessions WHERE id = $1::uuid), $2, $3, 'connector_usage', $4,
        0, 0, $5, 'provider', $6::jsonb,
        'studio', 'studio', $7
     )
     ON CONFLICT (idempotency_key) WHERE type = 'connector_usage' DO NOTHING`,
    [
      charge.sessionId,
      charge.userId,
      charge.teamId,
      charge.model,
      Math.round(charge.costUsd * 1e6) / 1e6,
      charge.rawUsageJson === undefined ? null : JSON.stringify(charge.rawUsageJson),
      charge.idempotencyKey,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}
