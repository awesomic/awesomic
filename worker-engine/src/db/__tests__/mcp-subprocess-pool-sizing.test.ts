import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { MCP_SUBPROCESS_POOL_MAX } from "../pool.ts";

// Regression coverage for issue #2206 — three MCP subprocess pools
// (mcp-video-studio.ts, mcp-figma.ts, mcp-templates-rag.ts) used to call
// createPool(databaseUrl) with no size hint, silently resolving to
// createPool's DEFAULT_POOL_MAX floor (20) meant for the shared worker pool.
// Each is a distinct OS process spawned per agent turn/turn-step, so an
// uncapped call risks WORKER_CONCURRENCY x 20 potential connections.
//
// Scope, precisely: these pools live in SEPARATE processes and never occupy a
// slot in the main worker's own pool. Capping them is a Postgres-side
// connection-budget fix, not a cause of (or a fix for) the main-process
// acquire timeouts the telemetry in pool.ts exists to explain.
//
// These MCP tool entry-point files perform env/DB side effects at module load
// (requireEnv, createPool, sometimes a live query), so they can't be safely
// `import()`-ed from a unit test. Scan the source text instead — this also
// satisfies the requirement that a *future* tool file added under
// src/tools/ with an uncapped createPool() call fails this test.

const TOOLS_DIR = join(import.meta.dir, "..", "..", "tools");

/**
 * Every `.ts` source file under `src/tools/`, recursively.
 *
 * Recursive on purpose: `src/tools/` has subdirectories (imagegen/, mcp/,
 * skills/, …), and a flat scan would let a future uncapped `createPool()`
 * land in one of them and pass this suite silently — the very regression the
 * suite exists to catch. `__tests__` directories are skipped: a test may
 * legitimately mention `createPool(` as data.
 */
function listToolSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") files.push(...listToolSourceFiles(path));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.includes(".test.")) files.push(path);
  }
  return files;
}

/** Extract the full, paren-balanced argument text of every `createPool(...)` call in source text. */
function extractCreatePoolCallArgs(source: string): string[] {
  const marker = "createPool(";
  const calls: string[] = [];
  let searchFrom = 0;
  for (;;) {
    const start = source.indexOf(marker, searchFrom);
    if (start === -1) break;
    const argsStart = start + marker.length;
    let depth = 1;
    let i = argsStart;
    while (i < source.length && depth > 0) {
      if (source[i] === "(") depth += 1;
      else if (source[i] === ")") depth -= 1;
      i += 1;
    }
    calls.push(source.slice(argsStart, i - 1));
    searchFrom = i;
  }
  return calls;
}

const EXPLICIT_MAX_PATTERN = /\bmax\s*:/;

describe("MCP subprocess createPool sizing (src/tools/)", () => {
  const toolFiles = listToolSourceFiles(TOOLS_DIR);

  test("finds at least one candidate tool source file to scan", () => {
    // Guards against the scan silently covering zero files (e.g. a moved directory).
    expect(toolFiles.length).toBeGreaterThan(0);
  });

  test("the scan descends into src/tools/ subdirectories, not just its top level", () => {
    // A flat readdir was the original bug here: four subdirectories were never
    // scanned, so an uncapped createPool() added in one of them would pass.
    const subdirectoryFiles = toolFiles.filter((file) => file.slice(TOOLS_DIR.length + 1).includes(sep));
    expect(subdirectoryFiles.length).toBeGreaterThan(0);
  });

  test("every createPool() call under src/tools/ requests an explicit max, never the shared-pool default floor", () => {
    const offenders: string[] = [];
    for (const file of toolFiles) {
      const source = readFileSync(file, "utf8");
      for (const args of extractCreatePoolCallArgs(source)) {
        if (!EXPLICIT_MAX_PATTERN.test(args)) {
          offenders.push(`${file}: createPool(${args.trim()})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the three known subprocess pools request the named cap, not a bare literal", () => {
    // The cap is one named contract owned by db/pool.ts. Asserting the constant
    // rather than the literal is what stops the number drifting apart across
    // three call sites, and it keeps the budget documented in one place.
    for (const filename of ["mcp-video-studio.ts", "mcp-figma.ts", "mcp-templates-rag.ts"]) {
      const source = readFileSync(join(TOOLS_DIR, filename), "utf8");
      const calls = extractCreatePoolCallArgs(source);
      expect(calls.length).toBeGreaterThan(0);
      for (const args of calls) {
        expect(args).toMatch(/\bmax\s*:\s*MCP_SUBPROCESS_POOL_MAX\b/);
      }
    }
  });

  test("the named subprocess cap is the value the tools actually get", () => {
    expect(MCP_SUBPROCESS_POOL_MAX).toBe(2);
  });
});
