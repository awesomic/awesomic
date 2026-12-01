/**
 * agent/workspace.ts — watchWorkspace.
 *
 * `watchWorkspace` fires `file_write` for a real Write, debounces bursts, and
 * emits a `deletedAt` event when a file disappears. It needs recursive
 * `fs.watch`, which only darwin and win32 provide, so on Linux every case here
 * skips. That is why this file sits apart from `workspace.test.ts` and no Linux
 * CI suite claims it: a suite that refuses skips would fail on it, and claiming
 * it would report five cases as covered that never ran.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, statSync } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileWritePayload } from "../../shared/types/events.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  replaceFileInDirectoryIfBoundWithIdentity,
  writeFileInDirectoryAt,
} from "../directory-fd.ts";
import { seedWorkspace, watchWorkspace } from "../workspace.ts";

const WATCH_AVAILABLE = process.platform === "darwin" || process.platform === "win32";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-workspace-watch-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!WATCH_AVAILABLE)("watchWorkspace", () => {
  test("emits file_write for a real Write inside the cwd", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    const events: FileWritePayload[] = [];
    const w = watchWorkspace(cwdPath, (e) => events.push(e), { debounceMs: 50 });
    try {
      await sleep(80); // let watcher arm under full-suite load
      await writeFile(join(cwdPath, "index.html"), "<html />", "utf-8");
      await waitFor(() => events.some((e) => e.path.endsWith("index.html") && e.size > 0), 2000);
      const evt = events.find((e) => e.path.endsWith("index.html"));
      expect(evt).toBeDefined();
      expect(evt?.mimeType).toBe("text/html");
      expect(evt?.deletedAt).toBeNull();
    } finally {
      await w.stop();
    }
  });

  test("collapses burst writes to a single event per debounce window", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    const events: FileWritePayload[] = [];
    const w = watchWorkspace(cwdPath, (e) => events.push(e), { debounceMs: 100 });
    try {
      await sleep(80); // let watcher arm under full-suite load
      const f = join(cwdPath, "burst.txt");
      await writeFile(f, "a", "utf-8");
      await writeFile(f, "ab", "utf-8");
      await writeFile(f, "abc", "utf-8");
      await waitFor(() => events.some((e) => e.path === "burst.txt"), 2000);
      // Allow watcher to flush any trailing event.
      await sleep(150);
      const burstEvents = events.filter((e) => e.path === "burst.txt");
      expect(burstEvents.length).toBeLessThanOrEqual(2); // 1 expected; 2 tolerated for FS jitter
    } finally {
      await w.stop();
    }
  });

  test("emits deletedAt when a file is removed", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    const f = join(cwdPath, "doomed.html");
    await writeFile(f, "<html />", "utf-8");
    const events: FileWritePayload[] = [];
    const w = watchWorkspace(cwdPath, (e) => events.push(e), { debounceMs: 50 });
    try {
      await sleep(80); // let watcher arm
      await unlink(f);
      await waitFor(() => events.some((e) => e.path === "doomed.html" && e.deletedAt !== null), 2000);
      const del = events.find((e) => e.path === "doomed.html" && e.deletedAt !== null);
      expect(del).toBeDefined();
    } finally {
      await w.stop();
    }
  });

  test("hides the temporary files a save into the shared project folder creates", async () => {
    // Another chat saving into the same project folder swaps files through
    // short-lived `.somic-*.tmp` siblings. This chat's watcher must not report
    // them as files it wrote.
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    await writeFile(join(cwdPath, "a.html"), "<h1>old</h1>", "utf-8");
    const events: FileWritePayload[] = [];
    const w = watchWorkspace(cwdPath, (e) => events.push(e), { debounceMs: 50 });
    const dirFd = openSync(cwdPath, DIRECTORY_OPEN_FLAGS);
    try {
      await sleep(80); // let watcher arm
      const before = statSync(join(cwdPath, "a.html"));
      replaceFileInDirectoryIfBoundWithIdentity(
        dirFd,
        "a.html",
        { dev: before.dev, ino: before.ino },
        Buffer.from("<h1>old</h1>"),
        "<h1>new</h1>",
      );
      writeFileInDirectoryAt(dirFd, "b.html", "<p>b</p>");
      await waitFor(() => events.some((e) => e.path === "a.html") && events.some((e) => e.path === "b.html"), 3000);
      await sleep(200);
      expect(events.filter((e) => e.path.includes(".somic-"))).toEqual([]);
    } finally {
      closeSync(dirFd);
      await w.stop();
    }
  });

  test("ignore option suppresses matching paths", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    const events: FileWritePayload[] = [];
    const w = watchWorkspace(cwdPath, (e) => events.push(e), {
      debounceMs: 50,
      ignore: (rel) => rel.endsWith(".tmp"),
    });
    try {
      await sleep(80); // let watcher arm
      // Write tmp first so any (unwanted) event would be observable BEFORE
      // ok.html arrives — ordering makes the assertion concrete.
      await writeFile(join(cwdPath, "scratch.tmp"), "x", "utf-8");
      await sleep(50);
      await writeFile(join(cwdPath, "ok.html"), "<html />", "utf-8");
      await waitFor(() => events.some((e) => e.path === "ok.html"), 3000);
      // Drain any trailing debounce window.
      await sleep(200);
      expect(events.some((e) => e.path === "scratch.tmp")).toBe(false);
    } finally {
      await w.stop();
    }
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(20);
  }
  if (!predicate()) {
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }
}
