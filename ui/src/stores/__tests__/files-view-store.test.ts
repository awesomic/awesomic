/**
 * `defaultFilesView` runs once at module load, so every viewport case needs its
 * own process where `window` is shaped before the store's first import. Each
 * test spawns the isolated fixture with one FILES_VIEW_CASE.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const FIXTURE_PATH = "./src/stores/__tests__/files-view-store.isolated.test.ts";
const UI_ROOT = resolve(import.meta.dir, "../..", "..");

function runCase(viewCase: "mobile" | "desktop" | "ssr" | "persisted-wins") {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "test", FIXTURE_PATH],
    cwd: UI_ROOT,
    env: {
      CI: "1",
      FILES_VIEW_CASE: viewCase,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain(`(pass) files view default (${viewCase}) > resolves the expected view`);
  expect(output).toContain("0 fail");
}

describe("files view store default", () => {
  test("a phone starts in list view", () => {
    runCase("mobile");
  }, 30_000);

  test("a desktop starts on the grid", () => {
    runCase("desktop");
  }, 30_000);

  test("no window at all falls back to the grid", () => {
    runCase("ssr");
  }, 30_000);

  test("a persisted user choice beats the phone default", () => {
    runCase("persisted-wins");
  }, 30_000);
});
