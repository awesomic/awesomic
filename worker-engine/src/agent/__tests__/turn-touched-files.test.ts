import { describe, expect, test } from "bun:test";
import {
  createTurnTouchedFileTracker,
  hostWatcherSeesTurnWrites,
  mergeTurnTouchedFiles,
  mergeTurnTouchedFilesWithWorkspacePull,
  ownWriteFileEvent,
  turnWriteToolMutationFromToolUse,
  workspaceMutationPathFromToolUse,
  workspacePullAuthorityFromResult,
  workspaceWriteSha256FromToolUse,
} from "../turn-touched-files.ts";

describe("turn touched files", () => {
  test("canonical project touched manifest retains user dot paths", () => {
    const tracker = createTurnTouchedFileTracker("/workspace/project");
    tracker.observe({ path: ".claude/settings.json", deleted: false });
    tracker.observe({ path: ".studio/refs/seed.md", deleted: false });
    expect(tracker.snapshot()).toEqual([{ path: ".claude/settings.json", deleted: false }]);
    expect(
      mergeTurnTouchedFilesWithWorkspacePull("/workspace/project", [], {
        status: "completed",
        deletionsAuthoritative: true,
        result: { changedPaths: [".git/config"], deletedPaths: [] },
      }),
    ).toEqual([{ path: ".git/config", deleted: false }]);
  });
  test("normalizes paths, ignores workspace escapes, and keeps the last state per path", () => {
    const tracker = createTurnTouchedFileTracker("/workspace/project");

    tracker.observe({ path: "pages/first.html", deleted: false });
    tracker.observe({ path: "/workspace/project/pages/first.html", deleted: true });
    tracker.observe({ path: "pages/first.html", deleted: false });
    tracker.observe({ path: "../sibling/private.html", deleted: false });
    tracker.observe({ path: ".context/sibling/provider.json", deleted: false });
    tracker.observe({ path: ".env", deleted: false });
    tracker.observe({ path: "config/.npmrc", deleted: false });

    expect(tracker.snapshot()).toEqual([
      { path: ".context/sibling/provider.json", deleted: false },
      { path: ".env", deleted: false },
      { path: "config/.npmrc", deleted: false },
      { path: "pages/first.html", deleted: false },
    ]);
  });

  test("merges host and sandbox observations without duplicating a path", () => {
    expect(
      mergeTurnTouchedFiles(
        "/workspace/project",
        [{ path: "index.html", deleted: false }],
        [
          { path: "index.html", deleted: true },
          { path: "assets/app.css", deleted: false },
        ],
      ),
    ).toEqual([
      { path: "assets/app.css", deleted: false },
      { path: "index.html", deleted: true },
    ]);
  });

  test("treats the completed workspace pull as authoritative over provider observations", () => {
    expect(
      mergeTurnTouchedFilesWithWorkspacePull(
        "/workspace/project",
        [
          { path: "index.html", deleted: true },
          { path: "removed.html", deleted: false },
        ],
        {
          status: "completed",
          deletionsAuthoritative: true,
          result: {
            changedPaths: ["index.html"],
            deletedPaths: ["removed.html"],
            deletedDirectoryPaths: ["images/ads/gojiberry-ai"],
          },
        },
      ),
    ).toEqual([
      { path: "images/ads/gojiberry-ai", deleted: true, kind: "directory" },
      { path: "index.html", deleted: false },
      { path: "removed.html", deleted: true },
    ]);
  });

  test("projects created directories from a completed workspace pull", () => {
    expect(
      mergeTurnTouchedFilesWithWorkspacePull("/workspace/project", [{ path: "index.html", deleted: false }], {
        status: "completed",
        deletionsAuthoritative: true,
        result: {
          changedPaths: ["index.html"],
          deletedPaths: [],
          changedDirectoryPaths: ["cleanup-proof", "cleanup-proof/archive"],
        },
      }),
    ).toEqual([
      { path: "cleanup-proof", deleted: false, kind: "directory" },
      { path: "cleanup-proof/archive", deleted: false, kind: "directory" },
      { path: "index.html", deleted: false },
    ]);
  });

  test("keeps created-directory claims when the workspace pull fails", () => {
    expect(
      mergeTurnTouchedFilesWithWorkspacePull("/workspace/project", [], {
        status: "failed",
        result: {
          changedPaths: [],
          deletedPaths: ["claimed-deleted.html"],
          changedDirectoryPaths: ["cleanup-proof"],
        },
      }),
    ).toEqual([{ path: "cleanup-proof", deleted: false, kind: "directory" }]);
  });

  test("keeps user-owned dot-path deletion claims from a completed project pull", () => {
    expect(
      mergeTurnTouchedFilesWithWorkspacePull(
        "/workspace/artifacts/projects/11111111-1111-4111-8111-111111111111",
        [
          { path: ".studio/refs/project-files/provider-claim.txt", deleted: true },
          { path: "index.html", deleted: false },
        ],
        {
          status: "completed",
          deletionsAuthoritative: true,
          result: {
            changedPaths: [],
            deletedPaths: [".studio/refs/project-files/protected-upload.txt", ".studio/private/provider-state.json"],
          },
        },
      ),
    ).toEqual([
      { path: ".studio/private/provider-state.json", deleted: true },
      { path: ".studio/refs/project-files/protected-upload.txt", deleted: true },
      { path: ".studio/refs/project-files/provider-claim.txt", deleted: true },
      { path: "index.html", deleted: false },
    ]);
  });

  test("suppresses every deletion observation when the workspace pull fails", () => {
    expect(
      mergeTurnTouchedFilesWithWorkspacePull(
        "/workspace/project",
        [
          { path: "provider-deleted.html", deleted: true },
          { path: "provider-created.html", deleted: false },
        ],
        {
          status: "failed",
          result: {
            changedPaths: ["pulled-created.html"],
            deletedPaths: ["pull-claimed-deleted.html"],
          },
        },
      ),
    ).toEqual([
      { path: "provider-created.html", deleted: false },
      { path: "pulled-created.html", deleted: false },
    ]);
  });

  test("keeps provider observations when a sandbox pull is not required", () => {
    expect(
      mergeTurnTouchedFilesWithWorkspacePull(
        "/workspace/project",
        [
          { path: "created.html", deleted: false },
          { path: "deleted.html", deleted: true },
        ],
        { status: "not-required" },
      ),
    ).toEqual([
      { path: "created.html", deleted: false },
      { path: "deleted.html", deleted: true },
    ]);
  });

  test("maps incomplete sandbox pulls to failed deletion authority", () => {
    expect(
      workspacePullAuthorityFromResult(true, {
        completion: "incomplete",
        changedPaths: ["written.html"],
        deletedPaths: ["claimed-deleted.html"],
        deletedDirectoryPaths: ["claimed-deleted-folder"],
      }),
    ).toEqual({
      status: "failed",
      result: {
        changedPaths: ["written.html"],
        deletedPaths: ["claimed-deleted.html"],
        deletedDirectoryPaths: ["claimed-deleted-folder"],
      },
    });
  });

  test("preserves created-directory paths in the pull authority result", () => {
    expect(
      workspacePullAuthorityFromResult(true, {
        completion: "completed",
        changedPaths: [],
        deletedPaths: [],
        changedDirectoryPaths: ["cleanup-proof"],
      }),
    ).toEqual({
      status: "completed",
      deletionsAuthoritative: true,
      result: {
        changedPaths: [],
        deletedPaths: [],
        changedDirectoryPaths: ["cleanup-proof"],
      },
    });
  });

  test("extracts only native file-mutation targets from provider tool inputs", () => {
    expect(
      workspaceMutationPathFromToolUse("Write", {
        file_path: "/workspace/project/report.md",
        content: "done",
      }),
    ).toBe("/workspace/project/report.md");
    expect(workspaceMutationPathFromToolUse("Edit", { file_path: "src/app.ts" })).toBe("src/app.ts");
    expect(workspaceMutationPathFromToolUse("MultiEdit", { file_path: "src/app.ts" })).toBe("src/app.ts");
    expect(workspaceMutationPathFromToolUse("NotebookEdit", { notebook_path: "analysis.ipynb" })).toBe(
      "analysis.ipynb",
    );
    expect(workspaceMutationPathFromToolUse("writeToolCall", { path: "scripted.txt" })).toBe("scripted.txt");

    expect(workspaceMutationPathFromToolUse("write", { filePath: "site/index.html", content: "x" })).toBe(
      "site/index.html",
    );
    expect(workspaceMutationPathFromToolUse("edit", { filePath: "site/index.html" })).toBe("site/index.html");
    expect(workspaceMutationPathFromToolUse("read", { filePath: "report.md" })).toBeNull();
    expect(workspaceMutationPathFromToolUse("Read", { file_path: "report.md" })).toBeNull();
    expect(workspaceMutationPathFromToolUse("readToolCall", { path: "report.md" })).toBeNull();
    expect(workspaceMutationPathFromToolUse("Write", { file_path: "" })).toBeNull();
    expect(workspaceMutationPathFromToolUse("Write", { file_path: 42 })).toBeNull();
    expect(workspaceMutationPathFromToolUse("Write", null)).toBeNull();
  });
});

