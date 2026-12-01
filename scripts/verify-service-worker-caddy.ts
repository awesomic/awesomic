#!/usr/bin/env bun
/**
 * Local Docker proof for the Caddy service-worker contract. It is intentionally
 * opt-in: CI keeps the source-level regression test, while this harness proves
 * the response Caddy actually serves without touching app config or data.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const caddyfile = join(repoRoot, "Caddyfile");
const publicRoot = join(repoRoot, "ui", "public");
const emptyRoot = mkdtempSync(join(tmpdir(), "somic-caddy-sw-"));
const image = "caddy:2-alpine";
const containerName = `somic-caddy-sw-${process.pid}`;

function run(args: string[]): string {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${args[0]} failed`);
  return result.stdout.toString().trim();
}

async function serve(root: string): Promise<Response> {
  run([
    "docker",
    "run",
    "--pull",
    "never",
    "--name",
    containerName,
    "-d",
    "-p",
    "127.0.0.1::80",
    "-v",
    `${caddyfile}:/etc/caddy/Caddyfile:ro`,
    "-v",
    `${root}:/projects/somic:ro`,
    image,
  ]);
  const mapping = run(["docker", "port", containerName, "80/tcp"]);
  const port = mapping.match(/:(\d+)$/)?.[1];
  if (!port) throw new Error("could not resolve Caddy test port");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await fetch(`http://127.0.0.1:${port}/sw.js`, { headers: { Host: "localhost" } });
    } catch {
      await Bun.sleep(50);
    }
  }
  throw new Error("Caddy did not become ready");
}

function stopContainer(): void {
  Bun.spawnSync(["docker", "rm", "-f", containerName], { stdout: "ignore", stderr: "ignore" });
}

try {
  const expectedBody = await Bun.file(join(publicRoot, "sw.js")).text();
  const response = await serve(publicRoot);
  const body = await response.text();
  if (
    response.status !== 200 ||
    response.headers.get("content-type") !== "application/javascript; charset=utf-8" ||
    response.headers.get("cache-control") !== "no-cache" ||
    body !== expectedBody
  )
    throw new Error("served /sw.js did not preserve status, MIME, no-cache, and body identity");
  stopContainer();

  const missing = await serve(emptyRoot);
  if (missing.status !== 404) throw new Error("missing /sw.js did not return 404");
  console.log("PASS: Caddy served /sw.js with the required response contract and a missing worker returned 404.");
} finally {
  stopContainer();
  rmSync(emptyRoot, { force: true, recursive: true });
}
