/**
 * Every policy-bearing host spawn goes through `agentFilesystemSpawnCommand`
 * (helper → setpriv → chat user) and passes its env through
 * `agentFilesystemSpawnEnv` (no loader or glibc unsafe names at the root
 * start). A new caller must be added here on purpose, with both.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Glob } from "bun";

const SRC = join(import.meta.dir, "../../..");
const CALLERS = [
  "agent/dev-server.ts",
  "agent/providers/claude/adapter.ts",
  "agent/providers/codex/adapter.ts",
  "agent/providers/opencode/adapter.ts",
];

function productionFiles(): string[] {
  return [...new Glob("**/*.ts").scanSync(SRC)].filter(
    (file) => !file.includes("__tests__") && !file.endsWith(".test.ts"),
  );
}

describe("host spawn callers", () => {
  test("exactly the listed files spawn through the host chokepoint", () => {
    const callers = productionFiles()
      .filter((file) => file !== "agent/providers/filesystem-confinement.ts")
      .filter((file) => readFileSync(join(SRC, file), "utf8").includes("agentFilesystemSpawnCommand("))
      .map((file) => relative(".", file))
      .sort();
    expect(callers).toEqual(CALLERS);
  });

  test("every caller strips the root-unsafe env names for each host spawn", () => {
    for (const file of CALLERS.filter((caller) => caller !== "agent/dev-server.ts")) {
      const source = readFileSync(join(SRC, file), "utf8");
      const spawns = source.split("agentFilesystemSpawnCommand(").length - 1;
      const envs = source.split("agentFilesystemSpawnEnv(opts.filesystemPolicy").length - 1;
      expect({ file, envs }).toEqual({ file, envs: spawns });
    }
    const devServer = readFileSync(join(SRC, "agent/dev-server.ts"), "utf8");
    const hostSpawns = devServer.split("Bun.spawn(hostCommandArgv(").length - 1;
    expect(hostSpawns).toBeGreaterThan(0);
    expect(devServer.split("env: hostCommandEnv(").length - 1).toBe(hostSpawns);
    expect(devServer).toContain(
      "agentFilesystemSpawnEnv(record.filesystemPolicy ?? undefined, processEnvForRecord(record))",
    );
  });
});
