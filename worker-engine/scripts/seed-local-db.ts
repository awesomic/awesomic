/**
 * Local-only database access shared by the local seed scripts
 * (`seed-local-data.ts`, `seed-plan-per-member.ts`). Moved here unchanged so
 * every seed refuses a non-local DATABASE_URL through the same guard.
 */

import type pg from "pg";

export const LOCAL_PASSWORD = "SomicLocal!2026";

export async function loadDotEnv(file = ".env"): Promise<void> {
  const envFile = Bun.file(file);
  if (!(await envFile.exists())) return;
  const text = await envFile.text();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    process.env[key] ??= value;
  }
}

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? "postgresql://worker:worker_dev@localhost:5436/worker_engine";
}

export function assertLocalDatabase(url: string): void {
  if (process.env.ALLOW_NON_LOCAL_SEED === "true") return;

  const parsed = new URL(url);
  const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  if (!localHosts.has(parsed.hostname)) {
    throw new Error(
      `Refusing to seed non-local database host '${parsed.hostname}'. Set ALLOW_NON_LOCAL_SEED=true to override.`,
    );
  }
  if (parsed.username !== "worker" || !parsed.pathname.endsWith("/worker_engine")) {
    throw new Error("Refusing to seed a database that does not look like local worker_engine.");
  }
}

export async function waitForDatabase(pool: Pick<pg.Pool, "query">): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 60; attempt++) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (err) {
      lastError = err;
      await Bun.sleep(1000);
    }
  }
  throw new Error(
    `PostgreSQL did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}
