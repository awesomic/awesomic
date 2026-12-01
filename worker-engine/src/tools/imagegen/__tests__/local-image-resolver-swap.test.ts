/**
 * The agent owns its workspace and `$TMPDIR`, so it can swap a file or a folder
 * between the resolver's decision and its read. Each test performs the swap at
 * the last moment before the bytes are read (the first file read, or the open
 * of the admitted root), and the read must still refuse.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type SwapMoment = "file read" | "workspace root resolved";
let armed: { moment: SwapMoment; swap: () => void } | null = null;
let fired = false;
function swapAt(moment: SwapMoment): void {
  if (armed?.moment !== moment) return;
  const { swap } = armed;
  armed = null;
  fired = true;
  swap();
}

let workspaceForHook = "";
// Pass-through wrappers that run the armed swap at its moment; disarmed, they are the real calls.
// "file read" is the last step before a pathname read; "workspace root resolved" is the last
// await before a descriptor-anchored read.
const realReadFile = fsPromises.readFile;
const realRealpath = fsPromises.realpath;
mock.module("node:fs/promises", () => ({
  ...fsPromises,
  readFile: (...args: Parameters<typeof realReadFile>) => {
    swapAt("file read");
    return realReadFile(...args);
  },
  realpath: async (...args: Parameters<typeof realRealpath>) => {
    const resolved = await realRealpath(...args);
    if (args[0] === workspaceForHook) swapAt("workspace root resolved");
    return resolved;
  },
}));

const { resolveProviderImageReference } = await import("../local-image-resolver.ts");

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64",
);
// Studio's own file the agent must never send: distinct bytes, so a leak is unmistakable.
const SECRET_JPEG = Buffer.from("/9j/4AAQSkZJRgABAQ==", "base64");
const SESSION = "e3591b9c-d7bb-4a1c-ac8b-b4faea18c21d";

describe("an image reference swapped between the decision and the read", () => {
  let base: string;
  let workspace: string;
  let temporaryRoot: string;
  let providerState: string;

  beforeEach(() => {
    base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "image-ref-swap-"));
    workspace = join(base, "artifacts", "projects", "11111111-2222-4333-8444-555555555555");
    temporaryRoot = join(base, "artifacts", ".somic-agent-turns", SESSION);
    providerState = join(temporaryRoot, "provider-state", "codex");
    fs.mkdirSync(join(workspace, "images"), { recursive: true });
    fs.mkdirSync(join(temporaryRoot, "work"), { recursive: true });
    fs.mkdirSync(providerState, { recursive: true });
    fs.writeFileSync(join(providerState, "mask.png"), SECRET_JPEG);
    fs.writeFileSync(join(temporaryRoot, "mask.png"), PNG_BYTES);
    fs.writeFileSync(join(temporaryRoot, "work", "mask.png"), PNG_BYTES);
    fs.writeFileSync(join(workspace, "images", "source.png"), PNG_BYTES);
  });

  afterEach(() => {
    armed = null;
    fs.rmSync(base, { recursive: true, force: true });
  });

  /**
   * Arms `swap` at each moment in turn, on a fresh copy of the starting state.
   * Whenever the swap ran before the read, the reference must be refused with
   * `reason`; when the implementation never reached that moment, the original
   * file is read. The swapped-in bytes are never returned either way.
   */
  async function expectSwapRefused(
    input: string,
    swap: () => void,
    reason: string,
    resolveOptions: { maxBytes?: number } = {},
  ): Promise<void> {
    let swapsRun = 0;
    for (const moment of ["file read", "workspace root resolved"] as const) {
      const snapshot = join(base, `snapshot-${moment.replaceAll(" ", "-")}`);
      fs.cpSync(join(base, "artifacts"), snapshot, { recursive: true, verbatimSymlinks: true });
      workspaceForHook = workspace;
      fired = false;
      armed = { moment, swap };
      const outcome = await resolveProviderImageReference(input, {
        cwd: workspace,
        temporaryRoot,
        field: "image_url",
        ...resolveOptions,
      }).then(
        (url) => ({ url }),
        (error: unknown) => ({ error }),
      );
      armed = null;
      if (fired) swapsRun += 1;
      if (fired) expect(outcome, moment).toMatchObject({ error: { reason } });
      else expect(outcome, moment).toEqual({ url: `data:image/png;base64,${PNG_BYTES.toString("base64")}` });
      fs.rmSync(join(base, "artifacts"), { recursive: true, force: true });
      fs.renameSync(snapshot, join(base, "artifacts"));
    }
    // Every implementation reaches at least one of the two moments, so the swap is always exercised.
    expect(swapsRun).toBeGreaterThan(0);
  }

  test("a file swapped for a symlink into provider-state is refused, not read", async () => {
    await expectSwapRefused(
      join(temporaryRoot, "mask.png"),
      () => {
        fs.rmSync(join(temporaryRoot, "mask.png"));
        fs.symlinkSync(join(providerState, "mask.png"), join(temporaryRoot, "mask.png"));
      },
      "outside_workspace",
    );
  });

  test("a folder swapped for a symlink to provider-state is refused, not followed", async () => {
    fs.copyFileSync(join(providerState, "mask.png"), join(providerState, "mask-copy.png"));
    await expectSwapRefused(
      join(temporaryRoot, "work", "mask.png"),
      () => {
        fs.renameSync(join(temporaryRoot, "work"), join(temporaryRoot, "work-old"));
        fs.symlinkSync(providerState, join(temporaryRoot, "work"));
      },
      "outside_workspace",
    );
  });

  test("a workspace folder swapped for a symlink out of the workspace is refused too", async () => {
    fs.copyFileSync(join(providerState, "mask.png"), join(providerState, "source.png"));
    await expectSwapRefused(
      "images/source.png",
      () => {
        fs.renameSync(join(workspace, "images"), join(workspace, "images-old"));
        fs.symlinkSync(providerState, join(workspace, "images"));
      },
      "outside_workspace",
    );
  });

  test("a small file swapped for one past the size cap is refused, not read whole", async () => {
    await expectSwapRefused(
      join(temporaryRoot, "mask.png"),
      () => {
        fs.rmSync(join(temporaryRoot, "mask.png"));
        fs.writeFileSync(join(temporaryRoot, "mask.png"), Buffer.concat([PNG_BYTES, Buffer.alloc(5_000)]));
      },
      "file_too_large",
      { maxBytes: 1_000 },
    );
  });

  test("a file swapped for a hard link to a provider-state file is refused", async () => {
    await expectSwapRefused(
      join(temporaryRoot, "mask.png"),
      () => {
        fs.rmSync(join(temporaryRoot, "mask.png"));
        fs.linkSync(join(providerState, "mask.png"), join(temporaryRoot, "mask.png"));
      },
      "outside_workspace",
    );
  });

  test("without a swap the same references are read", async () => {
    const options = { cwd: workspace, temporaryRoot, field: "image_url" as const };
    await expect(resolveProviderImageReference(join(temporaryRoot, "work", "mask.png"), options)).resolves.toBe(
      `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
    );
    await expect(resolveProviderImageReference("images/source.png", options)).resolves.toStartWith(
      "data:image/png;base64,",
    );
  });
});
