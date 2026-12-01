import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { loadRuntimeCapabilityConfig } from "../../capabilities/runtime-config.ts";
import { getRuntimeCapabilityPrompt } from "../../runtime-capabilities.ts";
import { bootstrapSubagents } from "../bootstrap.ts";

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "somic-subagents-"));
  await mkdir(join(tempRoot, "src", "agent", "capabilities"), { recursive: true });
  await copyDir(join(process.cwd(), "src", "agent", "capabilities"), join(tempRoot, "src", "agent", "capabilities"));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("provider capability generation", () => {
  test("generated provider trees do not drift from canonical source (Claude uses programmatic agents)", async () => {
    const roots = await bootstrapGeneratedRoots();

    // Whole-tree comparison per generated root, so a new provider subdirectory
    // is covered the day it appears rather than the day someone remembers to
    // add a line here.
    for (const root of roots) {
      await expectTreesEqual(join(tempRoot, root), join(process.cwd(), root));
    }
  });

  test("Claude presenter uses the native agent round-trip default", async () => {
    const config = await loadRuntimeCapabilityConfig({
      provider: "claude",
      sessionId: "00000000-0000-4000-8000-000000000015",
      cwdPath: "/tmp/somic-task",
      env: {},
    });

    expect(config.agents?.presenter?.maxTurns).toBeUndefined();
    expect(config.agents?.presenter?.prompt).toContain("context reads, optional image generation, and batched writes");
  });

  test("Claude programmatic agents keep runtime-digest overhead below 20 KiB", async () => {
    const runtimeCapabilityPrompt = await getRuntimeCapabilityPrompt({
      profile: "digitalocean",
      bootstrapVersion: "v5",
    });
    const [baseline, withRuntimeDigest] = await Promise.all([
      loadRuntimeCapabilityConfig({
        provider: "claude",
        sessionId: "00000000-0000-4000-8000-000000000001",
        cwdPath: "/tmp/somic-task",
        env: {},
      }),
      loadRuntimeCapabilityConfig({
        provider: "claude",
        sessionId: "00000000-0000-4000-8000-000000000001",
        cwdPath: "/tmp/somic-task",
        runtimeCapabilityPrompt,
        env: {},
      }),
    ]);

    const baselineBytes = Buffer.byteLength(JSON.stringify(baseline.agents));
    const payloadBytes = Buffer.byteLength(JSON.stringify(withRuntimeDigest.agents));
    expect(payloadBytes - baselineBytes).toBeLessThan(20 * 1024);
    // 119 KiB was: each Bash agent also carries BASH_STOP_PROCESS_RULE (~710 bytes,
    // with its start-time check against a reused PID), since a sub-agent never
    // sees the root prompt that holds it, and the sandbox tool line (#3767) adds
    // ~300 bytes more. 120 KiB: the openpyxl, pypdf, cairosvg and yaml import
    // lines add ~133 bytes to each of the five digest copies (~665 bytes). This
    // is a growth budget, not a launch limit: the sandbox
    // CLI reads the roster from a file (providers/claude/__tests__/
    // sandbox-agents-launch.test.ts), so no per-argument cap applies to it.
    expect(payloadBytes).toBeLessThan(120 * 1024);
  });
});

async function copyDir(src: string, dst: string): Promise<void> {
  await cp(src, dst, { recursive: true, force: true });
}

/** The generated top-level directories, read back from what the bootstrap wrote. */
async function bootstrapGeneratedRoots(): Promise<string[]> {
  const { written } = await bootstrapSubagents(tempRoot);
  const roots = new Set(
    written.flatMap((path) => {
      const [segment] = relative(tempRoot, path).split(sep);
      return segment?.startsWith(".") ? [segment] : [];
    }),
  );
  expect(roots.size).toBeGreaterThan(0);
  return [...roots].sort();
}

async function expectTreesEqual(actualRoot: string, expectedRoot: string): Promise<void> {
  const actual = await readTree(actualRoot);
  const expected = await readTree(expectedRoot);
  expect(actual).toEqual(expected);
}

async function readTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs, rel);
      else if (entry.isFile()) out[rel] = await readFile(abs, "utf-8");
    }
  }
  await walk(root, "");
  return out;
}
