/**
 * DB-backed runtime tokens for persistent Droplets. Unlike the stateless
 * in-memory `sbx_` proxy token (sandbox/proxy/tokens.ts), these are revocable and
 * audience-scoped, so suspend / non-payment / abuse can fail closed across worker
 * restarts (RFC line 351).
 *
 * Only a SHA-256 hash of the token is stored; the plaintext is returned once at
 * mint and never persisted or logged (RFC "Never store ... runtime bearer
 * token"). Every verify enforces the full RFC check set: hash exists, audience
 * matches the endpoint, server/project/session match, not expired, not revoked,
 * and the server status allows the operation.
 */

import { createHash, randomBytes } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  RUNTIME_RUNNER_HEARTBEAT_SUCCESSOR_REISSUE_AFTER_MS,
  RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
  RUNTIME_TOKEN_PREFIX,
  type RuntimeTokenAudience,
} from "./runtime-wire.ts";

export { RUNTIME_TOKEN_PREFIX } from "./runtime-wire.ts";

const heartbeatLog = createLogger("runtime-runner");

/**
 * Server statuses where a runtime token is NOT honored. `payment_past_due` is
 * deliberately absent — tokens stay live during the dunning grace window; only
 * `suspended` (and the terminal/teardown states) revoke access (RFC Billing).
 */
export const RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES = [
  "suspended",
  "abuse_suspended",
  "deleting",
  "deleted",
  "provision_failed",
] as const;

export interface IssueRuntimeTokenInput {
  audience: RuntimeTokenAudience;
  teamId: string;
  serverId: string;
  projectId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
  ttlMs: number;
}

export interface IssuedRuntimeToken {
  id: string;
  token: string; // plaintext — returned ONCE, never persisted
  expiresAt: Date;
}

export interface IssueHeartbeatSuccessorInput {
  predecessorTokenId: string;
  serverId: string;
  teamId: string;
  projectId: string | null;
  ttlMs: number;
}

export interface VerifyRuntimeTokenInput {
  token: string;
  audience: RuntimeTokenAudience;
  serverId?: string;
  projectId?: string;
  /**
   * Independently known session scope. Callers verifying non-session runtime
   * tokens must deliberately pass null; omission must never trust the scope
   * read from the token row itself.
   */
  sessionId: string | null;
  /**
   * Set false for high-frequency authorization checks that must not claim
   * first use or write `last_seen_at`. The default preserves the existing
   * touch-and-report-first-use behavior.
   */
  touch?: boolean;
}

export interface RuntimeTokenLivenessInput {
  tokenId: string;
  audience: RuntimeTokenAudience;
  serverId: string;
  sessionId: string | null;
}

export interface VerifyRunnerCommandTokenInput {
  token: string;
  serverId?: string;
}

export interface VerifyAndConsumeRunnerProvisioningTokenInput {
  token: string;
  serverId?: string;
  projectId: string;
  sessionId: string;
}

export type VerifyRuntimeTokenResult =
  | {
      ok: true;
      tokenId: string;
      serverId: string;
      teamId: string;
      projectId: string | null;
      sessionId: string | null;
      turnId?: string | null;
      expiresAt?: Date;
      /** True only for the verifier that atomically changes last_seen_at from NULL. */
      firstUse?: boolean;
    }
  | { ok: false; reason: "not_found" | "wrong_audience" | "expired" | "revoked" | "server_blocked" | "scope_mismatch" };

