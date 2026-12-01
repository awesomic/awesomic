import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";
import { publishAgentStop } from "@/agent/remote-stop.ts";
import {
  AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
  type AgentSession,
  type AgentSessionStore,
} from "@/agent/session.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { requireAgentSessionOwnerOrAdmin } from "@/api/middleware/require-owner.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentEventEnvelope,
  type AgentSessionStatus,
} from "@/shared/types/events.ts";

const log = createLogger("agent-interrupt");

const RESYNC_ONLY_STATUSES: ReadonlySet<AgentSessionStatus> = new Set(["idle", "error", "interrupted", "archived"]);

export type InterruptOutcome =
  | { kind: "aborted" }
  | { kind: "preserve_claim"; status: typeof AGENT_SESSION_COMPACTING_STATUS }
  | { kind: "resync"; status: AgentSessionStatus }
  | { kind: "force_terminal"; status: "interrupted" }
  | { kind: "noop" };

/**
 * Decide what a Stop press must do when the live in-memory abort can't handle
 * it. `aborted` = an AbortController was found and signalled, so the worker will
 * finalize the turn itself. Otherwise the turn has no live controller (worker
 * restarted, or the generator died) and the DB is authoritative: settled
 * statuses only need re-broadcasting so a stuck client clears its spinner.
 * `compacting` has a separate UUID owner and returns without appending or
 * publishing a lifecycle event, because that would race the compaction
 * boundary sequence and leave a durable replay status that release cannot
 * reconcile. Other live statuses are genuine orphaned turns and are forced
 * to `interrupted`.
 * Pure so the branching is unit-testable apart from the store/bus.
 */
export function decideInterruptOutcome(input: {
  aborted: boolean;
  dbStatus: AgentSessionStatus | null;
}): InterruptOutcome {
  if (input.dbStatus === AGENT_SESSION_COMPACTING_STATUS) {
    return { kind: "preserve_claim", status: AGENT_SESSION_COMPACTING_STATUS };
  }
  if (input.aborted) return { kind: "aborted" };
  if (input.dbStatus === null) return { kind: "noop" };
  if (RESYNC_ONLY_STATUSES.has(input.dbStatus)) return { kind: "resync", status: input.dbStatus };
  return { kind: "force_terminal", status: "interrupted" };
}

export function createAgentInterruptHandler(
  pool: PgPool,
  store: AgentSessionStore,
  interrupts: AgentInterruptRegistry,
  stopPublisher: Pick<Redis, "publish">,
  bus?: ChatEventBus,
) {
  return async function handleAgentInterrupt(_req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
    await requireAgentSessionOwnerOrAdmin(pool, sessionId, ctx);
    return jsonResponse({
      ok: true,
      ...(await interruptAgentSessionTurn({ store, interrupts, stopPublisher, bus }, sessionId)),
    });
  };
}

/** What the routes that stop a turn need from the server: Stop, and a My Tasks move. */
export interface AgentTurnRouteDeps {
  pool: PgPool;
  agentSessionStore?: AgentSessionStore;
  agentInterruptRegistry?: AgentInterruptRegistry;
  chatEventBus?: ChatEventBus;
  /** Carries each Stop press to the other live worker during a release overlap. */
  redis: Pick<Redis, "publish">;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}

/** The Stop route's mounting, beside its handler. Mounted only where turns can be stopped. */
export function createAgentInterruptRouteEntries(deps: AgentTurnRouteDeps): RouteEntry<AuthContext>[] {
  if (!deps.agentSessionStore || !deps.agentInterruptRegistry) return [];
  const interrupt = createAgentInterruptHandler(
    deps.pool,
    deps.agentSessionStore,
    deps.agentInterruptRegistry,
    deps.redis,
    deps.chatEventBus,
  );
  return [
    {
      id: "agent.interrupt",
      method: "POST",
      path: "/agent/sessions/:sessionId(uuid)/interrupt",
      access: "auth",
      handler: (req, routeCtx) =>
        withErrorHandler(deps.withAuth((authedReq, ctx) => interrupt(authedReq, routeCtx.params.sessionId ?? "", ctx)))(
          req,
        ),
    },
  ];
}

export interface AgentInterruptDeps {
  store: Pick<AgentSessionStore, "getById" | "latestSeq" | "appendMessage" | "setStatus" | "loadMessages"> &
    Partial<Pick<AgentSessionStore, "finalizeWithTaskAndMessage" | "finalizeWithTask" | "recordStop">>;
  interrupts: Pick<AgentInterruptRegistry, "interrupt">;
  /** Tells every other worker about the press; the turn may be running there. */
  stopPublisher: Pick<Redis, "publish">;
  bus?: ChatEventBus;
  /** Test seam for the short wait on another worker's turn; defaults to Bun.sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The lifecycle work behind a Stop, with authorization already done by the caller.
 *
 * The Stop route authorizes the session through `requireAgentSessionOwnerOrAdmin`; a
 * customer parking an agent task on the My Tasks board (`agent-task-move.ts`) authorizes
 * the *task* instead, and then needs the same interrupt. One function keeps the durable-claim handling
 * (`expectedStatus` / `expectedClaimNonce`, the compaction exemption, the resync-only
 * statuses) in exactly one place, so a second caller never grows a second interrupt path
 * that drifts from the Stop it is supposed to mirror.
 */
export async function interruptAgentSessionTurn(
  deps: AgentInterruptDeps,
  sessionId: string,
): Promise<{ interrupted: boolean; status: AgentSessionStatus }> {
  const { store, interrupts, stopPublisher, bus } = deps;
  async function buildLifecycle(
    sessionId: string,
    status: AgentSessionStatus,
    parentId: string | null = null,
    allocateSeq = true,
  ): Promise<AgentEventEnvelope> {
    const startSeq = allocateSeq ? await store.latestSeq(sessionId).catch(() => 0) : 0;
    return {
      id: randomUUID(),
      session_id: sessionId,
      seq: startSeq + 1,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status },
      parent_id: parentId,
      subagent_id: null,
      created_at: new Date(),
    };
  }

