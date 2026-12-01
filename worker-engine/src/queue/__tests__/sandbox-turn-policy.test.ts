import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import { completeRequiredWorkspaceRestore, sandboxEgressAllowDomains } from "../sandbox-turn-policy.ts";
import { PersistentWorkspaceRestoreIncompleteError } from "../workspace-restore-diagnosis.ts";

const completedPush: WorkspaceBridgeResult = {
  completion: "completed",
  count: 2,
  bytes: 24,
  deleted: 0,
  changedPaths: ["project.txt", ".context/chat.txt"],
  deletedPaths: [],
  skipped: {},
  failedPaths: [],
};

function restoreSandbox(input: {
  required?: boolean;
  state?: "complete" | "incomplete" | null;
  mark?: () => Promise<void>;
}): SandboxHandle {
  return {
    name: "chat-task-1",
    workspaceRoot: "/vercel/sandbox",
    isPersistent: true,
    get workspaceRestoreRequired() {
      return input.required ?? false;
    },
    get workspaceRestoreState() {
      return input.state ?? null;
    },
    markWorkspaceRestoreComplete: input.mark,
  } as SandboxHandle;
}

describe("persistent sandbox workspace restore policy", () => {
  test("does nothing for an already compatible sandbox", async () => {
    let markerCalls = 0;
    const sandbox = restoreSandbox({
      required: false,
      state: "complete",
      mark: async () => {
        markerCalls += 1;
      },
    });

    await expect(completeRequiredWorkspaceRestore(sandbox, null, "/nonexistent-project")).resolves.toBe(false);
    expect(markerCalls).toBe(0);
  });

  test("persists completion only after the canonical bridge push completes", async () => {
    let markerCalls = 0;
    const state = { required: true, state: "incomplete" as "complete" | "incomplete" };
    const sandbox = restoreSandbox({
      ...state,
      mark: async () => {
        markerCalls += 1;
        state.required = false;
        state.state = "complete";
      },
    });
    Object.defineProperties(sandbox, {
      workspaceRestoreRequired: { get: () => state.required },
      workspaceRestoreState: { get: () => state.state },
    });

    await expect(completeRequiredWorkspaceRestore(sandbox, completedPush, "/nonexistent-project")).resolves.toBe(true);
    expect(markerCalls).toBe(1);
  });

  test.each([
    ["missing push", null],
    ["incomplete push", { ...completedPush, completion: "incomplete" as const }],
    [
      "failed path",
      {
        ...completedPush,
        failedPaths: [{ root: "project" as const, path: "project.txt", reason: "read_failed" as const }],
      },
    ],
  ])("fails closed for %s", async (_label, push) => {
    let markerCalls = 0;
    const sandbox = restoreSandbox({
      required: true,
      state: "incomplete",
      mark: async () => {
        markerCalls += 1;
      },
    });

    await expect(completeRequiredWorkspaceRestore(sandbox, push, "/nonexistent-project")).rejects.toBeInstanceOf(
      PersistentWorkspaceRestoreIncompleteError,
    );
    expect(markerCalls).toBe(0);
  });

  test("refuses admission after an unsafe required chat-context leaf makes restore incomplete", async () => {
    let markerCalls = 0;
    const sandbox = restoreSandbox({
      required: true,
      state: "incomplete",
      mark: async () => {
        markerCalls += 1;
      },
    });
    const restored: WorkspaceBridgeResult = {
      ...completedPush,
      completion: "incomplete",
      incompleteRoot: "chat_context",
      skipped: { read_failed: 1 },
      failedPaths: [{ root: "chat_context", path: "session.jsonl", reason: "read_failed" }],
    };

    await expect(completeRequiredWorkspaceRestore(sandbox, restored, "/nonexistent-project")).rejects.toBeInstanceOf(
      PersistentWorkspaceRestoreIncompleteError,
    );
    expect(markerCalls).toBe(0);
  });

  // The historical 83.8 MB incident is now below the production ceiling. This
  // regression stays above the current cap and still proves the diagnosis path.
  test("carries the oversized diagnosis and names the file for the designer", async () => {
    let markerCalls = 0;
    const sandbox = restoreSandbox({
      required: true,
      state: "incomplete",
      mark: async () => {
        markerCalls += 1;
      },
    });
    const push: WorkspaceBridgeResult = {
      ...completedPush,
      completion: "incomplete",
      skipped: { oversized: 1 },
      oversizedFiles: [{ root: "project", path: "Hero-video.mp4", size: 600 * 1024 * 1024 }],
    };

    const error = await completeRequiredWorkspaceRestore(sandbox, push, "/nonexistent-project").catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(PersistentWorkspaceRestoreIncompleteError);
    const restoreError = error as PersistentWorkspaceRestoreIncompleteError;
    expect(restoreError.deterministic).toBe(true);
    expect(restoreError.deterministicReasons).toEqual(["oversized"]);
    expect(restoreError.message).toContain("Hero-video.mp4");
    expect(restoreError.message).toContain("600 MB");
    expect(restoreError.message).toContain("512 MB");
    // The safety contract is unchanged: no completion marker on a partial restore.
    expect(markerCalls).toBe(0);
  });

  // A large project (2026-08): 21,957 entries / 5,254 directories.
  test("carries the entry and folder cap diagnosis", async () => {
    const sandbox = restoreSandbox({ required: true, state: "incomplete", mark: async () => {} });
    const push: WorkspaceBridgeResult = {
      ...completedPush,
      completion: "incomplete",
      skipped: { entry_count_cap: 1, directory_count_cap: 254 },
    };

    const error = (await completeRequiredWorkspaceRestore(sandbox, push, "/nonexistent-project").catch(
      (err: unknown) => err,
    )) as PersistentWorkspaceRestoreIncompleteError;

    expect(error).toBeInstanceOf(PersistentWorkspaceRestoreIncompleteError);
    expect(error.deterministic).toBe(true);
    expect(error.message).toContain("200,000");
    expect(error.message).toMatch(/files and folders/i);
    expect(error.message).toMatch(/also over the limit: folder count/i);
  });

  test("a folder-cap failure suggests ignore entries for the generated folders the project has", async () => {
    const root = await mkdtemp(join(tmpdir(), "somic-restore-hint-"));
    await mkdir(join(root, "node_modules/react"), { recursive: true });
    await mkdir(join(root, "dist"), { recursive: true });
    const sandbox = restoreSandbox({ required: true, state: "incomplete", mark: async () => {} });
    const push: WorkspaceBridgeResult = {
      ...completedPush,
      completion: "incomplete",
      skipped: { directory_count_cap: 254 },
    };

    const error = (await completeRequiredWorkspaceRestore(sandbox, push, root).catch(
      (err: unknown) => err,
    )) as PersistentWorkspaceRestoreIncompleteError;

    expect(error.message).toContain('add them to "ignore" in somic.runtime.json: "node_modules/".');
    expect(error.message).not.toContain("dist/");
    // A hint only: the user's project gets no config written.
    expect(await readdir(root)).toEqual(expect.arrayContaining(["node_modules", "dist"]));
    expect(await readdir(root)).not.toContain("somic.runtime.json");
  });

  // A transfer fault is infrastructure, not a property of the host tree: it
  // must keep the normal retry budget rather than settling on delivery 1.
  test("does not mark an infrastructure transfer fault deterministic", async () => {
    const sandbox = restoreSandbox({ required: true, state: "incomplete", mark: async () => {} });
    const push: WorkspaceBridgeResult = {
      ...completedPush,
      completion: "incomplete",
      skipped: { transfer_failed: 1 },
      failedPaths: [{ root: "project", path: "brief.md", reason: "read_failed" as const }],
    };

    const error = (await completeRequiredWorkspaceRestore(sandbox, push, "/nonexistent-project").catch(
      (err: unknown) => err,
    )) as PersistentWorkspaceRestoreIncompleteError;

    expect(error).toBeInstanceOf(PersistentWorkspaceRestoreIncompleteError);
    expect(error.deterministic).toBe(false);
    expect(error.failedPathCount).toBe(1);
  });

  test("fails closed when the durable completion marker is unavailable", async () => {
    const sandbox = restoreSandbox({ required: true, state: "incomplete" });

    await expect(completeRequiredWorkspaceRestore(sandbox, completedPush, "/nonexistent-project")).rejects.toThrow(
      "completion marker is unavailable",
    );
  });

  test("fails closed when marking completion does not persist complete state", async () => {
    const sandbox = restoreSandbox({ required: true, state: "incomplete", mark: async () => {} });

    await expect(completeRequiredWorkspaceRestore(sandbox, completedPush, "/nonexistent-project")).rejects.toThrow(
      "completion marker was not persisted",
    );
  });
});

describe("sandboxEgressAllowDomains", () => {
  test("keeps full public egress regardless of broker configuration", () => {
    expect(sandboxEgressAllowDomains()).toEqual([]);
    expect(sandboxEgressAllowDomains("https://sandbox-proxy.example.com")).toEqual([]);
    expect(sandboxEgressAllowDomains("not a URL")).toEqual([]);
    expect(sandboxEgressAllowDomains(null)).toEqual([]);
  });
});
