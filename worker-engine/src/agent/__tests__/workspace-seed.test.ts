import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { importsRoot } from "@/imports/import-paths.ts";
import { MAX_BRIDGE_FILE_BYTES } from "@/sandbox/bridge-limits.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { resolveChatContextRoot } from "../chat-context.ts";
import { listWorkspaceFiles, seedWorkspace } from "../workspace.ts";
import {
  PROJECT_FILE_SEED_SKIP_REASONS,
  PROJECT_FILE_STORAGE_GET_CONCURRENCY,
  seedWorkspaceFromTask,
} from "../workspace-seed.ts";
import { WORKSPACE_SEED_STATE_PROVIDER_OPTION, type WorkspaceSeedState } from "../workspace-seed-state.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

let root: string;
const INCIDENT_PDF_SIZE_BYTES = 41_541_055;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-workspace-seed-"));
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("seedWorkspaceFromTask", () => {
  test("materializes every live ordinary project folder chain in a shared workspace", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    await mkdir(cwdPath, { recursive: true });
    const chatContextRoot = await publishTestChatContext(cwdPath, "empty-folders");

    await seedWorkspaceFromTask(new EmptyFolderPool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      chatContextRoot,
      storage: new MemoryStorage({}),
    });

    expect((await lstat(join(cwdPath, "images/ads/gojiberry-ai"))).isDirectory()).toBe(true);
    expect(await Bun.file(join(cwdPath, "deleted-folder")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, ".studio/private-empty")).exists()).toBe(false);
  });

  test("shared seeding rejects hostile parent links and never follows a hostile leaf", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    await mkdir(cwdPath, { recursive: true });
    const chatContextRoot = await publishTestChatContext(cwdPath, "hostile-seed");
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(cwdPath, "references"));
    await expect(
      seedWorkspace({
        taskId: FakePool.taskId,
        cwdPath,
        chatContextRoot,
        descriptorBoundCwd: true,
        files: [{ path: "references/seed.txt", source: "test", content: "seed" }],
      }),
    ).rejects.toThrow();
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    await rm(join(cwdPath, "references"));
    await mkdir(join(cwdPath, "references"));
    await symlink(join(outside, "keep.txt"), join(cwdPath, "references", "seed.txt"));
    await seedWorkspace({
      taskId: FakePool.taskId,
      cwdPath,
      chatContextRoot,
      descriptorBoundCwd: true,
      files: [{ path: "references/seed.txt", source: "project_files:test", content: "replacement" }],
    });
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect((await lstat(join(cwdPath, "references", "seed.txt"))).isSymbolicLink()).toBe(true);
    await rm(join(cwdPath, "references", "seed.txt"));
    await link(join(outside, "keep.txt"), join(cwdPath, "references", "seed.txt"));
    await seedWorkspace({
      taskId: FakePool.taskId,
      cwdPath,
      chatContextRoot,
      descriptorBoundCwd: true,
      files: [{ path: "references/seed.txt", source: "project_files:test", content: "replacement" }],
    });
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect((await lstat(join(cwdPath, "references", "seed.txt"))).nlink).toBe(2);
  });

  test("shared seeding stays on the retained cwd when its pathname is replaced", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    const retainedPath = join(root, "retained-project");
    const outside = join(root, "replacement-outside");
    await mkdir(cwdPath, { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    await seedWorkspace({
      taskId: FakePool.taskId,
      cwdPath,
      descriptorBoundCwd: true,
      beforeDescriptorSeedForTest: async () => {
        await rename(cwdPath, retainedPath);
        await symlink(outside, cwdPath);
      },
      files: [{ path: "references/seed.txt", source: "project_files:test", content: "seed" }],
    });
    expect(await readFile(join(retainedPath, "references", "seed.txt"), "utf8")).toBe("seed");
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(await Bun.file(join(outside, "references", "seed.txt")).exists()).toBe(false);
  });

  test("descriptor-relatively creates and uses a missing already-claimed canonical cwd", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    expect(await Bun.file(cwdPath).exists()).toBe(false);
    const seeded = await seedWorkspaceFromTask(new FakePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      cwdPath,
      storage: new MemoryStorage({
        "design/project": "# Project\nUse sharp CTAs.",
        "files/brand": "Brand notes",
        "files/generated": "<main>Generated by another task</main>",
        "files/reference": "Reference notes",
      }),
    });

    expect(seeded.cwdPath).toBe(cwdPath);
    expect((await lstat(cwdPath)).isDirectory()).toBe(true);
    await expect(
      Bun.file(join(cwdPath, `.studio/refs/project-files/${FakePool.fileId}/brand.md`)).text(),
    ).resolves.toBe("Brand notes");
  });

  test("injects a chat's own brief and design without creating shared root files", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    const chatContextRoot = resolveChatContextRoot(cwdPath, "second-chat");
    const importRoot = join(importsRoot(), ChatContextSeedPool.importId);
    await mkdir(cwdPath, { recursive: true });
    await publishTestChatContext(cwdPath, "second-chat");
    await mkdir(join(importRoot, "notes"), { recursive: true });
    await writeFile(join(importRoot, "notes", "import.md"), "Imported notes", "utf8");

    try {
      const seeded = await seedWorkspaceFromTask(new ChatContextSeedPool() as unknown as PgPool, {
        taskId: FakePool.taskId,
        sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        cwdPath,
        chatContextRoot,
        fallbackBrief: "Second chat brief",
        storage: new MemoryStorage({
          "design/project": "# Project\nUse cobalt.",
          "files/brand": "Brand notes",
          "files/generated": "<main>Generated by another task</main>",
          "files/reference": "Reference notes",
        }),
      });

      expect(seeded.workspacePromptContext?.taskBrief).toBe("Second chat brief");
      expect(seeded.workspacePromptContext?.designMd).toContain("# Project design.md");
      expect(await Bun.file(join(cwdPath, "brief.md")).exists()).toBe(false);
      expect(await Bun.file(join(cwdPath, "design.md")).exists()).toBe(false);
      expect(await Bun.file(join(cwdPath, "workspace-seed.json")).exists()).toBe(false);
      await expect(
        Bun.file(join(chatContextRoot, `.studio/refs/project-files/${FakePool.fileId}/brand.md`)).text(),
      ).resolves.toBe("Brand notes");
      await expect(
        Bun.file(join(chatContextRoot, `.studio/refs/imports/${ChatContextSeedPool.importId}/notes/import.md`)).text(),
      ).resolves.toBe("Imported notes");

      const manifest = (await Bun.file(join(chatContextRoot, "workspace-seed.json")).json()) as {
        files: Array<{ path: string; source: string; checksumSha256?: string }>;
      };
      expect(manifest.files).toContainEqual(
        expect.objectContaining({
          path: `.studio/refs/project-files/${FakePool.fileId}/brand.md`,
          source: `project_files:${FakePool.fileId}`,
          checksumSha256: sha256("Brand notes"),
        }),
      );
      expect(manifest.files).toContainEqual(
        expect.objectContaining({
          path: `.studio/refs/imports/${ChatContextSeedPool.importId}/notes/import.md`,
          source: `imports:${ChatContextSeedPool.importId}`,
          checksumSha256: sha256("Imported notes"),
        }),
      );
      expect(manifest.files.some((file) => file.path === "brief.md" || file.path === "design.md")).toBe(false);
    } finally {
      await rm(importRoot, { recursive: true, force: true });
    }
  });

  test("seeds task brief, DESIGN.md chain, project files, and skipped-file provenance", async () => {
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/brand": "Brand notes",
      "files/env": "TOKEN=secret",
      "files/generated": "<main>Generated by another task</main>",
      "files/reference": "Reference notes",
    });
    const pool = new FakePool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
      maxTotalBytes: 1024,
      maxSingleFileBytes: 512,
    });

    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).toContain("brief.md");
    expect(paths).toContain("design.md");
    expect(paths.some((path) => path.startsWith(".studio/"))).toBe(false);
    expect(
      await Bun.file(join(seeded.cwdPath, `.studio/refs/project-files/${FakePool.fileId}/brand.md`)).exists(),
    ).toBe(true);
    expect(
      await Bun.file(
        join(seeded.cwdPath, `.studio/refs/project-files/${FakePool.designFileId}/project-design.md`),
      ).exists(),
    ).toBe(true);
    expect(
      await Bun.file(
        join(seeded.cwdPath, `.studio/refs/generated-artifacts/${FakePool.generatedArtifactId}/landing.html`),
      ).exists(),
    ).toBe(true);
    expect(
      await Bun.file(join(seeded.cwdPath, `.studio/refs/references/${FakePool.referenceFileId}/research.md`)).exists(),
    ).toBe(true);
    expect(paths).not.toContain(`.studio/refs/project-files/${FakePool.secretFileId}-.env`);
    expect(paths).not.toContain(`.studio/refs/generated-artifacts/${FakePool.missingArtifactId}/index.html`);

    const designMd = await Bun.file(join(seeded.cwdPath, "design.md")).text();
    expect(designMd).toContain("# Project design.md");
    expect(designMd).toContain("# Team design.md");
    expect(designMd).not.toContain("# Brand fonts (uploaded by the user)");
    expect(paths.some((path) => path.startsWith(".studio/refs/fonts/"))).toBe(false);

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; source: string; skippedReason?: string }>;
    };
    expect(
      provenance.files.some(
        (file) =>
          file.path === `.studio/refs/project-files/${FakePool.fileId}/brand.md` &&
          file.source === `project_files:${FakePool.fileId}`,
      ),
    ).toBe(true);
    expect(
      provenance.files.some(
        (file) =>
          file.path === `.studio/refs/project-files/${FakePool.secretFileId}-.env` &&
          file.skippedReason === "secret_denylist",
      ),
    ).toBe(true);
    expect(
      provenance.files.some(
        (file) =>
          file.path === `.studio/refs/generated-artifacts/${FakePool.missingArtifactId}/index.html` &&
          file.source === `project_files:${FakePool.missingArtifactId}` &&
          file.skippedReason === "missing_storage_object",
      ),
    ).toBe(true);
    expect(
      provenance.files.some(
        (file) =>
          file.path === `.studio/refs/project-files/${FakePool.designFileId}/project-design.md` &&
          file.source === `project_files:${FakePool.designFileId}` &&
          file.skippedReason === undefined,
      ),
    ).toBe(true);
    expect(
      provenance.files.some(
        (file) =>
          file.path === `.studio/refs/project-files/${FakePool.figmaFileId}/source.fig` &&
          file.source === `project_files:${FakePool.figmaFileId}` &&
          file.skippedReason === PROJECT_FILE_SEED_SKIP_REASONS.figmaSourceExtracted,
      ),
    ).toBe(true);
  });

  test("keeps accepted project files in provenance on reseed without mutating a live workspace", async () => {
    const pool = new FakePool();
    const first = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new MemoryStorage({
        "design/project": "# Project\nUse sharp CTAs.",
        "files/brand": "v1",
        "files/generated": "<main>Generated by another task</main>",
        "files/reference": "Reference notes",
      }),
    });

    const brandPath = `.studio/refs/project-files/${FakePool.fileId}/brand.md`;
    await expect(Bun.file(join(first.cwdPath, brandPath)).text()).resolves.toBe("v1");

    const second = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new MemoryStorage({
        "design/project": "# Project\nUse sharp CTAs.",
        "files/brand": "Brand notes v2",
        "files/generated": "<main>Generated by another task</main>",
        "files/reference": "Reference notes",
      }),
    });

    await expect(Bun.file(join(second.cwdPath, brandPath)).text()).resolves.toBe("v1");
    expect(second.provenance).toContainEqual({
      path: brandPath,
      source: `project_files:${FakePool.fileId}`,
      mimeType: "text/markdown",
      size: 2,
      checksumSha256: sha256("v1"),
    });

    const manifest = (await Bun.file(join(second.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{
        path: string;
        source: string;
        mimeType: string;
        size: number;
        checksumSha256?: string;
        skippedReason?: string;
      }>;
    };
    expect(manifest.files).toContainEqual({
      path: brandPath,
      source: `project_files:${FakePool.fileId}`,
      mimeType: "text/markdown",
      size: 2,
      checksumSha256: sha256("v1"),
    });
  });

  test("reuses a checksum-verified project file without calling storage GET", async () => {
    const content = "Brand notes";
    const pool = new ChecksumFilePool(content);
    const firstStorage = new TrackingMemoryStorage({ "files/brand": content });
    const first = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: firstStorage,
    });
    const brandPath = `.studio/refs/project-files/${FakePool.fileId}/brand.md`;
    const firstManifest = (await Bun.file(join(first.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; source: string; mimeType: string; size: number; checksumSha256?: string }>;
    };
    expect(firstManifest.files).toContainEqual({
      path: brandPath,
      source: `project_files:${FakePool.fileId}`,
      mimeType: "text/markdown",
      size: content.length,
      checksumSha256: sha256(content),
    });

    const secondStorage = new TrackingMemoryStorage({ "files/brand": content });
    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: secondStorage,
    });

    expect(secondStorage.getKeys).not.toContain("files/brand");
    await expect(Bun.file(join(first.cwdPath, brandPath)).text()).resolves.toBe(content);
  });

  test("cold-hydrates and restart-reuses an enabled zero-byte File at its exact canonical path", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    const firstStorage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    const first = await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: firstStorage,
    });
    expect((await lstat(join(cwdPath, "nested", "blank.txt"))).size).toBe(0);
    expect((await listWorkspaceFiles(first.cwdPath)).map((file) => file.path)).not.toContain(
      `.studio/refs/project-files/${SharedZeroFilePool.fileId}/blank.txt`,
    );
    expect(first.provenance).toContainEqual({
      path: "nested/blank.txt",
      source: `project_files:${SharedZeroFilePool.fileId}`,
      mimeType: "text/plain",
      size: 0,
      checksumSha256: sha256(new Uint8Array(0)),
    });

    const restartStorage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: restartStorage,
    });
    expect(restartStorage.getKeys).not.toContain("files/zero");
    expect((await lstat(join(cwdPath, "nested", "blank.txt"))).size).toBe(0);
  });

  test("shared reuse reads stay on the retained cwd across pathname replacement", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) }),
    });
    const retainedPath = join(root, "retained-shared-reuse");
    const outside = join(root, "outside-shared-reuse");
    const restartStorage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: restartStorage,
      afterRetainCwdForTest: async () => {
        await rename(cwdPath, retainedPath);
        await mkdir(outside);
        await writeFile(join(outside, "keep.txt"), "keep");
        await symlink(outside, cwdPath);
      },
    });
    expect(restartStorage.getKeys).not.toContain("files/zero");
    expect((await lstat(join(retainedPath, "nested", "blank.txt"))).size).toBe(0);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(await Bun.file(join(outside, "workspace-seed.json")).exists()).toBe(false);
  });

  test("shared manifest and reuse reads reject hostile parent and leaf links", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) }),
    });
    const outside = join(root, "outside-shared-links");
    await mkdir(outside);
    const outsideManifest = join(outside, "manifest.json");
    const manifestBytes = await readFile(join(cwdPath, "workspace-seed.json"));
    await writeFile(outsideManifest, manifestBytes);
    await rm(join(cwdPath, "workspace-seed.json"));
    await symlink(outsideManifest, join(cwdPath, "workspace-seed.json"));
    const manifestStorage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: manifestStorage,
    });
    expect(manifestStorage.getKeys).toContain("files/zero");
    expect(await readFile(outsideManifest)).toEqual(manifestBytes);

    await rm(join(cwdPath, "nested", "blank.txt"));
    const outsideLeaf = join(outside, "blank.txt");
    await writeFile(outsideLeaf, new Uint8Array(0));
    await symlink(outsideLeaf, join(cwdPath, "nested", "blank.txt"));
    const leafStorage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage: leafStorage,
    });
    expect(leafStorage.getKeys).toContain("files/zero");
    expect((await lstat(join(cwdPath, "nested", "blank.txt"))).isSymbolicLink()).toBe(true);

    await rm(join(cwdPath, "nested"), { recursive: true });
    const outsideParent = join(outside, "parent");
    await mkdir(outsideParent);
    await writeFile(join(outsideParent, "blank.txt"), new Uint8Array(0));
    await symlink(outsideParent, join(cwdPath, "nested"));
    const parentStorage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    await expect(
      seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
        taskId: FakePool.taskId,
        cwdPath,
        storage: parentStorage,
      }),
    ).rejects.toThrow();
    expect(parentStorage.getKeys).toContain("files/zero");
    expect((await lstat(join(cwdPath, "nested"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(outsideParent, "blank.txt"))).size).toBe(0);
  });

  test("fails open to storage when same-size workspace bytes do not match the current checksum", async () => {
    const current = "Brand notes";
    const pool = new ChecksumFilePool(current);
    const first = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new TrackingMemoryStorage({ "files/brand": current }),
    });
    const brandPath = `.studio/refs/project-files/${FakePool.fileId}/brand.md`;
    await Bun.write(join(first.cwdPath, brandPath), "Brand note!");

    const secondStorage = new TrackingMemoryStorage({ "files/brand": current });
    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: secondStorage,
    });

    expect(secondStorage.getKeys).toContain("files/brand");
    await expect(Bun.file(join(first.cwdPath, brandPath)).text()).resolves.toBe("Brand note!");
  });

  test("fails open to storage when existing provenance has no checksum", async () => {
    const current = "Brand notes";
    const pool = new ChecksumFilePool(current);
    const first = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new TrackingMemoryStorage({ "files/brand": current }),
    });
    const manifestPath = join(first.cwdPath, "workspace-seed.json");
    const manifest = (await Bun.file(manifestPath).json()) as {
      files: Array<{ source: string; checksumSha256?: string }>;
    };
    const projectFile = manifest.files.find((file) => file.source === `project_files:${FakePool.fileId}`);
    if (projectFile) delete projectFile.checksumSha256;
    await Bun.write(manifestPath, JSON.stringify(manifest));

    const secondStorage = new TrackingMemoryStorage({ "files/brand": current });
    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: secondStorage,
    });

    expect(secondStorage.getKeys).toContain("files/brand");
  });

  test("fails open to storage for a malformed manifest without overwriting the live file", async () => {
    const current = "Brand notes";
    const pool = new ChecksumFilePool(current);
    const first = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new TrackingMemoryStorage({ "files/brand": current }),
    });
    const brandPath = `.studio/refs/project-files/${FakePool.fileId}/brand.md`;
    await Bun.write(join(first.cwdPath, brandPath), "Brand note!");
    await Bun.write(join(first.cwdPath, "workspace-seed.json"), "{malformed");

    const secondStorage = new TrackingMemoryStorage({ "files/brand": current });
    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: secondStorage,
    });

    expect(secondStorage.getKeys).toContain("files/brand");
    await expect(Bun.file(join(first.cwdPath, brandPath)).text()).resolves.toBe("Brand note!");
  });

  test("does not reuse seed provenance through a planted scoped manifest leaf symlink", async () => {
    const current = "Brand notes";
    const pool = new ChecksumFilePool(current);
    const cwdPath = join(root, "projects", FakePool.projectId);
    const chatContextRoot = resolveChatContextRoot(cwdPath, "current-chat");
    const siblingContextRoot = resolveChatContextRoot(cwdPath, "sibling-chat");

    await mkdir(cwdPath, { recursive: true });
    const brandPath = `.studio/refs/project-files/${FakePool.fileId}/brand.md`;
    await publishTestChatContext(cwdPath, "current-chat");
    await publishTestChatContext(cwdPath, "sibling-chat");
    await mkdir(join(cwdPath, ".studio", "refs", "project-files", FakePool.fileId), { recursive: true });
    await writeFile(join(cwdPath, brandPath), current);
    const siblingManifestPath = join(siblingContextRoot, "workspace-seed.json");
    const siblingManifest = JSON.stringify({
      files: [
        {
          path: brandPath,
          source: `project_files:${FakePool.fileId}`,
          size: current.length,
          checksumSha256: sha256(current),
        },
      ],
    });
    await writeFile(siblingManifestPath, siblingManifest);
    await symlink(siblingManifestPath, join(chatContextRoot, "workspace-seed.json"));
    const storage = new TrackingMemoryStorage({ "files/brand": current });

    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      chatContextRoot,
      storage,
    });

    expect(storage.getKeys).toContain("files/brand");
    expect(await readFile(siblingManifestPath, "utf-8")).toBe(siblingManifest);
  });

  test("does not reuse seed provenance through a planted scoped context-root symlink", async () => {
    const current = "Brand notes";
    const pool = new ChecksumFilePool(current);
    const cwdPath = join(root, "projects", FakePool.projectId);
    const chatContextRoot = resolveChatContextRoot(cwdPath, "current-chat");
    const siblingContextRoot = resolveChatContextRoot(cwdPath, "sibling-chat");

    await mkdir(cwdPath, { recursive: true });
    const brandPath = `.studio/refs/project-files/${FakePool.fileId}/brand.md`;
    await mkdir(siblingContextRoot, { recursive: true, mode: 0o700 });
    await mkdir(join(cwdPath, ".studio", "refs", "project-files", FakePool.fileId), { recursive: true });
    await writeFile(join(cwdPath, brandPath), current);
    const siblingManifestPath = join(siblingContextRoot, "workspace-seed.json");
    const siblingManifest = JSON.stringify({
      files: [
        {
          path: brandPath,
          source: `project_files:${FakePool.fileId}`,
          size: current.length,
          checksumSha256: sha256(current),
        },
      ],
    });
    await writeFile(siblingManifestPath, siblingManifest);
    await symlink(siblingContextRoot, chatContextRoot);
    const storage = new TrackingMemoryStorage({ "files/brand": current });

    await expect(
      seedWorkspaceFromTask(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        cwdPath,
        chatContextRoot,
        storage,
      }),
    ).rejects.toThrow();

    expect(storage.getKeys).toContain("files/brand");
    expect(await readFile(siblingManifestPath, "utf-8")).toBe(siblingManifest);
  });

  test("downloads project files concurrently with a bounded cap and deterministic priority order", async () => {
    const fileCount = PROJECT_FILE_STORAGE_GET_CONCURRENCY * 2 + 1;
    const pool = honorSeedListingParams(new ParallelFilePool(fileCount));
    const contents = Object.fromEntries(
      Array.from({ length: fileCount }, (_, index) => [`files/parallel-${index}`, `file-${index}`]),
    );
    const storage = new TrackingMemoryStorage(contents, 20);
    const priorityId = ParallelFilePool.parallelFileId(fileCount - 1);

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
      priorityProjectFileIds: [priorityId],
    });

    expect(storage.maxActiveGets).toBeGreaterThan(1);
    expect(storage.maxActiveGets).toBeLessThanOrEqual(PROJECT_FILE_STORAGE_GET_CONCURRENCY);
    const projectFiles = seeded.provenance.filter((file) => file.source.startsWith("project_files:"));
    expect(projectFiles.map((file) => file.source)).toEqual([
      `project_files:${priorityId}`,
      ...Array.from({ length: fileCount - 1 }, (_, index) => `project_files:${ParallelFilePool.parallelFileId(index)}`),
    ]);
  });

  test("seeds uploaded font files with content instead of skipping them", async () => {
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/font": "OTTO-font-bytes",
    });
    const pool = new FontFilePool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    const fontPath = `.studio/refs/project-files/${FontFilePool.fontFileId}/brand.woff2`;
    const visibleFontPath = ".studio/refs/fonts/Brand/brand.woff2";
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(fontPath);
    expect(paths).not.toContain(visibleFontPath);
    await expect(Bun.file(join(seeded.cwdPath, fontPath)).text()).resolves.toBe("OTTO-font-bytes");
    await expect(Bun.file(join(seeded.cwdPath, visibleFontPath)).text()).resolves.toBe("OTTO-font-bytes");

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; mimeType: string; size: number; skippedReason?: string }>;
    };
    const fontEntry = provenance.files.find((file) => file.path === fontPath);
    expect(fontEntry?.skippedReason).toBeUndefined();
    expect(fontEntry?.mimeType).toBe("font/woff2");
    const visibleFontEntry = provenance.files.find((file) => file.path === visibleFontPath);
    expect(visibleFontEntry?.skippedReason).toBeUndefined();
    expect(visibleFontEntry?.mimeType).toBe("font/woff2");
    expect(visibleFontEntry?.size).toBe(15);

    // The seed step turns the uploaded font into a server-internal fonts.css
    // (used by the preview/publish injectors, never referenced by a prompt).
    expect(paths).toContain("fonts.css");
    expect(paths).not.toContain("fonts-manifest.json");
    const fontsCss = await Bun.file(join(seeded.cwdPath, "fonts.css")).text();
    expect(fontsCss).toContain("@font-face");
    expect(fontsCss).toContain('font-family: "Brand"');
    expect(fontsCss).toContain("src: url(data:font/woff2;base64,");

    // The family is surfaced to the agent only through the brand (design.md)
    // chain — no hardcoded path/structure.
    const designMd = await Bun.file(join(seeded.cwdPath, "design.md")).text();
    expect(designMd).toEndWith(
      [
        "# Brand fonts (uploaded by the user)",
        "",
        "The user uploaded these brand fonts. Treat them as the brand typography — they override any font choice in the design docs above for the families they cover. Apply a family by setting `font-family` to its name:",
        '- "Brand" — weights 400; styles normal',
        "",
        "These fonts are already loaded automatically in preview and published output — reference a family by name only. Do not add `@font-face`, font `<link>` tags, or base64 font data yourself.",
        "Font files are available under .studio/refs/fonts/ for non-HTML pipelines (e.g. video renders) that need to load them explicitly.",
      ].join("\n"),
    );
    expect(designMd).not.toContain("fonts.css");
  });

  test("seeds uploaded video files with content instead of advertising a missing workspace path", async () => {
    const videoBytes = new Uint8Array(14_651_164);
    videoBytes.set([0, 0, 0, 20, 102, 116, 121, 112]);
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/video": videoBytes,
    });
    const pool = new VideoFilePool(14_651_164);

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    const videoPath = `.studio/refs/project-files/${VideoFilePool.videoFileId}/demo.mov`;
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(videoPath);
    expect(Bun.file(join(seeded.cwdPath, videoPath)).size).toBe(videoBytes.byteLength);

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; source: string; mimeType: string; skippedReason?: string }>;
    };
    const videoEntry = provenance.files.find((file) => file.path === videoPath);
    expect(videoEntry?.source).toBe(`project_files:${VideoFilePool.videoFileId}`);
    expect(videoEntry?.mimeType).toBe("video/quicktime");
    expect(videoEntry?.skippedReason).toBeUndefined();
  });

  test("seeds an attached production-sized PDF within the workspace bridge limit", async () => {
    const pdfBytes = new Uint8Array(INCIDENT_PDF_SIZE_BYTES);
    pdfBytes.set([0x25, 0x50, 0x44, 0x46]);
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/pdf": pdfBytes,
    });
    const pool = new PdfFilePool(INCIDENT_PDF_SIZE_BYTES);

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    const pdfPath = `.studio/refs/project-files/${PdfFilePool.pdfFileId}/workshop.pdf`;
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(pdfPath);
    expect(Bun.file(join(seeded.cwdPath, pdfPath)).size).toBe(pdfBytes.byteLength);

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; source: string; mimeType: string; skippedReason?: string }>;
    };
    const pdfEntry = provenance.files.find((file) => file.path === pdfPath);
    expect(pdfEntry?.source).toBe(`project_files:${PdfFilePool.pdfFileId}`);
    expect(pdfEntry?.mimeType).toBe("application/pdf");
    expect(pdfEntry?.skippedReason).toBeUndefined();
  });

  test("derives discoverable text and page previews for a prompt-attached PDF", async () => {
    const pdfBytes = new Uint8Array(await readFile("test-fixtures/imports/brand-guideline.pdf"));
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/pdf": pdfBytes,
    });
    const pool = honorSeedListingParams(new PdfFilePool(pdfBytes.byteLength));

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
      maxTotalBytes: pdfBytes.byteLength + 4 * 1024 * 1024,
      priorityProjectFileIds: [PdfFilePool.pdfFileId],
    });

    const pdfPath = `.studio/refs/project-files/${PdfFilePool.pdfFileId}/workshop.pdf`;
    const derivedRoot = `${pdfPath}.derived`;
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(pdfPath);
    expect(paths.some((path) => path.startsWith(".studio/"))).toBe(false);
    expect(await Bun.file(join(seeded.cwdPath, `${derivedRoot}/manifest.json`)).exists()).toBe(true);
    expect(await Bun.file(join(seeded.cwdPath, `${derivedRoot}/pages/page-001.png`)).exists()).toBe(true);
    await expect(Bun.file(join(seeded.cwdPath, `${derivedRoot}/document.txt`)).text()).resolves.toContain(
      "Brand Guideline",
    );
  });

  for (const shared of [false, true]) {
    test(`seeds uploaded music into ${shared ? "shared" : "task"} workspace`, async () => {
      const base = new VideoFilePool(5);
      const pool = {
        query: async <T>(sql: string) => {
          if (shared && sql.includes("SELECT workspace_model_enabled FROM projects"))
            return rows([{ workspace_model_enabled: true }] as T[]);
          if (shared && sql.includes("WITH RECURSIVE requested AS"))
            return rows([
              {
                id: VideoFilePool.videoFileId,
                name: "music.mp3",
                parent_folder_id: "folder",
                folder_path: "video/assets",
              },
            ] as T[]);
          const result = await base.query<Record<string, unknown>>(sql);
          if (isProjectFileSeedQuery(sql))
            for (const row of result.rows) {
              row.name = "music.mp3";
              row.mime_type = "audio/mpeg";
              row.metadata = shared ? { source_path: "video/assets/music.mp3" } : {};
            }
          return result as unknown as { rows: T[]; rowCount: number };
        },
      };
      const cwdPath = shared ? join(root, "projects", FakePool.projectId) : undefined;
      const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        artifactsRoot: root,
        ...(cwdPath ? { cwdPath } : {}),
        storage: new MemoryStorage({ "files/video": "music" }),
      });
      const path = shared
        ? "video/assets/music.mp3"
        : `.studio/refs/project-files/${VideoFilePool.videoFileId}/music.mp3`;
      expect(await Bun.file(join(seeded.cwdPath, path)).text()).toBe("music");
    });
  }

  test("prioritizes prompt-attached videos within the total seed budget", async () => {
    const storage = new TrackingMemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/video": "attached",
      "files/other-video": "other123",
    });
    const pool = honorSeedListingParams(new VideoFilePool(8, 8));

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
      maxTotalBytes: 8,
      priorityProjectFileIds: [VideoFilePool.videoFileId],
    });

    const videoPath = `.studio/refs/project-files/${VideoFilePool.videoFileId}/demo.mov`;
    const otherVideoPath = `.studio/refs/project-files/${VideoFilePool.otherVideoFileId}/newer.mov`;
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(videoPath);
    expect(await Bun.file(join(seeded.cwdPath, videoPath)).exists()).toBe(true);
    expect(paths).not.toContain(otherVideoPath);

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; skippedReason?: string }>;
    };
    expect(provenance.files.find((file) => file.path === otherVideoPath)?.skippedReason).toBe(
      "exceeds_total_seed_limit",
    );
    expect(storage.getKeys).not.toContain("files/other-video");
  });

  test("keeps the workspace bridge single-file limit for uploaded videos", async () => {
    const storage = new TrackingMemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
    });
    const pool = new VideoFilePool(MAX_BRIDGE_FILE_BYTES + 1);

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    const videoPath = `.studio/refs/project-files/${VideoFilePool.videoFileId}/demo.mov`;
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(videoPath);

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; skippedReason?: string }>;
    };
    const videoEntry = provenance.files.find((file) => file.path === videoPath);
    expect(videoEntry?.skippedReason).toBe("exceeds_single_file_limit");
    expect(storage.getKeys).not.toContain("files/video");
  });

  test("enforces video seed limits against stored bytes when metadata understates the size", async () => {
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/video": "larger-than-metadata",
    });
    const pool = new VideoFilePool(5);

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
      maxSingleFileBytes: 10,
    });

    const videoPath = `.studio/refs/project-files/${VideoFilePool.videoFileId}/demo.mov`;
    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain(videoPath);

    const provenance = (await Bun.file(join(seeded.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; skippedReason?: string }>;
    };
    expect(provenance.files.find((file) => file.path === videoPath)?.skippedReason).toBe("exceeds_single_file_limit");
  });

  test("a turn on the project Drive writes no project file or folder into the host copy", async () => {
    const cwdPath = join(root, "projects", FakePool.projectId);
    await mkdir(cwdPath, { recursive: true });
    const storage = new TrackingMemoryStorage({ "files/zero": new Uint8Array(0) });
    await seedWorkspaceFromTask(new SharedZeroFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      storage,
      projectTreeOnDrive: true,
    });
    expect(await Bun.file(join(cwdPath, "nested", "blank.txt")).exists()).toBe(false);
    expect(storage.getKeys).not.toContain("files/zero");

    const chatContextRoot = await publishTestChatContext(cwdPath, "drive-folders");
    await seedWorkspaceFromTask(new EmptyFolderPool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      cwdPath,
      chatContextRoot,
      storage: new MemoryStorage({}),
      projectTreeOnDrive: true,
    });
    expect(await Bun.file(join(cwdPath, "images")).exists()).toBe(false);
  });

  test("a turn on the project Drive still stages the uploaded fonts for its prompt", async () => {
    const seeded = await seedWorkspaceFromTask(new MultiFontFilePool() as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new MemoryStorage({
        "design/project": "# Project",
        "files/cosmica-light": "OTTO-light-bytes",
        "files/cosmica-bold": "OTTO-bold-bytes",
        "files/cosmica-bold-italic": "OTTO-bold-italic-bytes",
      }),
      projectTreeOnDrive: true,
    });
    await expect(Bun.file(join(seeded.cwdPath, ".studio/refs/fonts/Cosmica/cosmica-bold.woff2")).text()).resolves.toBe(
      "OTTO-bold-bytes",
    );
    expect(await Bun.file(join(seeded.cwdPath, "design.md")).text()).toContain('- "Cosmica"');
  });

  test("stages every uploaded font face for a family under .studio/refs/fonts", async () => {
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/cosmica-light": "OTTO-light-bytes",
      "files/cosmica-bold": "OTTO-bold-bytes",
      "files/cosmica-bold-italic": "OTTO-bold-italic-bytes",
    });
    const pool = new MultiFontFilePool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path).sort();
    expect(paths.some((path) => path.startsWith(".studio/"))).toBe(false);
    await expect(Bun.file(join(seeded.cwdPath, ".studio/refs/fonts/Cosmica/cosmica-light.woff2")).text()).resolves.toBe(
      "OTTO-light-bytes",
    );
    await expect(Bun.file(join(seeded.cwdPath, ".studio/refs/fonts/Cosmica/cosmica-bold.woff2")).text()).resolves.toBe(
      "OTTO-bold-bytes",
    );
    await expect(
      Bun.file(join(seeded.cwdPath, ".studio/refs/fonts/Cosmica/cosmica-bold-italic.woff2")).text(),
    ).resolves.toBe("OTTO-bold-italic-bytes");

    const designMd = await Bun.file(join(seeded.cwdPath, "design.md")).text();
    expect(designMd).toContain('- "Cosmica" — weights 300, 700; styles normal, italic');
  });

  test("does not advertise automatic font loading when fonts.css is skipped", async () => {
    const oversizedFont = "O".repeat(13 * 1024 * 1024);
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/font": oversizedFont,
    });
    const pool = new FontFilePool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    const paths = (await listWorkspaceFiles(seeded.cwdPath)).map((file) => file.path);
    expect(paths).not.toContain("fonts.css");
    expect(paths).not.toContain(".studio/refs/fonts/Brand/brand.woff2");
    expect(await Bun.file(join(seeded.cwdPath, ".studio/refs/fonts/Brand/brand.woff2")).exists()).toBe(true);
    const designMd = await Bun.file(join(seeded.cwdPath, "design.md")).text();
    expect(designMd).not.toContain("# Brand fonts (uploaded by the user)");
  });

  test("does not materialize DB manual skills before current-message actor admission", async () => {
    const storage = new MemoryStorage({
      "design/project": "# Project\nUse sharp CTAs.",
      "files/brand": "Brand notes",
    });
    const pool = new ManualSkillPool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage,
    });

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(seeded.cwdPath, `${providerDir}/skills/launch-qa-12345678/SKILL.md`)).exists()).toBe(
        false,
      );
    }
    expect(pool.manualSkillSql).toBe("");
  });

  test("falls back to the first v2 agent user message for the task brief", async () => {
    const pool = new V2AgentBriefPool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new MemoryStorage({}),
      fallbackBrief: "latest follow-up should not become the root brief",
    });

    await expect(Bun.file(join(seeded.cwdPath, "brief.md")).text()).resolves.toBe("Initial v2 brief");
  });

  test("keeps task_messages precedence over v2 agent messages even when empty", async () => {
    const pool = new EmptyTaskMessagePool();

    const seeded = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      artifactsRoot: root,
      storage: new MemoryStorage({}),
      fallbackBrief: "latest follow-up should not win",
    });

    await expect(Bun.file(join(seeded.cwdPath, "brief.md")).text()).resolves.toBe("");
  });

  test("persists trusted host seeds across provider sessions and never refreshes a relinquished path", async () => {
    const pool = new HostSeedStatePool();
    const storage = new MemoryStorage({});
    const first = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: HostSeedStatePool.firstSessionId,
      artifactsRoot: root,
      storage,
      fallbackBrief: "host brief",
    });

    await expect(Bun.file(join(first.cwdPath, "brief.md")).text()).resolves.toBe("host brief");
    expect(pool.highestState()?.files["brief.md"]).toMatchObject({ ownership: "host_owned" });
    expect(first.provenance).toContainEqual(
      expect.objectContaining({ path: "brief.md", source: "task.brief", checksumSha256: sha256("host brief") }),
    );

    const resumed = await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: HostSeedStatePool.secondSessionId,
      artifactsRoot: root,
      storage,
      fallbackBrief: "authoritative brief changed but must not refresh",
    });
    await expect(Bun.file(join(resumed.cwdPath, "brief.md")).text()).resolves.toBe("host brief");

    await writeFile(join(resumed.cwdPath, "brief.md"), "user-owned edit", "utf8");
    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: HostSeedStatePool.secondSessionId,
      artifactsRoot: root,
      storage,
      fallbackBrief: "host brief",
    });
    await expect(Bun.file(join(resumed.cwdPath, "brief.md")).text()).resolves.toBe("user-owned edit");
    expect(pool.highestState()?.files["brief.md"]).toEqual({ ownership: "relinquished" });

    await writeFile(join(resumed.cwdPath, "brief.md"), "host brief", "utf8");
    await seedWorkspaceFromTask(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: HostSeedStatePool.secondSessionId,
      artifactsRoot: root,
      storage,
      fallbackBrief: "host brief",
    });
    expect(pool.highestState()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
  });
});

