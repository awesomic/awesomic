#!/usr/bin/env bun
/**
 * CLI: Show active runners table.
 * Usage: bun run src/cli/runners.ts
 *
 * Connects directly to Postgres (uses DATABASE_URL or default local port).
 */

import pg from "pg";

// .env has Docker-internal hostname (postgres:5432) — rewrite to localhost:5433 for local CLI
const raw = process.env.DATABASE_URL ?? "postgresql://worker:worker_dev@localhost:5433/worker_engine";
const DATABASE_URL = raw.replace("@postgres:5432/", "@localhost:5433/");

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

interface ActiveRun {
  run_id: string;
  task_id: string | null;
  role: string;
  status: string;
  started_at: Date | null;
  current_step: string | null;
  step_role: string | null;
  step_started: Date | null;
}

function elapsed(from: Date | null): string {
  if (!from) return "-";
  const ms = Date.now() - from.getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return `${m}m ${rs}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function shortId(id: string | null): string {
  if (!id) return "-";
  return id.slice(0, 8);
}

try {
  const { rows } = await pool.query<ActiveRun>(`
    SELECT
      r.id        AS run_id,
      r.task_id,
      r.role,
      r.status,
      r.created_at AS started_at,
      s.phase     AS current_step,
      s.role      AS step_role,
      s.started_at AS step_started
    FROM runs r
    LEFT JOIN LATERAL (
      SELECT phase, role, started_at
      FROM steps
      WHERE run_id = r.id AND status = 'running'
      ORDER BY started_at DESC NULLS LAST
      LIMIT 1
    ) s ON true
    WHERE r.status NOT IN ('completed', 'failed')
    ORDER BY r.created_at ASC
  `);

  if (rows.length === 0) {
    console.log("\n  No active runs.\n");
    process.exit(0);
  }

  // Header
  const hdr = [
    "Run".padEnd(10),
    "Task".padEnd(10),
    "Role".padEnd(18),
    "Status".padEnd(12),
    "Run Time".padEnd(10),
    "Step".padEnd(14),
    "Step Role".padEnd(16),
    "Step Time".padEnd(10),
  ];
  console.log();
  console.log(hdr.join(" "));
  console.log("-".repeat(hdr.join(" ").length));

  for (const r of rows) {
    console.log(
      [
        shortId(r.run_id).padEnd(10),
        shortId(r.task_id).padEnd(10),
        (r.role ?? "-").padEnd(18),
        r.status.padEnd(12),
        elapsed(r.started_at).padEnd(10),
        (r.current_step ?? "-").padEnd(14),
        (r.step_role ?? "-").padEnd(16),
        elapsed(r.step_started).padEnd(10),
      ].join(" "),
    );
  }

  console.log(`\n  Total: ${rows.length} active run(s)\n`);
} catch (err: any) {
  console.error("DB error:", err.message);
  process.exit(1);
} finally {
  await pool.end();
}
