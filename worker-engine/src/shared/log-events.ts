/**
 * Named log events: the fields an operator filters on in the log files (`jq 'select(.event ==
 * "turn.finished")'`), and the names the self-host docs and the updater read. Each event is an
 * ordinary logger line carrying `event` plus exactly the fields listed here; ids only, never an
 * email, prompt, password, token or header.
 */

import { readAppVersion } from "@/shared/app-version.ts";

export interface LogEventFields {
  /** One per worker boot. `version` is what the updater's health check compares. */
  "worker.started": { version: string };
  /** One per settled live turn. */
  "turn.finished": {
    task_id: string;
    session_id: string;
    user_id: string | null;
    team_id: string | null;
    provider: string;
    model: string | null;
    status: string;
    error_category?: string;
    duration_ms: number;
    cost_usd?: number;
  };
  /** A session was issued (password, verified link, reset, social sign-in). */
  "auth.login": { user_id: string; request_id: string };
  "auth.logout": { user_id: string; request_id: string };
  "auth.login_failed": { user_id?: string; request_id: string };
  "user.registered": { user_id: string; team_id: string | null };
  /** A 5xx answered by the API error handler. */
  "http.error": { route_id: string | null; method: string; status: number; request_id: string; error: string };
  /** A schedule's turn was queued (cron or run-now). */
  "schedule.fired": { schedule_id: string; task_id: string };
}

export type LogEventName = keyof LogEventFields;

/** The `extra` object for a named event: `log.info("…", logEvent("auth.login", {...}))`. */
export function logEvent<E extends LogEventName>(
  event: E,
  fields: LogEventFields[E],
): { event: E } & LogEventFields[E] {
  return { event, ...fields };
}

/** The `worker.started` event for this build. */
export function workerStartedEvent(): { event: "worker.started"; version: string } {
  return logEvent("worker.started", { version: readAppVersion() });
}