export function hashRuntimeToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface RuntimeTokenStore {
  issue(input: IssueRuntimeTokenInput): Promise<IssuedRuntimeToken>;
  issueHeartbeatSuccessor(input: IssueHeartbeatSuccessorInput): Promise<IssuedRuntimeToken | null>;
  verify(input: VerifyRuntimeTokenInput): Promise<VerifyRuntimeTokenResult>;
  revokeOlderHeartbeatTokens(input: { serverId: string; keepTokenId: string }): Promise<number>;
  /** Memory broker only: resolve server-owned session/current-message scope from the opaque token. */
  verifyBoundTurn?(input: { token: string; audience: RuntimeTokenAudience }): Promise<VerifyRuntimeTokenResult>;
  /** Fail-closed post-exchange check for one exact runtime-token row. */
  isActive?(input: RuntimeTokenLivenessInput): Promise<boolean>;
  /**
   * Authenticate a presented runner.command capability and return its
   * server-side session scope. Unlike verify(), this does not accept a
   * caller-provided session id: the stored token scope is the authority.
   */
  verifyRunnerCommand?(input: VerifyRunnerCommandTokenInput): Promise<VerifyRuntimeTokenResult>;
  verifyAndConsumeRunnerProvisioning?(
    input: VerifyAndConsumeRunnerProvisioningTokenInput,
  ): Promise<VerifyRuntimeTokenResult>;
  /**
   * Atomic one-time-use verify: for genuinely one-shot tokens (e.g. the
   * cloud-init bundle fetch), a separate verify() + revoke() pair leaves a
   * TOCTOU window where two near-simultaneous requests with the same leaked
   * token can both pass verify() before either commits its revoke. This does
   * the check-and-consume as one statement. Do NOT use this for tokens that
   * are legitimately verified many times over their TTL (heartbeat, tunnel
   * poll/complete, preview route) — it revokes on the FIRST successful call.
   */
  verifyAndConsume(input: VerifyRuntimeTokenInput): Promise<VerifyRuntimeTokenResult>;
  revokeForServer(serverId: string): Promise<number>;
  /**
   * Turn-start ownership transfer: revoke every live TURN-BOUND token this
   * session's EARLIER turns issued, keeping the turn named here. Turn-bound =
   * issued with a `turn_id` (`issueRuntimeProxyTokens`: templates.rag,
   * project.files.mutation, site.management, memory, transfer, studio.tools,
   * browser.browse and the four llm.* audiences). The three agent-held
   * audiences that lane issues WITHOUT a turn (openrouter.image, video.studio,
   * app.runtime) are session-scoped by their brokers' own design and are out of
   * this sweep's scope, as are the server-scoped audiences (runner.heartbeat,
   * runner.command, runner.provision, logs.ingest, preview.route). A session's turns are serialized, so
   * when the next turn starts the previous one has ended — this closes a lost
   * turn-end revoke durably before the session is published `running`, so no
   * broker can accept the old turn's token during the new turn's startup.
   */
  revokeSessionTurnTokens(input: { sessionId: string; exceptTurnId: string }): Promise<number>;
  revoke(id: string): Promise<void>;
}

interface VerifyRow {
  id: string;
  audience: string;
  team_id: string;
  server_id: string;
  project_id: string | null;
  session_id: string | null;
  turn_id: string | null;
  expires_at: Date;
  revoked_at: Date | null;
  server_status: string;
}

