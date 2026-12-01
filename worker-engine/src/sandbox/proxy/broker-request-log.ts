import { createLogger } from "@/shared/logger.ts";

/**
 * An authenticated broker answer slower than this is logged. The in-machine
 * site and project-file clients stop waiting at 60 s and their slow mutations
 * answer "still completing" at 45 s, so an answer past 5 s is already one the
 * agent may not see in time. Studio tools run under the turn's own clock, so
 * there this line is expected for slow apps, Trends and `browser_tabs` calls;
 * raise it per route if that noise bites. The `agents` route streams, so it is
 * timed to its headers only.
 */
const SLOW_BROKER_REQUEST_MS = 5_000;

/**
 * A verified request still open past this gets one "still unanswered" line.
 * It is the site and project-files clients' own wait; Studio tools' provider
 * CLIs wait up to the turn's ceiling, so there the line only marks a long call.
 */
const UNANSWERED_AFTER_MS = 60_000;

const SETTLED_MESSAGE = "sandbox tool broker request was slow or refused";
const UNANSWERED_MESSAGE = "sandbox tool broker request still unanswered after 60 s";
const log = createLogger("sandbox-tool-broker");

/**
 * Who sent a verified broker request: the handler's validated action (none
 * when the route has no actions) and the token-derived ids that join a log
 * line to its `agent_sessions` / `agent_messages` rows. Ids only, never the
 * token or the arguments.
 */
export type BrokerRequestIdentity = {
  action?: string;
  sessionId?: string;
  turnId?: string;
  sandbox: string;
};

/**
 * A broker handler calls this once the caller's token is verified. Until it is
 * called the request counts as anonymous and is never logged here, so a caller
 * without a token cannot write warn lines.
 */
export type IdentifyBrokerRequest = (identity: BrokerRequestIdentity) => void;

type ObserveDeps = {
  now: () => number;
  warn: (msg: string, extra: Record<string, unknown>) => void;
  /** Runs `fire` after `ms` unless the returned cancel runs first. */
  schedule: (fire: () => void, ms: number) => () => void;
};

const defaultDeps: ObserveDeps = {
  now: () => performance.now(),
  warn: (msg, extra) => log.warn(msg, extra),
  schedule: (fire, ms) => {
    const timer = setTimeout(fire, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/**
 * Runs a broker handler and logs a verified request:
 * - once it settles refused (4xx), slower than 5 s, as a slow 500, or by
 *   throwing (a fast 500 is left to the handler's own failure line and 5xx
 *   metric);
 * - once more if it is still open after 60 s (or, when its token check only
 *   finished after 60 s, at that identification), so a request that hangs in
 *   the handler is visible even though it never settles.
 *
 * Reading the lines for a site or project-files call the agent saw time out
 * (those clients stop waiting at 60 s):
 * - a completion line: Studio answered, late, or in time with the answer lost
 *   on the way back;
 * - "still unanswered" with no completion line: the handler hung after it
 *   identified the caller;
 * - no line at all: either Studio answered fast (2xx under 5 s, or a fast 500
 *   with only the handler's own failure line and 5xx metric) and the answer
 *   was lost on the way back, or the request never reached identification:
 *   lost before Studio, refused before its token was checked, or stuck before
 *   the identify call (reading the body, verifying a runtime token, the Redis
 *   revocation check).
 * Each line carries route, method, action, session, turn, sandbox, status and
 * `duration_ms`. The request body is never read here, so logging costs
 * nothing on a refusal.
 */
export async function observeBrokerRequest(
  req: Request,
  route: string,
  handle: (identify: IdentifyBrokerRequest) => Promise<Response>,
  deps: ObserveDeps = defaultDeps,
): Promise<Response> {
  let caller: BrokerRequestIdentity | null = null;
  let pastDeadline = false;
  let unansweredLogged = false;
  let done = false;
  const startedAt = deps.now();
  const fields = (identity: BrokerRequestIdentity) => ({
    route,
    method: req.method,
    action: identity.action ?? null,
    session_id: identity.sessionId ?? null,
    turn_id: identity.turnId ?? null,
    sandbox: identity.sandbox,
  });
  // Once per request: at 60 s for a caller already identified, or at the
  // identification itself when the token check only finished after 60 s.
  const logUnanswered = () => {
    if (!caller || done || unansweredLogged) return;
    unansweredLogged = true;
    deps.warn(UNANSWERED_MESSAGE, { ...fields(caller), duration_ms: Math.round(deps.now() - startedAt) });
  };
  const identify: IdentifyBrokerRequest = (identity) => {
    caller = identity;
    if (pastDeadline) logUnanswered();
  };
  const cancelUnanswered = deps.schedule(() => {
    pastDeadline = true;
    logUnanswered();
  }, UNANSWERED_AFTER_MS);
  const settled = (status: number | null, extra: Record<string, unknown> = {}) => {
    done = true;
    cancelUnanswered();
    const durationMs = Math.round(deps.now() - startedAt);
    if (!caller) return;
    const slow = durationMs >= SLOW_BROKER_REQUEST_MS;
    if (status === 500 && !slow) return;
    if (status !== null && status < 400 && !slow) return;
    deps.warn(SETTLED_MESSAGE, { ...fields(caller), status, duration_ms: durationMs, ...extra });
  };
  let response: Response;
  try {
    response = await handle(identify);
  } catch (error) {
    settled(null, { error_name: error instanceof Error ? error.name : typeof error });
    throw error;
  }
  settled(response.status);
  return response;
}
