import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importGalleryTaskWorkspace, importGalleryWorkspace } from "./gallery-workspace-import.ts";

describe("importGalleryTaskWorkspace", () => {
  test("adopts its own completed publication after a pre-commit crash", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-task-import-replay-"));
    const source = join(root, "source");
    const artifacts = join(root, "artifacts");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "index.html"), "new design");

    try {
      await importGalleryTaskWorkspace(source, artifacts, "task-1");
      await importGalleryTaskWorkspace(source, artifacts, "task-1");
      expect(await readFile(join(artifacts, "task-1", "index.html"), "utf8")).toBe("new design");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("recovers an interrupted legacy receipt write", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-task-import-truncated-receipt-"));
    const source = join(root, "source");
    const artifacts = join(root, "artifacts");
    const receiptRoot = join(artifacts, ".gallery-clone-receipts");
    await mkdir(source, { recursive: true });
    await mkdir(receiptRoot, { recursive: true });
    await writeFile(join(source, "index.html"), "new design");
    await writeFile(join(receiptRoot, "task-1.json"), "{truncated");

    try {
      await importGalleryTaskWorkspace(source, artifacts, "task-1");
      expect(await readFile(join(artifacts, "task-1", "index.html"), "utf8")).toBe("new design");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails closed without changing an unrelated existing task namespace", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-task-import-collision-"));
    const source = join(root, "source");
    const artifacts = join(root, "artifacts");
    const target = join(artifacts, "task-1");
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(source, "index.html"), "new design");
    await writeFile(join(target, "index.html"), "unrelated user data");

    try {
      await expect(importGalleryTaskWorkspace(source, artifacts, "task-1")).rejects.toThrow();
      expect(await readFile(join(target, "index.html"), "utf8")).toBe("unrelated user data");
      expect((await readdir(artifacts)).filter((name) => name.startsWith(".gallery"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("importGalleryWorkspace", () => {
  test("publishes a complete task namespace without changing project siblings", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-import-"));
    const source = join(root, "source");
    const project = join(root, "projects", "project-1");
    await mkdir(source, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(source, "index.html"), "new design");
    await writeFile(join(project, "index.html"), "existing project");

    try {
      const sourcePath = await importGalleryWorkspace(source, project, "task-1");
      expect(await importGalleryWorkspace(source, project, "task-1")).toBe(sourcePath);
      expect(sourcePath).toBe("trend-task-1");
      expect(await readFile(join(project, "index.html"), "utf8")).toBe("existing project");
      expect(await readFile(join(project, sourcePath, "index.html"), "utf8")).toBe("new design");
      expect((await readdir(join(root, "projects"))).filter((name) => name.startsWith(".gallery"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails closed when the task namespace already exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "gallery-import-collision-"));
    const source = join(root, "source");
    const project = join(root, "projects", "project-1");
    const target = join(project, "trend-task-1");
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(source, "index.html"), "new design");
    await writeFile(join(target, "index.html"), "concurrent design");

    try {
      await expect(importGalleryWorkspace(source, project, "task-1")).rejects.toThrow();
      expect(await readFile(join(target, "index.html"), "utf8")).toBe("concurrent design");
      expect((await readdir(join(root, "projects"))).filter((name) => name.startsWith(".gallery"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
