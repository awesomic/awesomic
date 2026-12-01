/**
 * The Vercel SDK re-sends a command start whose answer was lost, so the same
 * provider command can reach the sandbox twice. These tests run the real
 * `createProviderOutput().command()` script in a real shell, twice, around a
 * fake CLI that records every start: the turn's CLI must run once.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
} from "../../../runtime/agent-filesystem-policy.ts";
import { createProviderOutput, RESENT_LAUNCH_EXIT_CODE } from "../provider-output.ts";

const SHELLS = ["sh", "bash"].filter((shell) => Bun.which(shell) !== null);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "provider-output-resent-"));
  roots.push(root);
  const bin = join(root, "bin");
  const temporaryRoot = join(root, "tmp");
  const ledger = join(root, "ledger");
  mkdirSync(bin);
  mkdirSync(temporaryRoot);
  // A CLI that records its start, does one unit of model work, and records a
  // Stop if one reaches it.
  writeFileSync(
    join(bin, "fake-cli"),
    [
      "#!/bin/sh",
      `trap 'echo "stopped $$" >> "${ledger}"; exit 143' TERM`,
      `echo "start $$" >> "${ledger}"`,
      'echo \'{"type":"init"}\'',
      'sleep "$1" & wait $!',
      `echo "billed $$" >> "${ledger}"`,
      'echo \'{"type":"result"}\'',
    ].join("\n"),
  );
  chmodSync(join(bin, "fake-cli"), 0o755);
  const policy: AgentFilesystemPolicy = {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
    projectRoot: join(root, "project"),
    contextRoot: join(root, "context"),
    temporaryRoot,
    runtimeReadExecuteRoots: [],
    authReadRoots: [],
  };
  const output = () =>
    createProviderOutput({
      sandbox: { runCommandDetached: () => Promise.reject(new Error("not used")) },
      filesystemPolicy: policy,
      cwd: root,
      provider: "claude",
    });
  const start = (shell: string, script: string) =>
    Bun.spawn([shell, "-c", script], { cwd: root, env: { PATH: `${bin}:/usr/bin:/bin` }, stdout: "ignore" });
  const entries = () => (existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n") : []);
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i += 1) await Bun.sleep(10);
    expect(condition()).toBe(true);
  };
  return { bin, temporaryRoot, output, start, entries, until };
}

function catchesTerm(pid: number): boolean {
  try {
    const caught = /^SigCgt:\s*([0-9a-f]+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
    return caught !== undefined && (BigInt(`0x${caught}`) & (1n << 14n)) !== 0n;
  } catch {
    return false;
  }
}

function outputFile(script: string, name: "stdout" | "pid"): string {
  const directory = /\nif ! mkdir '([^']+)' /.exec(script)?.[1];
  if (!directory) throw new Error("no output directory in the provider command");
  return join(directory, name);
}

describe.each(SHELLS)("provider output — a re-sent start under %s", (shell) => {
  test("never starts the CLI twice, and the re-sent start ends only when the first run does", async () => {
    const { output, start, entries, until } = world();
    const script = output().command("exec fake-cli 0.5");

    const first = start(shell, script);
    await until(() => entries().length === 1);
    const resent = start(shell, script);
    const resentExit = await resent.exited;

    expect(resentExit).toBe(RESENT_LAUNCH_EXIT_CODE);
    expect(first.exitCode).toBe(0);
    const ledger = entries();
    expect(ledger.filter((line) => line.startsWith("start"))).toHaveLength(1);
    expect(ledger.filter((line) => line.startsWith("billed"))).toHaveLength(1);
    // The files Studio follows still hold the first run's whole reply.
    expect(readFileSync(outputFile(script, "stdout"), "utf8")).toBe('{"type":"init"}\n{"type":"result"}\n');
    expect(readFileSync(outputFile(script, "pid"), "utf8")).toBe(String(first.pid));
  });

  test("a re-sent start that arrives after the first run ended returns at once and leaves its reply in place", async () => {
    const { output, start, entries } = world();
    const script = output().command("exec fake-cli 0");

    expect(await start(shell, script).exited).toBe(0);
    expect(await start(shell, script).exited).toBe(RESENT_LAUNCH_EXIT_CODE);

    expect(entries().filter((line) => line.startsWith("start"))).toHaveLength(1);
    expect(readFileSync(outputFile(script, "stdout"), "utf8")).toBe('{"type":"init"}\n{"type":"result"}\n');
  });

  test("a Stop sent to the re-sent start reaches the CLI it stands in for", async () => {
    const { output, start, entries, until } = world();
    const script = output().command("exec fake-cli 30");

    const first = start(shell, script);
    await until(() => entries().length === 1);
    const resent = start(shell, script);
    // Signal only once the stand-in catches TERM (bit 15 of SigCgt), as a Stop would find it.
    await until(() => catchesTerm(resent.pid));
    resent.kill("SIGTERM");

    expect(await resent.exited).toBe(RESENT_LAUNCH_EXIT_CODE);
    expect(await first.exited).toBe(143);
    expect(entries()).toEqual([`start ${first.pid}`, `stopped ${first.pid}`]);
  });

  test("the next provider command of the session is a new start, and it sweeps the earlier one's files", async () => {
    const { temporaryRoot, output, start, entries } = world();
    const earlier = output().command("exec fake-cli 0");
    const next = output().command("exec fake-cli 0");

    expect(await start(shell, earlier).exited).toBe(0);
    expect(await start(shell, next).exited).toBe(0);

    expect(entries().filter((line) => line.startsWith("start"))).toHaveLength(2);
    expect(existsSync(outputFile(earlier, "stdout"))).toBe(false);
    expect(existsSync(outputFile(next, "stdout"))).toBe(true);
    expect(outputFile(next, "stdout").startsWith(`${temporaryRoot}/provider-output/`)).toBe(true);
  });

  test("a Stop that lands before the first run wrote its pid still reaches that run", async () => {
    const { bin, output, start, entries, until } = world();
    const script = output().command("exec fake-cli 30");
    mkdirSync(join(outputFile(script, "pid"), ".."), { recursive: true });

    const resent = start(shell, script);
    await until(() => catchesTerm(resent.pid));
    resent.kill("SIGTERM");
    await Bun.sleep(100);
    const first = Bun.spawn([join(bin, "fake-cli"), "30"], { stdout: "ignore" });
    await until(() => entries().length === 1);
    writeFileSync(outputFile(script, "pid"), String(first.pid));

    expect(await resent.exited).toBe(RESENT_LAUNCH_EXIT_CODE);
    expect(await first.exited).toBe(143);
    expect(entries()).toEqual([`start ${first.pid}`, `stopped ${first.pid}`]);
  });

  test.each([
    "-1",
    "0",
    "00",
    "01",
    "1",
    "12a",
  ])("a claim whose pid file holds %p gives up instead of signalling anything", async (pid) => {
    const { output, start, entries } = world();
    const script = output().command("exec fake-cli 0");
    mkdirSync(join(outputFile(script, "pid"), ".."), { recursive: true });
    writeFileSync(outputFile(script, "pid"), pid);

    expect(await start(shell, script).exited).toBe(125);
    expect(entries()).toEqual([]);
  });

  test("a symlink where the output root belongs is replaced, never followed", async () => {
    const { temporaryRoot, output, start, entries } = world();
    const elsewhere = join(temporaryRoot, "..", "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(temporaryRoot, "provider-output"));
    const script = output().command("exec fake-cli 0");

    expect(await start(shell, script).exited).toBe(0);

    expect(entries().filter((line) => line.startsWith("start"))).toHaveLength(1);
    expect(lstatSync(join(temporaryRoot, "provider-output")).isDirectory()).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("a file the agent left where the output root belongs is replaced, so the CLI still starts", async () => {
    const { temporaryRoot, output, start, entries } = world();
    writeFileSync(join(temporaryRoot, "provider-output"), "not a directory");
    const script = output().command("exec fake-cli 0");

    expect(await start(shell, script).exited).toBe(0);

    expect(entries().filter((line) => line.startsWith("start"))).toHaveLength(1);
    expect(readFileSync(outputFile(script, "stdout"), "utf8")).toBe('{"type":"init"}\n{"type":"result"}\n');
  });
});
