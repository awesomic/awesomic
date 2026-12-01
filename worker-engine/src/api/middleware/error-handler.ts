/**
 * Error handler middleware.
 * Converts typed WorkerError instances to JSON responses with proper status codes.
 */

import { randomUUID } from "node:crypto";
import { routeRefusalMessage } from "@/agent/model-capabilities/refusal-copy.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import { captureRequestError, withSentryRequestScope } from "@/monitoring/sentry.ts";
import { isExternalServiceOutage, isExternalServiceTimeout } from "@/shared/errors.ts";
import { WorkerError } from "@/shared/index.ts";
import { logEvent } from "@/shared/log-events.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactUrlSecrets, redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";
import { requestIdOf } from "../request-id.ts";
import { matchedRouteId } from "../route-registry.ts";
import { markResourceTeamResolver, resolvesResourceTeam } from "./project-access.ts";

const log = createLogger("error-handler");

/**
 * Re-exported so existing callers (`api/utils.ts`, `tools/browser/browse-core.ts`,
 * and this module's own tests) keep working unchanged. The implementations now
 * live in `shared/redact-url-secrets.ts` — a neutral module with no imports of
 * its own — so `monitoring/sentry.ts` can reuse them without importing FROM this
 * file, which already imports `captureRequestError` FROM `monitoring/sentry.ts`
 * and would otherwise close an import cycle. Behaviour is unchanged: this is a
 * move, not a rewrite.
 */
