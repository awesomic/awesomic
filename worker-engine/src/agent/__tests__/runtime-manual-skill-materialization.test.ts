import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeAvailableRuntimeManualSkills,
  materializeRuntimeManualSkills,
  PromptSkillFrozenSnapshotMissingError,
  PromptSkillHandbookMissingError,
  PromptSkillHostCleanupError,
  PromptSkillManifestInvalidError,
  SavedSkillCatalogHostCleanupError,
  STUDIO_SAVED_SKILL_CATALOG_SLUG,
} from "../runtime-manual-skill-materialization.ts";
import type { ResolvedRuntimeSkillBinding } from "../skill-bindings.ts";
import { writeWorkspaceSkillFiles } from "../workspace.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

const TASK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT_ID = "99999999-9999-4999-8999-999999999999";
const MESSAGE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PRIOR_MESSAGE_ID = "abababab-abab-4bab-8bab-abababababab";
const SKILL_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const VERSION_V1 = "11111111-1111-4111-8111-111111111111";
const VERSION_V2 = "22222222-2222-4222-8222-222222222222";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "runtime-manual-skill-"));
  roots.push(root);
  return root;
}

function poolWithRows(
  rows: unknown[][],
  historicalSlugs: readonly string[] = [],
  historicalProjectId: string | null = null,
  boundNonPromptSlugs: readonly string[] = [],
) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let projectionState =
    historicalSlugs.length > 0
      ? {
          version: 1,
          revision: 1,
          roots: {
            context: historicalProjectId ? [...historicalSlugs].sort() : [],
            legacy_task: historicalProjectId ? [] : [...historicalSlugs].sort(),
          },
        }
      : null;
  const pool = {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("/* prompt manual skill projection task */")) {
        return { rows: [{ project_id: historicalProjectId }] };
      }
      if (sql.includes("acquire prompt manual skill projection lock")) {
        return { rows: [{ acquired: true }] };
      }
      if (sql.includes("release prompt manual skill projection lock")) {
        return { rows: [{ unlocked: true }] };
      }
      if (sql.includes("load task prompt manual skill projection state")) {
        return {
          rows: [
            {
              provider_options: projectionState ? { runtime_manual_skill_projection_v1: projectionState } : {},
            },
          ],
        };
      }
      if (sql.includes("lock prompt manual skill projection task")) {
        return { rows: [{ id: TASK_ID }] };
      }
      if (sql.includes("lock prompt manual skill projection sessions")) {
        return {
          rows: [
            {
              id: "session",
              provider_options: projectionState ? { runtime_manual_skill_projection_v1: projectionState } : {},
            },
          ],
        };
      }
      if (sql.includes("validate prompt manual skill projection message")) {
        return { rows: [{ id: MESSAGE_ID }] };
      }
      if (sql.includes("bound non-prompt manual skill namespaces")) {
        return { rows: boundNonPromptSlugs.map((slug) => ({ slug })) };
      }
      if (sql.includes("store task prompt manual skill projection state")) {
        projectionState = JSON.parse(params[2] as string);
        return { rows: [{ id: "session" }] };
      }
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql.trim())) {
        return { rows: [] };
      }
      return { rows: rows.shift() ?? [] };
    },
  };
  return {
    ...pool,
    connect: async () => ({
      query: pool.query,
      release: (_destroy?: boolean | Error) => undefined,
    }),
  };
}

function frozenSkillCall(pool: ReturnType<typeof poolWithRows>) {
  return pool.calls.find(
    (call) => call.sql.includes("FROM agent_messages current_message") && call.sql.includes("JOIN skill_bindings sb"),
  );
}

function promptBinding(overrides: Partial<ResolvedRuntimeSkillBinding> = {}): ResolvedRuntimeSkillBinding {
  return {
    skillId: SKILL_ID,
    versionId: VERSION_V1,
    sourceScopeId: MESSAGE_ID,
    teamId: TEAM_ID,
    userId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    slug: "launch-qa",
    sourceKind: "manual",
    sourceScope: "prompt_slash",
    ...overrides,
  };
}

function v1Manifest(content = "# Launch QA v1") {
  return {
    entrypoint: "SKILL.md",
    files: [{ path: "SKILL.md", size_bytes: Buffer.byteLength(content), content }],
  };
}

async function expectProviderSkill(cwdPath: string, slug: string, content: string): Promise<void> {
  for (const providerDir of [".claude", ".codex", ".opencode"]) {
    expect(await readFile(join(cwdPath, providerDir, "skills", slug, "SKILL.md"), "utf-8")).toBe(content);
  }
}

