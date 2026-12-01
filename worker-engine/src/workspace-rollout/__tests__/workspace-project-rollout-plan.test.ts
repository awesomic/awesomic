import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../workspace-project-files-projection.ts";
import { assertWorkspaceRolloutOperationScanBounds } from "../workspace-project-rollout-apply.ts";
import type { WorkspaceProjectRolloutAuthority } from "../workspace-project-rollout-dry-run.ts";
import {
  planWorkspaceProjectRollout,
  WORKSPACE_ROLLOUT_LEGACY_RENAME_MAX_NUMERIC_SUFFIX,
} from "../workspace-project-rollout-plan.ts";
import {
  DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
  FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
} from "../workspace-project-rollout-profile.ts";
import type { WorkspaceRolloutDirectorySnapshot } from "../workspace-project-rollout-snapshot.ts";
import { snapshotWorkspaceRolloutDirectory } from "../workspace-project-rollout-snapshot.ts";

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const TASK_A = "00000000-0000-4000-8000-000000000002";
const TASK_B = "00000000-0000-4000-8000-000000000003";
const TASK_C = "00000000-0000-4000-8000-000000000004";
/** Fixed so the pinned-fingerprint test is not perturbed by a random source id. */
const PROJECT_FILE_ID = "00000000-0000-4000-8000-00000000000a";