class FakePool {
  static taskId = "11111111-1111-4111-8111-111111111111";
  static teamId = "22222222-2222-4222-8222-222222222222";
  static projectId = "33333333-3333-4333-8333-333333333333";
  static fileId = "44444444-4444-4444-8444-444444444444";
  static secretFileId = "55555555-5555-4555-8555-555555555555";
  static missingArtifactId = "66666666-6666-4666-8666-666666666666";
  static designFileId = "77777777-7777-4777-8777-777777777777";
  static figmaFileId = "88888888-8888-4888-8888-888888888888";
  static generatedArtifactId = "99999999-9999-4999-8999-999999999999";
  static referenceFileId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM tasks")) {
      return rows([
        {
          id: FakePool.taskId,
          title: "Task",
          brief: "Make a launch page",
          team_id: FakePool.teamId,
          project_id: FakePool.projectId,
        },
      ] as T[]);
    }
    if (sql.includes("FROM chat_scopes")) return rows([] as T[]);
    if (sql.includes("pf.kind = 'design_md'") && sql.includes("parent_folder_id IS NULL")) {
      return rows([{ id: "design-file", storage_path: "design/project", updated_at: "2026-01-01T00:00:00Z" }] as T[]);
    }
    if (sql.includes("SELECT design_md FROM teams")) {
      return rows([{ design_md: "# Team\nUse Inter." }] as T[]);
    }
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        {
          id: FakePool.fileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "brand.md",
          mime_type: "text/markdown",
          size_bytes: 11,
          storage_path: "files/brand",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: FakePool.secretFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: ".env",
          mime_type: "text/plain",
          size_bytes: 12,
          storage_path: "files/env",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: FakePool.missingArtifactId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "generated_artifact",
          name: "index.html",
          mime_type: "text/html",
          size_bytes: 128,
          storage_path: "files/missing-artifact",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: FakePool.designFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "design_md",
          name: "project-design.md",
          mime_type: "text/markdown",
          size_bytes: 10,
          storage_path: "design/project",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: FakePool.figmaFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "source.fig",
          mime_type: "application/x-figma",
          size_bytes: 10,
          storage_path: "files/source-fig",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: FakePool.generatedArtifactId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "generated_artifact",
          name: "landing.html",
          mime_type: "text/html",
          size_bytes: 38,
          storage_path: "files/generated",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: FakePool.referenceFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "reference",
          name: "research.md",
          mime_type: "text/markdown",
          size_bytes: 15,
          storage_path: "files/reference",
          external_url: null,
          purpose: null,
          metadata: {},
        },
      ] as T[]);
    }
    if (sql.includes("FROM imports")) return rows([] as T[]);
    return rows([] as T[]);
  }
}

