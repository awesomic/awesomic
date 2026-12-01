import { USER_TURN_MESSAGE_TYPES } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";
import { type CursorJwtIssuer, cursorJwtIssuerKey } from "@/sandbox/proxy/cursor-issuer.ts";

export type SandboxProviderAdmissionState = "absent" | "present";
/** The durable message shapes that count as an accepted user turn. */
export const SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES = USER_TURN_MESSAGE_TYPES;
/**
 * Durable discriminator of a server-authored repair row. No current worker
 * writes one; it is kept as the exact identity the legacy drain must match
 * (queue/legacy-follow-up-drain.ts).
 */
export const SANDBOX_SERVER_FOLLOW_UP_ADMISSION_KIND = "sandbox_server_follow_up";
export const SANDBOX_SERVER_FOLLOW_UP_KINDS = [
  "presentation_repair",
  "image_outcome_repair",
  "landing_quality_repair",
] as const;
type SandboxServerFollowUpKind = (typeof SANDBOX_SERVER_FOLLOW_UP_KINDS)[number];
export type SandboxRecoveryClaimState =
  | { state: "claimed"; recoveryOwner: string }
  | { state: "already_claimed" | "provider_admitted" };
export type SandboxProviderCheckoutGeneration =
  | { recoveryGeneration: 0; recoveryOwner: null }
  | { recoveryGeneration: 1; recoveryOwner: string }
  | "provider_admitted";

/**
 * Persist server-owned repair identity before queueing it. The system-owned
 * row is deliberately not a public user message, but gives sandbox admission
 * and recovery the same durable, per-turn CAS used by ordinary user turns.
 */
