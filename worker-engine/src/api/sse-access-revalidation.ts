/**
 * Open SSE streams outlive the access check that admitted them: a collaborator
 * removed from a project, a member removed from a team, a project made private
 * or deleted, or a revoked session would otherwise keep receiving every new
 * event until the worker restarts. Each stream therefore re-runs the same
 * access check its subscribe path used, against a context freshly re-resolved
 * from the session token, and closes on an explicit denial.
 */

import { type AuthContext, reloadAuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { findTeamVideoProject } from "@/api/middleware/video-project-access.ts";
import type { PgPool } from "@/db/pool.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("sse-access");

/** How often an open stream re-checks access — the upper bound on revocation latency. */
export const SSE_ACCESS_RECHECK_INTERVAL_MS = 60_000;

/**
 * Resolves `true` while access holds and `false` on an explicit denial. A
 * rejection means the check itself failed (DB unavailable) and is not a denial.
 */
export type SseAccessCheck = () => Promise<boolean>;

/**
 * A typed client refusal (401, 403, 404 — NotFound, Forbidden, Unauthorized, and
 * coded 403s such as `NOT_A_MEMBER`) means access is gone. Anything else is a
 * failed check, not a denial.
 */
export function isAccessDenial(err: unknown): boolean {
  return err instanceof WorkerError && (err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 404);
}

/**
 * Re-runs `check` every interval while the stream is open. An explicit denial
 * stops the watch and calls `onRevoked`; a failed check keeps the stream open
 * so a transient DB error never drops a legitimate viewer. Returns `stop`.
 */
export function watchSseAccess(options: {
  check: SseAccessCheck;
  onRevoked: () => void;
  stream: string;
  intervalMs?: number;
}): () => void {
  let stopped = false;
  let inFlight = false;
  const timer = setInterval(async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const allowed = await options.check();
      if (!allowed && !stopped) {
        stop();
        log.info("closing SSE stream: viewer lost access", { stream: options.stream });
        options.onRevoked();
      }
    } catch (err) {
      log.warn("SSE access re-check failed; keeping the stream open", { stream: options.stream, error: String(err) });
    } finally {
      inFlight = false;
    }
  }, options.intervalMs ?? SSE_ACCESS_RECHECK_INTERVAL_MS);

  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}

/**
 * Access checks for each SSE resource. Streams sharing a session token and
 * resource (several tabs on one chat) join a check that is already in flight
 * instead of starting their own. A settled result is never reused, so every
 * stream's tick reads current access and revocation closes it within one
 * interval.
 */
export function createSseAccessChecks(pool: PgPool) {
  const inFlight = new Map<string, Promise<boolean>>();

  function shared(key: string, run: () => Promise<boolean>): SseAccessCheck {
    return () => {
      const pending = inFlight.get(key);
      if (pending) return pending;
      const result = run().finally(() => inFlight.delete(key));
      inFlight.set(key, result);
      return result;
    };
  }

  /** The viewer's current context, or null when their session no longer authenticates them. */
  async function currentViewer(ctx: AuthContext): Promise<AuthContext | null> {
    const fresh = await reloadAuthContext(pool, ctx.sessionToken);
    return fresh && fresh.userId === ctx.userId ? fresh : null;
  }

  return {
    agentSession(ctx: AuthContext, sessionId: string): SseAccessCheck {
      return shared(`agent-session:${sessionId}:${ctx.sessionToken}`, async () => {
        const viewer = await currentViewer(ctx);
        if (!viewer) return false;
        try {
          await requireAgentSessionViewer(pool, sessionId, viewer);
          return true;
        } catch (err) {
          if (isAccessDenial(err)) return false;
          throw err;
        }
      });
    },

    project(ctx: AuthContext, projectId: string): SseAccessCheck {
      return shared(`project:${projectId}:${ctx.sessionToken}`, async () => {
        const viewer = await currentViewer(ctx);
        if (!viewer?.teamId) return false;
        const access = await resolveProjectAccess(pool, projectId, viewer);
        return access !== null && accessRoleAllows(access.role, "view");
      });
    },

    videoProject(ctx: AuthContext, videoProjectId: string): SseAccessCheck {
      return shared(`video-project:${videoProjectId}:${ctx.sessionToken}`, async () => {
        const viewer = await currentViewer(ctx);
        return (await findTeamVideoProject(pool, videoProjectId, viewer)) !== null;
      });
    },
  };
}

export type SseAccessChecks = ReturnType<typeof createSseAccessChecks>;
