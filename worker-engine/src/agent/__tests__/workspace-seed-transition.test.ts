import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLegacyOwnedWorkspaceSeeds } from "../workspace-seed.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("legacy workspace seed transition", () => {
  test("moves only digest-proven platform seeds and preserves user files", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-seed-transition-"));
    roots.push(root);
    const ownedPath = "references/project-files/file-id-brand.md";
    const userPath = "references/ads/user-created.md";
    const importPath = "imports/import-id/src/app.ts";
    await mkdir(join(root, "references/project-files"), { recursive: true });
    await mkdir(join(root, "references/ads"), { recursive: true });
    await mkdir(join(root, "imports/import-id/src"), { recursive: true });
    await writeFile(join(root, ownedPath), "owned project seed");
    await writeFile(join(root, userPath), "user file");
    await writeFile(join(root, importPath), "owned import seed");
    await writeFile(
      join(root, "workspace-seed.json"),
      JSON.stringify({
        files: [
          manifestEntry(ownedPath, "project_files:file-id", "owned project seed"),
          manifestEntry(userPath, "agent_write", "user file"),
          manifestEntry(importPath, "imports:import-id", "owned import seed"),
        ],
      }),
    );

    await expect(migrateLegacyOwnedWorkspaceSeeds(root)).resolves.toEqual([ownedPath, importPath]);
    await expect(readFile(join(root, ".studio/refs/project-files/file-id-brand.md"), "utf8")).resolves.toBe(
      "owned project seed",
    );
    await expect(readFile(join(root, ".studio/refs/imports/import-id/src/app.ts"), "utf8")).resolves.toBe(
      "owned import seed",
    );
    await expect(readFile(join(root, userPath), "utf8")).resolves.toBe("user file");
    expect(await Bun.file(join(root, ownedPath)).exists()).toBe(false);
    expect(await Bun.file(join(root, importPath)).exists()).toBe(false);
  });

  test("leaves a changed legacy seed untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-seed-transition-changed-"));
    roots.push(root);
    const path = "references/references/brief.md";
    await mkdir(join(root, "references/references"), { recursive: true });
    await writeFile(join(root, path), "user changed this");
    await writeFile(
      join(root, "workspace-seed.json"),
      JSON.stringify({ files: [manifestEntry(path, "project_files:file-id", "old platform bytes")] }),
    );

    await expect(migrateLegacyOwnedWorkspaceSeeds(root)).resolves.toEqual([]);
    await expect(readFile(join(root, path), "utf8")).resolves.toBe("user changed this");
    expect(await Bun.file(join(root, ".studio/refs/references/brief.md")).exists()).toBe(false);
  });

  test("never replaces a conflicting internal seed and retries a completed copy safely", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-seed-transition-conflict-"));
    roots.push(root);
    const conflictedPath = "references/project-files/conflicted.md";
    const retryPath = "references/generated-artifacts/retry.html";
    await mkdir(join(root, "references/project-files"), { recursive: true });
    await mkdir(join(root, "references/generated-artifacts"), { recursive: true });
    await mkdir(join(root, ".studio/refs/project-files"), { recursive: true });
    await mkdir(join(root, ".studio/refs/generated-artifacts"), { recursive: true });
    await writeFile(join(root, conflictedPath), "legacy platform bytes");
    await writeFile(join(root, retryPath), "already copied bytes");
    await writeFile(join(root, ".studio/refs/project-files/conflicted.md"), "new internal bytes");
    await writeFile(join(root, ".studio/refs/generated-artifacts/retry.html"), "already copied bytes");
    await writeFile(
      join(root, "workspace-seed.json"),
      JSON.stringify({
        files: [
          manifestEntry(conflictedPath, "project_files:conflicted", "legacy platform bytes"),
          manifestEntry(retryPath, "project_files:retry", "already copied bytes"),
        ],
      }),
    );

    await expect(migrateLegacyOwnedWorkspaceSeeds(root)).resolves.toEqual([retryPath]);
    await expect(readFile(join(root, conflictedPath), "utf8")).resolves.toBe("legacy platform bytes");
    await expect(readFile(join(root, ".studio/refs/project-files/conflicted.md"), "utf8")).resolves.toBe(
      "new internal bytes",
    );
    expect(await Bun.file(join(root, retryPath)).exists()).toBe(false);
  });

  test("preserves a concurrent replacement made after the target copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-seed-transition-race-"));
    roots.push(root);
    const path = "references/project-files/race.md";
    await mkdir(join(root, "references/project-files"), { recursive: true });
    await writeFile(join(root, path), "owned seed");
    await writeFile(
      join(root, "workspace-seed.json"),
      JSON.stringify({ files: [manifestEntry(path, "project_files:race", "owned seed")] }),
    );

    await expect(
      migrateLegacyOwnedWorkspaceSeeds(root, undefined, null, {
        beforeRemoveForTest: async () => {
          await writeFile(join(root, path), "concurrent user bytes");
        },
      }),
    ).resolves.toEqual([]);
    await expect(readFile(join(root, path), "utf8")).resolves.toBe("concurrent user bytes");
    await expect(readFile(join(root, ".studio/refs/project-files/race.md"), "utf8")).resolves.toBe("owned seed");
  });
});

function manifestEntry(path: string, source: string, content: string) {
  return {
    path,
    source,
    size: Buffer.byteLength(content),
    checksumSha256: createHash("sha256").update(content).digest("hex"),
  };
}