export async function persistSandboxServerFollowUpAdmissionEvidence(
  pool: PgPool,
  input: {
    sessionId: string;
    turnId: string;
    parentTurnId: string;
    followUpKind: SandboxServerFollowUpKind;
  },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<{
      internal_kind: string | null;
      parent_turn_id: string | null;
    }>(
      `SELECT content->>'internal_kind' AS internal_kind,
              content->>'parent_turn_id' AS parent_turn_id
         FROM agent_messages
        WHERE id = $1
          AND session_id = $2
        FOR UPDATE`,
      [input.turnId, input.sessionId],
    );
    if (existing.rows[0]) {
      if (
        existing.rows[0].internal_kind !== SANDBOX_SERVER_FOLLOW_UP_ADMISSION_KIND ||
        existing.rows[0].parent_turn_id !== input.parentTurnId
      ) {
        throw new Error("Sandbox server follow-up admission identity conflicts with an existing message");
      }
      await client.query("COMMIT");
      return;
    }

    const parent = await client.query(
      `SELECT 1
         FROM agent_messages
        WHERE id = $1
          AND session_id = $2
          AND role = 'user'
          AND message_type = ANY($3::text[])
        FOR SHARE`,
      [input.parentTurnId, input.sessionId, SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES],
    );
    if (parent.rowCount !== 1) {
      throw new Error("Sandbox server follow-up parent evidence is unavailable");
    }

    const content = JSON.stringify({
      type: "message",
      role: "user",
      text: "",
      internal_kind: SANDBOX_SERVER_FOLLOW_UP_ADMISSION_KIND,
      parent_turn_id: input.parentTurnId,
      follow_up_kind: input.followUpKind,
    });
    let inserted = false;
    for (let attempt = 0; attempt < 3 && !inserted; attempt += 1) {
      const result = await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, created_at)
         SELECT $1, $2, COALESCE(MAX(seq), 0) + 1, 'system', 'message', $3::jsonb, $4, NOW()
           FROM agent_messages
          WHERE session_id = $2
         ON CONFLICT (session_id, seq) DO NOTHING
         RETURNING id`,
        [input.turnId, input.sessionId, content, input.parentTurnId],
      );
      inserted = result.rowCount === 1;
    }
    if (!inserted) {
      throw new Error("Sandbox server follow-up admission evidence could not reserve a message sequence");
    }
    // A transcript row: advance session recency, which carries the chat's
    // Recents activity (tasks.last_activity_at, migration 322).
    await client.query(
      `UPDATE agent_sessions
          SET last_message_at = GREATEST(COALESCE(last_message_at, NOW()), NOW())
        WHERE id = $1`,
      [input.sessionId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Select the signed broker generation for a worker-owned checkout. A recovery
 * claim can outlive the worker that acquired it, so redelivery must continue as
 * the sole replacement generation instead of minting another stale original
 * token. The broker still decides admission atomically on the same row.
 *
 * The admission ledger row is seeded here — checkout is always the first
 * durable touch of a turn. Turn identity must already be either an accepted
 * user message or a server-owned repair row with the exact internal marker,
 * allowed repair kind, and validated accepted parent turn. In-flight migration-202
 * evidence on the user message row is carried over on first insert, and a
 * legacy admission written after the seed (pre-208 broker during a rolling
 * deploy) is merged in via EXCLUDED on every later checkout, so a turn
 * spanning the deploy keeps its no-replay fence.
 */
export async function sandboxProviderCheckoutGeneration(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<SandboxProviderCheckoutGeneration> {
  const result = await pool.query<{ admitted: boolean; claimed: boolean; recovery_owner: string | null }>(
    `INSERT INTO sandbox_turn_admissions (session_id, turn_id, admitted_at, recovery_claimed_at)
     SELECT $2::UUID, $1::UUID, m.sandbox_provider_admitted_at,
            CASE
              WHEN m.sandbox_provider_admitted_at IS NULL AND m.sandbox_recovery_claimed_at IS NOT NULL
                THEN GREATEST(clock_timestamp(), m.sandbox_recovery_claimed_at + INTERVAL '1 microsecond')
              ELSE m.sandbox_recovery_claimed_at
            END
       FROM agent_messages m
      WHERE m.id = $1::UUID
        AND m.session_id = $2::UUID
        AND (
          (m.role = 'user' AND m.message_type = ANY($3::text[]))
          OR (
            m.role = 'system'
            AND m.message_type = 'message'
            AND m.content->>'internal_kind' = $4::text
            AND m.content->>'follow_up_kind' = ANY($5::text[])
            AND m.content->>'parent_turn_id' = m.parent_id::text
            AND EXISTS (
              SELECT 1
                FROM agent_messages parent
               WHERE parent.id = m.parent_id
                 AND parent.session_id = m.session_id
                 AND parent.role = 'user'
                 AND parent.message_type = ANY($3::text[])
            )
          )
        )
     ON CONFLICT (session_id, turn_id) DO UPDATE
        SET admitted_at = COALESCE(sandbox_turn_admissions.admitted_at, EXCLUDED.admitted_at),
            recovery_claimed_at =
              CASE
                WHEN COALESCE(sandbox_turn_admissions.admitted_at, EXCLUDED.admitted_at) IS NULL
                 AND sandbox_turn_admissions.recovery_claimed_at IS NOT NULL
                  THEN GREATEST(clock_timestamp(), sandbox_turn_admissions.recovery_claimed_at + INTERVAL '1 microsecond')
                ELSE sandbox_turn_admissions.recovery_claimed_at
              END
     RETURNING admitted_at IS NOT NULL AS admitted,
               recovery_claimed_at IS NOT NULL AS claimed,
               CASE WHEN recovery_claimed_at IS NULL THEN NULL
                    ELSE ((EXTRACT(EPOCH FROM recovery_claimed_at) * 1000000)::BIGINT)::TEXT
               END AS recovery_owner`,
    [
      input.turnId,
      input.sessionId,
      SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES,
      SANDBOX_SERVER_FOLLOW_UP_ADMISSION_KIND,
      SANDBOX_SERVER_FOLLOW_UP_KINDS,
    ],
  );
  if (result.rowCount !== 1 || !result.rows[0]) {
    throw new Error("Sandbox provider checkout evidence is unavailable");
  }
  // Provider admission is the durable no-replay fence across worker death.
  // Repeated API calls inside the still-live provider generation never return
  // through checkout, so they continue to use the already-issued token.
  if (result.rows[0].admitted) return "provider_admitted";
  if (!result.rows[0].claimed) return { recoveryGeneration: 0, recoveryOwner: null };
  if (!result.rows[0].recovery_owner) {
    throw new Error("Sandbox recovery owner evidence is unavailable");
  }
  return { recoveryGeneration: 1, recoveryOwner: result.rows[0].recovery_owner };
}

/**
 * Mark the current turn before a signed Vercel Sandbox request is sent to an
 * upstream provider. A turn whose ledger row is missing (checkout never ran)
 * or whose generation does not match fails closed.
 *
 * Rolling-deploy bridge: a checkout performed by a pre-208 worker lives only
 * on the agent_messages columns, so the seed below copies that evidence into
 * the ledger first. It requires the real accepted user-message row — a turn
 * id with neither a ledger row nor legacy evidence stays denied. Both
 * statements are idempotent, so concurrent admissions converge on one latch.
 * Delete the seed once no pre-208 worker can hold a live checkout.
 */
export async function admitSandboxProviderRequest(
  pool: PgPool,
  input: { sessionId: string; turnId: string; recoveryGeneration: 0 | 1; recoveryOwner: string | null },
): Promise<boolean> {
  await pool.query(
    `INSERT INTO sandbox_turn_admissions (session_id, turn_id, admitted_at, recovery_claimed_at)
     SELECT $2::UUID, $1::UUID, m.sandbox_provider_admitted_at, m.sandbox_recovery_claimed_at
       FROM agent_messages m
      WHERE m.id = $1::UUID
        AND m.session_id = $2::UUID
        AND m.role = 'user'
        AND m.message_type = 'message'
     ON CONFLICT (session_id, turn_id) DO NOTHING`,
    [input.turnId, input.sessionId],
  );
  const result = await pool.query(
    `UPDATE sandbox_turn_admissions
        SET admitted_at = COALESCE(admitted_at, NOW())
      WHERE turn_id = $1
        AND session_id = $2
        AND (($3 = 0 AND $4::TEXT IS NULL AND recovery_claimed_at IS NULL)
          OR ($3 = 1
            AND $4::TEXT = ((EXTRACT(EPOCH FROM recovery_claimed_at) * 1000000)::BIGINT)::TEXT))`,
    [input.turnId, input.sessionId, input.recoveryGeneration, input.recoveryOwner],
  );
  return (result.rowCount ?? 0) === 1;
}

/**
 * The worker's own record that it is launching a turn's provider, for a turn
 * whose model traffic never crosses the broker. Latches the generation-0 row
 * that checkout seeded; `owner` is set only when this call wrote the latch, so
 * only a record the worker wrote can be given back. A refusal names why: the
 * row checkout seeds is missing, a recovery generation owns it, or it is still
 * unlatched after this call's latch missed.
 */
export async function recordWorkerProviderRun(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<
  | { recorded: true; owner: string | null }
  | { recorded: false; refusal: "turn_row_missing" | "recovery_generation_owns_row" | "turn_row_unlatched" }
> {
  const latched = await pool.query<{ owner: string }>(
    `UPDATE sandbox_turn_admissions
        SET admitted_at = clock_timestamp()
      WHERE turn_id = $1
        AND session_id = $2
        AND recovery_claimed_at IS NULL
        AND admitted_at IS NULL
      RETURNING ((EXTRACT(EPOCH FROM admitted_at) * 1000000)::BIGINT)::TEXT AS owner`,
    [input.turnId, input.sessionId],
  );
  const owner = latched.rows[0]?.owner;
  if (owner) return { recorded: true, owner };
  const existing = await pool.query<{ claimed: boolean; admitted: boolean }>(
    `SELECT recovery_claimed_at IS NOT NULL AS claimed,
            admitted_at IS NOT NULL AS admitted
       FROM sandbox_turn_admissions
      WHERE turn_id = $1
        AND session_id = $2`,
    [input.turnId, input.sessionId],
  );
  const row = existing.rows[0];
  if (!row) return { recorded: false, refusal: "turn_row_missing" };
  if (row.claimed) return { recorded: false, refusal: "recovery_generation_owns_row" };
  // Unclaimed and latched by someone else first: the run is on record.
  if (row.admitted) return { recorded: true, owner: null };
  // Unclaimed and unlatched although this call's latch missed: the row changed
  // between the two statements, so nothing proves the run is on record.
  return { recorded: false, refusal: "turn_row_unlatched" };
}

/**
 * Gives back a worker record once the durable retry admitted another delivery
 * (its evidence proves the provider never reached the model), so that retry is
 * not refused as a replay. Only the exact latch the worker wrote is cleared; a
 * latch anyone else wrote stays.
 */
export async function retractWorkerProviderRun(
  pool: PgPool,
  input: { sessionId: string; turnId: string; owner: string },
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE sandbox_turn_admissions
        SET admitted_at = NULL
      WHERE turn_id = $1
        AND session_id = $2
        AND ((EXTRACT(EPOCH FROM admitted_at) * 1000000)::BIGINT)::TEXT = $3`,
    [input.turnId, input.sessionId, input.owner],
  );
  return (result.rowCount ?? 0) === 1;
}

