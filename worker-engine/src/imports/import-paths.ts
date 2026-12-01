/**
 * Path helpers for the imports blob area — Feature 08.
 *
 * Extracted from `tools/mcp-import.ts` so the path-resolution logic can
 * be reused by the API process (`routes/import-uploads.ts`) without
 * pulling in mcp-import.ts's module-load-time env checks
 * (`IMPORTS_TASK_ID`, `IMPORTS_USER_ID`, …) — those are per-spawn scope
 * for the MCP stdio server, NOT for the long-running API process.
 *
 * AGENTS.md § Large-file rule: pure side-effect-free helper, registered in the
 * helpers registry so future readers find it instead of re-deriving the
 * traversal guard inline.
 */

import { join, normalize, relative, resolve } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";

/**
 * Imports root resolution.
 *
 * The MCP `imports` server runs as a stdio subprocess spawned by the Agent
 * SDK with `cwd` set to `<artifactsDir>/<runId>/<phase>` (sdk-agent.ts:411).
 * If we computed the root from `process.cwd()` inside that subprocess we'd
 * land at `<runDir>/<phase>/artifacts/_imports` — which doesn't exist —
 * and every `read_import_file` call would silently ENOENT. Same bug class
 * fixed for `QUALITY_REPORT_OUTPUT_DIR` in real-step-executor.ts:1865.
 *
 * Worker injects `IMPORTS_ROOT` env when configuring the MCP server. In
 * the worker process itself (and in tests) the env is unset and we fall
 * back to `<cwd>/artifacts/_imports`, which is the worker's own cwd.
 */
const IMPORTS_ROOT = process.env.IMPORTS_ROOT
  ? resolve(process.env.IMPORTS_ROOT)
  : resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMPORTS_DIR);

/**
 * Resolve a relative path inside an import's blob directory and refuse
 * any path that escapes (defence-in-depth — server-side path-traversal
 * guard, mirrors mcp-quality.read_file's same-named helper).
 *
 * Throws on:
 *   - non-UUID `importId`
 *   - empty / "." / ".." segments that would escape `IMPORTS_ROOT`
 *   - absolute `relPath` (`resolve()` would discard the import dir)
 */
export function resolveImportFilePath(importId: string, relPath: string): string {
  if (!/^[a-f0-9-]{36}$/.test(importId)) {
    throw new Error("import_id must be a UUID");
  }
  return resolveImportFilePathUnder(IMPORTS_ROOT, importId, relPath);
}

/**
 * Same guard as `resolveImportFilePath` but lets the caller pin the
 * imports root — used by the prompt-brief extractor, whose tests
 * override `importsRoot` so traversal regressions can be exercised
 * against fixtures instead of `<cwd>/artifacts/_imports`.
 */
export function resolveImportFilePathUnder(importsRoot: string, importId: string, relPath: string): string {
  // Skip the UUID gate here — the prompt-extractor calls this with import
  // IDs already loaded from the DB (created via authenticated route, which
  // *does* enforce UUID at the API boundary), and e2e fixture tests pass
  // human-readable names like "mobile-todo-app" as the id-segment. The
  // load-bearing security check is the traversal guard below.
  const importDir = resolve(join(importsRoot, importId));
  const target = resolve(join(importDir, relPath));
  const rel = relative(importDir, target);
  if (rel.startsWith("..") || rel === "" || normalize(rel) !== rel) {
    throw new Error("path escapes import directory");
  }
  return target;
}

/** Absolute path to the per-import blob directory (no traversal check on input). */
export function importsRoot(): string {
  return IMPORTS_ROOT;
}
