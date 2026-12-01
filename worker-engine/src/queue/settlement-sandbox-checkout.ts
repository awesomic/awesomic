/**
 * Sandbox acquisition for settlement-only recovery.
 *
 * When a turn's provider work is already admitted and its assistant reply is
 * already durable, recovery still needs a sandbox — the workspace and private
 * chat context have to be pulled out of it. It must NOT need, and must not be
 * able to obtain, the authority to run the provider again.
 *
 * That separation is structural rather than conventional:
 *
 *  - this module imports `acquireChatSandbox`, which mints no tokens, and
 *    never imports `grantChatSandboxProviderTokens`, the single place broker
 *    tokens come into existence;
 *  - its return type is `AcquiredSandbox`, which has no `proxyToken` or
 *    `proxyTokens` field for a token to be carried in;
 *  - it never imports the provider admission ledger, the provider registry, or
 *    the warm-lease checkout that refuses an already-admitted turn.
 *
 * The file bridge drives the sandbox from the worker side — exec, read, write
 * through the backend — so it needs none of the callback tokens the provider
 * needs. Settlement therefore loses nothing by being unable to mint them.
 *
 * The replay fence stays exactly as it is. This path deliberately does not
 * consult it, because it is not asking to run a provider; asking would be the
 * bug, since the honest answer for a settling turn is always "already
 * admitted".
 */

import type { PgPool } from "@/db/pool.ts";
import type { SandboxBackend } from "@/sandbox/backend.ts";
import { VercelSandboxBackend } from "@/sandbox/backends/vercel.ts";
import { type AcquiredSandbox, acquireChatSandbox } from "@/sandbox/lifecycle.ts";
import { sandboxEgressAllowDomains } from "./sandbox-turn-policy.ts";

export interface SettlementSandboxCheckoutInput {
  taskId: string;
  projectId?: string | null;
  /** Recorded for provenance only; it grants nothing here. */
  sessionId: string;
  turnId: string;
  snapshotId: string | null;
  signal: AbortSignal;
  /** Test seam for pinning the contract without provisioning a paid sandbox. */
  backend?: SandboxBackend;
  acquire?: typeof acquireChatSandbox;
}

/**
 * Acquire the sandbox a settling turn needs, with no provider authority
 * attached. The result cannot be handed to a provider run: there is no token in
 * it to authenticate one.
 */
export function acquireSettlementSandbox(input: SettlementSandboxCheckoutInput): Promise<AcquiredSandbox> {
  const acquire = input.acquire ?? acquireChatSandbox;
  return acquire({
    backend: input.backend ?? new VercelSandboxBackend(),
    taskId: input.taskId,
    projectId: input.projectId,
    snapshotId: input.snapshotId,
    egressAllowDomains: sandboxEgressAllowDomains(),
    // No runScope/turnScope: those exist to bind a minted token to a turn, and
    // this path mints none. Recovery generation is likewise a provider-admission
    // concept and is deliberately absent.
    signal: input.signal,
  });
}

/** The chat's task or project is archived or gone: settlement must not wake, create, or adopt a VM for it. */
export class SettlementProjectArchivedError extends Error {
  readonly code = "SETTLEMENT_PROJECT_ARCHIVED";

  constructor(readonly taskId: string) {
    super("Settlement recovery refused: the chat or its project is archived or deleted");
    this.name = "SettlementProjectArchivedError";
  }
}

/** Throw `SettlementProjectArchivedError` when the task is missing or it or its project is archived. */
export async function assertSettlementProjectActive(pool: PgPool, taskId: string): Promise<void> {
  const result = await pool.query<{ archived: boolean }>(
    `SELECT (t.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR p.status = 'archived') AS archived
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row || row.archived === true) throw new SettlementProjectArchivedError(taskId);
}
