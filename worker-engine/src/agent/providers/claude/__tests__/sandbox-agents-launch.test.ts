// worker-engine/src/agent/providers/claude/__tests__/sandbox-agents-launch.test.ts
//
// The sandbox Claude CLI receives Studio's specialist roster through `--agents`.
// Linux refuses to start a program whose single argument reaches 128 KiB
// (MAX_ARG_STRLEN), and a full roster is past that, so the roster has to reach
// the CLI as a file path, never as argument text. These tests replay the exact
// launch script the adapter hands the sandbox through a real `sh`, with a stub
// `claude` that records what it received, so the kernel's own limit decides.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { loadRuntimeCapabilityConfig } from "../../../capabilities/runtime-config.ts";
import { getRuntimeCapabilityPrompt } from "../../../runtime-capabilities.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import { ClaudeProvider } from "../adapter.ts";

/** Linux's per-argument ceiling: 32 pages of 4 KiB, terminating NUL included. */
const LINUX_MAX_ARG_STRLEN = 128 * 1024;
const INIT = `${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" })}\n`;
const RESULT_OK = `${JSON.stringify({ type: "result", subtype: "success" })}\n`;
// Records every argument's byte length, then the value that follows `--agents`.
const STUB_CLI = `#!/bin/sh
export LC_ALL=C
for a in "$@"; do printf '%s\\n' "\${#a}"; done >"$STUB_REPORT.lengths"
while [ $# -gt 0 ]; do
  if [ "$1" = "--agents" ]; then printf '%s' "$2" >"$STUB_REPORT.agents"; fi
  shift
done
`;

type Agents = NonNullable<ProviderRunOpts["agents"]>;

let tempRoot: string;
let savedProxyBase: string | undefined;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "somic-claude-agents-launch-"));
  savedProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = "https://studio.example.com";
});

