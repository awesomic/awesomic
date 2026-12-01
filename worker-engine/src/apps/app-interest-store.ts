import type { PgPool } from "@/db/pool.ts";
import { TOOLKIT_SLUG_PATTERN } from "./app-wire.ts";

/**
 * "Notify me" taps (`app_interest`): one row per person and app, so a second
 * tap changes nothing. Only counts leave this module, plus whether the caller
 * themself asked — never who else did.
 */

export interface AppInterest {
  toolkit: string;
  count: number;
  /** The caller tapped Notify me for this app. */
  asked: boolean;
}

/**
 * The toolkit a tap is about: a catalog slug, or what someone searched for and
 * didn't find ("My CRM" → `my_crm`). Null when nothing slug-shaped is left.
 */
export function interestToolkit(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 64);
  return TOOLKIT_SLUG_PATTERN.test(slug) ? slug : null;
}

export function createAppInterestStore(pool: PgPool) {
  async function read(userId: string, requested: readonly string[]): Promise<AppInterest[]> {
    const toolkits = [...new Set(requested)];
    if (toolkits.length === 0) return [];
    const result = await pool.query<{ toolkit: string; count: number; asked: boolean }>(
      `SELECT t.toolkit, COUNT(i.user_id)::int AS count, COALESCE(BOOL_OR(i.user_id = $2), FALSE) AS asked
         FROM UNNEST($1::text[]) AS t(toolkit)
         LEFT JOIN app_interest i ON i.toolkit = t.toolkit
        GROUP BY t.toolkit`,
      [toolkits, userId],
    );
    const byToolkit = new Map(result.rows.map((row) => [row.toolkit, row]));
    return toolkits.map((toolkit) => byToolkit.get(toolkit) ?? { toolkit, count: 0, asked: false });
  }

  return {
    read,
    /** Idempotent: a repeated tap returns the same count. */
    async record(userId: string, toolkit: string): Promise<AppInterest> {
      await pool.query("INSERT INTO app_interest (toolkit, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
        toolkit,
        userId,
      ]);
      const [interest] = await read(userId, [toolkit]);
      return interest ?? { toolkit, count: 1, asked: true };
    },
  };
}

export type AppInterestStore = ReturnType<typeof createAppInterestStore>;
