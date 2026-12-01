import { expect, test } from "bun:test";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SANDBOX_CODEX_VERSION } from "../../sandbox/image/manifest.ts";

const workerRoot = join(import.meta.dir, "../../..");
const workerPackagePath = join(workerRoot, "package.json");
const workerCodexBin = join(workerRoot, "node_modules", ".bin", "codex");

test("production worker installs an exact version-matched Codex CLI", async () => {
  const workerPackage = JSON.parse(await readFile(workerPackagePath, "utf8")) as {
    dependencies?: Record<string, string>;
  };

  expect(workerPackage.dependencies?.["@openai/codex"]).toBe(SANDBOX_CODEX_VERSION);
  expect(workerPackage.dependencies?.["@openai/codex-sdk"]).toBe(SANDBOX_CODEX_VERSION);

  await access(workerCodexBin);
  const result = Bun.spawnSync([process.execPath, workerCodexBin, "--version"], {
    env: {
      HOME: process.env.HOME ?? "/tmp",
      PATH: "/usr/bin:/bin",
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe(`codex-cli ${SANDBOX_CODEX_VERSION}`);
});