describe("materializeRuntimeManualSkills", () => {
  test("clears every stale historical prompt skill from all provider trees when bindings are empty", async () => {
    const cwdPath = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      for (const slug of ["launch-qa", "private-old"]) {
        const root = join(cwdPath, providerDir, "skills", slug);
        await mkdir(root, { recursive: true });
        await Bun.write(join(root, "SKILL.md"), "# Launch QA v1");
      }
    }
    const pool = poolWithRows([], ["launch-qa", "private-old"]);

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [],
      chatContextRoot: null,
    });

    expect(pool.calls.find((call) => call.sql.includes("/* prompt manual skill projection task */"))?.params).toEqual([
      TASK_ID,
    ]);
    expect(
      pool.calls.filter((call) => call.sql.includes("store task prompt manual skill projection state")),
    ).toHaveLength(2);
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      for (const slug of ["launch-qa", "private-old"]) {
        expect(await Bun.file(join(cwdPath, providerDir, "skills", slug, "SKILL.md")).exists()).toBe(false);
      }
    }
  });

  test("leaves prompt-selected system skills to the canonical capability seed", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([]);

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding({ slug: "artifact-planning", sourceKind: "system", versionId: null })],
      chatContextRoot: null,
    });

    expect(frozenSkillCall(pool)).toBeUndefined();
    expect(pool.calls.filter((call) => call.sql.includes("prompt manual skill projection lock"))).toHaveLength(2);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "artifact-planning", "SKILL.md")).exists()).toBe(false);
  });

  test("materializes the frozen prompt version into provider trees instead of latest", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: v1Manifest(),
        },
      ],
    ]);

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding()],
      chatContextRoot: null,
    });

    const frozenCall = frozenSkillCall(pool);
    expect(frozenCall?.params).toEqual([
      SKILL_ID,
      TEAM_ID,
      VERSION_V1,
      MESSAGE_ID,
      MESSAGE_ID,
      TASK_ID,
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    ]);
    expect(frozenCall?.sql).toContain("sb.version_id = $3");
    expect(frozenCall?.sql).toContain("source_message.id = $4");
    expect(frozenCall?.sql).toContain("sb.created_by::text = $7::text");
    expect(frozenCall?.sql).not.toContain("latest_version_id");
    expect(frozenCall?.sql).not.toContain("COALESCE");
    await expectProviderSkill(cwdPath, "launch-qa", "# Launch QA v1");
  });

  test("materializes a resumed frozen version from its exact prior same-author binding", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: v1Manifest("# Resumed Launch QA v1"),
        },
      ],
    ]);

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding({ sourceScopeId: PRIOR_MESSAGE_ID })],
      chatContextRoot: null,
    });

    expect(frozenSkillCall(pool)?.params).toEqual([
      SKILL_ID,
      TEAM_ID,
      VERSION_V1,
      PRIOR_MESSAGE_ID,
      MESSAGE_ID,
      TASK_ID,
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    ]);
    expect(frozenSkillCall(pool)?.sql).toContain("source_message.seq < current_message.seq");
    await expectProviderSkill(cwdPath, "launch-qa", "# Resumed Launch QA v1");
  });

  test("throws when the stored frozen prompt row does not match the requested version", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([[]]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding({ versionId: VERSION_V2 })],
        chatContextRoot: null,
      }),
    ).rejects.toMatchObject({
      name: "PromptSkillFrozenSnapshotMissingError",
      slug: "launch-qa",
      versionId: VERSION_V2,
      code: "PROMPT_SKILL_FROZEN_SNAPSHOT_MISSING",
    });
    expect(frozenSkillCall(pool)?.params).toEqual([
      SKILL_ID,
      TEAM_ID,
      VERSION_V2,
      MESSAGE_ID,
      MESSAGE_ID,
      TASK_ID,
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    ]);
    expect(frozenSkillCall(pool)?.sql).not.toContain("latest_version_id");
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
  });

  test("throws when a prompt binding has a null versionId without loading latest", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding({ versionId: null })],
        chatContextRoot: null,
      }),
    ).rejects.toMatchObject({
      name: "PromptSkillFrozenSnapshotMissingError",
      slug: "launch-qa",
      versionId: null,
      code: "PROMPT_SKILL_FROZEN_SNAPSHOT_MISSING",
    });
    expect(frozenSkillCall(pool)).toBeUndefined();
    expect(pool.calls.filter((call) => call.sql.includes("prompt manual skill projection lock"))).toHaveLength(2);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
  });

  test("throws when the matching frozen prompt row has no stored manifest", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: null,
        },
      ],
    ]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillFrozenSnapshotMissingError);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
  });

  test("throws when the frozen prompt SKILL.md is missing", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: { entrypoint: "SKILL.md", files: [{ path: "notes.md", content: "notes" }] },
        },
      ],
    ]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillHandbookMissingError);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
  });

  test("throws when the frozen prompt SKILL.md is empty", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: { entrypoint: "SKILL.md", files: [{ path: "SKILL.md", content: "   \n" }] },
        },
      ],
    ]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillHandbookMissingError);
  });

  test("rejects unsafe supplementary files without inventing content", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: {
            entrypoint: "SKILL.md",
            files: [
              { path: "SKILL.md", content: "# Launch QA v1" },
              { path: "../escape.md", content: "pwned" },
              { path: "notes.md", content: "safe notes" },
            ],
          },
        },
      ],
    ]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillManifestInvalidError);

    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "notes.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, "escape.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "escape.md")).exists()).toBe(false);
  });

  test.each([
    ["whitespace alias", " references/guide.md"],
    ["empty segment", "references//guide.md"],
    ["dot segment", "references/./guide.md"],
    ["backslash alias", "references\\guide.md"],
    ["control character", "references/guide.md\n"],
    ["non-NFC spelling", "re\u0301ferences/guide.md"],
  ])("rejects a %s in a selected frozen manifest", async (_label, unsafePath) => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: {
            entrypoint: "SKILL.md",
            files: [
              { path: "SKILL.md", content: "# Launch QA v1" },
              { path: unsafePath, content: "unsafe" },
            ],
          },
        },
      ],
    ]);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toMatchObject({
      name: "PromptSkillManifestInvalidError",
      reason: "invalid",
    });
  });

  test("rejects case-folded duplicate and file-directory aliases", async () => {
    for (const aliasedFiles of [
      [
        { path: "SKILL.md", content: "# Launch QA v1" },
        { path: "skill.md", content: "alias" },
      ],
      [
        { path: "SKILL.md", content: "# Launch QA v1" },
        { path: "Refs", content: "file" },
        { path: "refs/guide.md", content: "child" },
      ],
    ]) {
      const cwdPath = await tempRoot();
      const pool = poolWithRows([
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest: { entrypoint: "SKILL.md", files: aliasedFiles },
          },
        ],
      ]);
      await expect(
        materializeRuntimeManualSkills({
          pool: pool as never,
          cwdPath,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          bindings: [promptBinding()],
          chatContextRoot: null,
        }),
      ).rejects.toBeInstanceOf(PromptSkillManifestInvalidError);
    }
  });

  test("bounds selected frozen manifests before any provider-tree writes", async () => {
    const invalidManifests = [
      {
        entrypoint: "SKILL.md",
        files: [
          { path: "SKILL.md", content: "# Launch QA" },
          ...Array.from({ length: 32 }, (_, index) => ({
            path: `file-${index}.md`,
            content: "",
          })),
        ],
      },
      {
        entrypoint: "SKILL.md",
        files: [
          { path: "SKILL.md", content: "# Launch QA" },
          {
            path: `${Array.from({ length: 17 }, () => "deep").join("/")}/guide.md`,
            content: "deep",
          },
        ],
      },
      {
        entrypoint: "SKILL.md",
        files: [
          { path: "SKILL.md", content: "# Launch QA" },
          { path: "large.md", content: "x".repeat(200_001) },
        ],
      },
    ];

    for (const manifest of invalidManifests) {
      const cwdPath = await tempRoot();
      const pool = poolWithRows([
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest,
          },
        ],
      ]);
      await expect(
        materializeRuntimeManualSkills({
          pool: pool as never,
          cwdPath,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          bindings: [promptBinding()],
          chatContextRoot: null,
        }),
      ).rejects.toBeInstanceOf(PromptSkillManifestInvalidError);
      expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    }
  });

  test("materializes an actor-authorized always_on binding after workspace bootstrap", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows(
      [[{ slug: "launch-qa", source_kind: "manual", version_id: VERSION_V1, manifest: v1Manifest() }]],
      [],
      null,
      ["launch-qa"],
    );

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding({ sourceScope: "project_always_on" })],
      chatContextRoot: null,
    });

    expect(pool.calls.some((call) => call.sql.includes("bound non-prompt manual skill namespaces"))).toBe(true);
    expect(pool.calls.filter((call) => call.sql.includes("prompt manual skill projection lock"))).toHaveLength(2);
    await expectProviderSkill(cwdPath, "launch-qa", "# Launch QA v1");
  });

  test("protects an authorized non-prompt manual skill while clearing other historical prompt slugs", async () => {
    const cwdPath = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      for (const slug of ["launch-qa", "stale-only"]) {
        const root = join(cwdPath, providerDir, "skills", slug);
        await mkdir(root, { recursive: true });
        await Bun.write(join(root, "SKILL.md"), "# Launch QA v1");
      }
    }
    const pool = poolWithRows(
      [[{ slug: "launch-qa", source_kind: "manual", version_id: VERSION_V1, manifest: v1Manifest() }]],
      ["launch-qa", "stale-only"],
      null,
      ["launch-qa"],
    );

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding({ sourceScope: "task_pinned" })],
      chatContextRoot: null,
    });

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(true);
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "stale-only", "SKILL.md")).exists()).toBe(false);
    }
    const stateWrites = pool.calls.filter((call) =>
      call.sql.includes("store task prompt manual skill projection state"),
    );
    expect(stateWrites).toHaveLength(2);

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [],
      chatContextRoot: null,
    });
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    }
    expect(
      pool.calls.filter((call) => call.sql.includes("store task prompt manual skill projection state")),
    ).toHaveLength(4);
  });

  test("fences a project with no private context before marker or filesystem mutation", async () => {
    const artifactsRoot = await tempRoot();
    const cwdPath = join(artifactsRoot, "projects", PROJECT_ID);
    const sharedRoot = join(cwdPath, ".codex", "skills", "launch-qa");
    await mkdir(sharedRoot, { recursive: true });
    await Bun.write(join(sharedRoot, "SKILL.md"), "# shared user skill");
    const pool = poolWithRows([], ["launch-qa"], PROJECT_ID);

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillHostCleanupError);

    expect(pool.calls.some((call) => call.sql.includes("load task prompt manual skill projection state"))).toBe(false);
    expect(pool.calls.filter((call) => call.sql.includes("prompt manual skill projection lock"))).toHaveLength(2);
    expect(pool.calls.some((call) => call.sql.includes("store task prompt manual skill projection state"))).toBe(false);
    expect(await readFile(join(sharedRoot, "SKILL.md"), "utf8")).toBe("# shared user skill");
  });

  test("cleans only the private context for a project task and never touches shared cwd", async () => {
    const artifactsRoot = await tempRoot();
    const cwdPath = join(artifactsRoot, "projects", PROJECT_ID);
    await mkdir(cwdPath, { recursive: true });
    const chatContextRoot = await publishTestChatContext(cwdPath, "current-chat", TASK_ID);
    for (const root of [cwdPath, chatContextRoot]) {
      for (const providerDir of [".claude", ".codex", ".opencode"]) {
        const skillRoot = join(root, providerDir, "skills", "launch-qa");
        await mkdir(skillRoot, { recursive: true });
        await Bun.write(join(skillRoot, "SKILL.md"), "# Launch QA v1");
      }
    }

    await materializeRuntimeManualSkills({
      pool: poolWithRows([], ["launch-qa"], PROJECT_ID) as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [],
      chatContextRoot,
    });

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(true);
      expect(await Bun.file(join(chatContextRoot, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(
        false,
      );
    }
  });

  test("throws a dedicated error before frozen loading when all-provider cleanup cannot be proven", async () => {
    const cwdPath = await tempRoot();
    const outside = await tempRoot();
    await symlink(outside, join(cwdPath, ".claude"), "dir");
    const pool = poolWithRows(
      [
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest: v1Manifest(),
          },
        ],
      ],
      ["launch-qa"],
    );

    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toMatchObject({
      name: "PromptSkillHostCleanupError",
      code: "PROMPT_SKILL_HOST_CLEANUP_FAILED",
    });
    expect(frozenSkillCall(pool)).toBeUndefined();
    expect(await Bun.file(join(outside, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    expect(PromptSkillHostCleanupError).toBeDefined();
  });

  test("preserves a same-slug user-authored tree and fences instead of deleting it", async () => {
    const cwdPath = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const root = join(cwdPath, providerDir, "skills", "launch-qa");
      await mkdir(root, { recursive: true });
      await Bun.write(join(root, "SKILL.md"), `# user-owned ${providerDir}`);
    }

    await expect(
      materializeRuntimeManualSkills({
        pool: poolWithRows([], []) as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillHostCleanupError);

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await readFile(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md"), "utf8")).toBe(
        `# user-owned ${providerDir}`,
      );
    }
  });

  test("rejects distinct manual skill ids claiming one provider namespace before database or filesystem mutation", async () => {
    const cwdPath = await tempRoot();
    const existingContent = "# Existing user tree";
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const root = join(cwdPath, providerDir, "skills", "launch-qa");
      await mkdir(root, { recursive: true });
      await Bun.write(join(root, "SKILL.md"), existingContent);
    }
    const pool = poolWithRows([]);
    let writeCount = 0;
    const writeSkillFiles: typeof writeWorkspaceSkillFiles = async (input) => {
      writeCount += 1;
      return writeWorkspaceSkillFiles(input);
    };

    await expect(
      materializeRuntimeManualSkills(
        {
          pool: pool as never,
          cwdPath,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          bindings: [
            promptBinding(),
            promptBinding({ skillId: "12121212-1212-4212-8212-121212121212", versionId: VERSION_V2 }),
          ],
          chatContextRoot: null,
        },
        {
          acquireProjectionLease: async () => ({ release: async () => undefined }),
          writeSkillFiles,
        },
      ),
    ).rejects.toMatchObject({
      name: "PromptSkillHostCleanupError",
      code: "PROMPT_SKILL_HOST_CLEANUP_FAILED",
    });

    expect(pool.calls).toHaveLength(0);
    expect(writeCount).toBe(0);
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await readFile(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md"), "utf8")).toBe(
        existingContent,
      );
    }
  });

  test("rejects a manual skill claiming the server-reserved catalog namespace before mutation", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([]);
    let writeCount = 0;

    await expect(
      materializeRuntimeManualSkills(
        {
          pool: pool as never,
          cwdPath,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          bindings: [promptBinding({ slug: STUDIO_SAVED_SKILL_CATALOG_SLUG })],
          chatContextRoot: null,
        },
        {
          acquireProjectionLease: async () => ({ release: async () => undefined }),
          writeSkillFiles: async (input) => {
            writeCount += 1;
            return writeWorkspaceSkillFiles(input);
          },
        },
      ),
    ).rejects.toMatchObject({
      name: "PromptSkillHostCleanupError",
      code: "PROMPT_SKILL_HOST_CLEANUP_FAILED",
    });

    expect(pool.calls).toHaveLength(0);
    expect(writeCount).toBe(0);
  });

  test("overrides pinned v2 with frozen prompt v1 and restores v2 on the following non-prompt turn", async () => {
    const cwdPath = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const root = join(cwdPath, providerDir, "skills", "launch-qa");
      await mkdir(root, { recursive: true });
      await Bun.write(join(root, "SKILL.md"), "# Pinned v2");
    }
    const pool = poolWithRows(
      [
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest: v1Manifest("# Frozen prompt version"),
          },
        ],
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V2,
            manifest: v1Manifest("# Pinned v2"),
          },
        ],
      ],
      [],
      null,
      ["launch-qa"],
    );

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding()],
      chatContextRoot: null,
    });

    await expectProviderSkill(cwdPath, "launch-qa", "# Frozen prompt version");
    expect(
      pool.calls.filter((call) => call.sql.includes("store task prompt manual skill projection state")),
    ).toHaveLength(2);

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding({ sourceScope: "task_pinned", versionId: VERSION_V2 })],
      chatContextRoot: null,
    });

    await expectProviderSkill(cwdPath, "launch-qa", "# Pinned v2");
    expect(
      pool.calls.filter((call) => call.sql.includes("store task prompt manual skill projection state")),
    ).toHaveLength(4);
  });

  test("persists task-scoped ownership before the first provider-tree mutation", async () => {
    const cwdPath = await tempRoot();
    const basePool = poolWithRows(
      [
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest: v1Manifest(),
          },
        ],
      ],
      [],
    );
    let ownershipObservedBeforeWrite = false;
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes("store task prompt manual skill projection state") && !ownershipObservedBeforeWrite) {
        ownershipObservedBeforeWrite = true;
        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
        }
      }
      return basePool.query(sql, params);
    };
    const pool = {
      calls: basePool.calls,
      query,
      connect: async () => ({ query, release: () => undefined }),
    };

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding()],
      chatContextRoot: null,
    });

    expect(ownershipObservedBeforeWrite).toBe(true);
    await expectProviderSkill(cwdPath, "launch-qa", "# Launch QA v1");
  });

  test("serializes two turns across prepared state, host writes, and committed state", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [
        {
          slug: "launch-qa",
          source_kind: "manual",
          version_id: VERSION_V1,
          manifest: v1Manifest("# First actor private skill"),
        },
      ],
    ]);

    let lockHeld = false;
    let secondLeaseAcquired = false;
    let releaseNextWaiter: (() => void) | null = null;
    const secondQueued = Promise.withResolvers<void>();
    let acquisitionCount = 0;
    const acquireProjectionLease = async () => {
      acquisitionCount += 1;
      const acquisition = acquisitionCount;
      if (lockHeld) {
        secondQueued.resolve();
        await new Promise<void>((resolve) => {
          releaseNextWaiter = resolve;
        });
      }
      lockHeld = true;
      if (acquisition === 2) secondLeaseAcquired = true;
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          lockHeld = false;
          const next = releaseNextWaiter;
          releaseNextWaiter = null;
          next?.();
        },
      };
    };

    const firstWrite = Promise.withResolvers<void>();
    const firstMayFinish = Promise.withResolvers<void>();
    const pausingWriter: typeof writeWorkspaceSkillFiles = async (writeInput) => {
      const written = await writeWorkspaceSkillFiles(writeInput);
      if (writeInput.files.length > 0) {
        firstWrite.resolve();
        await firstMayFinish.promise;
      }
      return written;
    };

    const firstTurn = materializeRuntimeManualSkills(
      {
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot: null,
      },
      { acquireProjectionLease, writeSkillFiles: pausingWriter },
    );
    await firstWrite.promise;

    const secondTurn = materializeRuntimeManualSkills(
      {
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [],
        chatContextRoot: null,
      },
      { acquireProjectionLease },
    );
    await secondQueued.promise;
    expect(lockHeld).toBe(true);
    expect(secondLeaseAcquired).toBe(false);
    await expectProviderSkill(cwdPath, "launch-qa", "# First actor private skill");

    firstMayFinish.resolve();
    await firstTurn;
    await secondTurn;
    expect(secondLeaseAcquired).toBe(true);
    expect(lockHeld).toBe(false);
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    }
  });

  test("a marked partial projection is recovered exactly on retry", async () => {
    const cwdPath = await tempRoot();
    const partialRoot = join(cwdPath, ".claude", "skills", "launch-qa");
    await mkdir(partialRoot, { recursive: true });
    await Bun.write(join(partialRoot, "partial.md"), "partial prior write");
    const pool = poolWithRows(
      [
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest: v1Manifest(),
          },
        ],
      ],
      ["launch-qa"],
    );

    await materializeRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding()],
      chatContextRoot: null,
    });

    await expectProviderSkill(cwdPath, "launch-qa", "# Launch QA v1");
    expect(await Bun.file(join(partialRoot, "partial.md")).exists()).toBe(false);
  });

  test("an injected partial write keeps task ownership and the next retry repairs the exact projection", async () => {
    const cwdPath = await tempRoot();
    const manifest = {
      entrypoint: "SKILL.md",
      files: [
        { path: "SKILL.md", content: "# Full projection" },
        { path: "references/guide.md", content: "complete guide" },
      ],
    };
    const firstPool = poolWithRows(
      [[{ slug: "launch-qa", source_kind: "manual", version_id: VERSION_V1, manifest }]],
      [],
    );
    let injected = false;
    const partialWriter: typeof writeWorkspaceSkillFiles = async (writeInput) => {
      if (!injected && writeInput.files.length > 0) {
        injected = true;
        const firstFile = writeInput.files[0];
        if (!firstFile) throw new Error("injected partial write requires one file");
        await writeWorkspaceSkillFiles({ ...writeInput, files: [firstFile] });
        throw new Error("injected partial prompt skill write");
      }
      return writeWorkspaceSkillFiles(writeInput);
    };

    await expect(
      materializeRuntimeManualSkills(
        {
          pool: firstPool as never,
          cwdPath,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          bindings: [promptBinding()],
          chatContextRoot: null,
        },
        { writeSkillFiles: partialWriter },
      ),
    ).rejects.toBeInstanceOf(PromptSkillHostCleanupError);
    expect(firstPool.calls.some((call) => call.sql.includes("store task prompt manual skill projection state"))).toBe(
      true,
    );
    await expectProviderSkill(cwdPath, "launch-qa", "# Full projection");
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "references", "guide.md")).exists()).toBe(
      false,
    );

    const retryPool = poolWithRows(
      [[{ slug: "launch-qa", source_kind: "manual", version_id: VERSION_V1, manifest }]],
      ["launch-qa"],
    );
    await materializeRuntimeManualSkills({
      pool: retryPool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [promptBinding()],
      chatContextRoot: null,
    });
    await expectProviderSkill(cwdPath, "launch-qa", "# Full projection");
    expect(await readFile(join(cwdPath, ".codex", "skills", "launch-qa", "references", "guide.md"), "utf8")).toBe(
      "complete guide",
    );
  });

  test("an injected partial cleanup keeps task ownership and the next retry finishes cleanup", async () => {
    const cwdPath = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const root = join(cwdPath, providerDir, "skills", "launch-qa");
      await mkdir(root, { recursive: true });
      await Bun.write(join(root, "SKILL.md"), "# stale marked prompt");
    }
    const firstPool = poolWithRows([], ["launch-qa"]);
    let injected = false;
    const partialCleanupWriter: typeof writeWorkspaceSkillFiles = async (writeInput) => {
      if (!injected && writeInput.files.length === 0) {
        injected = true;
        await rm(join(writeInput.chatContextRoot ?? writeInput.cwdPath, ".claude", "skills", writeInput.slug), {
          recursive: true,
          force: true,
        });
        throw new Error("injected partial prompt skill cleanup");
      }
      return writeWorkspaceSkillFiles(writeInput);
    };

    await expect(
      materializeRuntimeManualSkills(
        {
          pool: firstPool as never,
          cwdPath,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          bindings: [],
          chatContextRoot: null,
        },
        { writeSkillFiles: partialCleanupWriter },
      ),
    ).rejects.toBeInstanceOf(PromptSkillHostCleanupError);
    expect(firstPool.calls.some((call) => call.sql.includes("store task prompt manual skill projection state"))).toBe(
      true,
    );
    expect(await Bun.file(join(cwdPath, ".claude", "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, ".codex", "skills", "launch-qa", "SKILL.md")).exists()).toBe(true);

    const retryPool = poolWithRows([], ["launch-qa"]);
    await materializeRuntimeManualSkills({
      pool: retryPool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [],
      chatContextRoot: null,
    });
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    }
    expect(retryPool.calls.some((call) => call.sql.includes("store task prompt manual skill projection state"))).toBe(
      true,
    );
  });

  test("state-commit failure fences and the prepared task ownership makes cleanup retry-safe", async () => {
    const cwdPath = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const root = join(cwdPath, providerDir, "skills", "launch-qa");
      await mkdir(root, { recursive: true });
      await Bun.write(join(root, "SKILL.md"), "# stale marked prompt");
    }
    const failingBase = poolWithRows([], ["launch-qa"]);
    let stateWriteCount = 0;
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes("store task prompt manual skill projection state")) {
        stateWriteCount += 1;
        if (stateWriteCount === 2) throw new Error("injected projection state commit failure");
      }
      return failingBase.query(sql, params);
    };
    const failingPool = {
      calls: failingBase.calls,
      query,
      connect: async () => ({ query, release: () => undefined }),
    };

    await expect(
      materializeRuntimeManualSkills({
        pool: failingPool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [],
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(PromptSkillHostCleanupError);
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    }

    await materializeRuntimeManualSkills({
      pool: failingPool as never,
      cwdPath,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      bindings: [],
      chatContextRoot: null,
    });
    expect(failingPool.calls.some((call) => call.sql.includes("store task prompt manual skill projection state"))).toBe(
      true,
    );
  });

  test("fences an unsafe private project target without mutating shared cwd", async () => {
    const artifactsRoot = await tempRoot();
    const cwdPath = join(artifactsRoot, "projects", PROJECT_ID);
    await mkdir(cwdPath, { recursive: true });
    const chatContextRoot = await publishTestChatContext(cwdPath, "current-chat", TASK_ID);
    const outside = await tempRoot();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const sharedSkillRoot = join(cwdPath, providerDir, "skills", "launch-qa");
      await mkdir(sharedSkillRoot, { recursive: true });
      await Bun.write(join(sharedSkillRoot, "SKILL.md"), "# Launch QA v1");
    }
    const privateCodexRoot = join(chatContextRoot, ".codex", "skills", "launch-qa");
    await mkdir(privateCodexRoot, { recursive: true });
    await Bun.write(join(privateCodexRoot, "SKILL.md"), "# private stale");
    await symlink(outside, join(chatContextRoot, ".claude"), "dir");

    const pool = poolWithRows(
      [
        [
          {
            slug: "launch-qa",
            source_kind: "manual",
            version_id: VERSION_V1,
            manifest: v1Manifest(),
          },
        ],
      ],
      ["launch-qa"],
      PROJECT_ID,
    );
    await expect(
      materializeRuntimeManualSkills({
        pool: pool as never,
        cwdPath,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        bindings: [promptBinding()],
        chatContextRoot,
      }),
    ).rejects.toBeInstanceOf(PromptSkillHostCleanupError);

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(cwdPath, providerDir, "skills", "launch-qa", "SKILL.md")).exists()).toBe(true);
    }
    expect(await Bun.file(join(privateCodexRoot, "SKILL.md")).exists()).toBe(true);
    expect(frozenSkillCall(pool)).toBeUndefined();
    expect(await Bun.file(join(outside, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
  });
});