describe("workspace project rollout exact plan", () => {
  test("merges Files and retained legacy sources with deterministic root index policy", () => {
    const plan = planWorkspaceProjectRollout({
      authority: authority(),
      projectEntries: [
        {
          entryKind: "directory",
          sourceKind: "project_folder",
          sourceId: TASK_A,
          sourceRelativePath: "Docs",
          destinationRelativePath: "Docs",
          mode: 0o700,
        },
        {
          entryKind: "file",
          sourceKind: "project_file",
          sourceId: TASK_B,
          sourceRelativePath: "Docs/empty",
          destinationRelativePath: "Docs/empty",
          mode: 0o600,
          source: { kind: "stored", storagePath: "unused" },
          sha256: sha256(""),
          sizeBytes: 0,
        },
      ],
      legacySources: [
        { taskId: TASK_B, snapshot: snapshot([file("index.html", "b"), file("z.txt", "z")]) },
        { taskId: TASK_A, snapshot: snapshot([file("index.html", "a"), directory("Empty")]) },
      ],
      target: snapshot([directory("Existing")]),
    });
    expect(plan.status).toBe("ready");
    expect(plan.entries.map((entry) => entry.destinationRelativePath)).toEqual([
      "Docs",
      "Docs/empty",
      "Empty",
      `chat-${TASK_B}-index.html`,
      "index.html",
      "z.txt",
    ]);
    expect(plan.summary.renamedRootIndexes).toBe(1);
    expect(plan.review.renames).toEqual([
      {
        sourceKind: "legacy_task",
        sourceId: TASK_B,
        sourceRelativePath: "index.html",
        destinationRelativePath: `chat-${TASK_B}-index.html`,
      },
    ]);
    expect(plan.entries.find((entry) => entry.destinationRelativePath === "index.html")?.sourceId).toBe(TASK_A);
  });

  test("blocks target, file-directory, and Unicode case collisions; disambiguates a plain multiple-source collision by rename", () => {
    const targetCollision = planWorkspaceProjectRollout({
      authority: authority([TASK_A]),
      projectEntries: [projectFile("occupied", "x")],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([]) }],
      target: snapshot([file("occupied", "old")]),
    });
    expect(targetCollision.blockers).toContainEqual({ code: "TARGET_OCCUPIED", count: 1 });
    expect(targetCollision.review.renames).toEqual([]);

    const collisions = planWorkspaceProjectRollout({
      authority: authority(),
      projectEntries: [projectFile("same", "x"), projectFile("folder", "x"), projectFile("É.txt", "x")],
      legacySources: [
        { taskId: TASK_A, snapshot: snapshot([file("same", "a"), file("folder/child", "b")]) },
        { taskId: TASK_B, snapshot: snapshot([file("é.TXT", "c")]) },
      ],
      target: snapshot([]),
    });
    expect(collisions.status).toBe("blocked");
    expect(collisions.blockers.map((blocker) => blocker.code)).toEqual(["CASE_COLLISION", "FILE_DIRECTORY_COLLISION"]);
    expect(collisions.review.collisions).toHaveLength(2);
    expect(
      collisions.review.collisions.every((collision) => collision.existing.sourceId && collision.incoming.sourceId),
    ).toBe(true);
    // "same" no longer blocks: it collides with a different-content project file, so it is
    // renamed to the deterministic chat-slug candidate instead of raising MULTIPLE_SOURCES.
    expect(collisions.review.renames).toEqual([
      {
        sourceKind: "legacy_task",
        sourceId: TASK_A,
        sourceRelativePath: "same",
        destinationRelativePath: `chat-${TASK_A}-same`,
      },
    ]);
    expect(collisions.entries).toContainEqual(
      expect.objectContaining({
        sourceKind: "legacy_task",
        sourceId: TASK_A,
        sourceRelativePath: "same",
        destinationRelativePath: `chat-${TASK_A}-same`,
      }),
    );
    expect(collisions.entries.find((entry) => entry.destinationRelativePath === "same")?.sourceKind).toBe(
      "project_file",
    );
  });

  test("pins exact fingerprints against the pre-streaming buffered projection for a fixed input", () => {
    // The projection entry stopped carrying `bytes` and now carries a `source`
    // descriptor instead (streamed rollout file bytes PR). sourceFingerprintEntry
    // never read `bytes`, so an enabled project's durable planFingerprint must
    // resume unchanged. These exact hex values were captured from the
    // unmodified pre-streaming plan/projection on `origin/dev` for this same
    // logical input (folder "nested" + file "proof.txt" == sha256("proof")).
    const TASK = "00000000-0000-4000-8000-000000000002";
    const projectFolder = {
      entryKind: "directory" as const,
      sourceKind: "project_folder" as const,
      sourceId: "00000000-0000-4000-8000-0000000000aa",
      sourceRelativePath: "nested",
      destinationRelativePath: "nested",
      mode: 0o700,
    };
    const projectFile = {
      entryKind: "file" as const,
      sourceKind: "project_file" as const,
      sourceId: "00000000-0000-4000-8000-0000000000bb",
      sourceRelativePath: "proof.txt",
      destinationRelativePath: "proof.txt",
      mode: 0o600,
      source: { kind: "stored" as const, storagePath: "proof.txt" },
      sha256: sha256("proof"),
      sizeBytes: 5,
    };
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK]),
      projectEntries: [projectFolder, projectFile],
      legacySources: [{ taskId: TASK, snapshot: snapshot([]) }],
      target: snapshot([]),
    });
    expect(plan.sourceFingerprint).toBe("24cf742daad9f03f40b23daf67f1c3ea036b8dfff9f84600f540ad15dd9dba84");
    expect(plan.planFingerprint).toBe("992c1edb228341dde8c3f1409cd83fd2c4f1036da193c9e461a4c65f8913e650");
    expect(plan.manifestFingerprint).toBe("afb7cc0ed2fc3c7df455cf20666340f09c83b092864e8c7511e6ab44fd623324");
  });

  test("an explicit default profile preserves the historical plan shape and exact fingerprints", () => {
    const input = {
      authority: authority([TASK_A, TASK_B]),
      projectEntries: [projectFileWithId("proof.txt", "proof", PROJECT_FILE_ID)],
      legacySources: [
        { taskId: TASK_A, snapshot: snapshot([file("index.html", "a")]) },
        { taskId: TASK_B, snapshot: snapshot([file("index.html", "b")]) },
      ],
      target: snapshot([]),
    };
    const historical = planWorkspaceProjectRollout(input);
    const explicit = planWorkspaceProjectRollout({ ...input, profile: DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE });

    expect(explicit).toEqual(historical);
    expect(explicit.review).not.toHaveProperty("dedupes");
    expect(explicit.summary).not.toHaveProperty("dedupedLegacyFileCount");
  });

  test("the Default profile namespaces chats and deterministically audits exact duplicate suppression", () => {
    const input = {
      authority: authority([TASK_A, TASK_B]),
      projectEntries: [],
      legacySources: [
        { taskId: TASK_A, snapshot: snapshot([directory("docs"), file("docs/report.md", "same")]) },
        { taskId: TASK_B, snapshot: snapshot([directory("docs"), file("docs/report.md", "same")]) },
      ],
      target: snapshot([]),
      profile: FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    };
    const first = planWorkspaceProjectRollout(input);
    const reordered = planWorkspaceProjectRollout({
      ...input,
      authority: { ...input.authority, tasks: [...input.authority.tasks].reverse() },
      legacySources: [...input.legacySources].reverse(),
    });

    expect(first.status).toBe("ready");
    expect(first.entries.map((entry) => entry.destinationRelativePath)).toEqual([
      "legacy",
      `legacy/chat-${TASK_A}`,
      `legacy/chat-${TASK_A}/docs`,
      `legacy/chat-${TASK_A}/docs/report.md`,
      `legacy/chat-${TASK_B}`,
      `legacy/chat-${TASK_B}/docs`,
    ]);
    expect(first.review.renames).toEqual([]);
    expect(first.review.dedupes).toEqual([
      {
        sourceKind: "legacy_task",
        sourceId: TASK_B,
        sourceRelativePath: "docs/report.md",
        retainedSourceId: TASK_A,
        retainedSourceRelativePath: "docs/report.md",
        retainedDestinationRelativePath: `legacy/chat-${TASK_A}/docs/report.md`,
        sha256: sha256("same"),
        sizeBytes: 4,
        mode: 0o600,
      },
    ]);
    expect(first.summary.dedupedLegacyFileCount).toBe(1);
    expect(reordered.entries).toEqual(first.entries);
    expect(reordered.review.dedupes).toEqual(first.review.dedupes);
    expect(reordered.planFingerprint).toBe(first.planFingerprint);
  });

  test("the opt-in dedupe never merges different paths, bytes, or executable modes", () => {
    const executable = { ...file("same.txt", "same"), mode: 0o755 };
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A, TASK_B, TASK_C]),
      projectEntries: [],
      legacySources: [
        {
          taskId: TASK_A,
          snapshot: snapshot([file("same.txt", "same"), file("other.txt", "same")]),
        },
        {
          taskId: TASK_B,
          snapshot: snapshot([file("same.txt", "different")]),
        },
        { taskId: TASK_C, snapshot: snapshot([executable]) },
      ],
      target: snapshot([]),
      profile: FINAL14_DEFAULT_WORKSPACE_PROJECT_ROLLOUT_PROFILE,
    });

    expect(plan.review.dedupes).toEqual([]);
    expect(plan.entries.filter((entry) => entry.entryKind === "file")).toHaveLength(4);
    expect(plan.entries.map((entry) => entry.destinationRelativePath)).toContain(`legacy/chat-${TASK_A}/other.txt`);
    expect(plan.entries.map((entry) => entry.destinationRelativePath)).toContain(`legacy/chat-${TASK_B}/same.txt`);
  });

  test("pins locale-independent manifest ordering", () => {
    const input = {
      authority: authority([TASK_A]),
      projectEntries: [projectFile("é.txt", "1"), projectFile("Z.txt", "2"), projectFile("a.txt", "3")],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([]) }],
      target: snapshot([]),
    };
    const first = planWorkspaceProjectRollout(input);
    const second = planWorkspaceProjectRollout({ ...input, projectEntries: [...input.projectEntries].reverse() });
    expect(first.entries.map((entry) => entry.destinationRelativePath)).toEqual(["Z.txt", "a.txt", "é.txt"]);
    expect(second.manifestFingerprint).toBe(first.manifestFingerprint);
    expect(second.planFingerprint).toBe(first.planFingerprint);
  });

  test("disambiguates two legacy tasks holding the same nested path, second lands renamed, plan ready", () => {
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A, TASK_B]),
      projectEntries: [],
      legacySources: [
        { taskId: TASK_A, snapshot: snapshot([directory("docs"), file("docs/report.md", "a")]) },
        { taskId: TASK_B, snapshot: snapshot([directory("docs"), file("docs/report.md", "b")]) },
      ],
      target: snapshot([]),
    });
    expect(plan.status).toBe("ready");
    expect(plan.entries.map((entry) => [entry.sourceId, entry.destinationRelativePath])).toContainEqual([
      TASK_A,
      "docs/report.md",
    ]);
    expect(plan.entries.map((entry) => [entry.sourceId, entry.destinationRelativePath])).toContainEqual([
      TASK_B,
      `docs/chat-${TASK_B}-report.md`,
    ]);
    expect(plan.review.renames).toEqual([
      {
        sourceKind: "legacy_task",
        sourceId: TASK_B,
        sourceRelativePath: "docs/report.md",
        destinationRelativePath: `docs/chat-${TASK_B}-report.md`,
      },
    ]);
    expect(plan.summary.renamedLegacyEntries).toBe(1);
    expect(plan.summary.renamedRootIndexes).toBe(0);
  });

  test("dedupes a legacy file that is byte-identical to a project_files row instead of renaming it", () => {
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A]),
      projectEntries: [projectFile("shared.txt", "same-bytes")],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([file("shared.txt", "same-bytes")]) }],
      target: snapshot([]),
    });
    expect(plan.status).toBe("ready");
    expect(plan.entries.map((entry) => [entry.sourceKind, entry.destinationRelativePath])).toEqual([
      ["project_file", "shared.txt"],
    ]);
    expect(plan.review.renames).toEqual([]);
    expect(plan.summary.renamedLegacyEntries).toBe(0);
  });

  test("renames a legacy file that collides with a different-content project_files row, leaving the project file untouched", () => {
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A]),
      projectEntries: [projectFile("notes.txt", "project-version")],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([file("notes.txt", "legacy-version")]) }],
      target: snapshot([]),
    });
    expect(plan.status).toBe("ready");
    expect(plan.entries.map((entry) => [entry.sourceKind, entry.destinationRelativePath])).toEqual([
      ["legacy_task", `chat-${TASK_A}-notes.txt`],
      ["project_file", "notes.txt"],
    ]);
    expect(plan.review.renames).toEqual([
      {
        sourceKind: "legacy_task",
        sourceId: TASK_A,
        sourceRelativePath: "notes.txt",
        destinationRelativePath: `chat-${TASK_A}-notes.txt`,
      },
    ]);
  });

  test("blocks MULTIPLE_SOURCES exactly as before once every deterministic rename candidate is occupied", () => {
    const chatSlug = `chat-${TASK_A}`;
    const occupiedNames = [
      "colliding.txt",
      `${chatSlug}-colliding.txt`,
      ...Array.from(
        { length: WORKSPACE_ROLLOUT_LEGACY_RENAME_MAX_NUMERIC_SUFFIX - 1 },
        (_, index) => `${chatSlug}-colliding-${index + 2}.txt`,
      ),
    ];
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A]),
      projectEntries: occupiedNames.map((name, index) => projectFile(name, `occupied-${index}`)),
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([file("colliding.txt", "legacy-content")]) }],
      target: snapshot([]),
    });
    expect(plan.status).toBe("blocked");
    expect(plan.blockers).toContainEqual({ code: "MULTIPLE_SOURCES", count: 1 });
    expect(plan.review.collisions).toContainEqual(
      expect.objectContaining({ code: "MULTIPLE_SOURCES", destinationRelativePath: "colliding.txt" }),
    );
    expect(plan.review.renames).toEqual([]);
    expect(plan.entries.some((entry) => entry.sourceKind === "legacy_task")).toBe(false);
  });

  test("still blocks TARGET_OCCUPIED without attempting a rename", () => {
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A]),
      projectEntries: [],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([file("canonical.txt", "legacy-content")]) }],
      target: snapshot([file("canonical.txt", "canonical-content")]),
    });
    expect(plan.status).toBe("blocked");
    expect(plan.blockers).toContainEqual({ code: "TARGET_OCCUPIED", count: 1 });
    expect(plan.review.renames).toEqual([]);
    expect(plan.review.collisions).toEqual([
      expect.objectContaining({ code: "TARGET_OCCUPIED", destinationRelativePath: "canonical.txt" }),
    ]);
  });

  test("rerun determinism holds when the plan contains a rename", () => {
    const input = {
      authority: authority([TASK_A, TASK_B]),
      projectEntries: [],
      legacySources: [
        { taskId: TASK_A, snapshot: snapshot([file("index.html", "a")]) },
        { taskId: TASK_B, snapshot: snapshot([file("index.html", "b")]) },
      ],
      target: snapshot([]),
    };
    const first = planWorkspaceProjectRollout(input);
    const second = planWorkspaceProjectRollout(input);
    expect(first.entries.map((entry) => entry.destinationRelativePath)).toEqual(
      second.entries.map((entry) => entry.destinationRelativePath),
    );
    expect(second.planFingerprint).toBe(first.planFingerprint);
    expect(second.manifestFingerprint).toBe(first.manifestFingerprint);
    expect(first.review.renames).toHaveLength(1);
  });

  test("pins the exact fingerprints of a plan that was already ready before the rename ladder", () => {
    // Guards the resume/rollback path: rollbackWorkspaceProjectRollout and the
    // apply resume both reconstruct the plan and assert the durable
    // plan_fingerprint, throwing PLAN_DRIFT on any mismatch. A project sitting
    // in `applying`/`applied` across a deploy must reconstruct byte-identically.
    //
    // Shape is the exact divergence case: two legacy tasks each holding a root
    // index.html byte-identical to a project_files row at index.html. Task A
    // dedupes onto the project file; task B is still renamed UNCONDITIONALLY by
    // the preserved rootIndexSeen rule, not because its destination collided.
    // These literal hashes were produced by the pre-rename-ladder planner.
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A, TASK_B]),
      projectEntries: [projectFileWithId("index.html", "shared-index", PROJECT_FILE_ID)],
      legacySources: [
        {
          taskId: TASK_A,
          snapshot: snapshot([file("index.html", "shared-index"), directory("docs"), file("docs/a.md", "a")]),
        },
        { taskId: TASK_B, snapshot: snapshot([file("index.html", "shared-index"), file("b.txt", "b")]) },
      ],
      target: snapshot([]),
    });

    expect(plan.status).toBe("ready");
    expect(plan.blockers).toEqual([]);
    expect(
      plan.entries.map((entry) => [entry.sourceKind, entry.sourceRelativePath, entry.destinationRelativePath]),
    ).toEqual([
      ["legacy_task", "b.txt", "b.txt"],
      ["legacy_task", "index.html", `chat-${TASK_B}-index.html`],
      ["legacy_task", "docs", "docs"],
      ["legacy_task", "docs/a.md", "docs/a.md"],
      ["project_file", "index.html", "index.html"],
    ]);
    expect(plan.summary.renamedRootIndexes).toBe(1);
    expect(plan.summary.renamedLegacyEntries).toBe(1);
    expect(plan.manifestFingerprint).toBe("59b93f785c45fb208c5f7f03cc6967d510c8c443afb35416e49fea1787aff2bc");
    expect(plan.planFingerprint).toBe("039b31e6e2f58af79cf5b1fdd347567a799e18c1ada7729328cec96044081069");
  });

  test("reports skipped rows in review.skipped and the summary count without changing entries", () => {
    const input = {
      authority: authority([TASK_A]),
      projectEntries: [projectFile("kept.txt", "1")],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([]) }],
      target: snapshot([]),
    };
    const plan = planWorkspaceProjectRollout({
      ...input,
      skippedProjectEntries: [
        { sourceId: "gone-1", sourceRelativePath: "b/gone.txt", reason: "STORAGE_OBJECT_MISSING" },
        { sourceId: "gone-0", sourceRelativePath: "a/gone.txt", reason: "INVALID_FILE_SIZE" },
      ],
    });
    expect(plan.entries.map((entry) => entry.destinationRelativePath)).toEqual(["kept.txt"]);
    expect(plan.review.skipped).toEqual([
      { sourceKind: "project_file", sourceId: "gone-0", sourceRelativePath: "a/gone.txt", reason: "INVALID_FILE_SIZE" },
      {
        sourceKind: "project_file",
        sourceId: "gone-1",
        sourceRelativePath: "b/gone.txt",
        reason: "STORAGE_OBJECT_MISSING",
      },
    ]);
    expect(plan.summary.skippedFileCount).toBe(2);
  });

  test("keeps sourceFingerprint and planFingerprint byte-identical when nothing is skipped", () => {
    const input = {
      authority: authority([TASK_A]),
      projectEntries: [projectFile("kept.txt", "1")],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([]) }],
      target: snapshot([]),
    };
    const withoutSkippedField = planWorkspaceProjectRollout(input);
    const withEmptySkippedList = planWorkspaceProjectRollout({ ...input, skippedProjectEntries: [] });
    expect(withEmptySkippedList.sourceFingerprint).toBe(withoutSkippedField.sourceFingerprint);
    expect(withEmptySkippedList.planFingerprint).toBe(withoutSkippedField.planFingerprint);

    // Adding a skipped row must not perturb the fingerprints of the entries that
    // actually get copied: skip visibility is reporting only, never authority.
    const withSkipped = planWorkspaceProjectRollout({
      ...input,
      skippedProjectEntries: [{ sourceId: "gone", sourceRelativePath: "gone.txt", reason: "STORAGE_OBJECT_MISSING" }],
    });
    expect(withSkipped.sourceFingerprint).toBe(withoutSkippedField.sourceFingerprint);
    expect(withSkipped.planFingerprint).toBe(withoutSkippedField.planFingerprint);
  });

  test("stays ready with zero project_file entries when every project file is unreadable", () => {
    // Documented choice: an all-skipped project is not a blocker. The plan still
    // proceeds (legacy sources, if any, still migrate); it simply contributes zero
    // project_file entries, and every row is visible in review.skipped so the
    // operator can see exactly why the Files count is zero.
    const plan = planWorkspaceProjectRollout({
      authority: authority([TASK_A]),
      projectEntries: [],
      legacySources: [{ taskId: TASK_A, snapshot: snapshot([file("index.html", "a")]) }],
      target: snapshot([]),
      skippedProjectEntries: [
        { sourceId: "gone-1", sourceRelativePath: "one.txt", reason: "STORAGE_OBJECT_MISSING" },
        { sourceId: "gone-2", sourceRelativePath: "two.txt", reason: "STORAGE_PATH_MISSING" },
      ],
    });
    expect(plan.status).toBe("ready");
    expect(plan.summary.projectFileCount).toBe(0);
    expect(plan.summary.skippedFileCount).toBe(2);
    expect(plan.entries.map((entry) => entry.sourceKind)).toEqual(["legacy_task"]);
    expect(plan.review.skipped).toHaveLength(2);
  });

  test("rejects aggregate multi-task scan work instead of resetting limits per source", () => {
    expect(() => assertWorkspaceRolloutOperationScanBounds(Date.now(), 20_001, 1, 20_001)).toThrow(
      expect.objectContaining({ code: "PROJECT_WORKSPACE_ROLLOUT_ENTRY_COUNT_EXCEEDED" }),
    );
    expect(() => assertWorkspaceRolloutOperationScanBounds(Date.now(), 1, 2 * 1024 * 1024 * 1024 + 1, 1)).toThrow(
      expect.objectContaining({ code: "PROJECT_WORKSPACE_ROLLOUT_TOTAL_BYTES_EXCEEDED" }),
    );
    expect(() => assertWorkspaceRolloutOperationScanBounds(Date.now(), 1, 1, 200_001)).toThrow(
      expect.objectContaining({ code: "PROJECT_WORKSPACE_ROLLOUT_STEPS_EXCEEDED" }),
    );
  });

  test("filters a realistic post-turn tree and lets identical Files authority win exact legacy duplicates", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-rollout-post-turn-"));
    try {
      for (const directory of [
        ".codex/agents",
        ".claude/skills",
        ".opencode/skills",
        ".somic",
        "artifacts/deploys/local",
        "images",
        "videos",
        "references",
        "nested/empty",
      ]) {
        await mkdir(join(root, directory), { recursive: true });
      }
      await writeFile(join(root, ".codex/agents/internal.md"), "internal");
      await writeFile(join(root, ".somic/internal.json"), "{}");
      await writeFile(join(root, "artifacts/deploys/local/internal.html"), "internal");
      await writeFile(join(root, "brief.md"), "seed brief");
      await writeFile(join(root, "design.md"), "seed design");
      await writeFile(join(root, "workspace-seed.json"), "{}");
      await writeFile(join(root, "somic-artifacts.json"), '{"previews":[]}');
      await writeFile(join(root, "stage4-p41b-proof.txt"), "proof");
      await writeFile(join(root, "nested/zero.bin"), Buffer.alloc(0));

      const legacySnapshot = snapshotWorkspaceRolloutDirectory(root);
      expect(legacySnapshot.entries.map((entry) => entry.relativePath)).toEqual([
        "nested",
        "nested/empty",
        "nested/zero.bin",
        "references",
        "somic-artifacts.json",
        "stage4-p41b-proof.txt",
      ]);
      const projectFolder = {
        entryKind: "directory" as const,
        sourceKind: "project_folder" as const,
        sourceId: crypto.randomUUID(),
        sourceRelativePath: "nested",
        destinationRelativePath: "nested",
        mode: 0o700,
      };
      const projectFile = {
        entryKind: "file" as const,
        sourceKind: "project_file" as const,
        sourceId: crypto.randomUUID(),
        sourceRelativePath: "stage4-p41b-proof.txt",
        destinationRelativePath: "stage4-p41b-proof.txt",
        mode: 0o600,
        source: { kind: "stored" as const, storagePath: "stage4-p41b-proof.txt" },
        sha256: sha256("proof"),
        sizeBytes: 5,
      };
      const projectEntries = [projectFolder, projectFile];
      const exact = planWorkspaceProjectRollout({
        authority: authority([TASK_A]),
        projectEntries,
        legacySources: [{ taskId: TASK_A, snapshot: legacySnapshot }],
        target: snapshot([]),
      });
      expect(exact.blockers).toEqual([]);
      expect(exact.entries.map((entry) => [entry.sourceKind, entry.destinationRelativePath])).toEqual([
        ["project_folder", "nested"],
        ["legacy_task", "nested/empty"],
        ["legacy_task", "nested/zero.bin"],
        ["legacy_task", "references"],
        ["legacy_task", "somic-artifacts.json"],
        ["project_file", "stage4-p41b-proof.txt"],
      ]);

      // Different content than the project_files row: the legacy entry can no longer dedupe,
      // but it is not a hard blocker either — it is renamed to the deterministic chat-slug
      // candidate and the project file keeps its original path untouched.
      const divergent = planWorkspaceProjectRollout({
        authority: authority([TASK_A]),
        projectEntries: [
          projectFolder,
          { ...projectFile, source: { kind: "stored" as const, storagePath: "other" }, sha256: sha256("other") },
        ],
        legacySources: [{ taskId: TASK_A, snapshot: legacySnapshot }],
        target: snapshot([]),
      });
      expect(divergent.blockers).toEqual([]);
      expect(divergent.entries.map((entry) => [entry.sourceKind, entry.destinationRelativePath])).toEqual([
        ["legacy_task", `chat-${TASK_A}-stage4-p41b-proof.txt`],
        ["project_folder", "nested"],
        ["legacy_task", "nested/empty"],
        ["legacy_task", "nested/zero.bin"],
        ["legacy_task", "references"],
        ["legacy_task", "somic-artifacts.json"],
        ["project_file", "stage4-p41b-proof.txt"],
      ]);
      expect(divergent.review.renames).toEqual([
        {
          sourceKind: "legacy_task",
          sourceId: TASK_A,
          sourceRelativePath: "stage4-p41b-proof.txt",
          destinationRelativePath: `chat-${TASK_A}-stage4-p41b-proof.txt`,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function authority(taskIds = [TASK_A, TASK_B]): WorkspaceProjectRolloutAuthority {
  return {
    projectId: PROJECT_ID,
    workspaceModelEnabled: false,
    observedAt: "2026-08-02T00:00:00.000Z",
    tasks: taskIds.map((taskId, index) => ({
      taskId,
      createdAt: `2026-08-0${index + 1}T00:00:00.000Z`,
      contextSlug: null,
    })),
    inFlightSessions: [],
  };
}

function snapshot(entries: WorkspaceRolloutDirectorySnapshot["entries"]): WorkspaceRolloutDirectorySnapshot {
  return { exists: true, entries, totalBytes: 0, fingerprint: sha256(JSON.stringify(entries)) };
}

function file(relativePath: string, value: string) {
  return { entryKind: "file" as const, relativePath, mode: 0o644, sizeBytes: value.length, sha256: sha256(value) };
}

function directory(relativePath: string) {
  return { entryKind: "directory" as const, relativePath, mode: 0o700 };
}

function projectFile(path: string, value: string) {
  return projectFileWithId(path, value, crypto.randomUUID());
}

function projectFileWithId(path: string, value: string, sourceId: string) {
  return {
    entryKind: "file" as const,
    sourceKind: "project_file" as const,
    sourceId,
    sourceRelativePath: path,
    destinationRelativePath: path,
    mode: 0o600,
    source: { kind: "stored" as const, storagePath: path },
    sha256: sha256(value),
    sizeBytes: value.length,
  };
}
