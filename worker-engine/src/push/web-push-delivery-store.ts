import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";

/**
 * `push_deliveries.event` (migrations 216, 374, 375): the agent's settlement outcomes, the people
 * pushes on an assigned task (`task-assignment-notifier.ts`), and a teammate's @mention
 * (`task-mention-notifier.ts`).
 */
export type PushDeliveryEvent = "needs_input" | "failed" | "finished" | "assigned" | "message" | "mention";
/** The mention event has its own hourly cap in the admission ledger; every other event shares one. */
export const MENTION_PUSH_EVENT = "mention" satisfies PushDeliveryEvent;
export type PushDecisionOutcome = "suppressed_read" | "suppressed_prefs" | "suppressed_rate";
export type PushTerminalOutcome = "sent" | "failed" | "expired";
export type PushErrorCategory = `http_${number}` | "timeout" | "network_error" | "subscription_changed";

export interface PushSubscriptionSnapshot {
  id: string;
  userId: string;
  sessionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  hidePreview: boolean;
}

export interface ReservePushAttemptInput {
  userId: string;
  taskId: string;
  event: PushDeliveryEvent;
  transitionKey: string;
  endpointHash: string;
  subscription: PushSubscriptionSnapshot;
  now: Date;
}

export interface PushDeliveryReservation extends ReservePushAttemptInput {
  deliveryId: string;
}

export type PushReservationResult =
  | { kind: "reserved"; reservation: PushDeliveryReservation }
  | { kind: "duplicate" }
  | { kind: "subscription_changed" };

export type WebPushTransportResult =
  | { kind: "http"; status: number }
  | { kind: "network"; category: "timeout" | "network_error" };

export interface DeliveryExecutionResult {
  outcome: PushTerminalOutcome;
  statusCode: number | null;
  errorCategory: PushErrorCategory | null;
}

export interface RecordPushDecisionInput {
  userId: string;
  taskId: string;
  event: PushDeliveryEvent;
  transitionKey: string;
  outcome: PushDecisionOutcome;
  now?: Date;
}

export interface AdmitPushSettlementInput {
  userId: string;
  taskId: string;
  event: PushDeliveryEvent;
  transitionKey: string;
  maxPerUserPerHour: number;
  now: Date;
}
export type PushSettlementAdmission = { kind: "admitted" } | { kind: "suppressed_rate" } | { kind: "duplicate" };

export interface WebPushDeliveryStore {
  recordDecision(input: RecordPushDecisionInput): Promise<void>;
  admitSettlement(input: AdmitPushSettlementInput): Promise<PushSettlementAdmission>;
  settleSettlement(
    input: Omit<AdmitPushSettlementInput, "maxPerUserPerHour"> & { outcome: "sent" | "failed" },
  ): Promise<void>;
  reserveAttempt(input: ReservePushAttemptInput): Promise<PushReservationResult>;
  executeReservedAttempt(
    reservation: PushDeliveryReservation,
    transport: () => Promise<WebPushTransportResult>,
  ): Promise<DeliveryExecutionResult>;
}

interface StoreHooks {
  beforeTerminalWrite?: (result: DeliveryExecutionResult) => void | Promise<void>;
  afterLedgerWrite?: (result: DeliveryExecutionResult) => void | Promise<void>;
}

interface SubscriptionRow {
  id: string;
  user_id: string;
  session_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  hide_preview: boolean;
}

function snapshotMatches(row: SubscriptionRow | undefined, expected: PushSubscriptionSnapshot): boolean {
  return (
    row?.id === expected.id &&
    row.user_id === expected.userId &&
    row.session_id === expected.sessionId &&
    row.endpoint === expected.endpoint &&
    row.p256dh === expected.p256dh &&
    row.auth === expected.auth &&
    row.hide_preview === expected.hidePreview
  );
}

function classifyTransport(result: WebPushTransportResult): DeliveryExecutionResult {
  if (result.kind === "network") {
    return { outcome: "failed", statusCode: null, errorCategory: result.category };
  }
  if (result.status >= 200 && result.status <= 299) {
    return { outcome: "sent", statusCode: result.status, errorCategory: null };
  }
  if (result.status === 404 || result.status === 410) {
    return { outcome: "expired", statusCode: result.status, errorCategory: `http_${result.status}` };
  }
  return { outcome: "failed", statusCode: result.status, errorCategory: `http_${result.status}` };
}

