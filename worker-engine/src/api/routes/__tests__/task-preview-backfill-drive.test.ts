import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProjectTreeFiles } from "@/project-files/__tests__/fake-project-tree-files.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { resolveTaskPreviewSource } from "../task-preview-backfill";

const PROJECT = "12121212-1212-4212-8212-121212121212";
const SESSION = "00000000-0000-4000-8000-000000000124";
const roots: string[] = [];

afterEach(async () => {
  configureDriveWriteThrough(null);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** The host project folder as an old Drive project has it: a frozen phase-1 copy. */
async function staleHostFolder(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "preview-drive-"));
  roots.push(root);
  const cwd = join(root, "projects", PROJECT);
  await mkdir(cwd, { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(cwd, path), text);
  return cwd;
}

function onDrive() {
  configureDriveWriteThrough({
    access: createFakeProjectDriveAccess({ bootstrapped: true }).access,
    isProjectOnDrive: async (projectId) => projectId === PROJECT,
    holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
    refreshMirror: async () => {},
    proxyOrigin: "https://worker.somic.test",
  });
}

describe("a Drive project's chat card preview", () => {
  test("reads the page from Files, never the frozen host copy", async () => {
    onDrive();
    const cwd = await staleHostFolder({ "index.html": "<main>old host copy</main>", "old.html": "<p>gone</p>" });
    const files = fakeProjectTreeFiles(PROJECT, { "index.html": "<main>drive</main>" }, (sql) =>
      sql.includes("FROM agent_sessions")
        ? { rows: [{ id: SESSION, cwd_path: cwd, project_id: PROJECT, previous_source_path: null }] }
        : null,
    );

    const source = await resolveTaskPreviewSource(files.pool as never, files.storage as never, {
      id: "00000000-0000-4000-8000-000000000123",
      agent_session: { id: SESSION },
      preview_captured_at: null,
      preview_status: null,
      preview_source: null,
      preview_source_content_hash: null,
      preview_checked_at: null,
      last_activity_at: new Date(),
    });

    if (!source || "deleted" in source || "unrenderable" in source) throw new Error("expected a capture source");
    expect(source.preferredPath).toBe("index.html");
    expect(source.artifacts.map((artifact) => artifact.path)).not.toContain("old.html");
    expect(source.treeInFiles).toBe(true);
    expect((await source.readDurableFile?.("index.html"))?.bytes.toString()).toBe("<main>drive</main>");
  });
});
