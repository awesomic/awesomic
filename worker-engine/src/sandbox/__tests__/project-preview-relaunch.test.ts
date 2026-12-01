import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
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
import type { ProjectDriveCommandInput, ProjectDriveLease } from "../project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "../project-drive-access.ts";
import {
  clearProjectPreviewState,
  PROJECT_PREVIEW_STATE_PATH,
  parseProjectPreviewState,
  readProjectPreviewState,
  readRunningRelaunchedPreview,
  recordProjectPreviewStarted,
  relaunchProjectPreviewOnWake,
  stopRelaunchedProjectPreview,
} from "../project-preview-relaunch.ts";
import { createFakeProjectDriveAccess } from "./fake-project-drive-access.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const PREVIEW = { command: 'echo "$PORT" >> launches.txt', host: "0.0.0.0", port: 3000 };
/** A preview that keeps running, as a real dev server does. */
const LIVE_PREVIEW = { ...PREVIEW, command: `sh -c 'echo "$PORT" >> launches.txt; exec sleep 30'` };
const CHECK = { startupCheckMs: 300 };

let root: string;
let driveRoot: string;
let runDirectory: string;

/** The fake lease runs each fixed script for real with `sh` in a temporary Drive root. */
function harness() {
  const fake = createFakeProjectDriveAccess({ driveRoot });
  const shim = join(root, "bin");
  mkdirSync(shim, { recursive: true });
  // `setsid` is Linux-only; the shim keeps the script runnable on any test host.
  writeFileSync(join(shim, "setsid"), '#!/bin/sh\nexec "$@"\n');
  chmodSync(join(shim, "setsid"), 0o755);
  fake.state.runAsApp = async (input: ProjectDriveCommandInput) => {
    // A Vercel command takes no stdin; every script gets its data as arguments.
    const stdin = "";
    const proc = Bun.spawn([input.cmd, ...input.args], {
      cwd: driveRoot,
      env: { ...input.env, PATH: `${shim}:${input.env?.PATH ?? ""}` },
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  };
  return fake;
}

async function open(fake: ReturnType<typeof harness>): Promise<ProjectDriveLease> {
  return fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh });
}

async function launches(expected: number): Promise<string[]> {
  const file = join(driveRoot, "launches.txt");
  // The detached launch can lag on a loaded host; poll up to 10 s.
  for (let i = 0; i < 500 && (!existsSync(file) || readFileSync(file, "utf8").split("\n").length <= expected); i++) {
    await Bun.sleep(20);
  }
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "project-preview-"));
  driveRoot = join(root, "drive");
  runDirectory = join(root, "run");
  mkdirSync(driveRoot);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("project preview relaunch", () => {
  test("starting records the dev command on the Drive and stopping removes it", async () => {
    const lease = await open(harness());

    await recordProjectPreviewStarted(lease, PREVIEW);
    expect(JSON.parse(readFileSync(join(driveRoot, PROJECT_PREVIEW_STATE_PATH), "utf8"))).toEqual(PREVIEW);
    expect(await readProjectPreviewState(lease)).toEqual(PREVIEW);

    await clearProjectPreviewState(lease);
    expect(existsSync(join(driveRoot, PROJECT_PREVIEW_STATE_PATH))).toBe(false);
    expect(await readProjectPreviewState(lease)).toBeNull();
  });

  test("stopping leaves a directory at the record path alone: it is no record, and the stop succeeds", async () => {
    const lease = await open(harness());
    mkdirSync(join(driveRoot, PROJECT_PREVIEW_STATE_PATH), { recursive: true });

    await clearProjectPreviewState(lease);
    expect(existsSync(join(driveRoot, PROJECT_PREVIEW_STATE_PATH))).toBe(true);
    expect(await readProjectPreviewState(lease)).toBeNull();
  });

  test("recording the preview stages it under an unpredictable mktemp name, never the shell pid", async () => {
    const fake = harness();
    const scripts: string[] = [];
    const run = fake.state.runAsApp;
    fake.state.runAsApp = async (input) => {
      scripts.push(input.args[1] ?? "");
      return run(input);
    };
    await recordProjectPreviewStarted(await open(fake), PREVIEW);
    const write = scripts.find((script) => script.includes(".studio/preview")) ?? "";
    expect(write).toContain("mktemp");
    expect(write).not.toContain("$$");
    expect(readdirSync(join(driveRoot, ".studio"))).toEqual(["preview"]);
  });

  test("a wake with a recorded preview relaunches it exactly once, even when two workers race", async () => {
    const fake = harness();
    await recordProjectPreviewStarted(await open(fake), LIVE_PREVIEW);
    fake.sleep(PROJECT);
    const first = await open(fake);
    fake.sleep(PROJECT);
    const second = await open(fake);

    const outcomes = await Promise.all([
      relaunchProjectPreviewOnWake(first, { runDirectory, ...CHECK }),
      relaunchProjectPreviewOnWake(second, { runDirectory, ...CHECK }),
    ]);

    expect(outcomes.sort()).toEqual(["already_running", "launched"]);
    expect(await launches(1)).toEqual(["3000"]);
    expect(await readProjectPreviewState(first)).toEqual(LIVE_PREVIEW);
    await stopRelaunchedProjectPreview(first, { runDirectory });
  }, 20_000);

  test("a recorded command that exits at startup is forgotten, so later wakes stop replaying it", async () => {
    const fake = harness();
    await recordProjectPreviewStarted(await open(fake), PREVIEW);
    fake.sleep(PROJECT);

    expect(await relaunchProjectPreviewOnWake(await open(fake), { runDirectory, ...CHECK })).toBe("exited");
    expect(await launches(1)).toEqual(["3000"]);
    expect(existsSync(join(driveRoot, PROJECT_PREVIEW_STATE_PATH))).toBe(false);
    fake.sleep(PROJECT);
    expect(await relaunchProjectPreviewOnWake(await open(fake), { runDirectory, ...CHECK })).toBe("no_preview");
  }, 20_000);

  test("an open that did not wake the VM, or no recorded preview, starts nothing", async () => {
    const fake = harness();
    const woke = await open(fake);
    expect(await relaunchProjectPreviewOnWake(woke, { runDirectory })).toBe("no_preview");
    await recordProjectPreviewStarted(woke, PREVIEW);
    expect(await relaunchProjectPreviewOnWake(await open(fake), { runDirectory })).toBe("not_woken");
    expect(existsSync(join(driveRoot, "launches.txt"))).toBe(false);
  });

  test("a planted .studio link is refused and the wake still succeeds without the preview", async () => {
    const fake = harness();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(driveRoot, ".studio"));
    const lease = await open(fake);

    await expect(recordProjectPreviewStarted(lease, PREVIEW)).rejects.toThrow("refused");
    expect(existsSync(join(outside, "preview"))).toBe(false);
    expect(await relaunchProjectPreviewOnWake(lease, { runDirectory })).toBe("failed");
  });

  test("the record is parsed once: malformed or hostile records read as no preview", () => {
    expect(parseProjectPreviewState(JSON.stringify(PREVIEW))).toEqual(PREVIEW);
    for (const bad of [
      "",
      "not json",
      "[]",
      JSON.stringify({ ...PREVIEW, command: " " }),
      JSON.stringify({ ...PREVIEW, command: "a\nb" }),
      JSON.stringify({ ...PREVIEW, host: "x; rm -rf /" }),
      JSON.stringify({ ...PREVIEW, port: 0 }),
      JSON.stringify({ ...PREVIEW, port: "3000" }),
    ]) {
      expect(parseProjectPreviewState(bad)).toBeNull();
    }
  });
});