async function rollback(client: PoolClient): Promise<void> {
  await client.query("ROLLBACK").catch(() => {});
}

export function createWebPushDeliveryStore(pool: PgPool, hooks: StoreHooks = {}): WebPushDeliveryStore {
  async function recordDecision(input: RecordPushDecisionInput): Promise<void> {
    const now = input.now ?? new Date();
    await pool.query(
      `INSERT INTO push_deliveries (
         user_id, task_id, event, transition_key, endpoint_hash, outcome, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, NULL, $5, $6, $6)
       ON CONFLICT (user_id, task_id, transition_key) WHERE endpoint_hash IS NULL DO NOTHING`,
      [input.userId, input.taskId, input.event, input.transitionKey, input.outcome, now],
    );
  }

  async function admitSettlement(input: AdmitPushSettlementInput): Promise<PushSettlementAdmission> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query<{ id: string }>("SELECT id FROM users WHERE id = $1 FOR UPDATE", [input.userId]);
      if (!user.rows[0]) throw new Error("Push settlement user does not exist");
      const prior = await client.query(
        "SELECT id FROM push_deliveries WHERE user_id = $1 AND task_id = $2 AND transition_key = $3 AND endpoint_hash IS NULL",
        [input.userId, input.taskId, input.transitionKey],
      );
      if (prior.rows[0]) {
        await client.query("COMMIT");
        return { kind: "duplicate" };
      }
      // Mention pushes have their own hourly cap; every other task push (agent
      // settlement, assigned, message) shares one. A burst of one class never
      // silences the other.
      const recent = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM push_deliveries
          WHERE user_id = $1 AND endpoint_hash IS NULL AND outcome IN ('attempting', 'sent')
            AND created_at >= $2::timestamptz - INTERVAL '1 hour'
            AND (event = $3::text) = $4::boolean`,
        [input.userId, input.now, MENTION_PUSH_EVENT, input.event === MENTION_PUSH_EVENT],
      );
      const outcome = Number(recent.rows[0]?.count ?? 0) >= input.maxPerUserPerHour ? "suppressed_rate" : "attempting";
      await client.query(
        `INSERT INTO push_deliveries (user_id, task_id, event, transition_key, endpoint_hash, outcome, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $6)`,
        [input.userId, input.taskId, input.event, input.transitionKey, outcome, input.now],
      );
      await client.query("COMMIT");
      return outcome === "attempting" ? { kind: "admitted" } : { kind: "suppressed_rate" };
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async function settleSettlement(
    input: Omit<AdmitPushSettlementInput, "maxPerUserPerHour"> & { outcome: "sent" | "failed" },
  ): Promise<void> {
    const result = await pool.query(
      `UPDATE push_deliveries SET outcome = $5, updated_at = $6 WHERE user_id = $1 AND task_id = $2 AND event = $4 AND transition_key = $3 AND endpoint_hash IS NULL AND outcome = 'attempting'`,
      [input.userId, input.taskId, input.transitionKey, input.event, input.outcome, input.now],
    );
    if (result.rowCount !== 1) throw new Error("Push settlement completion did not update exactly one admission");
  }

  async function reserveAttempt(input: ReservePushAttemptInput): Promise<PushReservationResult> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query<{ id: string }>("SELECT id FROM users WHERE id = $1 FOR UPDATE", [input.userId]);
      if (!user.rows[0]) throw new Error("Web Push reservation user does not exist");
      const subscription = await client.query<SubscriptionRow>(
        `SELECT id, user_id, session_id, endpoint, p256dh, auth, hide_preview
           FROM push_subscriptions
          WHERE id = $1 AND user_id = $2
          FOR UPDATE`,
        [input.subscription.id, input.userId],
      );
      if (!snapshotMatches(subscription.rows[0], input.subscription)) {
        await client.query("COMMIT");
        return { kind: "subscription_changed" };
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO push_deliveries (
           user_id, task_id, event, transition_key, endpoint_hash, outcome, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'attempting', $6, $6)
         ON CONFLICT (task_id, transition_key, endpoint_hash) WHERE endpoint_hash IS NOT NULL DO NOTHING
         RETURNING id`,
        [input.userId, input.taskId, input.event, input.transitionKey, input.endpointHash, input.now],
      );
      await client.query("COMMIT");
      const deliveryId = inserted.rows[0]?.id;
      return deliveryId ? { kind: "reserved", reservation: { ...input, deliveryId } } : { kind: "duplicate" };
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async function executeReservedAttempt(
    reservation: PushDeliveryReservation,
    transport: () => Promise<WebPushTransportResult>,
  ): Promise<DeliveryExecutionResult> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const subscription = await client.query<SubscriptionRow>(
        `SELECT id, user_id, session_id, endpoint, p256dh, auth, hide_preview
           FROM push_subscriptions
          WHERE id = $1
          FOR UPDATE`,
        [reservation.subscription.id],
      );
      if (!snapshotMatches(subscription.rows[0], reservation.subscription)) {
        const changed: DeliveryExecutionResult = {
          outcome: "failed",
          statusCode: null,
          errorCategory: "subscription_changed",
        };
        await hooks.beforeTerminalWrite?.(changed);
        await settleLedger(client, reservation.deliveryId, changed, new Date());
        await client.query("COMMIT");
        return changed;
      }

      const result = classifyTransport(await transport());
      await hooks.beforeTerminalWrite?.(result);
      const now = new Date();
      await settleLedger(client, reservation.deliveryId, result, now);
      await hooks.afterLedgerWrite?.(result);
      if (result.outcome === "sent") {
        await mutateExactSubscription(
          client,
          reservation.subscription,
          `UPDATE push_subscriptions
              SET last_success_at = $8, last_failure_at = NULL, last_error = NULL,
                  failure_count = 0, last_used_at = $8
            WHERE id = $1 AND user_id = $2 AND session_id = $3
              AND endpoint = $4 AND p256dh = $5 AND auth = $6 AND hide_preview = $7`,
          now,
        );
      } else if (result.outcome === "expired") {
        await mutateExactSubscription(
          client,
          reservation.subscription,
          `DELETE FROM push_subscriptions
            WHERE id = $1 AND user_id = $2 AND session_id = $3
              AND endpoint = $4 AND p256dh = $5 AND auth = $6 AND hide_preview = $7`,
        );
      } else {
        await mutateExactSubscription(
          client,
          reservation.subscription,
          `UPDATE push_subscriptions
              SET last_failure_at = $8, last_error = $9,
                  failure_count = failure_count + 1, last_used_at = $8
            WHERE id = $1 AND user_id = $2 AND session_id = $3
              AND endpoint = $4 AND p256dh = $5 AND auth = $6 AND hide_preview = $7`,
          now,
          result.errorCategory,
        );
      }
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  return { recordDecision, admitSettlement, settleSettlement, reserveAttempt, executeReservedAttempt };
}

async function settleLedger(
  client: PoolClient,
  deliveryId: string,
  result: DeliveryExecutionResult,
  now: Date,
): Promise<void> {
  const updated = await client.query(
    `UPDATE push_deliveries
        SET outcome = $2, status_code = $3, error_category = $4, updated_at = $5
      WHERE id = $1 AND outcome = 'attempting'`,
    [deliveryId, result.outcome, result.statusCode, result.errorCategory, now],
  );
  if (updated.rowCount !== 1) throw new Error("Web Push reservation is not attempting");
}

async function mutateExactSubscription(
  client: PoolClient,
  subscription: PushSubscriptionSnapshot,
  sql: string,
  ...extra: unknown[]
): Promise<void> {
  const result = await client.query(sql, [
    subscription.id,
    subscription.userId,
    subscription.sessionId,
    subscription.endpoint,
    subscription.p256dh,
    subscription.auth,
    subscription.hidePreview,
    ...extra,
  ]);
  if (result.rowCount !== 1) throw new Error("Web Push subscription changed during settlement");
}
