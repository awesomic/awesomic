import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_HOME_LINK_FAILED_MARKER,
  codexHomeLinkFailures,
  personalCodexHomeLinksCommand,
  warnOnCodexHomeLinkFailures,
} from "../personal-sessions.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function run(script: string, cwd: string, codexHome: string) {
  const child = Bun.spawn(["sh", "-c", script], {
    cwd,
    env: { PATH: process.env.PATH ?? "", CODEX_HOME: codexHome },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { stdout, stderr, exitCode: await child.exited };
}

describe("personal Codex home links", () => {
  test("a failed agents link fails open but reports itself, and the sessions link and launch still run", async () => {
    const root = await mkdtemp(join(tmpdir(), "personal-links-"));
    roots.push(root);
    const chatCodexHome = join(root, "chat", ".codex");
    const personalHome = join(root, "turn", "codex");
    await mkdir(chatCodexHome, { recursive: true });
    await mkdir(personalHome, { recursive: true });
    // A plain file where the agents folder belongs: `mkdir -p` cannot make it.
    await writeFile(join(chatCodexHome, "agents"), "not a directory");

    const result = await run(`${personalCodexHomeLinksCommand(chatCodexHome)}\necho launched`, root, personalHome);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("launched\n");
    expect(codexHomeLinkFailures(result.stderr)).toEqual(["agents"]);
    expect(await readlink(join(personalHome, "sessions"))).toBe(join(chatCodexHome, "sessions"));
  });

  test("both links succeed silently", async () => {
    const root = await mkdtemp(join(tmpdir(), "personal-links-"));
    roots.push(root);
    const chatCodexHome = join(root, "chat", ".codex");
    const personalHome = join(root, "turn", "codex");
    await mkdir(personalHome, { recursive: true });

    const result = await run(personalCodexHomeLinksCommand(chatCodexHome), root, personalHome);

    expect(result.exitCode).toBe(0);
    expect(codexHomeLinkFailures(result.stderr)).toEqual([]);
    expect(await readlink(join(personalHome, "agents"))).toBe(join(chatCodexHome, "agents"));
  });

  test("each reported failure becomes one warning; unrelated stderr does not", () => {
    const warnings: Array<Record<string, unknown>> = [];
    warnOnCodexHomeLinkFailures(
      `noise\n${CODEX_HOME_LINK_FAILED_MARKER} agents\nmore ${CODEX_HOME_LINK_FAILED_MARKER} agents\n${CODEX_HOME_LINK_FAILED_MARKER} sessions\n`,
      (_message, fields) => warnings.push(fields),
      { session_id: "s" },
    );
    expect(warnings).toEqual([
      { session_id: "s", dir: "agents" },
      { session_id: "s", dir: "sessions" },
    ]);
  });
});
