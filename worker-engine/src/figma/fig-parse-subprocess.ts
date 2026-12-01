import type { PgPool } from "@/db/pool.ts";
import { closePool, createPool, MCP_SUBPROCESS_POOL_MAX } from "@/db/pool.ts";
import { loadConfig } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { extractFigArtifacts, type FigExtractSummary, type FigSourceFile } from "./fig-extract-service.ts";

const SUMMARY_SENTINEL = "FIG_PARSE_SUMMARY ";
const ERROR_SENTINEL = "FIG_PARSE_ERROR ";

export interface SpawnedProc {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array> | null;
}

export type SpawnFn = (cmd: string[]) => SpawnedProc;

const defaultSpawn: SpawnFn = (cmd) => {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "inherit", env: process.env });
  return { exited: proc.exited, stdout: proc.stdout };
};

export function createSubprocessExtract(opts?: {
  spawn?: SpawnFn;
  entryPath?: string;
}): (pool: PgPool, driver: StorageDriver, source: FigSourceFile) => Promise<FigExtractSummary> {
  const spawn = opts?.spawn ?? defaultSpawn;
  const entryPath = opts?.entryPath ?? import.meta.path;
  return async (_pool, _driver, source) => {
    const proc = spawn(["bun", "--smol", "run", entryPath, JSON.stringify(source)]);
    const stdout = proc.stdout ? await new Response(proc.stdout).text() : "";
    const code = await proc.exited;
    const lines = stdout.split("\n");
    const summaryLine = lines.reverse().find((l) => l.startsWith(SUMMARY_SENTINEL));
    if (summaryLine) {
      return JSON.parse(summaryLine.slice(SUMMARY_SENTINEL.length)) as FigExtractSummary;
    }
    const errorLine = lines.find((l) => l.startsWith(ERROR_SENTINEL));
    if (errorLine) throw new Error(errorLine.slice(ERROR_SENTINEL.length));
    throw new Error(`fig parse subprocess exited ${code} without a summary`);
  };
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (!arg) {
    process.stdout.write(`${ERROR_SENTINEL}missing source descriptor\n`);
    process.exit(2);
  }
  const log = createLogger("fig-parse-subprocess");
  const source = JSON.parse(arg) as FigSourceFile;
  const config = loadConfig();
  // One extract runs at a time on one client; a small explicit pool keeps the
  // worker's declared connection budget honest (perWorkerConnectionReserve).
  const pool = createPool(config.databaseUrl, { max: MCP_SUBPROCESS_POOL_MAX });
  try {
    const driver = getStorageDriver();
    const summary = await extractFigArtifacts(pool, driver, source);
    process.stdout.write(`${SUMMARY_SENTINEL}${JSON.stringify(summary)}\n`);
    await closePool();
    process.exit(0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("fig parse subprocess failed", { file_id: source.id, error: message });
    process.stdout.write(`${ERROR_SENTINEL}${message}\n`);
    await closePool().catch(() => undefined);
    process.exit(1);
  }
}

if (import.meta.main) {
  void main();
}
