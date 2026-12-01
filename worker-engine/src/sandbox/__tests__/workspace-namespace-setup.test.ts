import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const DERIVER = resolve(REPO_ROOT, "scripts/workspace-namespace.sh");

async function derive(name: string, path: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn(["bash", DERIVER, "--derive", name, path], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: Bun.env.PATH ?? "" },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function upsert(
  envFile: string,
  name: string,
  path: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn(["bash", DERIVER, "--upsert", envFile, name, path], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: Bun.env.PATH ?? "" },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

describe("Conductor Vercel sandbox namespace setup", () => {
  test("derivation is stable, opaque, path-free, and workspace-specific", async () => {
    const path = "/Users/example/conductor/workspaces/somic/cambridge-v2";
    const first = await derive("cambridge-v2", path);
    const repeated = await derive("cambridge-v2", path);
    const sibling = await derive("casablanca", "/Users/example/conductor/workspaces/somic/casablanca");

    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toMatch(/^[a-f0-9]{16}$/);
    expect(first.stdout).toBe(repeated.stdout);
    expect(first.stdout).not.toBe(sibling.stdout);
    expect(first.stdout).not.toContain("cambridge");
    expect(first.stdout).not.toContain(path);
  });

  test("real setup upsert replaces a copied sibling value and stays single-entry idempotent", async () => {
    const root = await mkdtemp(`${tmpdir()}/workspace-namespace-setup-`);
    const envFile = resolve(root, "worker-engine.env");
    const workspacePath = "/Users/example/conductor/workspaces/somic/cambridge-v2";
    await writeFile(
      envFile,
      [
        "PORT=3000",
        "VERCEL_SANDBOX_WORKSPACE_NAMESPACE=deadbeefdeadbeef",
        "OTHER=value",
        "VERCEL_SANDBOX_WORKSPACE_NAMESPACE=badbadbadbadbadb",
        "",
      ].join("\n"),
    );

    try {
      const expected = await derive("cambridge-v2", workspacePath);
      const first = await upsert(envFile, "cambridge-v2", workspacePath);
      const afterFirst = await readFile(envFile, "utf8");
      const second = await upsert(envFile, "cambridge-v2", workspacePath);
      const afterSecond = await readFile(envFile, "utf8");

      expect(first).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(second).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(afterFirst).toBe(afterSecond);
      expect(afterFirst).toContain(`VERCEL_SANDBOX_WORKSPACE_NAMESPACE=${expected.stdout}`);
      expect(afterFirst).not.toContain("deadbeefdeadbeef");
      expect(afterFirst).not.toContain("badbadbadbadbadb");
      expect(afterFirst.match(/^VERCEL_SANDBOX_WORKSPACE_NAMESPACE=/gm)).toHaveLength(1);
      expect(afterFirst).toContain("PORT=3000");
      expect(afterFirst).toContain("OTHER=value");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
