/**
 * Whose call is it, when Composio logs a charged execution in a session we hold no payer for?
 *
 * Every session this Studio creates gets its payer row before its first call runs
 * (`ensureComposioSession` → trigger), and the row goes only with its person's account. So the
 * session's Composio user decides which of three it is:
 * - `own`: a valid Studio user id of a person who exists here — a real gap in our payer writing;
 * - `foreign`: a valid Studio user id of no person here — another environment on the same Composio
 *   project, or an account deleted since; not ours to bill;
 * - `unidentified`: no valid Studio user id (missing, malformed, not ours in form) — ownership was
 *   never established, so the reconciler treats it like the gap.
 */
import type { PgPool } from "@/db/pool.ts";
import { captureWorkerIssue } from "@/monitoring/sentry.ts";
import type { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { composioUserId } from "./app-wire.ts";

export type NoPayerOwner = "own" | "foreign" | "unidentified";

const COMPOSIO_USER_PREFIX = composioUserId("");

/** The Studio user a Composio user id names (`composioUserId`'s inverse); null when it names none. */
export function studioUserIdOf(composioUser: string | null | undefined): string | null {
  if (!composioUser?.startsWith(COMPOSIO_USER_PREFIX)) return null;
  const id = composioUser.slice(COMPOSIO_USER_PREFIX.length);
  return isValidUUID(id) ? id.toLowerCase() : null;
}

/**
 * Looks up, in one query, which of these Composio users name a person of this Studio, and returns
 * the classifier for them. Only the answer leaves here; the ids are never logged or alerted.
 */
export async function loadNoPayerOwnership(
  pool: Pick<PgPool, "query">,
  composioUsers: Iterable<string | null | undefined>,
): Promise<(composioUser: string | null | undefined) => NoPayerOwner> {
  const candidates = new Set<string>();
  for (const composioUser of composioUsers) {
    const userId = studioUserIdOf(composioUser);
    if (userId) candidates.add(userId);
  }
  const ownUsers = new Set<string>();
  if (candidates.size > 0) {
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM users WHERE id = ANY($1::uuid[])`, [
      [...candidates],
    ]);
    for (const row of rows) ownUsers.add(row.id);
  }
  return (composioUser) => {
    const userId = studioUserIdOf(composioUser);
    if (!userId) return "unidentified";
    return ownUsers.has(userId) ? "own" : "foreign";
  };
}

interface NoPayerGroup {
  count: number;
  sessions: Set<string>;
  sample: string[];
}

type ReportLog = Pick<ReturnType<typeof createLogger>, "error" | "warn">;

/**
 * Counts the charged calls with no payer row by owner, and reports them once the run has seen them
 * all: the ones that may be ours (`own` or `unidentified`) as an error and a Sentry Issue, the
 * `foreign` ones as a warning. Counts and log ids only, never the people.
 */
export class NoPayerTally {
  private readonly groups: Record<NoPayerOwner, NoPayerGroup> = {
    own: { count: 0, sessions: new Set(), sample: [] },
    foreign: { count: 0, sessions: new Set(), sample: [] },
    unidentified: { count: 0, sessions: new Set(), sample: [] },
  };

  constructor(private readonly sampleSize: number) {}

  add(owner: NoPayerOwner, sessionId: string, logId: string): void {
    const group = this.groups[owner];
    group.count += 1;
    group.sessions.add(sessionId);
    if (group.sample.length < this.sampleSize) group.sample.push(logId);
  }

  /** Calls in sessions of no Studio user: not ours to bill, and left out of the drift. */
  get foreign(): number {
    return this.groups.foreign.count;
  }

  /** Calls no payer covers that are, or may be, our own people's: alerted and kept in the drift. */
  get mayBeOurs(): number {
    return this.groups.own.count + this.groups.unidentified.count;
  }

  report(log: ReportLog): void {
    const { own, unidentified, foreign } = this.groups;
    if (this.mayBeOurs > 0) {
      // A session opened without `ensureComposioSession`, or a log that does not say whose call it was.
      const sessions = new Set([...own.sessions, ...unidentified.sessions]);
      const sample = [...own.sample, ...unidentified.sample].slice(0, this.sampleSize);
      const facts = {
        count: this.mayBeOurs,
        sessions: sessions.size,
        own_user_calls: own.count,
        unidentified_user_calls: unidentified.count,
      };
      log.error("app executions in Composio sessions with no payer that may be ours were not billed", {
        ...facts,
        sample_log_ids: sample,
      });
      captureWorkerIssue("App executions in Composio sessions with no payer that may be ours", facts, {
        sample_log_ids: sample,
      });
    }
    if (foreign.count > 0) {
      // A Composio key another environment uses, or calls of an account deleted before they were
      // billed. Logged and shown on the admin page.
      log.warn("app executions in Composio sessions of no Studio user were not billed", {
        count: foreign.count,
        sessions: foreign.sessions.size,
        sample_log_ids: foreign.sample,
      });
    }
  }
}
