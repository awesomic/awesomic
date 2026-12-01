import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE } from "../workspace-project-rollout-profile.ts";
import {
  DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS,
  snapshotWorkspaceRolloutDirectory,
} from "../workspace-project-rollout-snapshot.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("workspace project rollout legacy snapshot profiles", () => {
  test("the opt-in profile prunes canonical ignored trees before entry and byte accounting", async () => {
    const root = await mkdtemp(join(tmpdir(), "rollout-profile-snapshot-"));
    roots.push(root);
    for (const directory of ["node_modules/pkg", ".git/objects", ".cache/build", ".hidden/nested"]) {
      await mkdir(join(root, directory), { recursive: true });
      await writeFile(join(root, directory, "ignored.bin"), Buffer.alloc(32));
    }
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/index.ts"), "export {};\n");

    const snapshot = snapshotWorkspaceRolloutDirectory(
      root,
      { ...DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS, maxEntries: 2, maxTotalBytes: 16 },
      FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );

    expect(snapshot.entries.map((entry) => entry.relativePath)).toEqual(["src", "src/index.ts"]);
    expect(snapshot.totalBytes).toBe(Buffer.byteLength("export {};\n"));
  });

  test("the opt-in profile excludes legacy secret-shaped files while retaining safe project files", async () => {
    const root = await mkdtemp(join(tmpdir(), "rollout-profile-secrets-"));
    roots.push(root);
    const secretPaths = [
      ".env",
      "nested/.env.local",
      "config/Production.ENV",
      ".npmrc",
      "python/.pypirc",
      "ssh/id_rsa",
      "ssh/ID_DSA",
      "ssh/id_ecdsa",
      "ssh/id_ed25519",
      "auth/credentials.json",
      "auth/Credential.YAML",
      "auth/secrets.yml",
      "auth/Secret.TXT",
      "certs/client.pem",
      "certs/client.key",
      "certs/client.p12",
      "certs/client.pfx",
      "certs/client.crt",
      "certs/client.cer",
    ];
    for (const path of secretPaths) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), "fixture-value\n");
    }
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/index.ts"), "export {};\n");

    const snapshot = snapshotWorkspaceRolloutDirectory(
      root,
      DEFAULT_WORKSPACE_ROLLOUT_SNAPSHOT_LIMITS,
      FINAL14_LARGE_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    );
    const retainedFiles = snapshot.entries.flatMap((entry) => (entry.entryKind === "file" ? [entry.relativePath] : []));

    expect(retainedFiles).toEqual(["src/index.ts"]);
    for (const path of secretPaths) expect(retainedFiles).not.toContain(path);
  });

  test("omitting a profile retains historical node_modules inclusion", async () => {
    const root = await mkdtemp(join(tmpdir(), "rollout-default-snapshot-"));
    roots.push(root);
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await writeFile(join(root, "node_modules/pkg/index.js"), "module.exports = 1;");

    expect(snapshotWorkspaceRolloutDirectory(root).entries.map((entry) => entry.relativePath)).toEqual([
      "node_modules",
      "node_modules/pkg",
      "node_modules/pkg/index.js",
    ]);
  });
});
