import { getTestPool, type PgClient } from "./setup.ts";

/** Planner switches a plan claim may turn off on top of sequential scans. */
type PlannerSwitch = "enable_bitmapscan";

/**
 * EXPLAIN `sql` with `table` reduced to the indexes the claim is about, so the
 * plan does not depend on what other suites left in a shared test database.
 *
 * With real rows and fresh statistics the planner may pick an equally valid
 * sibling index over the one under test, and the choice flips with whatever
 * ran before. Inside a transaction that is always rolled back, this drops every
 * other index on `table` except the primary key, turns sequential scans off,
 * and turns off any extra `disable` switch. What is left is the kept indexes or
 * a full scan of the primary key, so a kept partial index appears in the plan
 * exactly when the query's predicate implies the index predicate, whatever the
 * statistics say. The rollback restores everything dropped; `lock_timeout`
 * keeps the brief table lock from waiting on another suite's open transaction
 * forever.
 */
export async function explainWithOnlyIndexes(
  table: string,
  keep: readonly string[],
  sql: string,
  disable: readonly PlannerSwitch[] = [],
): Promise<string> {
  const pool = await getTestPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL enable_seqscan = off");
    for (const name of disable) await client.query(`SET LOCAL ${name} = off`);
    // Constraint-owned siblings (agent_messages_seq_per_session leads with
    // session_id too) go by dropping their constraint; the primary key stays,
    // and a constraint another table's foreign key needs fails the drop loudly.
    const { rows: drops } = await client.query<{ statement: string }>(
      `SELECT CASE WHEN k.oid IS NULL
                   THEN format('DROP INDEX %I.%I', n.nspname, c.relname)
                   ELSE format('ALTER TABLE %s DROP CONSTRAINT %I', i.indrelid::regclass, k.conname)
              END AS statement
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_constraint k
           ON k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('u', 'x')
        WHERE i.indrelid = $1::regclass
          AND NOT i.indisprimary
          AND c.relname <> ALL($2::text[])`,
      [table, [...keep]],
    );
    for (const { statement } of drops) await client.query(statement);
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`);
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/**
 * Hides each public `table` behind an empty temporary copy for the rest of
 * `client`'s open transaction, so a plan test can seed thousands of rows and
 * ANALYZE them without touching the shared tables later suites plan against.
 *
 * Seeding the real table, even inside a rolled-back transaction, leaves dead
 * tuples, bloated indexes and an in-place `reltuples` that rollback cannot undo;
 * autovacuum and autoanalyze then turn that churn into statistics that flip a
 * later suite's plan. The copy has the same columns, defaults and checks, and
 * every index under its real name, so unqualified SQL (the temporary schema is
 * searched first) plans exactly as against the real table. Triggers and foreign
 * keys are not copied: seed what the plan needs explicitly. Rolling back drops
 * the copies.
 */
export async function shadowWithTempCopies(client: PgClient, tables: readonly string[]): Promise<void> {
  for (const table of tables) {
    await client.query(
      `CREATE TEMP TABLE ${client.escapeIdentifier(table)} (LIKE public.${client.escapeIdentifier(table)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED) ON COMMIT DROP`,
    );
    const { rows } = await client.query<{ statement: string }>(
      `SELECT replace(indexdef, format(' ON public.%I ', $1::text), format(' ON pg_temp.%I ', $1::text)) AS statement
         FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1::text ORDER BY indexname`,
      [table],
    );
    if (rows.length === 0) throw new Error(`public.${table} has no indexes to copy`);
    for (const { statement } of rows) {
      if (!statement.includes(" ON pg_temp.")) throw new Error(`could not retarget an index of public.${table}`);
      await client.query(statement);
    }
  }
}
