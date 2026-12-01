import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

/**
 * Cross-provider parity for the turn environment.
 *
 * A GitHub credential that reaches only the provider the author happened to
 * test is the classic sibling-drift bug: the feature "works" on Claude and
 * silently does nothing on Codex, OpenCode, or Cursor. The guard has to survive
 * a FIFTH provider being added by someone who never read this file, so nothing
 * here is a hand-written list of adapters.
 *
 * The derivation: `agentFilesystemEnvironment` is the established shared helper
 * for worker-authored, server-derived turn environment. Every module that
 * composes it into a process environment is, by definition, a turn-environment
 * site — so every one of those sites must also compose `gitCredentialEnvironment`.
 * Add a provider, and its adapter joins this test automatically.
 */

const SOURCE_ROOT = resolve(import.meta.dir, "../../..");
const FILESYSTEM_ENV_CALL = "agentFilesystemEnvironment(";
const CREDENTIAL_ENV_CALL = "gitCredentialEnvironment(";
/** The keychain underlay wraps the finished child env at every site that composes the git env. */
const KEYCHAIN_UNDERLAY_CALL = "withKeychainUnderlay(";
/**
 * Modules that compose the shared filesystem env but are NOT agent turn
 * environments. Each entry is a deliberate, reviewed exclusion — adding one
 * means saying here why a GitHub credential must not reach that process.
 */
const NOT_A_TURN_ENVIRONMENT: Record<string, string> = {
  "agent/providers/filesystem-confinement.ts": "owns the definition; composes nothing",
  "agent/providers/provider-output.ts":
    "environment of Studio's own output commands (tail, the final read, rm) around a provider CLI; " +
    "they read files and never touch git, so a credential there would only widen exposure.",
  "agent/dev-server.ts":
    "environment of the USER'S app process (vite/bun dev), not of an agent. " +
    "A team credential handed to arbitrary preview-app code would be a real leak: " +
    "the app is written by the agent but run for, and reachable by, the end user.",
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

interface SiteCounts {
  filesystem: number;
  credential: number;
  keychain: number;
  source: string;
}

async function turnEnvironmentSites(): Promise<Map<string, SiteCounts>> {
  const sites = new Map<string, SiteCounts>();
  for await (const path of walk(SOURCE_ROOT)) {
    const key = relative(SOURCE_ROOT, path).split("\\").join("/");
    if (key in NOT_A_TURN_ENVIRONMENT) continue;
    const source = await readFile(path, "utf8");
    const filesystem = source.split(FILESYSTEM_ENV_CALL).length - 1;
    if (filesystem === 0) continue;
    sites.set(key, {
      filesystem,
      credential: source.split(CREDENTIAL_ENV_CALL).length - 1,
      keychain: source.split(KEYCHAIN_UNDERLAY_CALL).length - 1,
      source,
    });
  }
  return sites;
}

describe("git credential environment parity", () => {
  test("the derivation finds every provider adapter, so the guard is not vacuous", async () => {
    const sites = await turnEnvironmentSites();
    // Sanity: if the anchor helper is ever renamed, this test must fail loudly
    // rather than quietly pass over an empty set.
    expect(sites.size).toBeGreaterThan(0);
    const adapters = [...sites.keys()].filter((key) => key.endsWith("/adapter.ts"));
    const registry = await readFile(join(SOURCE_ROOT, "agent/providers/registry.ts"), "utf8");
    const registered = [...registry.matchAll(/^\s{4}(\w+): overrides\.\w+ \?\?/gm)].map(([, id]) => id);
    expect(registered.length).toBeGreaterThan(0);
    // The open-source edition registers Cursor but publishes only a stub of its adapter.
    const unpublished = new Set<string | undefined>(["cursor"]);
    for (const id of registered.filter((registeredId) => !unpublished.has(registeredId))) {
      expect(adapters).toContain(`agent/providers/${id}/adapter.ts`);
    }
  });

  test("every documented exclusion is still a real module", async () => {
    // An exclusion that outlives its module silently widens the guard's blind
    // spot. Pin each one to a file that exists and still composes the anchor.
    for (const [key, reason] of Object.entries(NOT_A_TURN_ENVIRONMENT)) {
      const source = await readFile(join(SOURCE_ROOT, key), "utf8");
      expect(`${key}: ${source.includes(FILESYSTEM_ENV_CALL)}`).toBe(`${key}: true`);
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  test("every turn-environment site composes the git credential env too", async () => {
    const sites = await turnEnvironmentSites();
    const missing = [...sites.entries()]
      .filter(([, counts]) => counts.credential < counts.filesystem)
      .map(([key, counts]) => `${key} (${counts.credential}/${counts.filesystem})`);
    expect(missing).toEqual([]);
  });

  test("every site that composes the git env also lays the keychain env underneath", async () => {
    const sites = await turnEnvironmentSites();
    const missing = [...sites.entries()]
      .filter(([, counts]) => counts.keychain < counts.credential)
      .map(([key, counts]) => `${key} (${counts.keychain}/${counts.credential})`);
    expect(missing).toEqual([]);
  });

});
