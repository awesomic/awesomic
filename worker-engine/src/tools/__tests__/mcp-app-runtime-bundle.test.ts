import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_MCP_BUNDLE_MAX_BYTES } from "@/runtime/mcp-bundle-set.ts";

/**
 * Builds the standalone app_runtime entrypoint exactly as the runtime runner
 * route and the Vercel snapshot builder do, then proves the result both fits the
 * per-bundle bound DigitalOcean bootstrap enforces and imports with no worker
 * source beside it. Built from the host entrypoint instead, the bundle was
 * 2,161,691 bytes and every new DigitalOcean runtime booted without its tools
 * (issue #4541).
 */
test("relocated standalone app_runtime bundle fits the runtime bound and imports without worker source files", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "somic-app-runtime-bundle-"));
  try {
    const bundlePath = join(outputDir, "mcp-app-runtime.js");
    const workerRoot = new URL("../../../", import.meta.url).pathname;
    const build = Bun.spawn(
      [
        process.execPath,
        "build",
        new URL("../mcp-app-runtime-client.ts", import.meta.url).pathname,
        `--outfile=${bundlePath}`,
        "--target=bun",
        "--format=esm",
        "--minify",
      ],
      {
        cwd: workerRoot,
        env: { PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [buildExitCode, buildStderr] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
      new Response(build.stdout).text(),
    ]).then(([exitCode, stderr]) => [exitCode, stderr] as const);
    expect(buildStderr).not.toContain("error:");
    expect(buildExitCode).toBe(0);

    const bundleBytes = Bun.file(bundlePath).size;
    expect(bundleBytes).toBeGreaterThan(0);
    expect(bundleBytes).toBeLessThanOrEqual(RUNTIME_MCP_BUNDLE_MAX_BYTES);

    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `await import(${JSON.stringify(bundlePath)}); console.log("APP_RUNTIME_BUNDLE_IMPORT_OK")`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          APP_RUNTIME_UNSUPPORTED_REASON: "bundle smoke",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("APP_RUNTIME_BUNDLE_IMPORT_OK");
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
}, 120_000);