describe("materializeAvailableRuntimeManualSkills", () => {
  const SESSION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const USER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  function actorRow(projectId: string | null = null) {
    return {
      team_id: TEAM_ID,
      project_id: projectId,
      actor_user_id: USER_ID,
    };
  }

  function availableRow(overrides: Record<string, unknown> = {}) {
    return {
      id: SKILL_ID,
      slug: "launch-qa",
      name: "Launch QA",
      visibility: "private",
      status: "active",
      owner_team_id: TEAM_ID,
      created_by: USER_ID,
      version_id: VERSION_V1,
      version_label: "v1",
      manifest: v1Manifest("# Available Launch QA\nREQUIRED_MARKER"),
      ...overrides,
    };
  }

  function manifestWithFileCount(fileCount: number, skillContent = "# Skill") {
    return {
      entrypoint: "SKILL.md",
      files: [
        { path: "SKILL.md", content: skillContent },
        ...Array.from({ length: fileCount - 1 }, (_, index) => ({ path: `file-${index}.md`, content: "" })),
      ],
    };
  }

  test("materializes actor-authorized available skills into an exact private catalog tree", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([[actorRow()], [availableRow()]]);

    const result = await materializeAvailableRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result).toEqual({
      status: "ready",
      entryCount: 1,
      truncated: false,
    });
    expect(pool.calls[0]?.params).toEqual([TASK_ID, SESSION_ID, MESSAGE_ID]);
    expect(pool.calls[0]?.sql).toContain("am.content #>> '{author,id}'");
    expect(pool.calls[1]?.params).toEqual([USER_ID, TEAM_ID, null]);
    expect(pool.calls[1]?.sql).toContain("sb.settings->>'mode' = 'available'");
    expect(pool.calls[1]?.sql).toContain("s.created_by = $1::uuid");
    expect(pool.calls[1]?.sql).toContain("s.visibility <> 'private'");

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      const root = join(cwdPath, providerDir, "skills", "studio-saved-skill-catalog");
      expect(await readFile(join(root, "launch-qa", ".skill", "SKILL.md"), "utf8")).toContain("REQUIRED_MARKER");
      const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
      expect(catalog).toEqual({
        truncated: false,
        skills: [
          {
            name: "Launch QA",
            slug: "launch-qa",
            version_id: VERSION_V1,
            version_label: "v1",
            handbook_path: "launch-qa/.skill/SKILL.md",
            status: "ready",
          },
        ],
      });
    }
  });

  test("marks missing or empty instructions unavailable instead of inventing content", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [actorRow()],
      [
        availableRow({
          manifest: {
            entrypoint: "SKILL.md",
            files: [{ path: "SKILL.md", content: "  " }],
          },
        }),
      ],
    ]);

    const result = await materializeAvailableRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result.status).toBe("ready");
    const catalog = JSON.parse(
      await readFile(join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "catalog.json"), "utf8"),
    );
    expect(catalog.skills[0]).toMatchObject({
      slug: "launch-qa",
      status: "unavailable",
      reason: "saved skill has no SKILL.md",
    });
    expect(
      await Bun.file(
        join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "launch-qa", ".skill", "SKILL.md"),
      ).exists(),
    ).toBe(false);
  });

  test("rejects canonical path aliases instead of letting a later file replace the checked handbook", async () => {
    const cwdPath = await tempRoot();
    const pool = poolWithRows([
      [actorRow()],
      [
        availableRow({
          manifest: {
            entrypoint: "SKILL.md",
            files: [
              { path: "SKILL.md", content: "SAFE_BODY" },
              { path: " SKILL.md ", content: "" },
            ],
          },
        }),
      ],
    ]);

    const result = await materializeAvailableRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result).toEqual({
      status: "ready",
      entryCount: 1,
      truncated: false,
    });
    const root = join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog");
    const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
    expect(catalog.skills[0]).toMatchObject({
      status: "unavailable",
      reason: "saved skill manifest is invalid",
    });
    expect(await Bun.file(join(root, "launch-qa", ".skill", "SKILL.md")).exists()).toBe(false);
  });

  test("exactly replaces a prior available catalog so revoked skills cannot remain readable", async () => {
    const cwdPath = await tempRoot();
    await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[actorRow()], [availableRow()]]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    const result = await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[actorRow()], []]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result).toEqual({
      status: "ready",
      entryCount: 0,
      truncated: false,
    });
    const root = join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog");
    expect(await Bun.file(join(root, "launch-qa", ".skill", "SKILL.md")).exists()).toBe(false);
    expect(JSON.parse(await readFile(join(root, "catalog.json"), "utf8"))).toEqual({
      truncated: false,
      skills: [],
    });
  });

  test("fails closed when a project chat has no private context root", async () => {
    const cwdPath = await tempRoot();
    const projectId = "99999999-9999-4999-8999-999999999999";
    const pool = poolWithRows([[actorRow(projectId)]]);

    const result = await materializeAvailableRuntimeManualSkills({
      pool: pool as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result).toEqual({
      status: "unavailable",
      entryCount: 0,
      truncated: false,
    });
    expect(pool.calls).toHaveLength(1);
    expect(
      await Bun.file(join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "catalog.json")).exists(),
    ).toBe(false);
  });

  test("clears the prior private host catalog when the current message actor is unavailable", async () => {
    const cwdPath = await tempRoot();
    await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[actorRow()], [availableRow()]]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    const result = await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[{ ...actorRow(), actor_user_id: null }]]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result).toEqual({
      status: "unavailable",
      entryCount: 0,
      truncated: false,
    });
    const root = join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog");
    expect(await Bun.file(join(root, "launch-qa", ".skill", "SKILL.md")).exists()).toBe(false);
  });

  test("fails closed when all-provider host catalog cleanup cannot be proven", async () => {
    const cwdPath = await tempRoot();
    const outside = await tempRoot();
    await mkdir(join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "launch-qa"), {
      recursive: true,
    });
    await Bun.write(
      join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "launch-qa", "SKILL.md"),
      "PRIVATE V1",
    );
    await symlink(outside, join(cwdPath, ".claude"), "dir");

    await expect(
      materializeAvailableRuntimeManualSkills({
        pool: poolWithRows([[actorRow()], [availableRow()]]) as never,
        cwdPath,
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        messageId: MESSAGE_ID,
        chatContextRoot: null,
      }),
    ).rejects.toBeInstanceOf(SavedSkillCatalogHostCleanupError);
  });

  test("marks an over-file-limit available skill unavailable without writing it", async () => {
    const cwdPath = await tempRoot();
    const manifest = {
      entrypoint: "SKILL.md",
      files: [
        { path: "SKILL.md", content: "# Launch QA" },
        ...Array.from({ length: 32 }, (_, index) => ({
          path: `file-${index}.md`,
          content: "",
        })),
      ],
    };
    const result = await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[actorRow()], [availableRow({ manifest })]]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result.status).toBe("ready");
    const root = join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog");
    const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
    expect(catalog.skills[0]).toMatchObject({
      status: "unavailable",
      reason: "saved skill has too many files to load in this turn",
    });
    expect(await Bun.file(join(root, "launch-qa", ".skill", "SKILL.md")).exists()).toBe(false);
  });

  test("truncates the catalog at 50 actor-authorized skills", async () => {
    const cwdPath = await tempRoot();
    const rows = Array.from({ length: 51 }, (_, index) =>
      availableRow({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        slug: `skill-${index}`,
        name: `Skill ${index}`,
      }),
    );
    const result = await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[actorRow()], rows]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    expect(result).toEqual({
      status: "ready",
      entryCount: 50,
      truncated: true,
    });
    const catalog = JSON.parse(
      await readFile(join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "catalog.json"), "utf8"),
    );
    expect(catalog.truncated).toBe(true);
    expect(catalog.skills).toHaveLength(50);
    expect(catalog.skills.some((skill: { slug: string }) => skill.slug === "skill-50")).toBe(false);
  });

  test("keeps a later small skill ready after the 8 MiB catalog byte budget rejects an earlier skill", async () => {
    const cwdPath = await tempRoot();
    const exactTwoMegabyteManifest = {
      entrypoint: "SKILL.md",
      files: Array.from({ length: 10 }, (_, index) => ({
        path: index === 0 ? "SKILL.md" : `large-${index}.md`,
        content: index === 0 ? `# Large\n${"x".repeat(199_992)}` : "x".repeat(200_000),
      })),
    };
    const crossingManifest = {
      entrypoint: "SKILL.md",
      files: [
        { path: "SKILL.md", content: `# Crossing\n${"x".repeat(99_989)}` },
        { path: "part-1.md", content: "x".repeat(200_000) },
        { path: "part-2.md", content: "x".repeat(200_000) },
      ],
    };
    const rows = [
      ...Array.from({ length: 4 }, (_, index) =>
        availableRow({
          id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          slug: `large-${index}`,
          name: `Large ${index}`,
          manifest: exactTwoMegabyteManifest,
        }),
      ),
      availableRow({
        id: "20000000-0000-4000-8000-000000000000",
        slug: "crossing",
        name: "Crossing",
        manifest: crossingManifest,
      }),
      availableRow({
        id: "30000000-0000-4000-8000-000000000000",
        slug: "later-small",
        name: "Later Small",
        manifest: v1Manifest("# Later Small"),
      }),
    ];

    await materializeAvailableRuntimeManualSkills({
      pool: poolWithRows([[actorRow()], rows]) as never,
      cwdPath,
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      messageId: MESSAGE_ID,
      chatContextRoot: null,
    });

    const root = join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog");
    const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
    expect(catalog.skills.filter((skill: { status: string }) => skill.status === "ready")).toHaveLength(5);
    expect(catalog.skills.find((skill: { slug: string }) => skill.slug === "crossing")).toMatchObject({
      status: "unavailable",
      reason: "saved skill is too large to load in this turn",
    });
    expect(catalog.skills.find((skill: { slug: string }) => skill.slug === "later-small")).toMatchObject({
      status: "ready",
    });
    expect(await Bun.file(join(root, "crossing", ".skill", "SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(root, "later-small", ".skill", "SKILL.md")).exists()).toBe(true);
  });

  test.each([
    [31, "ready"],
    [32, "unavailable"],
  ] as const)(
    "enforces the 1,600-file catalog boundary with a %i-file final skill",
    async (lastFileCount, status) => {
      const cwdPath = await tempRoot();
      const rows = [
        ...Array.from({ length: 49 }, (_, index) =>
          availableRow({
            id: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
            slug: `full-${index}`,
            name: `Full ${index}`,
            manifest: manifestWithFileCount(32),
          }),
        ),
        availableRow({
          id: "50000000-0000-4000-8000-000000000000",
          slug: "boundary",
          name: "Boundary",
          manifest: manifestWithFileCount(lastFileCount),
        }),
      ];

      await materializeAvailableRuntimeManualSkills({
        pool: poolWithRows([[actorRow()], rows]) as never,
        cwdPath,
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        messageId: MESSAGE_ID,
        chatContextRoot: null,
      });

      const root = join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog");
      const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
      expect(catalog.skills.find((skill: { slug: string }) => skill.slug === "boundary")).toMatchObject({ status });
      expect(await Bun.file(join(root, "boundary", ".skill", "SKILL.md")).exists()).toBe(status === "ready");
    },
    20_000,
  );
});
