import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIRECTORY_OPEN_FLAGS } from "../../agent/directory-fd.ts";
import { pruneEmptiedAncestorDirectories } from "../file-bridge.ts";

let parent: string;
let root: string;
let rootFd: number;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "prune-empty-dirs-"));
  root = join(parent, "workspace");
  await mkdir(root, { recursive: true });
  // A raw descriptor, not a FileHandle: closing only `handle.fd` left the
  // FileHandle for GC, which Bun reports as an unhandled error in whatever test
  // runs next.
  rootFd = openSync(root, DIRECTORY_OPEN_FLAGS);
});

afterEach(async () => {
  closeSync(rootFd);
  await rm(parent, { recursive: true, force: true });
});

describe("pruneEmptiedAncestorDirectories", () => {
  test("removes an emptied chain deepest-first after a shell move", async () => {
    await mkdir(join(root, "images/ads/gojiberry-ai"), { recursive: true });

    const pruned = pruneEmptiedAncestorDirectories(rootFd, ["images/ads/gojiberry-ai/ad-1.png"]);

    expect(pruned).toEqual(["images/ads/gojiberry-ai", "images/ads", "images"]);
    expect(existsSync(join(root, "images"))).toBe(false);
  });

  test("keeps directories that still hold files", async () => {
    await mkdir(join(root, "pages"), { recursive: true });
    await writeFile(join(root, "pages/kept.html"), "<h1>kept</h1>", "utf-8");

    const pruned = pruneEmptiedAncestorDirectories(rootFd, ["pages/old.html"]);

    expect(pruned).toEqual([]);
    expect(existsSync(join(root, "pages/kept.html"))).toBe(true);
  });

  test("stops collapsing at the first non-empty ancestor", async () => {
    await mkdir(join(root, "assets/icons"), { recursive: true });
    await writeFile(join(root, "assets/readme.md"), "keep", "utf-8");

    const pruned = pruneEmptiedAncestorDirectories(rootFd, ["assets/icons/x.svg"]);

    expect(pruned).toEqual(["assets/icons"]);
    expect(existsSync(join(root, "assets/readme.md"))).toBe(true);
  });

  test("ignores unsafe paths and symlinked directories", async () => {
    await mkdir(join(root, "real"), { recursive: true });
    await symlink(join(root, "real"), join(root, "linked"));

    const pruned = pruneEmptiedAncestorDirectories(rootFd, ["../outside/x.txt", "/abs/x.txt", "linked/x.txt"]);

    expect(pruned).toEqual([]);
    expect(existsSync(join(root, "real"))).toBe(true);
    expect(existsSync(join(root, "linked"))).toBe(true);
  });

  test("a swapped-in ancestor symlink cannot redirect the prune outside the workspace", async () => {
    // The victim tree lives OUTSIDE the retained workspace root.
    const outside = join(parent, "victim");
    await mkdir(join(outside, "b"), { recursive: true });
    // The workspace once had a/b (now emptied), but between the deletion pass
    // and the prune an attacker swaps `a` for a symlink to the victim tree.
    await mkdir(join(root, "a/b"), { recursive: true });
    await rm(join(root, "a"), { recursive: true });
    await symlink(outside, join(root, "a"));

    const pruned = pruneEmptiedAncestorDirectories(rootFd, ["a/b/f.txt"]);

    // Nothing pruned through the symlink; the victim directory is intact.
    expect(pruned).toEqual([]);
    expect(existsSync(join(outside, "b"))).toBe(true);
    expect(existsSync(join(root, "a"))).toBe(true);
  });

  test("a root swapped out from under the retained fd cannot be pruned via the path", async () => {
    // Descriptor binding: the retained fd stays authoritative even if the
    // root path is renamed and replaced after the pull enumerated it.
    await mkdir(join(root, "gone/deep"), { recursive: true });
    await rename(root, join(parent, "moved-away"));
    await mkdir(join(root, "gone"), { recursive: true });
    await writeFile(join(root, "gone/keep.txt"), "keep", "utf-8");

    const pruned = pruneEmptiedAncestorDirectories(rootFd, ["gone/deep/f.txt"]);

    // The prune followed the retained fd (the moved tree), not the new path.
    expect(pruned).toEqual(["gone/deep", "gone"]);
    expect(existsSync(join(parent, "moved-away/gone"))).toBe(false);
    expect(existsSync(join(root, "gone/keep.txt"))).toBe(true);
  });
});