class ChatContextSeedPool extends FakePool {
  static importId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM imports")) {
      return rows([
        {
          id: ChatContextSeedPool.importId,
          type: "file_folder",
          label: "Imported notes",
          payload: { files: [{ path: "notes/import.md" }] },
          size_bytes: 14,
          status: "ready",
          created_at: "2026-01-01T00:00:00Z",
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class EmptyFolderPool extends FakePool {
  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("WITH RECURSIVE live_folder_paths")) {
      return rows([
        { path: "images" },
        { path: "images/ads" },
        { path: "images/ads/gojiberry-ai" },
        { path: ".studio" },
        { path: ".studio/private-empty" },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class HostSeedStatePool extends FakePool {
  static firstSessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
  static secondSessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
  private readonly sessions = new Map<string, Record<string, unknown>>([
    [HostSeedStatePool.firstSessionId, {}],
    [HostSeedStatePool.secondSessionId, {}],
  ]);

  override async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("JOIN agent_sessions AS candidate")) {
      if (!this.sessions.has(String(params[0]))) return rows([] as T[]);
      return rows([...this.sessions.values()].map((provider_options) => ({ provider_options })) as T[]);
    }
    if (isProjectFileSeedQuery(sql)) return rows([] as T[]);
    if (sql.includes("pf.kind = 'design_md'")) return rows([] as T[]);
    if (sql.includes("SELECT design_md FROM teams")) return rows([{ design_md: "# Team design" }] as T[]);
    return super.query<T>(sql);
  }

  async connect() {
    return {
      query: async <T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return rows([] as T[]);
        if (sql.includes("SELECT id FROM tasks") && sql.includes("FOR UPDATE")) {
          return rows([{ id: FakePool.taskId }] as T[]);
        }
        if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
          return rows([...this.sessions].map(([id, provider_options]) => ({ id, provider_options })) as T[]);
        }
        if (sql.includes("UPDATE agent_sessions") && sql.includes("jsonb_set")) {
          const providerOptions = this.sessions.get(String(params[0]));
          if (!providerOptions) return rows([] as T[]);
          providerOptions[String(params[1])] = JSON.parse(String(params[2])) as unknown;
          return rows([{ provider_options: providerOptions }] as T[]);
        }
        throw new Error(`Unexpected workspace seed state SQL: ${sql}`);
      },
      release() {},
    };
  }

  highestState(): WorkspaceSeedState | undefined {
    return [...this.sessions.values()]
      .map((options) => options[WORKSPACE_SEED_STATE_PROVIDER_OPTION] as WorkspaceSeedState | undefined)
      .filter((state): state is WorkspaceSeedState => Boolean(state))
      .sort((a, b) => b.revision - a.revision)[0];
  }
}

class FontFilePool extends FakePool {
  static fontFileId = "99999999-9999-4999-8999-999999999999";

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        {
          id: FontFilePool.fontFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "brand.woff2",
          mime_type: "font/woff2",
          size_bytes: 15,
          storage_path: "files/font",
          external_url: null,
          purpose: null,
          metadata: {},
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class ChecksumFilePool extends FakePool {
  constructor(private readonly content: string) {
    super();
  }

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        {
          id: FakePool.fileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "brand.md",
          mime_type: "text/markdown",
          size_bytes: this.content.length,
          storage_path: "files/brand",
          external_url: null,
          purpose: null,
          metadata: {},
          checksum_sha256: sha256(this.content),
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class SharedZeroFilePool extends FakePool {
  static override fileId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
      return rows([{ workspace_model_enabled: true }] as T[]);
    }
    if (sql.includes("WITH RECURSIVE requested AS")) {
      return rows([
        { id: SharedZeroFilePool.fileId, name: "blank.txt", parent_folder_id: "folder", folder_path: "nested" },
      ] as T[]);
    }
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        {
          id: SharedZeroFilePool.fileId,
          project_id: FakePool.projectId,
          parent_folder_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          kind: "file",
          name: "blank.txt",
          mime_type: "text/plain",
          size_bytes: 0,
          storage_path: "files/zero",
          external_url: null,
          purpose: null,
          metadata: {},
          checksum_sha256: sha256(new Uint8Array(0)),
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class ParallelFilePool extends FakePool {
  constructor(private readonly fileCount: number) {
    super();
  }

  static parallelFileId(index: number): string {
    return `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, "0")}`;
  }

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (isProjectFileSeedQuery(sql)) {
      return rows(
        Array.from({ length: this.fileCount }, (_, index) => {
          const content = `file-${index}`;
          return {
            id: ParallelFilePool.parallelFileId(index),
            project_id: FakePool.projectId,
            parent_folder_id: null,
            kind: "file",
            name: `parallel-${index}.txt`,
            mime_type: "text/plain",
            size_bytes: content.length,
            storage_path: `files/parallel-${index}`,
            external_url: null,
            purpose: null,
            metadata: {},
            checksum_sha256: sha256(content),
          };
        }) as T[],
      );
    }
    return super.query<T>(sql);
  }
}

class VideoFilePool extends FakePool {
  static videoFileId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  static otherVideoFileId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  constructor(
    private readonly sizeBytes: number,
    private readonly otherSizeBytes?: number,
  ) {
    super();
  }

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        ...(this.otherSizeBytes === undefined
          ? []
          : [
              {
                id: VideoFilePool.otherVideoFileId,
                project_id: FakePool.projectId,
                parent_folder_id: null,
                kind: "file",
                name: "newer.mov",
                mime_type: "video/quicktime",
                size_bytes: this.otherSizeBytes,
                storage_path: "files/other-video",
                external_url: null,
                purpose: null,
                metadata: {},
              },
            ]),
        {
          id: VideoFilePool.videoFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "demo.mov",
          mime_type: "video/quicktime",
          size_bytes: this.sizeBytes,
          storage_path: "files/video",
          external_url: null,
          purpose: null,
          metadata: {},
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class PdfFilePool extends FakePool {
  static pdfFileId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  constructor(private readonly sizeBytes: number) {
    super();
  }

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        {
          id: PdfFilePool.pdfFileId,
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "workshop.pdf",
          mime_type: "application/pdf",
          size_bytes: this.sizeBytes,
          storage_path: "files/pdf",
          external_url: null,
          purpose: null,
          metadata: {},
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class MultiFontFilePool extends FakePool {
  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (isProjectFileSeedQuery(sql)) {
      return rows([
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "cosmica-light.woff2",
          mime_type: "font/woff2",
          size_bytes: 16,
          storage_path: "files/cosmica-light",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "cosmica-bold.woff2",
          mime_type: "font/woff2",
          size_bytes: 15,
          storage_path: "files/cosmica-bold",
          external_url: null,
          purpose: null,
          metadata: {},
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
          project_id: FakePool.projectId,
          parent_folder_id: null,
          kind: "file",
          name: "cosmica-bold-italic.woff2",
          mime_type: "font/woff2",
          size_bytes: 22,
          storage_path: "files/cosmica-bold-italic",
          external_url: null,
          purpose: null,
          metadata: {},
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class ManualSkillPool extends FakePool {
  manualSkillSql = "";

  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("s.source_kind = 'manual'")) {
      this.manualSkillSql = sql;
      return rows([
        {
          skill_id: "77777777-7777-4777-8777-777777777777",
          version_id: "88888888-8888-4888-8888-888888888888",
          slug: "launch-qa-12345678",
          manifest: {
            entrypoint: "SKILL.md",
            files: [
              { path: "SKILL.md", content: "# Launch QA", size_bytes: 11 },
              { path: "reference/checklist.md", content: "- ship it", size_bytes: 9 },
            ],
          },
        },
      ] as T[]);
    }
    return super.query<T>(sql);
  }
}

class V2AgentBriefPool extends FakePool {
  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM task_messages")) return rows([] as T[]);
    if (sql.includes("FROM agent_messages")) {
      return rows([{ content: "Initial v2 brief" }] as T[]);
    }
    return super.query<T>(sql);
  }
}

class EmptyTaskMessagePool extends FakePool {
  override async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM task_messages")) return rows([{ content: "" }] as T[]);
    if (sql.includes("FROM agent_messages")) return rows([{ content: "Initial v2 brief" }] as T[]);
    return super.query<T>(sql);
  }
}

function rows<T>(rows: T[]): { rows: T[]; rowCount: number } {
  return { rows, rowCount: rows.length };
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  constructor(private readonly files: Record<string, string | Uint8Array>) {}
  async put(_key: string, _stream: ReadableStream, _opts: PutOptions): Promise<PutResult> {
    throw new Error("not implemented");
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    const content = this.files[key];
    if (content === undefined) throw new Error(`missing storage key ${key}`);
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }
  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {}
}

class TrackingMemoryStorage extends MemoryStorage {
  readonly getKeys: string[] = [];
  activeGets = 0;
  maxActiveGets = 0;

  constructor(
    files: Record<string, string | Uint8Array>,
    private readonly getDelayMs = 0,
  ) {
    super(files);
  }

  override async getStream(key: string, range?: Range): Promise<ReadableStream> {
    this.getKeys.push(key);
    this.activeGets += 1;
    this.maxActiveGets = Math.max(this.maxActiveGets, this.activeGets);
    try {
      if (this.getDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.getDelayMs));
      return await super.getStream(key, range);
    } finally {
      this.activeGets -= 1;
    }
  }
}

function isProjectFileSeedQuery(sql: string): boolean {
  return sql.includes("FROM project_files") && sql.includes("checksum_sha256");
}

/**
 * The fakes return every row for any listing query; this applies the
 * listing's priority split ($2) so the priority read and the newest-first pages
 * each see only their own rows, as the database would.
 */
function honorSeedListingParams(pool: FakePool): PgPool {
  return {
    query: async <T>(sql: string, params?: unknown[]) => {
      const result = await pool.query<T>(sql);
      if (!isProjectFileSeedQuery(sql)) return result;
      const priority = new Set((params?.[1] as string[] | undefined) ?? []);
      const priorityRead = !sql.includes("NOT (pf.id = ANY");
      return rows(result.rows.filter((row) => priority.has((row as { id: string }).id) === priorityRead));
    },
  } as unknown as PgPool;
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
