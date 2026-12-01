import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

/**
 * Every provider CLI spawn writes its output to the turn's files and is read
 * back through `provider-output.ts`. A spawn site that streamed the CLI's live
 * log instead would silently bring back every loss this module removed, on one
 * provider only. Nothing here is a hand-written list of adapters: any module
 * that starts a detached sandbox command is a spawn site and joins the check.
 * Fusion children run through these same adapters, so they are covered too.
 */

const SOURCE_ROOT = resolve(import.meta.dir, "../../..");
const SPAWN_CALL = ".runCommandDetached(";
/** Modules that start detached commands but never a provider CLI. */
const NOT_A_PROVIDER_SPAWN: Record<string, string> = {
  "sandbox/backends/vercel.ts": "the backend itself; its provider generation forwards the adapter's command",
  "sandbox/backends/digitalocean.ts": "the backend itself",
};

async function* walk(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__") continue;
      yield* walk(path);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.includes(".test.")) yield path;
  }
}

async function spawnSites(): Promise<Map<string, string>> {
  const sites = new Map<string, string>();
  for await (const path of walk(SOURCE_ROOT)) {
    const source = await readFile(path, "utf8");
    const name = relative(SOURCE_ROOT, path);
    if (source.includes(SPAWN_CALL) && !(name in NOT_A_PROVIDER_SPAWN)) sites.set(name, source);
  }
  return sites;
}

describe("provider output — every CLI spawn site", () => {
  test("is one of the six provider lanes, and Fusion has none of its own", async () => {
    const sites = await spawnSites();

    expect([...sites.keys()].sort()).toEqual([
      "agent/providers/claude/adapter.ts",
      // the thin cores and Cursor are not in the open-source edition
      "agent/providers/codex/adapter.ts",
      "agent/providers/opencode/adapter.ts",
    ]);
  });

  test("wraps its CLI in the turn's output files and reads it back through them", async () => {
    for (const [name, source] of await spawnSites()) {
      const spawns = source.split(SPAWN_CALL).length - 1;
      expect({ name, spawns }).toEqual({ name, spawns: 1 });
      expect({ name, creates: source.includes("createProviderOutput(") }).toEqual({ name, creates: true });
      expect({ name, wraps: source.includes("output.command(") }).toEqual({
        name,
        wraps: true,
      });
      expect({ name, follows: source.includes("output.follow(") }).toEqual({ name, follows: true });
    }
  });
});
