import { describe, expect, test } from "bun:test";
import type { SandboxTransferTarget, WorkspaceSandboxWriteFile } from "../bridge-transfer.ts";
import type { WorkspaceBridgeFailedPath } from "../file-bridge.ts";
import { pushProjectRootInStages, type WorkspacePushStageLimits } from "../workspace-push-stages.ts";

const FULL: WorkspacePushStageLimits = { maxFiles: 2, maxBytes: 1_000, maxDirectories: 10 };

/** A tree walker with the bridge collector's budget rule: count cap, then byte cap. */
function fakeTree(files: Record<string, string>) {
  const walks: string[][] = [];
  const collect = (
    stageSkipped: Record<string, number>,
    limits: WorkspacePushStageLimits,
    shouldSelect: (file: { path: string; content: Buffer }) => boolean,
  ) => {
    const selected: { path: string; content: Buffer }[] = [];
    let bytes = 0;
    for (const [path, text] of Object.entries(files)) {
      const file = { path, content: Buffer.from(text) };
      if (!shouldSelect(file)) continue;
      if (selected.length >= limits.maxFiles) {
        stageSkipped.file_count_cap = (stageSkipped.file_count_cap ?? 0) + 1;
        continue;
      }
      if (bytes + file.content.byteLength > limits.maxBytes) {
        stageSkipped.total_cap = (stageSkipped.total_cap ?? 0) + 1;
        continue;
      }
      selected.push(file);
      bytes += file.content.byteLength;
    }
    walks.push(selected.map((file) => file.path));
    return { files: selected, directories: [{ path: "dir" }] };
  };
  return { collect, walks };
}

function run(files: Record<string, string>, firstStageLimits = FULL, trusted?: Map<string, string>) {
  const tree = fakeTree(files);
  const writes: WorkspaceSandboxWriteFile[] = [];
  const mkdirs: string[] = [];
  const sb = {
    mkdir: async (path: string) => {
      mkdirs.push(path);
    },
  } as unknown as SandboxTransferTarget;
  const skipped: Record<string, number> = {};
  const failedPaths: WorkspaceBridgeFailedPath[] = [];
  const result = pushProjectRootInStages({
    sb,
    sandboxProjectRoot: "/sandbox/project",
    firstStageLimits,
    stageLimits: FULL,
    trustedDigests: trusted,
    digest: (content) => `d:${content.toString()}`,
    skipped,
    failedPaths,
    collect: tree.collect,
    queueWrite: async (write) => {
      writes.push(write);
    },
  });
  return { result, tree, writes, mkdirs, skipped, failedPaths };
}