afterEach(async () => {
  if (savedProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = savedProxyBase;
  await rm(tempRoot, { recursive: true, force: true });
});

/** A sandbox whose files land on the local disk and whose CLI output is scripted. */
function localDiskSandbox() {
  const scripts: string[] = [];
  const rawHandle: SandboxHandle = {
    name: "local-disk",
    workspaceRoot: tempRoot,
    isPersistent: true,
    async readFile() {
      return null;
    },
    async writeFile(path: string, data: Uint8Array | string) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    },
    // Kept on disk so the recorded launch can be replayed after the turn.
    async removeFile() {},
    async exists() {
      return false;
    },
    async mkdir(path: string) {
      await mkdir(path, { recursive: true });
    },
    async runCommand() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runCommandDetached(_cmd: string, args: string[]): Promise<DetachedCommand> {
      scripts.push(args[1] ?? "");
      return {
        cmdId: `c${scripts.length}`,
        async *logs() {
          yield { stream: "stdout" as const, data: INIT + RESULT_OK };
        },
        async wait() {
          return { exitCode: 0 };
        },
        async kill() {},
      };
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
  return { handle: withProviderOutputFiles(rawHandle), scripts };
}

/**
 * Run one sandbox Claude turn with `agents`, then execute the launch script it
 * produced in a real shell against a stub `claude`.
 */
async function launchWithRoster(agents: Agents, mcpServers: ProviderRunOpts["mcpServers"] = {}) {
  const cwd = join(tempRoot, "project");
  const chatContextRoot = join(tempRoot, "chat-context");
  const policy = { ...providerOutputTestPolicy(cwd, chatContextRoot), temporaryRoot: join(tempRoot, "scratch") };
  const { handle, scripts } = localDiskSandbox();
  const run = new ClaudeProvider().run({
    cwd,
    chatContextRoot,
    prompt: "hi",
    providerSessionId: null,
    abortSignal: new AbortController().signal,
    sandbox: handle,
    sandboxProxyToken: "sbx_x",
    agents,
    mcpServers,
    filesystemPolicy: policy,
  });
  for await (const _event of run.events) {
    // drain
  }

  const launch = scripts.find((script) => script.includes("exec claude "));
  if (!launch) throw new Error("expected the adapter to launch the Claude CLI");
  const bin = join(tempRoot, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "claude"), STUB_CLI);
  await chmod(join(bin, "claude"), 0o755);
  const report = join(tempRoot, "stub-report");
  // `sh -c`, not the adapter's `sh -lc`: a login profile may reset PATH and hide
  // the stub; argument expansion is identical either way.
  const shell = Bun.spawn(["sh", "-c", launch], {
    cwd,
    env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, STUB_REPORT: report },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await shell.exited;
  // The wrapper sends the CLI's stderr to the turn's output file.
  const stderrPath = /\nexec >'[^']+' 2>'([^']+)'\n/.exec(launch)?.[1];
  const stderr = stderrPath ? await readFile(stderrPath, "utf8").catch(() => "") : "";
  const agentsArgument = await readFile(`${report}.agents`, "utf8").catch(() => null);
  const argumentLengths = (await readFile(`${report}.lengths`, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map(Number);
  const rosterText = agentsArgument === null ? null : await readFile(join(cwd, agentsArgument), "utf8");
  const delivered = rosterText === null ? null : (JSON.parse(rosterText) as Agents);
  const rosterBytes = rosterText === null ? 0 : Buffer.byteLength(rosterText);
  return { exitCode, stderr, agentsArgument, argumentLengths, delivered, rosterBytes };
}

describe("sandbox Claude CLI specialist roster delivery", () => {
  test("a roster past Linux's per-argument limit reaches the CLI as a file path", async () => {
    const agents: Agents = {
      presenter: { description: "Builds slides", prompt: `Write slides.\n${"x".repeat(200 * 1024)}` },
      designer: { description: "Builds pages", prompt: "Write index.html." },
    };

    const launched = await launchWithRoster(agents);

    expect(launched.stderr).not.toContain("Argument list too long");
    expect(launched.exitCode).toBe(0);
    // The relative name resolves against the CLI's cwd into the Studio-owned
    // chat-context root, never into the user's project tree.
    expect(launched.agentsArgument).toMatch(/^\.\.\/chat-context\/\.somic-claude-agents-[0-9a-f-]+\.json$/);
    expect(launched.delivered).toEqual(agents);
    expect(Math.max(...launched.argumentLengths)).toBeLessThan(4 * 1024);
  });

  // A Video Studio canvas turn with no project appends the ~3.6 KiB selection
  // rules to every subagent, so with the droplet digest its sandbox roster is
  // ~175 KB: past the per-argument limit, and it could not launch while the
  // roster travelled as argument text.
  test("a Video Studio canvas turn without a project launches with its whole roster", async () => {
    const config = await loadRuntimeCapabilityConfig({
      provider: "claude",
      sessionId: "00000000-0000-4000-8000-000000000001",
      cwdPath: "/tmp/somic-task",
      runtimeCapabilityPrompt: await getRuntimeCapabilityPrompt({ profile: "digitalocean", bootstrapVersion: "v5" }),
      env: {},
      taskId: "00000000-0000-4000-8000-0000000000bb",
      videoStudioEnabled: true,
      videoContext: {
        videoProjectId: "00000000-0000-4000-8000-0000000000cc",
        graphRevision: 3,
        nodeId: "n1",
        nodeType: "clip_sequence",
        assetId: "a1",
      },
    });
    if (!config.agents) throw new Error("expected the canvas turn to carry a specialist roster");

    const launched = await launchWithRoster(config.agents, config.mcpServers ?? {});

    // The case only proves something while this roster is past the limit. If
    // it ever shrinks below it, the synthetic case above still covers the
    // limit and this one can go.
    expect(launched.rosterBytes).toBeGreaterThan(LINUX_MAX_ARG_STRLEN);
    expect(launched.stderr).not.toContain("Argument list too long");
    expect(launched.exitCode).toBe(0);
    expect(Object.keys(launched.delivered ?? {}).sort()).toEqual(Object.keys(config.agents).sort());
    expect(Math.max(...launched.argumentLengths)).toBeLessThan(LINUX_MAX_ARG_STRLEN);
  });
});
