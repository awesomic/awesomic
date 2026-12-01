/**
 * Local-only Settings -> Usage activity: 30 days of agent vs human tasks and
 * per-model spend for one team, so the "AI vs human tasks" and "spend by model"
 * charts render with data out of the box.
 *
 * Dates are relative to the real current day (unlike the fixed-clock demo seed)
 * because the Usage page opens on "this month". Rows are archived so they stay
 * out of chat lists; archived tasks still count as work done in the stats.
 */

import type pg from "pg";

type PoolClient = Pick<pg.Pool, "query">;

export interface UsageActivitySeed {
  teamId: string;
  agentProjectId: string;
  /** Absent: agent tasks only (no human-task project is seeded). */
  humanProjectId?: string;
  userIds: string[];
  /** usage_records must attach to a run or a session; the demo rows share one seeded run. */
  runId: string;
  today?: Date;
}

const DAYS = 30;
const MODELS = [
  { model: "claude-opus-4-8", type: "token", base: 4.2 },
  { model: "gpt-5.4", type: "token", base: 2.1 },
  { model: "claude-sonnet-4-8", type: "token", base: 1.4 },
  { model: "google/gemini-3-pro-image-preview", type: "image_gen", base: 0.9 },
  { model: "kling-v3", type: "video_gen", base: 0.6 },
  { model: "gpt-5.4-mini", type: "token", base: 0.3 },
  { model: "whisper-1", type: "audio_transcription", base: 0.05 },
] as const;

function seededId(prefix: string, day: number, index: number): string {
  return `${prefix}-0000-4000-8000-${String(day * 100 + index).padStart(12, "0")}`;
}

export async function seedUsageActivity(pool: PoolClient, opts: UsageActivitySeed): Promise<void> {
  const today = opts.today ?? new Date();
  for (let day = 0; day < DAYS; day++) {
    const at = new Date(today.getTime() - day * 24 * 60 * 60 * 1000);
    at.setUTCHours(12, 0, 0, 0);
    // AI share climbs over the month: few agent tasks early, many recently.
    const progress = (DAYS - day) / DAYS;
    const agentTasks = 2 + Math.round(progress * 8) + (day % 3);
    const humanTasks = opts.humanProjectId ? Math.max(1, 4 - Math.round(progress * 3)) + (day % 2) : 0;

    for (let i = 0; i < agentTasks + humanTasks; i++) {
      const human = i >= agentTasks;
      await pool.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source, created_at, updated_at, archived_at)
         VALUES ($1, $2, 'completed', $3, $4, $5, $6, $7, $7, $7)
         ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source, created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at, archived_at = EXCLUDED.archived_at`,
        [
          seededId("abcdef01", day, i),
          human ? "Seeded human design task" : "Seeded agent task",
          opts.teamId,
          opts.userIds[i % opts.userIds.length],
          human ? (opts.humanProjectId ?? opts.agentProjectId) : opts.agentProjectId,
          human ? "human" : "agent",
          at,
        ],
      );
    }

    for (const [index, entry] of MODELS.entries()) {
      const cost = (entry.base * (0.5 + progress) * (1 + ((day + index) % 4) * 0.15)).toFixed(6);
      await pool.query(
        `INSERT INTO usage_records (id, run_id, user_id, team_id, type, model, cost_usd, cost_usd_source, recorded_at, raw_usage_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'local_estimate', $8, '{"seeded":true}'::jsonb)
         ON CONFLICT (id) DO UPDATE SET cost_usd = EXCLUDED.cost_usd, recorded_at = EXCLUDED.recorded_at`,
        [
          seededId("abcdef02", day, index),
          opts.runId,
          opts.userIds[(day + index) % opts.userIds.length],
          opts.teamId,
          entry.type,
          entry.model,
          cost,
          at,
        ],
      );
    }
  }
}
