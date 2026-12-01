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
import { PROJECT_DRIVE_OPS_SCRIPT } from "../project-vm-drive-ops.ts";

// Runs the real in-VM write and scan with the local python3.
const python = Bun.which("python3");

describe.skipIf(!python)("project Drive exclusive write and scan", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "somic-drive-ops-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (args: string[], stdin: string) => {
    const result = Bun.spawnSync([python ?? "python3", "-I", "-c", PROJECT_DRIVE_OPS_SCRIPT, root, ...args], {
      stdin: new TextEncoder().encode(stdin),
    });
    return JSON.parse(result.stdout.toString()) as Record<string, unknown>;
  };

  test("an exclusive write cut short never leaves a truncated file at the final name", async () => {
    const child = Bun.spawn(
      [python ?? "python3", "-I", "-c", PROJECT_DRIVE_OPS_SCRIPT, root, "write", "big.bin", "1", "664"],
      { stdin: "pipe", stdout: "pipe" },
    );
    child.stdin.write("partial bytes");
    await child.stdin.flush();
    // Wait until the copy has started (its temp file exists), then kill the writer mid-copy.
    for (let tries = 0; tries < 200 && !readdirSync(root).some((name) => name.startsWith(".somic-write-")); tries++) {
      await Bun.sleep(10);
    }
    child.kill(9);
    await child.exited;
    expect(existsSync(join(root, "big.bin"))).toBe(false);
  });

  test("an exclusive write lands whole and keeps a taken name", () => {
    expect(run(["write", "a.txt", "1", "664"], "mine")).toEqual({ result: "written" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("mine");
    expect(run(["write", "a.txt", "1", "664"], "theirs")).toEqual({ result: "exists" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("mine");
    expect(readdirSync(root).filter((name) => name.startsWith(".somic-write-"))).toEqual([]);
  });

  const scan = (paths?: string[], ignore: unknown[] = []) =>
    run(["scan"], JSON.stringify({ paths, ignore, maxEntries: 1000, maxDirectories: 1000, hashMaxBytes: 1024 })) as {
      entries: unknown[][];
      complete: boolean;
      linked: string[];
    };

  // A repo with linked skill folders (.agents/skills/* -> .claude/skills/*) made every scan incomplete, forever.
  test("a linked folder is named, not followed, and the rest of the scan stays complete", () => {
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real", "a.txt"), "a");
    symlinkSync(join(root, "real"), join(root, "assets"));
    const whole = scan();
    expect(whole.complete).toBe(true);
    expect(whole.linked).toEqual(["assets"]);
    expect(whole.entries.map((entry) => entry[0])).toEqual(["real", "real/a.txt"]);
    expect(scan(["assets"])).toMatchObject({ complete: true, linked: ["assets"], entries: [] });
  });

  test("an ignored linked folder is not named", () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "assets"));
    const ignored = scan(undefined, [{ kind: "name", pattern: "assets", directoryOnly: true }]);
    expect(ignored).toMatchObject({ complete: true, linked: [] });
  });

  // The turn end adds ignore entries only on `capped`: a real stop at the limits, never an unreadable folder.
  test("a scan stopped at its folder limit says it was capped", () => {
    for (const name of ["a", "b", "c", "d"]) mkdirSync(join(root, name));
    const capped = run(
      ["scan"],
      JSON.stringify({ ignore: [], maxEntries: 1000, maxDirectories: 2, hashMaxBytes: 1024 }),
    );
    expect(capped).toMatchObject({ complete: false, capped: true });
    expect(scan()).toMatchObject({ complete: true, capped: false });
  });

  // Root reads a mode-000 folder anyway, so the case only exists for an ordinary user (the VM's app principal).
  test.skipIf(process.getuid?.() === 0)("an unreadable folder makes the scan incomplete but not capped", () => {
    mkdirSync(join(root, "private"));
    writeFileSync(join(root, "a.txt"), "a");
    chmodSync(join(root, "private"), 0o000);
    try {
      expect(scan()).toMatchObject({ complete: false, capped: false });
    } finally {
      chmodSync(join(root, "private"), 0o755);
    }
  });

  test("a linked file is skipped and the scan stays complete", () => {
    writeFileSync(join(root, "a.txt"), "a");
    symlinkSync(join(root, "a.txt"), join(root, "b.txt"));
    const whole = scan();
    expect(whole.complete).toBe(true);
    expect(whole.linked).toEqual([]);
    expect(whole.entries.map((entry) => entry[0])).toEqual(["a.txt"]);
  });
});