describe("a chat start replaces a relaunched preview", () => {
  test("stops the relaunched process, frees the run directory, and reports none when nothing runs", async () => {
    const fake = harness();
    const lease = await open(fake);
    await recordProjectPreviewStarted(lease, { command: "sleep 30", host: "0.0.0.0", port: 3000 });
    expect(await relaunchProjectPreviewOnWake({ ...lease, woke: true }, { runDirectory, ...CHECK })).toBe("launched");
    let pid = Number.NaN;
    for (let i = 0; i < 250 && !Number.isInteger(pid); i++) {
      if (existsSync(join(runDirectory, "pid"))) pid = Number(readFileSync(join(runDirectory, "pid"), "utf8").trim());
      if (!Number.isInteger(pid)) await Bun.sleep(20);
    }
    expect(Number.isInteger(pid)).toBe(true);
    expect(await stopRelaunchedProjectPreview(lease, { runDirectory })).toBe("stopped");
    expect(existsSync(runDirectory)).toBe(false);
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(20);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    expect(await stopRelaunchedProjectPreview(lease, { runDirectory })).toBe("none");
    // The record stays: the next wake brings back the preview the chat starts now.
    expect(await readProjectPreviewState(lease)).toMatchObject({ command: "sleep 30" });
  });
});

describe("finding a relaunched preview", () => {
  test("reads the record only while the relaunched process is alive", async () => {
    const fake = harness();
    const lease = await open(fake);
    expect(await readRunningRelaunchedPreview(lease, { runDirectory })).toBeNull();
    await recordProjectPreviewStarted(lease, { command: "sleep 30", host: "0.0.0.0", port: 3000 });
    // A record with nothing relaunched (a chat's own preview, or a VM not woken) is not this.
    expect(await readRunningRelaunchedPreview(lease, { runDirectory })).toBeNull();
    expect(await relaunchProjectPreviewOnWake({ ...lease, woke: true }, { runDirectory, ...CHECK })).toBe("launched");
    for (let i = 0; i < 250 && !existsSync(join(runDirectory, "pid")); i++) await Bun.sleep(20);
    expect(await readRunningRelaunchedPreview(lease, { runDirectory })).toEqual({
      command: "sleep 30",
      host: "0.0.0.0",
      port: 3000,
    });
    await stopRelaunchedProjectPreview(lease, { runDirectory });
    expect(await readRunningRelaunchedPreview(lease, { runDirectory })).toBeNull();
  });
});