describe("pushProjectRootInStages", () => {
  test("carries a tree over one stage's file budget into later stages, writing each file once", async () => {
    const { result, tree, writes, mkdirs, skipped } = run({ a: "1", b: "2", c: "3", d: "4", e: "5" });
    const { baseline } = await result;

    expect(tree.walks).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    expect(writes.map((write) => write.path)).toEqual(["a", "b", "c", "d", "e"].map((p) => `/sandbox/project/${p}`));
    // The final walk stopped at no budget, so the early stages' caps leave no residue.
    expect(skipped).toEqual({});
    expect(baseline.map((file) => file.path)).toEqual(["a", "b", "c", "d", "e"]);
    expect(mkdirs).toEqual(["/sandbox/project/dir"]);
  });

  test("a first stage left with no budget hands the whole tree to a full-budget stage", async () => {
    const { result, tree, writes } = run({ a: "1", b: "2" }, { maxFiles: 0, maxBytes: 0, maxDirectories: 10 });
    await result;

    expect(tree.walks).toEqual([[], ["a", "b"]]);
    expect(writes).toHaveLength(2);
  });

  test("checks the fence before stage directory creation and queues no file after refusal", async () => {
    const tree = fakeTree({ a: "1" });
    const mkdirs: string[] = [];
    const writes: WorkspaceSandboxWriteFile[] = [];
    let fenceChecked = false;

    await expect(
      pushProjectRootInStages({
        sb: {
          mkdir: async (path: string) => {
            mkdirs.push(path);
          },
        } as unknown as SandboxTransferTarget,
        sandboxProjectRoot: "/sandbox/project",
        firstStageLimits: FULL,
        stageLimits: FULL,
        trustedDigests: undefined,
        digest: (content) => `d:${content.toString()}`,
        skipped: {},
        failedPaths: [],
        assertWriteAllowed: () => {
          fenceChecked = true;
          throw new Error("project fence lost");
        },
        collect: tree.collect,
        queueWrite: async (write) => {
          writes.push(write);
        },
      }),
    ).rejects.toThrow("project fence lost");

    expect(fenceChecked).toBe(true);
    expect(mkdirs).toEqual([]);
    expect(writes).toEqual([]);
  });

  test("stops instead of spinning when a full-budget stage selects nothing, and reports that cap", async () => {
    const { result, tree, writes, skipped } = run({ huge: "x".repeat(FULL.maxBytes + 1) });
    const { finalStage } = await result;

    expect(tree.walks).toEqual([[]]);
    expect(finalStage.files).toEqual([]);
    expect(writes).toEqual([]);
    expect(skipped).toEqual({ total_cap: 1 });
  });

  test("a path one stage's budget cut and the next walk cannot see stays out of the baseline", async () => {
    // `a` and `b` fill the first stage; `c` is cut by its file budget. Another
    // chat then removes `c` from the host before the next walk, so `c` never
    // reaches the sandbox — while the push still completes. Left in the
    // baseline, `c` reads to the pull as a file the agent deleted.
    const files: Record<string, string> = { a: "1", b: "2", c: "3" };
    const tree = fakeTree(files);
    const writes: WorkspaceSandboxWriteFile[] = [];
    const { baseline } = await pushProjectRootInStages({
      sb: { mkdir: async () => {} } as unknown as SandboxTransferTarget,
      sandboxProjectRoot: "/sandbox/project",
      firstStageLimits: FULL,
      stageLimits: FULL,
      trustedDigests: undefined,
      digest: (content) => `d:${content.toString()}`,
      skipped: {},
      failedPaths: [],
      collect: tree.collect,
      queueWrite: async (write) => {
        writes.push(write);
        if (writes.length === 2) delete files.c;
      },
    });

    expect(tree.walks).toEqual([["a", "b"], []]);
    expect(writes.map((write) => write.path)).toEqual(["/sandbox/project/a", "/sandbox/project/b"]);
    expect(baseline.map((file) => file.path)).toEqual(["a", "b"]);
  });

  test("a file a sibling chat changes after an early stage sent it is sent again", async () => {
    // Without this the sandbox keeps the bytes the first stage read, for the
    // whole rest of a multi-gigabyte copy, and the agent works on a file the
    // project no longer has.
    const files: Record<string, string> = { a: "1", b: "2", c: "3", d: "4" };
    const tree = fakeTree(files);
    const writes: WorkspaceSandboxWriteFile[] = [];
    const { baseline } = await pushProjectRootInStages({
      sb: { mkdir: async () => {} } as unknown as SandboxTransferTarget,
      sandboxProjectRoot: "/sandbox/project",
      firstStageLimits: FULL,
      stageLimits: FULL,
      trustedDigests: undefined,
      digest: (content) => `d:${content.toString()}`,
      skipped: {},
      failedPaths: [],
      collect: tree.collect,
      queueWrite: async (write) => {
        writes.push(write);
        // Stage 1 fits `a` and `b`. While it writes them another chat edits `a`.
        if (writes.length === 2) files.a = "1-edited";
      },
    });

    // `a` is selected again on the next walk with its new bytes, and the baseline
    // carries the digest of what the sandbox actually holds.
    expect(tree.walks).toEqual([["a", "b"], ["a", "c"], ["d"]]);
    expect(writes.map((write) => write.content.toString())).toEqual(["1", "2", "1-edited", "3", "4"]);
    expect(baseline.find((file) => file.path === "a")?.digest).toBe("d:1-edited");
  });

  test("a trusted digest match is settled once and never re-selected by a later stage", async () => {
    const { result, tree, writes, skipped } = run({ a: "1", b: "2", c: "3" }, FULL, new Map([["a", "d:1"]]));
    await result;

    expect(tree.walks).toEqual([["b", "c"]]);
    expect(writes.map((write) => write.path)).toEqual(["/sandbox/project/b", "/sandbox/project/c"]);
    expect(skipped).toEqual({ digest_match: 1 });
  });

  test("stops when a stage's whole budget goes to a file the host keeps rewriting", async () => {
    // One file fits per stage. `a` sorts first, and another chat rewrites it as
    // soon as a stage sends it, so every walk selects `a` again and `b` is
    // capped every time. Progress has to be counted in paths never settled
    // before, or the loop reselects `a` forever and the seed never finishes.
    const ONE: WorkspacePushStageLimits = { maxFiles: 1, maxBytes: 1_000, maxDirectories: 10 };
    const files: Record<string, string> = { a: "1", b: "2" };
    const tree = fakeTree(files);
    const writes: WorkspaceSandboxWriteFile[] = [];
    const skipped: Record<string, number> = {};
    let edits = 0;
    const { baseline } = await pushProjectRootInStages({
      sb: { mkdir: async () => {} } as unknown as SandboxTransferTarget,
      sandboxProjectRoot: "/sandbox/project",
      firstStageLimits: ONE,
      stageLimits: ONE,
      trustedDigests: undefined,
      digest: (content) => `d:${content.toString()}`,
      skipped,
      failedPaths: [],
      // An unbounded loop would hang here until the harness kills the whole
      // file, so this fails the stage that proves it cannot converge.
      collect: (stageSkipped, limits, shouldSelect) => {
        if (tree.walks.length >= 20) throw new Error("staging loop never stopped reselecting the same file");
        return tree.collect(stageSkipped, limits, shouldSelect);
      },
      queueWrite: async (write) => {
        writes.push(write);
        if (write.path === "/sandbox/project/a") files.a = `1-edit-${++edits}`;
      },
    });

    expect(tree.walks).toEqual([["a"], ["a"]]);
    expect(writes.map((write) => write.content.toString())).toEqual(["1", "1-edit-1"]);
    // `b` never reached the sandbox: the push reports its cap and the baseline
    // cannot name it, or the next pull reads it as a file the agent deleted.
    expect(skipped).toEqual({ file_count_cap: 1 });
    expect(baseline.map((file) => file.path)).toEqual(["a"]);
  });
});
