import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { ConnectError } from "../errors.ts";
import type { ExternalPrincipal } from "../principal.ts";

const CONNECT_ACTIVE_RUN_LIMIT = 3;
const log = createLogger("connect-runs");

export type AdmissionActor = { clientId: string | null };

export class RunAdmission {
  private readonly clients = new AdmissionClientLimiter(2);
  private readonly users = new AdmissionUserLimiter();

  constructor(private readonly pool: PgPool) {}

  async withLock<T>(principal: ExternalPrincipal, actor: AdmissionActor, operation: () => Promise<T>): Promise<T> {
    const releaseUser = await this.users.acquire(principal.userId);
    const releasePermit = await this.clients.acquire();
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      releasePermit();
      releaseUser();
      throw error;
    }
    let failed = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '2s'");
      const lock = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtext('connect-runs:' || $1::text)) AS locked",
        [principal.userId],
      );
      if (lock.rows[0]?.locked !== true) {
        log.info("connect.run_limit", {
          event: "connect.run_limit",
          grant_id: principal.grantId,
          client_id: actor.clientId,
          kind: principal.kind,
          reason: "start_in_progress",
          status: 200,
          error_code: "run_limit",
        });
        throw new ConnectError(
          "run_limit",
          "Another start for this account is in progress. Retry in a few seconds.",
          true,
        );
      }
      const value = await operation();
      await client.query("COMMIT");
      return value;
    } catch (error) {
      failed = true;
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release(failed);
      releasePermit();
      releaseUser();
    }
  }

  async assertCapacity(principal: ExternalPrincipal, clientId: string | null): Promise<void> {
    const active = await this.pool.query<{ agent_run_id: string }>(
      `SELECT latest.id::text AS agent_run_id
         FROM agent_sessions session
         JOIN LATERAL (
           SELECT message.id, message.content
             FROM agent_messages message
            WHERE message.session_id = session.id AND message.role = 'user' AND message.message_type = 'message'
            ORDER BY message.seq DESC, message.id DESC LIMIT 1
         ) latest ON TRUE
         JOIN connect_grants connection ON connection.id::text = latest.content->'author'->'via'->>'grantId'
        WHERE connection.user_id = $1 AND session.status IN ('queued', 'running', 'compacting')
        ORDER BY session.created_at, session.id`,
      [principal.userId],
    );
    if (active.rows.length < CONNECT_ACTIVE_RUN_LIMIT) return;
    const ids = active.rows.slice(0, CONNECT_ACTIVE_RUN_LIMIT).map((row) => row.agent_run_id);
    log.info("connect.run_limit", {
      event: "connect.run_limit",
      grant_id: principal.grantId,
      client_id: clientId,
      kind: principal.kind,
      reason: "active_cap",
      status: 200,
      error_code: "run_limit",
    });
    throw new ConnectError(
      "run_limit",
      `3 runs are already active (ids ${ids.join(", ")}). Wait with get_agent_run, then retry.`,
      true,
    );
  }
}

class AdmissionClientLimiter {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }
}

class AdmissionUserLimiter {
  private readonly users = new Map<string, { active: boolean; waiters: Array<() => void> }>();
  async acquire(userId: string): Promise<() => void> {
    const state = this.users.get(userId) ?? { active: false, waiters: [] };
    this.users.set(userId, state);
    if (state.active) await new Promise<void>((resolve) => state.waiters.push(resolve));
    state.active = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = state.waiters.shift();
      if (next) next();
      else {
        state.active = false;
        this.users.delete(userId);
      }
    };
  }
}