describe("which turns the host folder watcher reports", () => {
  test("only a host turn writes into the watched host folder; a remote runtime's writes reach it after the turn", () => {
    // A Vercel or runner (DigitalOcean, cloud runner) turn writes on its VM; the host
    // folder gets the bytes from the end-of-turn pull, after the watcher stopped.
    // Its file cards therefore come from its own write tools, as on Vercel.
    expect(hostWatcherSeesTurnWrites("host")).toBe(true);
    expect(hostWatcherSeesTurnWrites("vercel")).toBe(false);
    expect(hostWatcherSeesTurnWrites("digitalocean")).toBe(false);
  });

  test("a runner turn's own Write gets its file card", () => {
    const event = ownWriteFileEvent({
      projectPath: "contact.html",
      mutation: { path: "contact.html", writtenSha256: null, writtenSize: 120 },
      resultWrittenSize: null,
      watcherCoversWorkspace: hostWatcherSeesTurnWrites("digitalocean"),
    });
    expect(event).toMatchObject({ type: "file_write", path: "contact.html", size: 120, deletedAt: null });
  });
});

describe("the bytes each tool write left", () => {
  test("a whole-file write records its sha256; an edit records unknown bytes; the order is kept", () => {
    const tracker = createTurnTouchedFileTracker("/work");
    const written = workspaceWriteSha256FromToolUse("Write", { file_path: "/work/a.txt", content: "hello" });
    expect(written).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    expect(
      workspaceWriteSha256FromToolUse("Edit", { file_path: "/work/a.txt", old_string: "h", new_string: "j" }),
    ).toBe(null);
    tracker.observe({ path: "/work/a.txt", deleted: false, writtenSha256: [written] });
    tracker.observe({ path: "/work/a.txt", deleted: false });
    tracker.observe({ path: "/work/a.txt", deleted: false, writtenSha256: [null] });
    expect(tracker.snapshot()).toEqual([{ path: "a.txt", deleted: false, writtenSha256: [written, null] }]);
  });
});