export function createRuntimeTokenStore(pool: PgPool): RuntimeTokenStore {
  return {
    async issue(input) {
      const token = `${RUNTIME_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const expiresAt = new Date(Date.now() + input.ttlMs);
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO runtime_tokens (token_hash, audience, team_id, server_id, project_id, session_id, turn_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          hashRuntimeToken(token),
          input.audience,
          input.teamId,
          input.serverId,
          input.projectId ?? null,
          input.sessionId ?? null,
          input.turnId ?? null,
          expiresAt,
        ],
      );
      const inserted = rows[0];
      if (!inserted) throw new Error("runtime token insert returned no row");
      return { id: inserted.id, token, expiresAt };
    },

    async issueHeartbeatSuccessor(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Serialize successor issuance per server as well as locking the exact
        // predecessor. Two still-live predecessors must not each mint an
        // outstanding token on different workers.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [input.serverId]);
        const predecessor = await client.query<{ id: string }>(
          `SELECT id
             FROM runtime_tokens
            WHERE id = $1
              AND server_id = $2
              AND team_id = $3
              AND project_id IS NOT DISTINCT FROM $4
              AND audience = $5
              AND revoked_at IS NULL
              AND expires_at > NOW()
            FOR UPDATE`,
          [
            input.predecessorTokenId,
            input.serverId,
            input.teamId,
            input.projectId,
            RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
          ],
        );
        const predecessorRow = predecessor.rows[0];
        if (!predecessorRow) {
          heartbeatLog.warn("heartbeat successor issuance refused", {
            server_id: input.serverId,
            reason: "predecessor_superseded",
          });
          await client.query("COMMIT");
          return null;
        }
        const newer = await client.query<{ id: string; last_seen_at: Date | null; abandoned: boolean }>(
          `SELECT newer.id,
                  newer.last_seen_at,
                  newer.created_at <= NOW() - ($4::double precision * interval '1 millisecond') AS abandoned
             FROM runtime_tokens newer
            WHERE newer.server_id = $1
              AND newer.audience = $2
              AND newer.revoked_at IS NULL
              AND newer.expires_at > NOW()
              AND newer.id <> $3
              AND newer.created_at >= (SELECT created_at FROM runtime_tokens WHERE id = $3)
            ORDER BY newer.created_at DESC
            FOR UPDATE`,
          [
            input.serverId,
            RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
            predecessorRow.id,
            RUNTIME_RUNNER_HEARTBEAT_SUCCESSOR_REISSUE_AFTER_MS,
          ],
        );
        if (newer.rows.some((row) => row.last_seen_at !== null)) {
          heartbeatLog.warn("heartbeat successor issuance refused", {
            server_id: input.serverId,
            reason: "predecessor_superseded",
          });
          await client.query("COMMIT");
          return null;
        }
        if (newer.rows.some((row) => !row.abandoned)) {
          heartbeatLog.warn("heartbeat successor issuance refused", {
            server_id: input.serverId,
            reason: "successor_outstanding",
          });
          await client.query("COMMIT");
          return null;
        }
        if (newer.rows.length > 0) {
          await client.query(
            `UPDATE runtime_tokens
                SET revoked_at = NOW()
              WHERE id = ANY($1::uuid[])
                AND revoked_at IS NULL`,
            [newer.rows.map((row) => row.id)],
          );
        }

        const token = `${RUNTIME_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
        const expiresAt = new Date(Date.now() + input.ttlMs);
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO runtime_tokens (token_hash, audience, team_id, server_id, project_id, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [
            hashRuntimeToken(token),
            RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT,
            input.teamId,
            input.serverId,
            input.projectId,
            expiresAt,
          ],
        );
        const row = inserted.rows[0];
        if (!row) throw new Error("runtime heartbeat successor insert returned no row");
        await client.query("COMMIT");
        return { id: row.id, token, expiresAt };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async verify(input) {
      const { rows } = await pool.query<VerifyRow>(
        `SELECT t.id, t.audience, t.team_id, t.server_id, t.project_id, t.session_id, t.turn_id,
                t.expires_at, t.revoked_at, s.status AS server_status
           FROM runtime_tokens t
           JOIN runtime_servers s ON s.id = t.server_id
          WHERE t.token_hash = $1`,
        [hashRuntimeToken(input.token)],
      );
      const row = rows[0];
      if (!row) return { ok: false, reason: "not_found" };
      if (row.audience !== input.audience) return { ok: false, reason: "wrong_audience" };
      if (row.revoked_at) return { ok: false, reason: "revoked" };
      if (row.expires_at.getTime() <= Date.now()) return { ok: false, reason: "expired" };
      if ((RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES as readonly string[]).includes(row.server_status)) {
        return { ok: false, reason: "server_blocked" };
      }
      if (input.serverId && row.server_id !== input.serverId) return { ok: false, reason: "scope_mismatch" };
      if (input.projectId && row.project_id !== input.projectId) return { ok: false, reason: "scope_mismatch" };
      if (row.session_id !== input.sessionId) return { ok: false, reason: "scope_mismatch" };
      if (input.touch === false) {
        return {
          ok: true,
          tokenId: row.id,
          serverId: row.server_id,
          teamId: row.team_id,
          projectId: row.project_id,
          sessionId: row.session_id,
          turnId: row.turn_id,
          expiresAt: row.expires_at,
        };
      }
      // Lock and return the prior value in the same statement so concurrent
      // workers cannot both claim the token's first successful use. The locked
      // read re-checks validity: a token `issueHeartbeatSuccessor` revoked as an
      // abandoned successor between the read above and this lock must not be
      // marked first-used, or the route would revoke its live predecessor on the
      // authority of a dead token and lock the runner out. A failure of this
      // statement propagates like the read above: an `ok` result always means
      // the locked statement saw a live row, since the heartbeat route revokes
      // older tokens on every verified call, not only on first use.
      const firstUseResult = await pool.query<{ first_use: boolean }>(
        `WITH previous AS MATERIALIZED (
             SELECT id, last_seen_at IS NULL AS first_use
               FROM runtime_tokens
              WHERE id = $1
                AND revoked_at IS NULL
                AND expires_at > NOW()
              FOR UPDATE
           ), updated AS (
             UPDATE runtime_tokens token
                SET last_seen_at = NOW()
               FROM previous
              WHERE token.id = previous.id
          RETURNING previous.first_use
           )
           SELECT first_use FROM updated`,
        [row.id],
      );
      if (firstUseResult.rows.length === 0) return { ok: false, reason: "revoked" };
      return {
        ok: true,
        tokenId: row.id,
        serverId: row.server_id,
        teamId: row.team_id,
        projectId: row.project_id,
        sessionId: row.session_id,
        turnId: row.turn_id,
        expiresAt: row.expires_at,
        firstUse: firstUseResult.rows[0]?.first_use ?? false,
      };
    },

    async revokeOlderHeartbeatTokens(input) {
      const { rowCount } = await pool.query(
        `UPDATE runtime_tokens older
            SET revoked_at = NOW()
          WHERE older.server_id = $1
            AND older.audience = $3
            AND older.revoked_at IS NULL
            AND older.id <> $2
            AND older.created_at < (
              SELECT kept.created_at
                FROM runtime_tokens kept
               WHERE kept.id = $2
                 AND kept.server_id = $1
                 AND kept.audience = $3
            )`,
        [input.serverId, input.keepTokenId, RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT],
      );
      return rowCount ?? 0;
    },

    async verifyBoundTurn(input) {
      const { rows } = await pool.query<VerifyRow>(
        `SELECT t.id, t.audience, t.team_id, t.server_id, t.project_id, t.session_id, t.turn_id,
                t.expires_at, t.revoked_at, s.status AS server_status
           FROM runtime_tokens t JOIN runtime_servers s ON s.id=t.server_id
          WHERE t.token_hash=$1`,
        [hashRuntimeToken(input.token)],
      );
      const row = rows[0];
      if (!row) return { ok: false, reason: "not_found" };
      if (row.audience !== input.audience) return { ok: false, reason: "wrong_audience" };
      if (row.revoked_at) return { ok: false, reason: "revoked" };
      if (row.expires_at.getTime() <= Date.now()) return { ok: false, reason: "expired" };
      if ((RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES as readonly string[]).includes(row.server_status))
        return { ok: false, reason: "server_blocked" };
      if (!row.session_id || !row.turn_id) return { ok: false, reason: "scope_mismatch" };
      return {
        ok: true,
        tokenId: row.id,
        serverId: row.server_id,
        teamId: row.team_id,
        projectId: row.project_id,
        sessionId: row.session_id,
        turnId: row.turn_id,
      };
    },

    async isActive(input) {
      const { rows } = await pool.query<VerifyRow>(
        `SELECT t.id, t.audience, t.team_id, t.server_id, t.project_id, t.session_id, t.turn_id,
                t.expires_at, t.revoked_at, s.status AS server_status
           FROM runtime_tokens t
           JOIN runtime_servers s ON s.id = t.server_id
          WHERE t.id = $1`,
        [input.tokenId],
      );
      const row = rows[0];
      return Boolean(
        row &&
          row.audience === input.audience &&
          !row.revoked_at &&
          row.expires_at.getTime() > Date.now() &&
          !(RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES as readonly string[]).includes(row.server_status) &&
          row.server_id === input.serverId &&
          row.session_id === input.sessionId,
      );
    },

    async verifyRunnerCommand(input) {
      const { rows } = await pool.query<VerifyRow>(
        `SELECT t.id, t.audience, t.team_id, t.server_id, t.project_id, t.session_id,
                t.expires_at, t.revoked_at, s.status AS server_status
           FROM runtime_tokens t
           JOIN runtime_servers s ON s.id = t.server_id
          WHERE t.token_hash = $1
            AND t.audience = 'runner.command'
            AND t.session_id IS NOT NULL`,
        [hashRuntimeToken(input.token)],
      );
      const row = rows[0];
      if (!row) return { ok: false, reason: "not_found" };
      if (row.revoked_at) return { ok: false, reason: "revoked" };
      if (row.expires_at.getTime() <= Date.now()) return { ok: false, reason: "expired" };
      if ((RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES as readonly string[]).includes(row.server_status)) {
        return { ok: false, reason: "server_blocked" };
      }
      if (input.serverId && row.server_id !== input.serverId) return { ok: false, reason: "scope_mismatch" };
      await pool.query(`UPDATE runtime_tokens SET last_seen_at = NOW() WHERE id = $1`, [row.id]).catch(() => {});
      return {
        ok: true,
        tokenId: row.id,
        serverId: row.server_id,
        teamId: row.team_id,
        projectId: row.project_id,
        sessionId: row.session_id,
      };
    },

    async verifyAndConsumeRunnerProvisioning(input) {
      const { rows } = await pool.query<VerifyRow>(
        `WITH consumed AS (
           UPDATE runtime_tokens
              SET revoked_at = NOW()
            WHERE token_hash = $1
              AND audience = 'runner.provision'
              AND session_id = $2::uuid
              AND project_id = $3::uuid
              AND ($4::uuid IS NULL OR server_id = $4::uuid)
              AND revoked_at IS NULL
              AND expires_at > NOW()
              AND EXISTS (
                SELECT 1 FROM runtime_servers s
                 WHERE s.id = runtime_tokens.server_id
                   AND s.status <> ALL($5::text[])
              )
            RETURNING *
         )
         SELECT c.*, s.status AS server_status
           FROM consumed c
           JOIN runtime_servers s ON s.id = c.server_id`,
        [
          hashRuntimeToken(input.token),
          input.sessionId,
          input.projectId,
          input.serverId ?? null,
          [...RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES],
        ],
      );
      const row = rows[0];
      if (!row) return { ok: false, reason: "not_found" };
      return {
        ok: true,
        tokenId: row.id,
        serverId: row.server_id,
        teamId: row.team_id,
        projectId: row.project_id,
        sessionId: row.session_id,
      };
    },

    async verifyAndConsume(input) {
      // Single atomic statement: the UPDATE only touches a row that is still
      // unrevoked, unexpired, AND matches every independently supplied scope,
      // so a token replayed from a sibling session (or presented for the wrong
      // audience/server/project) is left untouched rather than accidentally
      // burned. Blocked runtimes are excluded by that same
      // atomic update. Zero rows back collapses every failure mode
      // (not found / scope mismatch / already consumed / expired / blocked) into one
      // reason — an acceptable simplification for a one-shot security check
      // (the caller only needs to know consumption didn't succeed).
      const { rows } = await pool.query<VerifyRow>(
        `WITH consumed AS (
           UPDATE runtime_tokens
              SET revoked_at = NOW()
            WHERE token_hash = $1
              AND audience = $2
              AND session_id IS NOT DISTINCT FROM $3::uuid
              AND ($4::uuid IS NULL OR server_id = $4::uuid)
              AND ($5::uuid IS NULL OR project_id = $5::uuid)
              AND revoked_at IS NULL
              AND expires_at > NOW()
              AND EXISTS (
                SELECT 1 FROM runtime_servers s
                 WHERE s.id = runtime_tokens.server_id
                   AND s.status <> ALL($6::text[])
              )
            RETURNING *
         )
         SELECT c.*, s.status AS server_status
           FROM consumed c
           JOIN runtime_servers s ON s.id = c.server_id`,
        [
          hashRuntimeToken(input.token),
          input.audience,
          input.sessionId,
          input.serverId ?? null,
          input.projectId ?? null,
          [...RUNTIME_TOKEN_BLOCKED_SERVER_STATUSES],
        ],
      );
      const row = rows[0];
      if (!row) return { ok: false, reason: "not_found" };
      return {
        ok: true,
        tokenId: row.id,
        serverId: row.server_id,
        teamId: row.team_id,
        projectId: row.project_id,
        sessionId: row.session_id,
      };
    },

    async revokeForServer(serverId) {
      const { rowCount } = await pool.query(
        `UPDATE runtime_tokens SET revoked_at = NOW() WHERE server_id = $1 AND revoked_at IS NULL`,
        [serverId],
      );
      return rowCount ?? 0;
    },

    async revokeSessionTurnTokens(input) {
      const { rowCount } = await pool.query(
        `UPDATE runtime_tokens
            SET revoked_at = NOW()
          WHERE session_id = $1
            AND turn_id IS NOT NULL
            AND turn_id <> $2
            AND revoked_at IS NULL`,
        [input.sessionId, input.exceptTurnId],
      );
      return rowCount ?? 0;
    },

    async revoke(id) {
      await pool.query(`UPDATE runtime_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, [id]);
    },
  };
}
