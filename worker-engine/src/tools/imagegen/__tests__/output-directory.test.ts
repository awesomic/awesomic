import { describe, expect, spyOn, test } from "bun:test";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIgnoredWorkspacePath } from "../../../agent/workspace.ts";
import { shouldSyncWorkspaceFile } from "../../../agent/workspace-sync.ts";
import { saveImage } from "../image-storage.ts";
import * as outputDirectory from "../output-directory.ts";
import {
  DEFAULT_IMAGE_OUTPUT_DIR,
  InvalidImageOutputDirectoryError,
  invalidImageOutputDirectoryToolPayload,
  OUTPUT_DIRECTORY_DENIED_PREFIXES,
  prepareImageOutputStorage,
  validateImageOutputDirectory,
} from "../output-directory.ts";

describe("image output directory", () => {
  test("pins the segment-aware denied leading prefixes", () => {
    expect(OUTPUT_DIRECTORY_DENIED_PREFIXES).toEqual([["node_modules"], ["artifacts", "deploys"]]);
  });

  test("keeps image output placement separate from ordinary project sync", () => {
    const [nodeModules, deployArtifacts] = OUTPUT_DIRECTORY_DENIED_PREFIXES;
    const syncDecision = (segments: readonly string[]) =>
      shouldSyncWorkspaceFile({
        path: `${segments.join("/")}/generated/image.png`,
        size: 1,
        mimeType: "image/png",
      });

    expect(isIgnoredWorkspacePath(`${nodeModules.join("/")}/generated/image.png`)).toBe(false);
    expect(syncDecision(nodeModules)).toEqual({ ok: true });
    expect(syncDecision(["references"])).toEqual({ ok: true });
    expect(syncDecision(["imports"])).toEqual({ ok: true });
    expect(syncDecision(deployArtifacts)).toEqual({ ok: true });
  });

  test("keeps the legacy root images directory as the default", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-default-"));
    try {
      const config = await prepareImageOutputStorage(undefined, workspace);
      const workspaceRealPath = await realpath(workspace);

      expect(DEFAULT_IMAGE_OUTPUT_DIR).toBe("images");
      expect(config).toEqual({
        storageDir: join(workspaceRealPath, "images"),
        baseUrl: "images",
        workspaceRoot: workspaceRealPath,
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("creates a Unicode bundle directory with spaces and returns a workspace-relative base URL", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-bundle-"));
    try {
      const outputDir = "Кампанія Q3/Creative Deck/images";
      const config = await prepareImageOutputStorage(outputDir, workspace);
      const workspaceRealPath = await realpath(workspace);

      expect(config).toEqual({
        storageDir: join(workspaceRealPath, "Кампанія Q3", "Creative Deck", "images"),
        baseUrl: outputDir,
        workspaceRoot: workspaceRealPath,
      });
      expect(await access(config.storageDir)).toBeNull();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("defaults a trimmed-empty output directory and trims surrounding whitespace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-trimmed-empty-"));
    try {
      const defaultConfig = await prepareImageOutputStorage("   ", workspace);
      const requestedDir = "  src/cafe\u0301 images  ";
      const canonicalDir = requestedDir.trim();
      const canonicalConfig = await prepareImageOutputStorage(requestedDir, workspace);

      expect(defaultConfig.baseUrl).toBe("images");
      expect(canonicalConfig.baseUrl).toBe(canonicalDir);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("accepts a task-workspace symlink while anchoring storage to its real path", async () => {
    const root = await mkdtemp(join(tmpdir(), "image-output-workspace-link-"));
    try {
      const workspace = join(root, "workspace");
      const workspaceLink = join(root, "workspace-link");
      await mkdir(workspace);
      await symlink(workspace, workspaceLink);

      const config = await prepareImageOutputStorage("decks/q3/images", workspaceLink);
      const workspaceRealPath = await realpath(workspace);

      expect(config).toEqual({
        storageDir: join(workspaceRealPath, "decks", "q3", "images"),
        baseUrl: "decks/q3/images",
        workspaceRoot: workspaceRealPath,
      });
      await expect(saveImage("data:image/png;base64,aW1hZ2UtYnl0ZXM=", config)).resolves.toMatchObject({
        url: expect.stringMatching(/^decks\/q3\/images\/img-/),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("accepts general contained directories and uses segment-aware deny matching", () => {
    for (const outputDir of [
      "src/assets/img",
      "public/media",
      "Imports Photos/generated",
      "my-artifacts/deploys",
      "artifacts/previews",
      "Кампанія Q3/Creative Deck/images",
    ]) {
      expect(validateImageOutputDirectory(outputDir)).toBe(outputDir);
    }
  });

  test("rejects unsafe lexical paths and case-folded denied leading segments", () => {
    for (const outputDir of [
      "",
      "   ",
      "src/\0/assets",
      "/tmp/assets",
      "../workspace-secret",
      "src/../workspace-secret",
      "C:\\tmp\\assets",
      "src\\assets",
      "src//assets",
      "src/./assets",
      "src/.private/assets",
      "src/%2e%2e/assets",
      "src/%2Fassets",
      "src/assets%23draft",
      "src/100%/assets",
      "Node_Modules/generated",
      "ARTIFACTS/DEPLOYS/generated",
    ]) {
      expect(() => validateImageOutputDirectory(outputDir)).toThrow(InvalidImageOutputDirectoryError);
    }
  });

  test("a trailing slash names the same folder, as the tools' own `images/` and `videos/` do", async () => {
    // A chat on 10.11: generate_image and edit_image refused output_dir with "must not use empty, dot,
    // traversal, or denied leading path segments", while their own listing names the defaults `images/`.
    const workspace = await mkdtemp(join(tmpdir(), "image-output-trailing-slash-"));
    try {
      expect(validateImageOutputDirectory("images/")).toBe("images");
      expect(validateImageOutputDirectory(" public/media/ ")).toBe("public/media");
      expect(validateImageOutputDirectory("images /")).toBe("images");
      expect((await prepareImageOutputStorage("videos/", workspace)).baseUrl).toBe("videos");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("each refusal says what is wrong and what to send instead", () => {
    const recovery =
      "Send a folder path relative to the workspace root, such as `images` or `src/assets/img`, or leave output_dir out to use the tool's default folder.";
    const refusals: Array<[string, string]> = [
      ["   ", "output_dir is empty"],
      ["src\\assets", "output_dir must use `/` between folders, with no `\\`, `%` or control characters"],
      ["/tmp/assets", "output_dir must be relative to the workspace root, not an absolute path"],
      [".", "output_dir cannot be the workspace root itself"],
      ["./", "output_dir cannot be the workspace root itself"],
      ["src//assets", "output_dir has an empty folder name (a doubled `/`)"],
      ["images//", "output_dir has an empty folder name (a doubled `/`)"],
      ["./images", "output_dir cannot contain `.` or `..` folders"],
      ["src/../secret", "output_dir cannot contain `.` or `..` folders"],
      [".studio/images", "output_dir cannot use a hidden folder whose name starts with `.`"],
      ["Node_Modules/generated", "output_dir cannot be inside `node_modules` or `artifacts/deploys`"],
    ];
    for (const [outputDir, problem] of refusals) {
      expect(() => validateImageOutputDirectory(outputDir)).toThrow(`${problem}. ${recovery}`);
    }
    for (const example of recovery.match(/`[^`]+`/g) ?? []) {
      expect(validateImageOutputDirectory(example.slice(1, -1))).toBe(example.slice(1, -1));
    }
  });

  test("returns a structured error payload for agent-visible failures", () => {
    const error = new InvalidImageOutputDirectoryError("invalid_path", "invalid output");
    expect(invalidImageOutputDirectoryToolPayload(error)).toEqual({
      error: "invalid output",
      error_kind: "invalid_image_output_directory",
      reason: "invalid_path",
    });
  });

  test("canonicalizes an allowed in-workspace symlink directory to its real workspace-relative path", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-contained-symlink-"));
    try {
      await mkdir(join(workspace, "public", "assets"), { recursive: true });
      await mkdir(join(workspace, "src"), { recursive: true });
      await symlink(join(workspace, "public", "assets"), join(workspace, "src", "assets"));

      const config = await prepareImageOutputStorage("src/assets/img", workspace);
      const workspaceRealPath = await realpath(workspace);

      expect(config).toEqual({
        storageDir: join(workspaceRealPath, "public", "assets", "img"),
        baseUrl: "public/assets/img",
        workspaceRoot: workspaceRealPath,
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("rejects an output directory symlink that resolves outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "image-output-symlink-"));
    try {
      const workspace = join(root, "workspace");
      const outside = join(root, "workspace-secret");
      await mkdir(workspace);
      await mkdir(outside);
      await symlink(outside, join(workspace, "decks"));

      await expect(prepareImageOutputStorage("decks/q3/images", workspace)).rejects.toMatchObject({
        kind: "invalid_image_output_directory",
        reason: "outside_workspace",
      });
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a symlink into a denied in-workspace prefix without creating directories", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-denied-symlink-"));
    try {
      await mkdir(join(workspace, "node_modules"));
      await mkdir(join(workspace, "src"));
      await symlink(join(workspace, "node_modules"), join(workspace, "src", "assets"));

      await expect(prepareImageOutputStorage("src/assets/generated", workspace)).rejects.toMatchObject({
        kind: "invalid_image_output_directory",
        reason: "invalid_path",
      });
      expect(await readdir(join(workspace, "node_modules"))).toEqual([]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("rejects an existing non-directory path component", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-file-"));
    try {
      await writeFile(join(workspace, "decks"), "not a directory");

      await expect(prepareImageOutputStorage("decks/q3/images", workspace)).rejects.toMatchObject({
        kind: "invalid_image_output_directory",
        reason: "not_a_directory",
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("revalidates prepared output immediately before writing generated bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "image-output-swap-"));
    try {
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await mkdir(workspace);
      await mkdir(outside);
      const config = await prepareImageOutputStorage("decks/q3/images", workspace);
      await rm(join(workspace, "decks", "q3", "images"), { recursive: true });
      await symlink(outside, join(workspace, "decks", "q3", "images"));

      await expect(saveImage("data:image/png;base64,aW1hZ2UtYnl0ZXM=", config)).rejects.toMatchObject({
        kind: "invalid_image_output_directory",
        reason: "symlink_component",
      });
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("cannot redirect generated bytes by swapping the output pathname after write validation", async () => {
    const root = await mkdtemp(join(tmpdir(), "image-output-write-race-"));
    const originalVerify = outputDirectory.verifyPreparedImageOutputStorage;
    try {
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await mkdir(workspace);
      await mkdir(join(outside, "images"), { recursive: true });
      const config = await prepareImageOutputStorage("decks/q3/images", workspace);
      const outputParent = join(workspace, "decks", "q3");
      const retainedParent = join(workspace, "decks", "q3-original");

      const verifySpy = spyOn(outputDirectory, "verifyPreparedImageOutputStorage").mockImplementation(
        async (preparedConfig) => {
          const verifiedDirectory = await originalVerify(preparedConfig);
          await rename(outputParent, retainedParent);
          await symlink(outside, outputParent);
          return verifiedDirectory;
        },
      );

      try {
        await expect(saveImage("data:image/png;base64,aW1hZ2UtYnl0ZXM=", config)).rejects.toThrow(
          "Anchored image write failed",
        );
      } finally {
        verifySpy.mockRestore();
      }

      expect(await readdir(join(outside, "images"))).toEqual([]);
      expect(await readdir(join(retainedParent, "images"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps writing through the directory anchor after its pathname is replaced", async () => {
    const root = await mkdtemp(join(tmpdir(), "image-output-anchored-write-"));
    try {
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      await mkdir(workspace);
      await mkdir(join(outside, "images"), { recursive: true });
      const config = await prepareImageOutputStorage("decks/q3/images", workspace);
      const outputParent = join(workspace, "decks", "q3");
      const retainedParent = join(workspace, "decks", "q3-original");

      await expect(
        saveImage("data:image/png;base64,aW1hZ2UtYnl0ZXM=", config, {
          afterDirectoryAnchored: async () => {
            await rename(outputParent, retainedParent);
            await symlink(outside, outputParent);
          },
        }),
      ).resolves.toBeDefined();

      expect(await readdir(join(outside, "images"))).toEqual([]);
      const retainedOutput = join(retainedParent, "images");
      const storedFiles = await readdir(retainedOutput);
      expect(storedFiles).toHaveLength(1);
      expect(await readFile(join(retainedOutput, storedFiles[0] ?? ""))).toEqual(Buffer.from("image-bytes"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps descriptor-relative file creation exclusive on collisions", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-exclusive-"));
    const nowSpy = spyOn(Date, "now").mockReturnValue(0);
    const randomSpy = spyOn(Math, "random").mockReturnValue(0);
    try {
      const config = await prepareImageOutputStorage(undefined, workspace);
      const existingFile = join(config.storageDir, "img-0-.png");
      await writeFile(existingFile, "existing");

      await expect(saveImage("data:image/png;base64,aW1hZ2UtYnl0ZXM=", config)).rejects.toMatchObject({
        code: "EEXIST",
        path: "img-0-.png",
        syscall: "openat",
      });
      expect(await readFile(existingFile, "utf8")).toBe("existing");
    } finally {
      nowSpy.mockRestore();
      randomSpy.mockRestore();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("deduplicates descriptive basenames through the anchored exclusive writer", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "image-output-basename-collision-"));
    try {
      const config = await prepareImageOutputStorage(undefined, workspace);
      const existingFile = join(config.storageDir, "campaign-hero.png");
      await writeFile(existingFile, "existing");

      const saved = await saveImage("data:image/png;base64,aW1hZ2UtYnl0ZXM=", config, {
        basename: "Campaign Hero",
      });

      expect(saved.id).toBe("campaign-hero-2");
      expect(saved.path).toBe(join(config.storageDir, "campaign-hero-2.png"));
      expect(await readFile(existingFile, "utf8")).toBe("existing");
      expect(await readFile(saved.path)).toEqual(Buffer.from("image-bytes"));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
