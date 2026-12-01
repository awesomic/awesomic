import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildChromeArgs,
  buildXvfbArgs,
  pickDisplay,
  posixLocale,
  RECLAIM_STALE_DISPLAYS_SCRIPT,
  xauthorityBytes,
} from "../chrome.ts";

const OPTIONS = {
  locale: "de-DE",
  timezone: "Europe/Berlin",
  resolverRules: "MAP sealed.example ~NOTFOUND,MAP *.studio.example ~NOTFOUND",
  window: { width: 1280, height: 800 },
};

describe("chrome launch", () => {
  test("Chrome keeps its sandbox, uses the CDP pipe and never a debugging port", () => {
    const args = buildChromeArgs("/tmp/awesomic-browser/b-1234567/profile", OPTIONS);
    expect(args).toContain("--remote-debugging-pipe");
    expect(args.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
    expect(args).not.toContain("--no-sandbox");
    expect(args).not.toContain("--headless");
    expect(args).not.toContain("--enable-automation");
    expect(args).toContain("--user-data-dir=/tmp/awesomic-browser/b-1234567/profile");
    expect(args).toContain("--host-resolver-rules=MAP sealed.example ~NOTFOUND,MAP *.studio.example ~NOTFOUND");
    expect(args).toContain("--lang=de-DE");
    expect(args).toContain("--disable-features=Translate,MediaRouter");
  });

  test("Chrome's 60 Hz frame clock is uncapped so the stream can exceed 60 fps", () => {
    const args = buildChromeArgs("/p", OPTIONS);
    expect(args).toContain("--disable-frame-rate-limit");
    expect(args).not.toContain("--disable-gpu-vsync");
    expect(args).not.toContain("--no-sandbox");
  });

  test("no resolver flag when there is nothing to block", () => {
    expect(buildChromeArgs("/p", { ...OPTIONS, resolverRules: "" }).some((a) => a.includes("resolver"))).toBe(false);
  });

  test("Xvfb listens on no TCP port and requires the cookie", () => {
    expect(buildXvfbArgs(91, "/x/.Xauthority")).toEqual([
      ":91",
      "-screen",
      "0",
      "2560x1600x24",
      "-nolisten",
      "tcp",
      "-auth",
      "/x/.Xauthority",
      "-noreset",
    ]);
  });

  test("the Xauthority entry is FamilyWild, the display number and a 16-byte MIT cookie", () => {
    const cookie = new Uint8Array(16).fill(0xab);
    const bytes = xauthorityBytes(92, cookie);
    expect([...bytes.slice(0, 4)]).toEqual([0xff, 0xff, 0, 0]);
    expect(new TextDecoder().decode(bytes.slice(6, 8))).toBe("92");
    expect(new TextDecoder().decode(bytes.slice(10, 28))).toBe("MIT-MAGIC-COOKIE-1");
    expect([...bytes.slice(28, 30)]).toEqual([0, 16]);
    expect([...bytes.slice(30)]).toEqual([...cookie]);
  });

  test("display picking skips held and on-disk displays", () => {
    const onDisk = new Set(["/tmp/.X11-unix/X90", "/tmp/.X92-lock"]);
    expect(pickDisplay(new Set([91]), (path) => onDisk.has(path))).toBe(93);
  });

  test("locale maps to a POSIX LANG", () => {
    expect(posixLocale("en-US")).toBe("en_US.UTF-8");
    expect(posixLocale("fr")).toBe("fr.UTF-8");
  });
});

describe.skipIf(process.platform !== "linux")("stale X displays on a real shell", () => {
  /** A pid that is certainly not running: a child that already exited and was reaped. */
  async function deadPid(): Promise<number> {
    const child = Bun.spawn(["true"]);
    await child.exited;
    return child.pid;
  }

  test("a lock naming a dead pid is removed with its socket; live, odd and lock-less displays stay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xd-"));
    try {
      mkdirSync(join(dir, ".X11-unix"));
      const dead = await deadPid();
      const lock = (display: number, text: string) => writeFileSync(join(dir, `.X${display}-lock`), text);
      const socket = (display: number) => writeFileSync(join(dir, ".X11-unix", `X${display}`), "");
      // 90: Xvfb was SIGKILLed (lock + socket remain, pid gone) → reclaimed.
      lock(90, `${String(dead).padStart(10)}\n`);
      socket(90);
      // 91: its Xvfb still runs → kept.
      lock(91, `${String(process.pid).padStart(10)}\n`);
      socket(91);
      // 92: a lock that names no pid → kept (not provably stale).
      lock(92, "garbage\n");
      // 93: a symlink where the lock belongs → never followed or removed.
      symlinkSync(join(dir, ".X90-lock-target"), join(dir, ".X93-lock"));
      // 94: a socket with no lock → kept.
      socket(94);
      // 95: outside the range asked for → kept.
      lock(95, `${String(dead).padStart(10)}\n`);
      const run = Bun.spawnSync(["bash", "-c", RECLAIM_STALE_DISPLAYS_SCRIPT, "reclaim", dir, "90", "94"]);
      expect(run.exitCode).toBe(0);
      const left = (path: string) => existsSync(join(dir, path));
      expect(left(".X90-lock") || left(".X11-unix/X90")).toBe(false);
      expect(left(".X91-lock") && left(".X11-unix/X91")).toBe(true);
      expect(left(".X92-lock")).toBe(true);
      expect(left(".X11-unix/X94")).toBe(true);
      expect(left(".X95-lock")).toBe(true);
      // The reclaimed display is the one handed out next.
      expect(pickDisplay(new Set(), (path) => left(path.replace("/tmp/", "")))).toBe(90);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bad arguments change nothing", () => {
    for (const args of [
      ["relative", "90", "91"],
      ["/tmp", "9x", "91"],
      ["/tmp", "", "91"],
    ]) {
      expect(Bun.spawnSync(["bash", "-c", RECLAIM_STALE_DISPLAYS_SCRIPT, "reclaim", ...args]).exitCode).toBe(64);
    }
  });
});