export { redactUrlSecrets, redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";

/**
 * Request paths where a 404 is a known, expected condition rather than a bug
 * signal — logged at `info` instead of `warn` so they don't drown out
 * genuinely unexpected 404s in the same stream. Keep this list narrow: it
 * must never become a way to blanket-silence 404s.
 */
const EXPECTED_MISSING_404_PATH_SUFFIXES = [
  // Optional per-bundle slide-order override (ui/src/lib/slide-reorder.ts).
  // Absent until a user manually reorders slides; the UI itself treats this
  // 404 as "no override yet", not a failure (ui/src/pages/use-slide-reorder.ts).
  ".somic/slide-order.json",
  // Optional workspace font sheet, written only when a user uploads brand fonts
  // (worker-engine/src/agent/workspace-seed.ts: buildGeneratedFontSeeds). The
  // preview requests it unconditionally and treats 404 as "no uploaded fonts"
  // (ui/src/lib/agent-preview-resource-policy.ts: workspaceFontSheetUrl).
  "/files/fonts.css",
];

/** True when `url`'s pathname ends with a known expected-missing suffix. */
function isExpectedMissing404Path(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  return EXPECTED_MISSING_404_PATH_SUFFIXES.some((suffix) => pathname.endsWith(suffix));
}

/**
 * The caller hung up before the response was ready: a closed tab, a navigation,
 * a phone losing signal mid-upload. Bun then fails the body read with
 * `AbortError: The connection was closed.` and marks `req.signal` aborted. Nothing
 * on our side broke and nobody is left to read an answer, so this is a 499
 * ("client closed request", the status `AUDIO_TRANSCRIPTION_ABORTED` already
 * uses), logged at info and never filed as a Sentry Issue.
 *
 * Both facts are required. An `AbortError` on a request whose caller is still
 * there is our own timeout firing, and an aborted request that failed for any
 * other reason may be a real bug; both stay 500s.
 */
function isClientDisconnect(err: unknown, req: Request): boolean {
  return req.signal.aborted && err instanceof Error && err.name === "AbortError";
}

const CLIENT_CLOSED_REQUEST_STATUS = 499;

/**
 * Create a JSON error response from any error.
 */
/**
 * The HTTP status a route refusal carries.
 *
 * A refusal reaching here is always a capability or availability fact, never a
 * malformed request: a selection the user could have got right —
 * `assertSupportedModel`, `assertRequestedEffortSupported` — is already a 400
 * before the route is resolved. 503 is the same answer
 * `AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE` already gives for this class, so
 * the two doors onto "we did not run this" agree.
 */
const ROUTE_UNAVAILABLE_STATUS = 503;

/**
 * What a caller sees for an unexpected 500. The UI renders `message` straight
 * into a toast, so it is a sentence for a person; the response's `error_id`
 * matches the logged entry that holds the real detail.
 */
export const UNEXPECTED_ERROR_MESSAGE = "Something went wrong on our side. Please try again.";

export function errorToResponse(err: unknown, errorId?: string): Response {
  // A refusal is not a crash. Left to the generic branch it became a 500
  // carrying the raw reason identifier — breaking `refusal-copy.ts`'s rule that
  // no enum identifier reaches the user, and telling a designer their turn
  // broke when in fact Studio deliberately declined to run it.
  if (err instanceof RouteUnavailableError) {
    return new Response(
      JSON.stringify({
        error: "RouteUnavailableError",
        code: err.code,
        message: routeRefusalMessage(err.reason),
        statusCode: ROUTE_UNAVAILABLE_STATUS,
      }),
      { status: ROUTE_UNAVAILABLE_STATUS, headers: { "Content-Type": "application/json" } },
    );
  }
  if (err instanceof WorkerError) {
    return new Response(JSON.stringify(err.toJSON()), {
      status: err.statusCode,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Unknown errors -> 500. Their text is internal (SQL, file paths, provider
  // replies), so the caller gets only a reference that matches the log entry.
  return new Response(
    JSON.stringify({
      error: "InternalError",
      code: "INTERNAL_ERROR",
      message: UNEXPECTED_ERROR_MESSAGE,
      statusCode: 500,
      ...(errorId ? { error_id: errorId } : {}),
    }),
    {
      status: 500,
      headers: { "Content-Type": "application/json" },
    },
  );
}

/** The `http.error` named event for a 5xx: which route failed, for which request id. */
function httpErrorEvent(req: Request, status: number, error: string) {
  return logEvent("http.error", {
    route_id: matchedRouteId(req),
    method: req.method,
    status,
    request_id: requestIdOf(req),
    error,
  });
}

/**
 * Wrap a route handler with error handling.
 * Catches any thrown errors and converts them to JSON responses.
 *
 * Generic over the success type so this one implementation also wraps the route
 * dispatcher, whose `null` means "no route matched — fall through to the rest of
 * `fetch`". That `null` is load-bearing, so it has to survive the wrapper; only
 * the error path is forced to a `Response`.
 */
export function withErrorHandler<TResult extends Response | null>(
  handler: (req: Request) => Promise<TResult> | TResult,
): (req: Request) => Promise<TResult | Response> {
  const wrapped = async (req: Request): Promise<TResult | Response> =>
    // The scope opens HERE, outside the try, so the `captureRequestError` below
    // runs inside it. `withAuth` writes the acting user into this same scope
    // from further in; a 5xx unwinds past it to this catch, which is the only
    // place the Issue is actually filed.
    withSentryRequestScope(async () => {
      try {
        return await handler(req);
      } catch (thrown: unknown) {
        const clientClosed = isClientDisconnect(thrown, req);
        const err = clientClosed
          ? new WorkerError(
              "The request was closed before it finished",
              "CLIENT_CLOSED_REQUEST",
              CLIENT_CLOSED_REQUEST_STATUS,
            )
          : thrown;
        const statusCode =
          err instanceof RouteUnavailableError
            ? ROUTE_UNAVAILABLE_STATUS
            : err instanceof WorkerError
              ? err.statusCode
              : 500;
        const url = redactUrlSecrets(req.url);
        // Another service not answering within its budget, or not reachable at all, is that
        // service's outage, not a Studio defect: the caller gets its 504 or 502 and the log keeps
        // the count, but it is no Issue of ours. Any other external failure (a bad status, a
        // malformed answer) stays one.
        const upstreamTimeout = isExternalServiceTimeout(err);
        const upstreamOutage = isExternalServiceOutage(err);
        const level =
          statusCode >= 500 && !upstreamOutage
            ? "error"
            : clientClosed || (statusCode === 404 && isExpectedMissing404Path(url))
              ? "info"
              : "warn";
        const errorId = randomUUID();
        // Wrapped, not just `msg`: `shared/logger.ts` forwards this whole entry
        // object — the `err` attribute included — to Sentry Logs via
        // `emitSentryLog`, with no filtering hook of its own. A failing fetch
        // routinely quotes the URL it failed on (with its query string) inside
        // `err.message`, so the credential would otherwise leave as an
        // attribute value even though `url` above is already redacted.
        const errText = redactUrlSecretsInText(
          thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown),
        );
        log[level](
          upstreamTimeout
            ? "External service did not respond in time"
            : upstreamOutage
              ? "External service could not be reached"
              : "Unhandled request error",
          {
            method: req.method,
            url,
            status: statusCode,
            error_id: errorId,
            ...(upstreamOutage ? { service: err.service } : {}),
            err: errText,
            ...(statusCode >= 500 ? httpErrorEvent(req, statusCode, errText) : {}),
          },
        );
        if (!upstreamOutage) captureRequestError(err, req, statusCode, url);
        return errorToResponse(err, errorId);
      }
    });
  // Carries the resource-team marker inward-to-outward. A route that calls
  // `withProjectAccess` inside its handler body marks the wrapper it builds, and
  // this is the outermost function the dispatcher is given — so this is the last
  // place the fact can still be recovered. Dropping it made every such route look
  // team-scoped to the pre-handler plan guard, which then judged the write by the
  // caller's team: the cross-team bypass, invisibly.
  if (resolvesResourceTeam(handler)) markResourceTeamResolver(wrapped);
  return wrapped;
}