  async function emitLifecycle(
    sessionId: string,
    status: AgentSessionStatus,
    parentId: string | null = null,
  ): Promise<void> {
    const lifecycleEnvelope = await buildLifecycle(sessionId, status, parentId);
    await store.appendMessage(lifecycleEnvelope);
    bus?.publish(lifecycleEnvelope);
  }

  // Count the press before aborting anything, so every follow-up queued so far is
  // cancelled by it and one sent from now on is not. A failed count must not block the
  // Stop itself.
  await store.recordStop?.(sessionId).catch((error: unknown) => {
    log.warn("failed to record Stop; follow-ups queued before it may still run", {
      session_id: sessionId,
      error: String(error),
    });
  });
  // During a release the turn may run on the other worker; it aborts on this message.
  // A lost message must not block the Stop: the forced `interrupted` below still lands.
  const stopReceivers = await publishAgentStop(stopPublisher, sessionId).catch((error: unknown) => {
    log.warn("failed to publish Stop to other workers", { session_id: sessionId, error: String(error) });
    return 0;
  });
  // Read the session only after the count lands. A message claimed before the count is
  // skipped by the worker without a status write, so this snapshot must already see that
  // claim for the forced `interrupted` below to apply; an older snapshot would leave the
  // chat `queued` with no job.
  const sessionAtStop = await store.getById(sessionId);
  if (!sessionAtStop) throw new NotFoundError("Session", sessionId);
  let session: AgentSession = sessionAtStop;

  const aborted = session.status === AGENT_SESSION_COMPACTING_STATUS ? false : interrupts.interrupt(sessionId);
  // Another worker is listening (a release overlap) and the turn is not ours: give its owner
  // a moment to abort and save the partial reply itself.
  if (!aborted && session.status === "running" && stopReceivers > 1) {
    session = await waitForRemoteStopSettle(store, sessionId, session, deps.sleep ?? Bun.sleep);
    // Still running: the owner aborted and is saving (it always settles within the worker's
    // abort-settle window). Forcing the row now would take the seq its partial reply is about
    // to be saved at, and that reply would be dropped. Let the owner write the terminal status.
    if (session.status === "running") return { interrupted: false, status: session.status };
  }
  const outcome = decideInterruptOutcome({ aborted, dbStatus: session.status });
  let forceTerminalStatus: AgentSessionStatus = "interrupted";

  if (outcome.kind === "force_terminal") {
    const lifecycle = await buildLifecycle(sessionId, "interrupted", null, false);
    if (store.finalizeWithTaskAndMessage) {
      const expectedClaimNonce: string | null =
        typeof session.provider_options?.[AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION] === "string"
          ? session.provider_options[AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]
          : null;
      const finalized = await store.finalizeWithTaskAndMessage(sessionId, session.task_id, "interrupted", lifecycle, {
        expectedStatus: session.status,
        expectedClaimNonce,
      });
      if (finalized.flipped) bus?.publish(finalized.envelope);
      else forceTerminalStatus = (await store.getById(sessionId))?.status ?? session.status;
    } else {
      // Same parent as `finalizeSessionAndTaskWithMessage`: the latest typed message.
      const latestUserMessage = [...(await store.loadMessages(sessionId).catch(() => []))]
        .reverse()
        .find((message) => message.role === "user" && message.message_type === "message");
      const fallbackLifecycle = await buildLifecycle(sessionId, "interrupted", latestUserMessage?.id ?? null);
      let fallbackFlipped = true;
      if (store.finalizeWithTask) {
        const finalized = await store.finalizeWithTask(sessionId, session.task_id, "interrupted");
        if (!finalized.flipped) {
          forceTerminalStatus = (await store.getById(sessionId))?.status ?? session.status;
          fallbackFlipped = false;
        }
      } else {
        await store.setStatus(sessionId, "interrupted");
      }
      if (fallbackFlipped) {
        await store.appendMessage(fallbackLifecycle);
        bus?.publish(fallbackLifecycle);
      }
    }
  } else if (outcome.kind === "resync") {
    await emitLifecycle(sessionId, outcome.status);
  }

  const status =
    outcome.kind === "aborted"
      ? "interrupted"
      : outcome.kind === "preserve_claim" || outcome.kind === "resync"
        ? outcome.status
        : outcome.kind === "force_terminal"
          ? forceTerminalStatus
          : session.status;
  return { interrupted: aborted, status };
}

const REMOTE_STOP_SETTLE_WAIT_MS = 2_000;
const REMOTE_STOP_SETTLE_POLL_MS = 200;

/** Poll until the owning worker moves the session off `running`, for at most two seconds. */
async function waitForRemoteStopSettle(
  store: Pick<AgentSessionStore, "getById">,
  sessionId: string,
  session: AgentSession,
  sleep: (ms: number) => Promise<void>,
): Promise<AgentSession> {
  let latest = session;
  for (let waited = 0; latest.status === "running" && waited < REMOTE_STOP_SETTLE_WAIT_MS; ) {
    await sleep(REMOTE_STOP_SETTLE_POLL_MS);
    waited += REMOTE_STOP_SETTLE_POLL_MS;
    latest = (await store.getById(sessionId)) ?? latest;
  }
  return latest;
}
