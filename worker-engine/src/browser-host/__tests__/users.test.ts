import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_USER_ROOT } from "@/shared/browser-contract.ts";
import {
  browserUserFor,
  browserUserPaths,
  PREPARE_BROWSER_USER_SCRIPT,
  runAsUserArgv,
  WIPE_BROWSER_USER_SCRIPT,
} from "../users.ts";

const PROJECT = "0b9c6b2e-3a4d-4f5e-8a6b-7c8d9e0f1a2b";
const USER = "5f1e2d3c-4b5a-4968-8776-655443322110";

describe("browser users", () => {
  test("the user is derived from project and person, b-<hex7>, uid above the system range", () => {
    const user = browserUserFor(PROJECT, USER);
    expect(user.name).toMatch(/^b-[0-9a-f]{7}$/);
    expect(user.uid).toBe(100_000 + Number.parseInt(user.name.slice(2), 16));
    expect(user.dir).toBe(`${BROWSER_USER_ROOT}/${user.name}`);
    expect(browserUserFor(PROJECT, USER)).toEqual(user);
    expect(browserUserFor(PROJECT, "6f1e2d3c-4b5a-4968-8776-655443322110").name).not.toBe(user.name);
    expect(browserUserFor("1b9c6b2e-3a4d-4f5e-8a6b-7c8d9e0f1a2b", USER).name).not.toBe(user.name);
  });

  test("ids must be lowercase uuids", () => {
    expect(() => browserUserFor(PROJECT, "../etc")).toThrow();
    expect(() => browserUserFor(PROJECT.toUpperCase(), USER)).toThrow();
  });

  test("every path stays inside the user's own tree", () => {
    const user = browserUserFor(PROJECT, USER);
    for (const path of Object.values(browserUserPaths(user))) expect(path.startsWith(`${user.dir}/`)).toBe(true);
  });

  test("the prepare script creates a no-login, no-project-group user with 0700 dirs and a collision guard", () => {
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain('useradd -l -M -N -u "$uid" -g "$uid" -c "$owner"');
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain("-s /sbin/nologin");
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain('install -d -o "$uid" -g "$uid" -m 0700 "$d"');
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain('test "$(stat -c %F:%u:%a "$root")" = "directory:0:711" || exit 65');
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain('test "$(printf "%s" "$entry" | cut -d: -f5)" = "$owner" || exit 3');
  });

  test("root never follows a path another user can change", () => {
    const lines = PREPARE_BROWSER_USER_SCRIPT.split("\n");
    // Shared /tmp entries: created, then checked without following a symlink; never chmod/chown-ed.
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain(
      'test "$(stat -c %F:%u:%a /tmp/.X11-unix)" = "directory:0:1777" || exit 65',
    );
    expect(PREPARE_BROWSER_USER_SCRIPT).not.toMatch(/install -d[^\n]*(\$root"|X11-unix)/);
    // The user's tree is touched only after every one of its processes is gone.
    const killed = lines.findIndex((line) => line.includes("/bin/kill -KILL -1"));
    const verified = lines.findIndex((line) => line.includes('ps -o stat= -u "$uid"'));
    const firstInstall = lines.findIndex((line) => line.includes('install -d -o "$uid"'));
    expect(killed).toBeGreaterThan(-1);
    expect(verified).toBeGreaterThan(killed);
    expect(firstInstall).toBeGreaterThan(verified);
    expect(PREPARE_BROWSER_USER_SCRIPT).toContain('then rm -f -- "$d"; fi');
  });

  test("wipe and prepare free the user's X display once its processes are gone, as the user", () => {
    // A SIGKILLed Xvfb leaves its lock and socket; left there, the display is never handed out again.
    for (const script of [WIPE_BROWSER_USER_SCRIPT, PREPARE_BROWSER_USER_SCRIPT]) {
      const lines = script.split("\n");
      const killed = lines.findLastIndex((line) => line.includes("/bin/kill -KILL -1"));
      const lock = lines.findIndex((line) => line.includes('-name ".X[0-9]*-lock"'));
      const socket = lines.findIndex((line) => line.includes("/tmp/.X11-unix") && line.includes('-name "X[0-9]*"'));
      expect(killed).toBeGreaterThan(-1);
      expect(lock).toBeGreaterThan(killed);
      expect(socket).toBeGreaterThan(killed);
      for (const line of [lines[lock], lines[socket]]) {
        // As the user (so only its own entries in the sticky dirs can go), only its own files, never deeper.
        expect(line).toStartWith('/usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /usr/bin/find ');
        expect(line).toContain("-mindepth 1 -maxdepth 1");
        expect(line).toContain('-user "$uid" -delete');
      }
    }
  });

  test("prepare empties the user's tree after its processes are gone, so a left-over profile never reloads", () => {
    // A host killed before its wipe leaves the last Chrome profile (its cookie database) on disk.
    const lines = PREPARE_BROWSER_USER_SCRIPT.split("\n");
    const verified = lines.findIndex((line) => line.includes('ps -o stat= -u "$uid"'));
    const lastCheck = lines.findLastIndex((line) => line.includes('test "$(stat -c %u:%a "$d")" = "$uid:700"'));
    const loop = lines.findIndex(
      (line, i) => i > lastCheck && line === "for d in home profile downloads tmp agent; do",
    );
    expect(verified).toBeGreaterThan(-1);
    expect(lastCheck).toBeGreaterThan(verified);
    expect(loop).toBeGreaterThan(lastCheck);
    // As the user (a symlink it planted is removed, never followed), everything under each dir, failing the start if it cannot.
    expect(lines[loop + 1]).toBe(
      '  /usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /usr/bin/find "$dir/$d" -mindepth 1 -delete || exit 65',
    );
    expect(lines[loop + 2]).toBe("done");
  });

  test("prepare's emptying loop removes every file under the dirs and nothing outside them", async () => {
    const base = await mkdtemp(join(tmpdir(), "browser-user-"));
    const dir = join(base, "b-0000000");
    const outside = join(base, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "x");
    for (const d of ["home", "profile", "downloads", "tmp", "agent"]) await mkdir(join(dir, d), { recursive: true });
    await mkdir(join(dir, "profile", "Default"), { recursive: true });
    await writeFile(join(dir, "profile", "Default", "Cookies"), "revoked-session");
    await writeFile(join(dir, "home", ".Xauthority"), "x");
    await symlink(outside, join(dir, "downloads", "link"));
    const lines = PREPARE_BROWSER_USER_SCRIPT.split("\n");
    const loop = lines.findLastIndex((line) => line.startsWith("for d in "));
    // The same loop, run as this test's user instead of through setpriv.
    const script = [`dir="${dir}"`, ...lines.slice(loop, loop + 3)]
      .join("\n")
      .replace('/usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- ', "");
    const run = Bun.spawnSync(["bash", "-c", `set -eu\n${script}`]);
    expect(run.exitCode).toBe(0);
    for (const d of ["home", "profile", "downloads", "tmp", "agent"]) expect(await readdir(join(dir, d))).toEqual([]);
    expect(await readdir(outside)).toEqual(["keep"]);
    await rm(base, { recursive: true, force: true });
  });

  test("commands run as the browser user through setpriv, never --no-sandbox", () => {
    const user = browserUserFor(PROJECT, USER);
    expect(runAsUserArgv(user)).toEqual([
      "/usr/bin/setpriv",
      `--reuid=${user.uid}`,
      `--regid=${user.uid}`,
      "--init-groups",
      "--",
    ]);
  });
});