/** One-shot provider admission for an exact reserved daily-Memory refresh attempt. */
export async function admitMemoryRefreshProviderRequest(
  pool: PgPool,
  input: {
    runId: string;
    attemptId: string;
    issuer: Extract<CursorJwtIssuer, { kind: "sandbox" }>;
    sandboxName: string;
  },
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE personal_memory_refresh_runs run
        SET provider_admitted_at = NOW()
       FROM cursor_jwt_issuers issuer
      WHERE run.id = $1 AND run.attempt_id = $2 AND run.status = 'reserved'
        AND run.lease_expires_at > NOW() AND run.provider_admitted_at IS NULL
        AND issuer.issuer_key = $3 AND issuer.owner_kind = 'memory_refresh'
        AND issuer.refresh_run_id = run.id AND issuer.refresh_attempt_id = run.attempt_id
        AND issuer.sandbox_name = $4 AND issuer.closed_at IS NULL
        AND issuer.lease_expires_at > NOW() AND issuer.expires_at > NOW()`,
    [input.runId, input.attemptId, cursorJwtIssuerKey(input.issuer), input.sandboxName],
  );
  return (result.rowCount ?? 0) === 1;
}

/** Exact durable replay evidence for one accepted turn. */
export async function sandboxProviderAdmissionState(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<SandboxProviderAdmissionState> {
  const result = await pool.query<{ admitted: boolean }>(
    `SELECT admitted_at IS NOT NULL AS admitted
       FROM sandbox_turn_admissions
      WHERE turn_id = $1
        AND session_id = $2`,
    [input.turnId, input.sessionId],
  );
  if (result.rowCount !== 1 || !result.rows[0]) {
    throw new Error("Sandbox provider admission evidence is unavailable");
  }
  return result.rows[0].admitted ? "present" : "absent";
}

/**
 * Durable one-replacement CAS. It is called only after exact control-plane
 * absence proof and before releasing or acquiring any sandbox generation.
 */
export async function claimSandboxTurnRecovery(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<SandboxRecoveryClaimState> {
  const claimed = await pool.query<{ recovery_owner: string }>(
    `UPDATE sandbox_turn_admissions
        SET recovery_claimed_at = clock_timestamp()
      WHERE turn_id = $1
        AND session_id = $2
        AND admitted_at IS NULL
        AND recovery_claimed_at IS NULL
      RETURNING ((EXTRACT(EPOCH FROM recovery_claimed_at) * 1000000)::BIGINT)::TEXT AS recovery_owner`,
    [input.turnId, input.sessionId],
  );
  if ((claimed.rowCount ?? 0) === 1 && claimed.rows[0]?.recovery_owner) {
    return { state: "claimed", recoveryOwner: claimed.rows[0].recovery_owner };
  }

  const state = await pool.query<{ admitted: boolean; claimed: boolean }>(
    `SELECT admitted_at IS NOT NULL AS admitted,
            recovery_claimed_at IS NOT NULL AS claimed
       FROM sandbox_turn_admissions
      WHERE turn_id = $1
        AND session_id = $2`,
    [input.turnId, input.sessionId],
  );
  if (state.rowCount !== 1 || !state.rows[0]) {
    throw new Error("Sandbox recovery claim evidence is unavailable");
  }
  return { state: state.rows[0].admitted ? "provider_admitted" : "already_claimed" };
}