describe("the file card a turn's own write tool produces", () => {
  test("a write tool's tool_use is remembered with its path and the bytes it carries; a read is not", () => {
    expect(turnWriteToolMutationFromToolUse("Write", { file_path: "site/index.html", content: "hi" })).toEqual({
      path: "site/index.html",
      writtenSha256: expect.any(String),
      writtenSize: 2,
    });
    // An Edit names a path but carries no whole file, so its size is unknown.
    expect(turnWriteToolMutationFromToolUse("Edit", { file_path: "site/index.html", old_string: "a" })).toEqual({
      path: "site/index.html",
      writtenSha256: null,
      writtenSize: null,
    });
    expect(turnWriteToolMutationFromToolUse("Read", { file_path: "report.md" })).toBeNull();
    expect(turnWriteToolMutationFromToolUse("Bash", { command: "rm -rf /" })).toBeNull();
  });

  test("a generated video gets no own-write card: the worker registers its one card in the chat manifest", () => {
    // A second card here would duplicate registerGeneratedVideoDownloads'.
    for (const toolName of ["mcp__imagegen__generate_video", "imagegen-generate_video", "generate_video"]) {
      expect(
        turnWriteToolMutationFromToolUse(toolName, { file_path: "videos/clip.mp4", path: "videos/clip.mp4" }),
      ).toBeNull();
    }
  });

  test("a watcher-off turn gets one card, sized and typed from the write; a watched turn gets none", () => {
    const mutation = turnWriteToolMutationFromToolUse("Write", { file_path: "site/index.html", content: "hi" });
    expect(mutation).not.toBeNull();
    expect(
      ownWriteFileEvent({
        projectPath: "site/index.html",
        mutation: mutation as NonNullable<typeof mutation>,
        resultWrittenSize: null,
        watcherCoversWorkspace: false,
      }),
    ).toEqual({ type: "file_write", path: "site/index.html", size: 2, mimeType: "text/html", deletedAt: null });
    // The host watcher already reports this write; a second event would show the file twice.
    expect(
      ownWriteFileEvent({
        projectPath: "site/index.html",
        mutation: mutation as NonNullable<typeof mutation>,
        resultWrittenSize: null,
        watcherCoversWorkspace: true,
      }),
    ).toBeNull();
  });

  test("a sub-agent's write tool marks its file card as isolated only when the runner said so", () => {
    const mutation = turnWriteToolMutationFromToolUse("Write", { file_path: "site/index.html", content: "hi" });
    const base = {
      projectPath: "site/index.html",
      mutation: mutation as NonNullable<typeof mutation>,
      resultWrittenSize: null,
      watcherCoversWorkspace: false,
      subagentId: "child-1",
    };
    expect(ownWriteFileEvent({ ...base, isolatedWorkspace: true })).toMatchObject({
      subagentId: "child-1",
      isolatedWorkspace: true,
    });
    expect(ownWriteFileEvent(base)).not.toHaveProperty("isolatedWorkspace");
    // The chat's own write has no sub-agent, so the marker never applies to it.
    expect(ownWriteFileEvent({ ...base, subagentId: null, isolatedWorkspace: true })).not.toHaveProperty(
      "isolatedWorkspace",
    );
  });

  test("a path the tracker refused produces nothing, and a sub-agent's write is attributed to it", () => {
    const mutation = turnWriteToolMutationFromToolUse("Edit", { file_path: "/elsewhere/a.html" });
    expect(mutation).not.toBeNull();
    // The tracker returns null for a path outside the project, so nothing is shown.
    expect(
      ownWriteFileEvent({
        projectPath: null,
        mutation: mutation as NonNullable<typeof mutation>,
        resultWrittenSize: null,
        watcherCoversWorkspace: false,
      }),
    ).toBeNull();
    // The result knows the whole file even when the input did not; it wins.
    expect(
      ownWriteFileEvent({
        projectPath: "a.html",
        mutation: mutation as NonNullable<typeof mutation>,
        resultWrittenSize: 41,
        watcherCoversWorkspace: false,
        subagentId: "child-1",
      }),
    ).toEqual({
      type: "file_write",
      path: "a.html",
      size: 41,
      mimeType: "text/html",
      deletedAt: null,
      subagentId: "child-1",
    });
  });
});
