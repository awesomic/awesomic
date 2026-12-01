import { describe, expect, test } from "bun:test";
import { appendFileSync, closeSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import {
  allocateTaskChatContext,
  CHAT_CONTEXT_DELETE_QUEUE_ROOT,
  ensureTaskChatContextInitialized,
  normalizeChatContextSlug,
  resolveChatContextRoot,
  stagePersistedChatContextDeletion,
} from "../chat-context.ts";
import { type LegacyRelocationLimits, populateLegacyRelocationStaging } from "../chat-context-relocation.ts";
import {
  assertPublishedChatContextReceipt,
  cleanupOrphanChatContextStaging,
  hasChatContextPublicationReceipt,
  openExistingExternalContextParent,
  openSafeExternalContextParent,
  prepareChatContextPublication,
  publishPreparedChatContext,
  recoverChatContextPublication,
} from "../chat-context-store.ts";
import { DIRECTORY_OPEN_FLAGS } from "../directory-fd.ts";
import { resolveChatContextForTaskWorkspace } from "../workspace.ts";

const TASK_ID = "00000000-0000-4000-8000-000000000010";
const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const MISSING_KEY_SUBPROCESS_ENV = "SOMIC_TEST_MISSING_CHAT_CONTEXT_KEY";

describe("chat context slug contract", () => {
  test("uses the site-name ASCII normalization and strips Unicode/confusables", () => {
    expect(normalizeChatContextSlug("  ACME Launch Page!!!  ")).toBe("acme-launch-page");
    expect(normalizeChatContextSlug("Сonfusable Café 🚀")).toBe("onfusable-caf");
  });

  test("uses a safe non-empty fallback", () => {
    expect(normalizeChatContextSlug("日本語 🚀")).toBe("chat");
  });

  test("trims hyphens exposed by the length boundary", () => {
    const oneHyphen = normalizeChatContextSlug(`${"a".repeat(47)}-tail`);

    expect(oneHyphen).toBe("a".repeat(47));
    expect(oneHyphen.length).toBeLessThanOrEqual(48);
    expect(oneHyphen).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
    expect(oneHyphen).not.toContain("--");
  });

  test("keeps the physical context outside the canonical workspace", () => {
    expect(resolveChatContextRoot(`/srv/artifacts/projects/${PROJECT_ID}`, "launch-page")).toBe(
      `/srv/artifacts/.somic-chat-contexts/${PROJECT_ID}/launch-page`,
    );
    expect(() => resolveChatContextRoot(`/srv/artifacts/projects/${PROJECT_ID}`, "../escape")).toThrow(
      /invalid chat context slug/,
    );
  });

  test("keeps one canonical durable deletion queue outside project workspaces", () => {
    expect(CHAT_CONTEXT_DELETE_QUEUE_ROOT).toBe(join(process.cwd(), "artifacts", "_chat-context-delete"));
  });
});

describe("atomic chat context allocation", () => {
  test("two concurrent same-title tasks get exactly one bare slug", async () => {
    const pool = atomicAllocationPool();
    const [first, second] = await Promise.all([
      allocateTaskChatContext(pool, {
        taskId: "00000000-0000-4000-8000-000000000001",
        projectId: "10000000-0000-4000-8000-000000000001",
        title: "Launch page",
      }),
      allocateTaskChatContext(pool, {
        taskId: "00000000-0000-4000-8000-000000000002",
        projectId: "10000000-0000-4000-8000-000000000001",
        title: "Launch page",
      }),
    ]);

    expect([first.slug, second.slug].sort()).toEqual(["launch-page", "launch-page-2"]);
  });

  test("concurrent first-turn allocation for one task converges on one row", async () => {
    const pool = atomicAllocationPool();
    const input = {
      taskId: "00000000-0000-4000-8000-000000000003",
      projectId: "10000000-0000-4000-8000-000000000001",
      title: "Campaign",
    };
    const [first, second] = await Promise.all([
      allocateTaskChatContext(pool, input),
      allocateTaskChatContext(pool, input),
    ]);

    expect(first).toEqual(second);
    expect(first.slug).toBe("campaign");
  });

  test("persisted allocation remains stable after a title rename", async () => {
    const pool = atomicAllocationPool();
    const identity = {
      taskId: "00000000-0000-4000-8000-000000000004",
      projectId: "10000000-0000-4000-8000-000000000001",
    };
    expect((await allocateTaskChatContext(pool, { ...identity, title: "Original title" })).slug).toBe("original-title");
    expect((await allocateTaskChatContext(pool, { ...identity, title: "Renamed chat" })).slug).toBe("original-title");
  });
});

describe("chat context initialization hardening", () => {
  test.serial("rejects a missing authentication key before creating external context state", async () => {
    if (process.env[MISSING_KEY_SUBPROCESS_ENV] !== "1") {
      await runCurrentTestWithoutSecretKey(
        "rejects a missing authentication key before creating external context state",
        MISSING_KEY_SUBPROCESS_ENV,
      );
      return;
    }
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-missing-key-");
    const storeRoot = join(artifactsRoot, ".somic-chat-contexts");
    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch"), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow("SOMIC_SECRET_ENC_KEY is not configured");
    await expect(lstat(storeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects rather than adopts a pre-planted external context root", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-preplant-");
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "attacker.txt"), "untrusted");
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow(/publish target already exists|store permissions are unsafe|unknown entry/);

    expect(await readFile(join(root, "attacker.txt"), "utf-8")).toBe("untrusted");
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("publishes a fresh context with trusted capabilities", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-fresh-");
    const root = resolveChatContextRoot(cwd, "launch");
    const pool = initializationPool("launch");

    expect(
      await ensureTaskChatContextInitialized(
        pool,
        {
          taskId: TASK_ID,
          projectId: PROJECT_ID,
          slug: "launch",
          cwdPath: cwd,
        },
        {
          installCapabilities: async (contextRoot) => {
            pool.events.push("INSTALL");
            await mkdir(join(contextRoot, ".codex"), { recursive: true });
            await writeFile(join(contextRoot, ".codex", "trusted.txt"), "trusted");
          },
        },
      ),
    ).toBe(root);

    expect(await readFile(join(root, ".codex", "trusted.txt"), "utf-8")).toBe("trusted");
    expect(pool.events).toEqual(["BEGIN", "TASK_LOCK", "CONTEXT_LOCK", "INSTALL", "INITIALIZED", "COMMIT"]);
  });

  test("relocates a trusted legacy tree into fresh external inodes", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-");
    const legacyRoot = join(cwd, ".context", "launch");
    const legacyFile = join(legacyRoot, ".codex", "session.json");
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(join(legacyRoot, ".codex"), { recursive: true, mode: 0o700 });
    await writeFile(legacyFile, "legacy-state");
    await chmod(legacyFile, 0o4751);
    const legacyRootIdentity = await stat(legacyRoot);
    const legacyFileIdentity = await stat(legacyFile);

    expect(
      await ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);

    expect(await readFile(join(root, ".codex", "session.json"), "utf8")).toBe("legacy-state");
    expect((await stat(root)).ino).not.toBe(legacyRootIdentity.ino);
    const relocatedFileIdentity = await stat(join(root, ".codex", "session.json"));
    expect(relocatedFileIdentity.ino).not.toBe(legacyFileIdentity.ino);
    expect(relocatedFileIdentity.nlink).toBe(1);
    expect(relocatedFileIdentity.mode & 0o777).toBe(0o751);
    expect(relocatedFileIdentity.mode & 0o7000).toBe(0);
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("relocates every initialized legacy chat in the locked project before returning the active chat", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-project-legacy-");
    const siblingTaskId = "00000000-0000-4000-8000-000000000011";
    await mkdir(join(cwd, ".context", "launch"), { recursive: true });
    await mkdir(join(cwd, ".context", "brief"), { recursive: true });
    await writeFile(join(cwd, ".context", "launch", "state.txt"), "active");
    await writeFile(join(cwd, ".context", "brief", "state.txt"), "sibling");
    const initializedAt = new Date();
    const pool = initializationPool("launch", initializedAt, {
      projectRows: [
        { taskId: TASK_ID, slug: "launch", initializedAt },
        { taskId: siblingTaskId, slug: "brief", initializedAt },
      ],
    });

    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(resolveChatContextRoot(cwd, "launch"));

    expect(await readFile(join(resolveChatContextRoot(cwd, "launch"), "state.txt"), "utf8")).toBe("active");
    expect(await readFile(join(resolveChatContextRoot(cwd, "brief"), "state.txt"), "utf8")).toBe("sibling");
    await expect(lstat(join(cwd, ".context"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("still relocates an old chat whose .context also holds the user's own files, and keeps those files", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-with-project-data-");
    await mkdir(join(cwd, ".context", "launch"), { recursive: true });
    await writeFile(join(cwd, ".context", "launch", "state.txt"), "legacy");
    await writeFile(join(cwd, ".context", "notes.md"), "keep");

    expect(
      await ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(resolveChatContextRoot(cwd, "launch"));

    expect(await readFile(join(resolveChatContextRoot(cwd, "launch"), "state.txt"), "utf8")).toBe("legacy");
    await expect(lstat(join(cwd, ".context", "launch"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(cwd, ".context"))).toEqual(["notes.md"]);
  });

  test.each([
    { name: "replaced by a file", plant: (path: string) => writeFile(path, "keep") },
    { name: "deleted", plant: async () => {} },
  ])("an old chat whose .context folder was $name fails alone, never its project's other chats", async (fixture) => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-lost-legacy-");
    const oldTaskId = "00000000-0000-4000-8000-000000000011";
    await publishInitializedTestContext(cwd, "launch", TASK_ID);
    await mkdir(join(cwd, ".context"), { recursive: true });
    await fixture.plant(join(cwd, ".context", "brief"));
    const initializedAt = new Date();
    const projectRows = [
      { taskId: TASK_ID, slug: "launch", initializedAt },
      { taskId: oldTaskId, slug: "brief", initializedAt },
    ];

    expect(
      await ensureTaskChatContextInitialized(initializationPool("launch", initializedAt, { projectRows }), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(resolveChatContextRoot(cwd, "launch"));
    await expect(
      ensureTaskChatContextInitialized(initializationPool("brief", initializedAt, { projectRows }), {
        taskId: oldTaskId,
        projectId: PROJECT_ID,
        slug: "brief",
        cwdPath: cwd,
      }),
    ).rejects.toThrow("initialized chat context has neither an external root nor a trusted legacy root");
    if (fixture.name === "replaced by a file") {
      expect(await readFile(join(cwd, ".context", "brief"), "utf8")).toBe("keep");
    }
  });

  test.each([
    {
      name: "a folder named like an uninitialized chat",
      entry: "draft",
      projectRows: [
        { taskId: TASK_ID, slug: "launch", initializedAt: new Date() },
        { taskId: "00000000-0000-4000-8000-000000000012", slug: "draft", initializedAt: null },
      ],
    },
    {
      name: "a folder named like no chat",
      entry: "ghost",
      projectRows: [{ taskId: TASK_ID, slug: "launch", initializedAt: new Date() }],
    },
    {
      name: "a folder named like the starting chat itself",
      entry: "launch",
      projectRows: [{ taskId: TASK_ID, slug: "launch", initializedAt: null }],
    },
    {
      name: "a folder named like a running chat",
      entry: "launch",
      projectRows: [{ taskId: TASK_ID, slug: "launch", initializedAt: new Date() }],
    },
  ])("leaves $name in the project's .context alone and starts the chat", async (fixture) => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-project-data-");
    const active = fixture.projectRows[0];
    if (active?.initializedAt) await publishInitializedTestContext(cwd, "launch", TASK_ID);
    const projectData = join(cwd, ".context", fixture.entry);
    await mkdir(projectData, { recursive: true });
    await writeFile(join(projectData, "notes.md"), "keep");
    const pool = initializationPool("launch", active?.initializedAt ?? null, { projectRows: fixture.projectRows });

    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(resolveChatContextRoot(cwd, "launch"));

    expect(await readFile(join(projectData, "notes.md"), "utf8")).toBe("keep");
    expect(await Bun.file(join(resolveChatContextRoot(cwd, "launch"), "notes.md")).exists()).toBe(false);
  });

  test.each([
    {
      name: "a synced file under .context",
      plant: async (cwd: string) => {
        await mkdir(join(cwd, ".context"));
        await writeFile(join(cwd, ".context", "notes.md"), "keep");
      },
      kept: (cwd: string) => readFile(join(cwd, ".context", "notes.md"), "utf8"),
    },
    {
      name: "a .context file instead of a folder",
      plant: (cwd: string) => writeFile(join(cwd, ".context"), "keep"),
      kept: (cwd: string) => readFile(join(cwd, ".context"), "utf8"),
    },
  ])("$name never stops a later turn of any chat in the project", async (fixture) => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-project-file-");
    const siblingTaskId = "00000000-0000-4000-8000-000000000011";
    await publishInitializedTestContext(cwd, "launch", TASK_ID);
    await publishInitializedTestContext(cwd, "brief", siblingTaskId);
    await fixture.plant(cwd);
    const initializedAt = new Date();
    const projectRows = [
      { taskId: TASK_ID, slug: "launch", initializedAt },
      { taskId: siblingTaskId, slug: "brief", initializedAt },
    ];

    for (const [taskId, slug] of [
      [TASK_ID, "launch"],
      [siblingTaskId, "brief"],
    ] as const) {
      expect(
        await ensureTaskChatContextInitialized(initializationPool(slug, initializedAt, { projectRows }), {
          taskId,
          projectId: PROJECT_ID,
          slug,
          cwdPath: cwd,
        }),
      ).toBe(resolveChatContextRoot(cwd, slug));
    }
    expect(await fixture.kept(cwd)).toBe("keep");
  });

  // Root ignores directory permissions, so an unreadable .context cannot be staged.
  test.skipIf(process.getuid?.() === 0)(
    "an unreadable .context fails only the old chat that needs it, never its project's other chats",
    async () => {
      const { cwd } = await createCanonicalProjectWorkspace("chat-context-unreadable-legacy-");
      const oldTaskId = "00000000-0000-4000-8000-000000000011";
      await publishInitializedTestContext(cwd, "launch", TASK_ID);
      await mkdir(join(cwd, ".context", "brief"), { recursive: true, mode: 0o700 });
      await writeFile(join(cwd, ".context", "brief", "state.txt"), "legacy");
      const initializedAt = new Date();
      const projectRows = [
        { taskId: TASK_ID, slug: "launch", initializedAt },
        { taskId: oldTaskId, slug: "brief", initializedAt },
      ];
      await chmod(join(cwd, ".context"), 0o000);
      try {
        expect(
          await ensureTaskChatContextInitialized(initializationPool("launch", initializedAt, { projectRows }), {
            taskId: TASK_ID,
            projectId: PROJECT_ID,
            slug: "launch",
            cwdPath: cwd,
          }),
        ).toBe(resolveChatContextRoot(cwd, "launch"));
        await expect(
          ensureTaskChatContextInitialized(initializationPool("brief", initializedAt, { projectRows }), {
            taskId: oldTaskId,
            projectId: PROJECT_ID,
            slug: "brief",
            cwdPath: cwd,
          }),
        ).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await chmod(join(cwd, ".context"), 0o700);
      }
      expect(await readFile(join(cwd, ".context", "brief", "state.txt"), "utf8")).toBe("legacy");
    },
  );

  test("recovers a published legacy copy after a pre-commit crash", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-crash-");
    const legacyRoot = join(cwd, ".context", "launch");
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "state.txt"), "state");
    const pool = initializationPool("launch", new Date());

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyPublish: async () => {
            throw new Error("simulated crash after legacy publish");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after legacy publish");

    expect(await readFile(join(legacyRoot, "state.txt"), "utf8")).toBe("state");
    expect(await readFile(join(root, "state.txt"), "utf8")).toBe("state");
    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "state.txt"), "utf8")).toBe("state");
  });

  test.each([
    {
      name: "a file added to the old chat folder",
      change: (cwd: string) => writeFile(join(cwd, ".context", "launch", "notes.md"), "keep"),
      kept: (cwd: string) => readFile(join(cwd, ".context", "launch", "notes.md"), "utf8"),
    },
    {
      name: "the old chat folder replaced by a file",
      change: async (cwd: string) => {
        await rename(join(cwd, ".context", "launch"), join(cwd, ".context", "launch-moved"));
        await writeFile(join(cwd, ".context", "launch"), "keep");
      },
      kept: (cwd: string) => readFile(join(cwd, ".context", "launch"), "utf8"),
    },
    {
      name: "the whole .context replaced by a file",
      change: async (cwd: string) => {
        await rename(join(cwd, ".context"), join(cwd, "context-moved"));
        await writeFile(join(cwd, ".context"), "keep");
      },
      kept: (cwd: string) => readFile(join(cwd, ".context"), "utf8"),
    },
  ])("after a crash mid-relocation, $name never stops the chat and stays put", async (fixture) => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-crash-project-data-");
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(join(cwd, ".context", "launch"), { recursive: true, mode: 0o700 });
    await writeFile(join(cwd, ".context", "launch", "state.txt"), "state");
    const pool = initializationPool("launch", new Date());
    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyPublish: async () => {
            throw new Error("simulated crash after legacy publish");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after legacy publish");
    await fixture.change(cwd);

    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
    expect(await readFile(join(root, "state.txt"), "utf8")).toBe("state");
    expect(await fixture.kept(cwd)).toBe("keep");
    // The relocation is settled: the next turn does not look at `.context` again.
    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
  });

  test("recovers a parent-receipted staging root after a crash immediately after prepare", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-publication-prepare-crash-");
    const root = resolveChatContextRoot(cwd, "launch");
    const parentRoot = dirname(root);
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterPublicationPrepared: async () => {
            throw new Error("simulated crash after publication prepare");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after publication prepare");

    const preparedEntries = await readdir(parentRoot);
    expect(preparedEntries).toContain(".somic-context-launch.json");
    expect(preparedEntries.some((name) => name.startsWith(`.chat-context-init-${TASK_ID}-`))).toBe(true);
    await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });

    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
    expect((await readdir(parentRoot)).some((name) => name.startsWith(`.chat-context-init-${TASK_ID}-`))).toBe(false);
  });

  test("recovers when rename completed but the published receipt and database commit did not", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-publication-rename-crash-");
    const root = resolveChatContextRoot(cwd, "launch");
    const receipt = join(dirname(root), ".somic-context-launch.json");
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterPublicationRename: async () => {
            throw new Error("simulated crash after publication rename");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after publication rename");

    expect((await lstat(root)).isDirectory()).toBe(true);
    expect(JSON.parse(await readFile(receipt, "utf8")).phase).toBe("prepared");
    expect(pool.events.at(-1)).toBe("ROLLBACK");

    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
    expect(JSON.parse(await readFile(receipt, "utf8")).phase).toBe("published");
  });

  test("rejects a forged prepared receipt before trusting an uninitialized staging root", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-forged-prepared-receipt-");
    const root = resolveChatContextRoot(cwd, "launch");
    const receiptPath = join(dirname(root), ".somic-context-launch.json");
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterPublicationPrepared: async () => {
            throw new Error("simulated crash after publication prepare");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after publication prepare");

    const forged = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
    forged.rootIno = String(BigInt(String(forged.rootIno)) + 1n);
    await writeFile(receiptPath, JSON.stringify(forged));

    await expect(
      ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow("chat context publication receipt authentication failed");
    await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects a forged published receipt before trusting an initialized root", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-forged-published-receipt-");
    const root = await ensureTaskChatContextInitialized(initializationPool("launch"), {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      slug: "launch",
      cwdPath: cwd,
    });
    const receiptPath = join(dirname(root), ".somic-context-launch.json");
    const forged = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
    forged.rootDev = String(BigInt(String(forged.rootDev)) + 1n);
    await writeFile(receiptPath, JSON.stringify(forged));

    const parent = await openExistingExternalContextParent(cwd, PROJECT_ID);
    if (!parent) throw new Error("expected external context parent");
    const contextHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      expect(() => hasChatContextPublicationReceipt(parent.parentFd, "launch")).toThrow(
        "chat context publication receipt authentication failed",
      );
      expect(() =>
        recoverChatContextPublication({
          parentFd: parent.parentFd,
          taskId: TASK_ID,
          projectId: PROJECT_ID,
          slug: "launch",
        }),
      ).toThrow("chat context publication receipt authentication failed");
      expect(() =>
        assertPublishedChatContextReceipt({
          parentFd: parent.parentFd,
          taskId: TASK_ID,
          projectId: PROJECT_ID,
          slug: "launch",
          contextFd: contextHandle.fd,
        }),
      ).toThrow("chat context publication receipt authentication failed");
      await expect(
        publishPreparedChatContext({
          parentFd: parent.parentFd,
          taskId: TASK_ID,
          projectId: PROJECT_ID,
          slug: "launch",
        }),
      ).rejects.toThrow("chat context publication receipt authentication failed");
    } finally {
      await contextHandle.close();
      closeSync(parent.parentFd);
      closeSync(parent.storeFd);
      await parent.artifactsHandle.close();
    }

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow("chat context publication receipt authentication failed");
  });

  test("rejects mode drift in a published legacy copy before cleanup", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-mode-drift-");
    const legacyRoot = join(cwd, ".context", "launch");
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "run.sh"), "#!/bin/sh\nexit 0\n");
    await chmod(join(legacyRoot, "run.sh"), 0o751);
    const pool = initializationPool("launch", new Date());

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyPublish: async () => {
            throw new Error("simulated crash after legacy publish");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after legacy publish");

    await chmod(join(root, "run.sh"), 0o700);
    await expect(
      ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow("external chat context relocation target changed");
    expect((await stat(join(legacyRoot, "run.sh"))).mode & 0o777).toBe(0o751);
  });

  test("recovers without losing legacy bytes when the database commit fails", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-commit-");
    const legacyRoot = join(cwd, ".context", "launch");
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "state.txt"), "state");
    const pool = initializationPool("launch", new Date(), { failCommitOnce: true });

    await expect(
      ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow("simulated commit failure");

    expect(await readFile(join(legacyRoot, "state.txt"), "utf8")).toBe("state");
    expect(await readFile(join(root, "state.txt"), "utf8")).toBe("state");
    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("recovers a descriptor-bound legacy tombstone after cleanup crashes post-commit", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-cleanup-crash-");
    const legacyParent = join(cwd, ".context");
    const legacyRoot = join(legacyParent, "launch");
    const tombstone = join(legacyParent, `.somic-legacy-relocation-${TASK_ID}`);
    const root = resolveChatContextRoot(cwd, "launch");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "state.txt"), "state");
    const pool = initializationPool("launch", new Date());

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacySourceStage: async () => {
            throw new Error("simulated crash after legacy source stage");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after legacy source stage");

    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(tombstone, "state.txt"), "utf8")).toBe("state");
    expect(await readFile(join(root, "state.txt"), "utf8")).toBe("state");
    expect(
      await ensureTaskChatContextInitialized(pool, {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(root);
    await expect(lstat(tombstone)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "state.txt"), "utf8")).toBe("state");
  });

  test("rechecks the full external parent identity after opening the legacy parent", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-relocation-parent-swap-");
    const legacyRoot = join(cwd, ".context", "launch");
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const storeRoot = join(artifactsRoot, ".somic-chat-contexts");
    const parkedStore = join(artifactsRoot, ".somic-chat-contexts-original");
    const replacementStore = join(artifactsRoot, ".somic-chat-contexts-replacement");
    const replacementSentinel = join(replacementStore, PROJECT_ID, "sentinel.txt");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "state.txt"), "legacy state");
    const pool = initializationPool("launch", new Date());

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyPublish: async () => {
            throw new Error("simulated crash after legacy publish");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after legacy publish");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyParentOpen: async () => {
            await rename(storeRoot, parkedStore);
            await mkdir(join(storeRoot, PROJECT_ID), { recursive: true, mode: 0o700 });
            await writeFile(join(storeRoot, PROJECT_ID, "sentinel.txt"), "replacement");
            await rename(storeRoot, replacementStore);
          },
        },
      ),
    ).rejects.toThrow(/parent changed|directory child|binding changed/);

    expect(await readFile(join(legacyRoot, "state.txt"), "utf8")).toBe("legacy state");
    expect(await readFile(replacementSentinel, "utf8")).toBe("replacement");
    expect(await readFile(join(parkedStore, PROJECT_ID, "launch", "state.txt"), "utf8")).toBe("legacy state");
    expect(contextRoot).toBe(join(parkedStore, PROJECT_ID, "launch").replace(parkedStore, storeRoot));
  });

  test("rechecks the full external parent identity after staging the legacy source", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-relocation-stage-swap-");
    const legacyParent = join(cwd, ".context");
    const legacyRoot = join(legacyParent, "launch");
    const tombstone = join(legacyParent, `.somic-legacy-relocation-${TASK_ID}`);
    const storeRoot = join(artifactsRoot, ".somic-chat-contexts");
    const parkedStore = join(artifactsRoot, ".somic-chat-contexts-original");
    const replacementStore = join(artifactsRoot, ".somic-chat-contexts-replacement");
    const replacementSentinel = join(replacementStore, PROJECT_ID, "sentinel.txt");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "state.txt"), "legacy state");
    const pool = initializationPool("launch", new Date());

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyPublish: async () => {
            throw new Error("simulated crash after legacy publish");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after legacy publish");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacySourceStage: async () => {
            await rename(storeRoot, parkedStore);
            await mkdir(join(storeRoot, PROJECT_ID), { recursive: true, mode: 0o700 });
            await writeFile(join(storeRoot, PROJECT_ID, "sentinel.txt"), "replacement");
            await rename(storeRoot, replacementStore);
          },
        },
      ),
    ).rejects.toThrow(/parent changed|directory child|binding changed/);

    expect(await readFile(join(tombstone, "state.txt"), "utf8")).toBe("legacy state");
    expect(await readFile(replacementSentinel, "utf8")).toBe("replacement");
    expect(await readFile(join(parkedStore, PROJECT_ID, "launch", "state.txt"), "utf8")).toBe("legacy state");
  });

  test("never mutates legacy bytes from a relocation marker without a trusted parent receipt", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-forged-relocation-marker-");
    const legacyRoot = join(cwd, ".context", "launch");
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyRoot, "state.txt"), "legacy state");
    const parent = await openSafeExternalContextParent(cwd, PROJECT_ID);
    await mkdir(contextRoot, { mode: 0o700 });
    const sourceHandle = await open(legacyRoot, DIRECTORY_OPEN_FLAGS);
    const targetHandle = await open(contextRoot, DIRECTORY_OPEN_FLAGS);
    try {
      populateLegacyRelocationStaging({
        sourceFd: sourceHandle.fd,
        targetFd: targetHandle.fd,
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
      });
    } finally {
      await targetHandle.close();
      await sourceHandle.close();
      closeSync(parent.parentFd);
      closeSync(parent.storeFd);
      await parent.artifactsHandle.close();
    }

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow(/provenance|receipt/);
    expect(await readFile(join(legacyRoot, "state.txt"), "utf8")).toBe("legacy state");
  });

  test("rejects symlinks and hardlinks in a legacy context without deleting them", async () => {
    const symlinkWorkspace = await createCanonicalProjectWorkspace("chat-context-legacy-link-");
    const outside = await mkdtemp(join(tmpdir(), "chat-context-outside-"));
    const symlinkRoot = join(symlinkWorkspace.cwd, ".context", "launch");
    await mkdir(symlinkRoot, { recursive: true });
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(join(outside, "keep.txt"), join(symlinkRoot, "link.txt"));

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: symlinkWorkspace.cwd,
      }),
    ).rejects.toThrow(/unsafe entry/);
    expect((await lstat(join(symlinkRoot, "link.txt"))).isSymbolicLink()).toBe(true);

    const hardlinkWorkspace = await createCanonicalProjectWorkspace("chat-context-legacy-hardlink-");
    const hardlinkRoot = join(hardlinkWorkspace.cwd, ".context", "launch");
    const publicFile = join(hardlinkWorkspace.cwd, "public.txt");
    await mkdir(hardlinkRoot, { recursive: true });
    await writeFile(publicFile, "shared-inode");
    await link(publicFile, join(hardlinkRoot, "state.txt"));

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: hardlinkWorkspace.cwd,
      }),
    ).rejects.toThrow(/hardlinked/);
    expect(await readFile(publicFile, "utf8")).toBe("shared-inode");
  });

  test.each([
    {
      name: "depth",
      limits: { maxDepth: 1, maxEntries: 16, maxFileBytes: 1024, maxTotalBytes: 4096 },
      arrange: async (root: string) => {
        await mkdir(join(root, "one", "two"), { recursive: true });
        await writeFile(join(root, "one", "two", "state.txt"), "state");
      },
      error: /maximum depth/,
    },
    {
      name: "entry count",
      limits: { maxDepth: 4, maxEntries: 2, maxFileBytes: 1024, maxTotalBytes: 4096 },
      arrange: async (root: string) => {
        await Promise.all(["a", "b", "c"].map((name) => writeFile(join(root, `${name}.txt`), name)));
      },
      error: /entry-count limit/,
    },
    {
      name: "per-file bytes for a sparse file",
      limits: { maxDepth: 4, maxEntries: 4, maxFileBytes: 3, maxTotalBytes: 4096 },
      arrange: async (root: string) => {
        const sparse = await open(join(root, "state.bin"), "w");
        try {
          await sparse.write(Buffer.from([0x41]), 0, 1, 4);
        } finally {
          await sparse.close();
        }
      },
      error: /per-file byte limit/,
    },
    {
      name: "total bytes",
      limits: { maxDepth: 4, maxEntries: 4, maxFileBytes: 4, maxTotalBytes: 5 },
      arrange: async (root: string) => {
        await writeFile(join(root, "one.txt"), "one");
        await writeFile(join(root, "two.txt"), "two");
      },
      error: /total byte limit/,
    },
  ])("rejects legacy relocation that exceeds the $name limit without mutating its source", async (fixture) => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-legacy-limit-"));
    const source = join(root, "source");
    const target = join(root, "target");
    await mkdir(source);
    await mkdir(target);
    await fixture.arrange(source);
    const before = await readTreeBytes(source);
    const sourceHandle = await open(source, DIRECTORY_OPEN_FLAGS);
    const targetHandle = await open(target, DIRECTORY_OPEN_FLAGS);
    try {
      expect(() =>
        populateLegacyRelocationStaging({
          sourceFd: sourceHandle.fd,
          targetFd: targetHandle.fd,
          taskId: TASK_ID,
          projectId: PROJECT_ID,
          slug: "launch",
          limits: fixture.limits satisfies LegacyRelocationLimits,
        }),
      ).toThrow(fixture.error);
    } finally {
      await targetHandle.close();
      await sourceHandle.close();
    }
    expect(await readTreeBytes(source)).toEqual(before);
  });

  test("rejects a legacy file that grows during streaming copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "chat-context-legacy-grow-"));
    const source = join(root, "source");
    const target = join(root, "target");
    const sourceFile = join(source, "state.bin");
    await mkdir(source);
    await mkdir(target);
    await writeFile(sourceFile, Buffer.alloc(128 * 1024, 0x41));
    const sourceHandle = await open(source, DIRECTORY_OPEN_FLAGS);
    const targetHandle = await open(target, DIRECTORY_OPEN_FLAGS);
    let grew = false;
    try {
      expect(() =>
        populateLegacyRelocationStaging({
          sourceFd: sourceHandle.fd,
          targetFd: targetHandle.fd,
          taskId: TASK_ID,
          projectId: PROJECT_ID,
          slug: "launch",
          limits: { maxDepth: 4, maxEntries: 4, maxFileBytes: 256 * 1024, maxTotalBytes: 256 * 1024 },
          afterFileChunk: () => {
            if (grew) return;
            grew = true;
            appendFileSync(sourceFile, "growth");
          },
        }),
      ).toThrow(/changed/);
    } finally {
      await targetHandle.close();
      await sourceHandle.close();
    }
    expect(grew).toBe(true);
    expect((await stat(sourceFile)).size).toBe(128 * 1024 + 6);
  });

  test("an end-to-end relocation limit failure leaves the legacy source untouched and publishes no root", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-legacy-limit-e2e-");
    const legacyRoot = join(cwd, ".context", "launch");
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(legacyRoot, "one.txt"), "one");
    await writeFile(join(legacyRoot, "two.txt"), "two");
    const before = await readTreeBytes(legacyRoot);
    const contextRoot = resolveChatContextRoot(cwd, "launch");

    await expect(
      ensureTaskChatContextInitialized(
        initializationPool("launch", new Date()),
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          legacyRelocationLimits: {
            maxDepth: 4,
            maxEntries: 4,
            maxFileBytes: 4,
            maxTotalBytes: 5,
          },
        },
      ),
    ).rejects.toThrow(/total byte limit/);

    expect(await readTreeBytes(legacyRoot)).toEqual(before);
    expect(await Bun.file(contextRoot).exists()).toBe(false);
    expect(
      (await readdir(join(cwd, "..", "..", ".somic-chat-contexts", PROJECT_ID))).filter((name) =>
        name.startsWith(".chat-context-init-"),
      ),
    ).toEqual([]);
  });

  test("fails closed on an external slug symlink planted while trusted capabilities install", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-target-race-");
    const outside = await mkdtemp(join(tmpdir(), "chat-context-outside-"));
    const root = resolveChatContextRoot(cwd, "launch");
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          installCapabilities: async (stagingRoot) => {
            await symlink(outside, root);
            await mkdir(join(stagingRoot, ".codex"), { recursive: true });
            await writeFile(join(stagingRoot, ".codex", "trusted.txt"), "trusted");
          },
        },
      ),
    ).rejects.toThrow(/publish target was planted/);

    expect((await lstat(root)).isSymbolicLink()).toBe(true);
    expect(await Bun.file(join(outside, ".codex", "trusted.txt")).exists()).toBe(false);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("exclusive publication preserves a target planted in the final rename window", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-exclusive-race-");
    const root = resolveChatContextRoot(cwd, "launch");
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          installCapabilities: async (stagingRoot) => {
            await writeFile(join(stagingRoot, "trusted.txt"), "trusted");
          },
          beforePublish: async () => {
            await mkdir(root);
            await writeFile(join(root, "attacker.txt"), "attacker");
          },
        },
      ),
    ).rejects.toThrow(/publish target was planted/);

    expect(await readFile(join(root, "attacker.txt"), "utf-8")).toBe("attacker");
    expect(await Bun.file(join(root, "trusted.txt")).exists()).toBe(false);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("erases trusted staging contents when the source is renamed before publication", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-source-rename-");
    const movedSource = join(artifactsRoot, "moved-source");
    const pool = initializationPool("launch");
    let stagingRoot = "";

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          installCapabilities: async (root) => {
            stagingRoot = root;
            await writeFile(join(root, "trusted.txt"), "trusted");
          },
          beforePublish: async () => {
            await rename(stagingRoot, movedSource);
          },
        },
      ),
    ).rejects.toThrow(/staging root changed/);

    expect(await Bun.file(join(movedSource, "trusted.txt")).exists()).toBe(false);
    expect(await Bun.file(join(resolveChatContextRoot(cwd, "launch"), "trusted.txt")).exists()).toBe(false);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("erases trusted staging contents without publishing a replacement source", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-source-replace-");
    const movedSource = join(artifactsRoot, "moved-source");
    const pool = initializationPool("launch");
    let stagingRoot = "";

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          installCapabilities: async (root) => {
            stagingRoot = root;
            await writeFile(join(root, "trusted.txt"), "trusted");
          },
          beforePublish: async () => {
            await rename(stagingRoot, movedSource);
            await mkdir(stagingRoot);
            await writeFile(join(stagingRoot, "attacker.txt"), "attacker");
          },
        },
      ),
    ).rejects.toThrow(/staging root changed/);

    expect(await Bun.file(join(movedSource, "trusted.txt")).exists()).toBe(false);
    expect(await readFile(join(stagingRoot, "attacker.txt"), "utf-8")).toBe("attacker");
    expect(await Bun.file(resolveChatContextRoot(cwd, "launch")).exists()).toBe(false);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("never redirects default capability writes when the staging path is replaced before population", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-populate-replace-");
    const movedSource = join(artifactsRoot, "moved-source");
    const pool = initializationPool("launch");
    let stagingRoot = "";

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          workerRoot: process.cwd(),
          beforeCapabilityPopulate: async (root) => {
            stagingRoot = root;
            await rename(root, movedSource);
            await mkdir(root);
            await writeFile(join(root, "attacker.txt"), "attacker");
          },
        },
      ),
    ).rejects.toThrow(/staging root changed/);

    expect(await readFile(join(stagingRoot, "attacker.txt"), "utf-8")).toBe("attacker");
    expect(await Bun.file(join(stagingRoot, ".codex")).exists()).toBe(false);
    expect(await readdir(movedSource)).toEqual([]);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("never follows an external project-store symlink swapped before permissions are applied", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-chmod-race-");
    const outside = await mkdtemp(join(tmpdir(), "chat-context-outside-"));
    const contextParent = join(artifactsRoot, ".somic-chat-contexts", PROJECT_ID);
    const movedParent = join(artifactsRoot, ".somic-chat-contexts", `${PROJECT_ID}-moved`);
    await mkdir(join(artifactsRoot, ".somic-chat-contexts"));
    await mkdir(contextParent);
    const outsideMode = (await stat(outside)).mode & 0o777;
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          beforeContextParentChmod: async () => {
            await rename(contextParent, movedParent);
            await symlink(outside, contextParent);
          },
        },
      ),
    ).rejects.toThrow(/chat context parent changed|directory binding changed|directory child/);

    expect((await stat(outside)).mode & 0o777).toBe(outsideMode);
    expect((await stat(movedParent)).mode & 0o777).toBe(0o700);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("rejects an outer context-store rename and replacement without chmodding the replacement", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-store-race-");
    const storeRoot = join(artifactsRoot, ".somic-chat-contexts");
    const movedStore = join(artifactsRoot, ".somic-chat-contexts-moved");
    const replacementProject = join(storeRoot, PROJECT_ID);
    const pool = initializationPool("launch");

    await expect(
      ensureTaskChatContextInitialized(
        pool,
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          beforeContextParentChmod: async () => {
            await rename(storeRoot, movedStore);
            await mkdir(replacementProject, { recursive: true, mode: 0o777 });
            await chmod(storeRoot, 0o777);
            await chmod(replacementProject, 0o777);
          },
        },
      ),
    ).rejects.toThrow(/parent changed|directory child/);

    expect((await stat(storeRoot)).mode & 0o777).toBe(0o777);
    expect((await stat(replacementProject)).mode & 0o777).toBe(0o777);
    expect(pool.events.at(-1)).toBe("ROLLBACK");
  });

  test("a swap-back race remains bound to the original outer store and never mutates the parked replacement", async () => {
    const { artifactsRoot, cwd } = await createCanonicalProjectWorkspace("chat-context-store-swap-back-");
    const storeRoot = join(artifactsRoot, ".somic-chat-contexts");
    const movedStore = join(artifactsRoot, ".somic-chat-contexts-original");
    const parkedReplacement = join(artifactsRoot, ".somic-chat-contexts-replacement");
    const replacementProject = join(storeRoot, PROJECT_ID);
    let swapped = false;

    expect(
      await ensureTaskChatContextInitialized(
        initializationPool("launch"),
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          beforeContextParentChmod: async () => {
            if (swapped) return;
            swapped = true;
            await rename(storeRoot, movedStore);
            await mkdir(replacementProject, { recursive: true, mode: 0o777 });
            await chmod(storeRoot, 0o777);
            await chmod(replacementProject, 0o777);
            await rename(storeRoot, parkedReplacement);
            await rename(movedStore, storeRoot);
          },
        },
      ),
    ).toBe(resolveChatContextRoot(cwd, "launch"));

    expect((await stat(parkedReplacement)).mode & 0o777).toBe(0o777);
    expect((await stat(join(parkedReplacement, PROJECT_ID))).mode & 0o777).toBe(0o777);
    await expect(lstat(join(parkedReplacement, PROJECT_ID, "launch"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects an arbitrary initialized 0700 external root without a parent-owned receipt", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-initialized-preplant-");
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    await mkdir(contextRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(contextRoot, "attacker.txt"), "keep");

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow(/missing trusted provenance|provenance|receipt/);

    expect(await readFile(join(contextRoot, "attacker.txt"), "utf8")).toBe("keep");
  });

  test("cleans one exact orphan staging directory and restarts initialization", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-orphan-staging-");
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const orphan = join(dirname(contextRoot), `.chat-context-init-${TASK_ID}-orphan`);
    const parent = await openSafeExternalContextParent(cwd, PROJECT_ID);
    closeSync(parent.parentFd);
    closeSync(parent.storeFd);
    await parent.artifactsHandle.close();
    await mkdir(orphan, { mode: 0o700 });
    await writeFile(join(orphan, "attacker.txt"), "keep");

    expect(
      await ensureTaskChatContextInitialized(initializationPool("launch"), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).toBe(contextRoot);

    await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(contextRoot, "attacker.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([
    {
      name: "depth",
      limits: { maxDepth: 1, maxEntries: 16 },
      arrange: async (orphan: string) => {
        await writeFile(join(orphan, "preserve.txt"), "preserve");
        await mkdir(join(orphan, "one", "two"), { recursive: true });
        await writeFile(join(orphan, "one", "two", "deep.txt"), "deep");
      },
      error: /maximum depth/,
    },
    {
      name: "entry count",
      limits: { maxDepth: 4, maxEntries: 2 },
      arrange: async (orphan: string) => {
        await Promise.all(["preserve", "second", "third"].map((name) => writeFile(join(orphan, `${name}.txt`), name)));
      },
      error: /entry-count limit/,
    },
  ])("preflights orphan cleanup $name bounds before mutating any bytes", async (fixture) => {
    const { cwd } = await createCanonicalProjectWorkspace(`chat-context-orphan-${fixture.name}-`);
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const orphan = join(dirname(contextRoot), `.chat-context-init-${TASK_ID}-orphan`);
    const parent = await openSafeExternalContextParent(cwd, PROJECT_ID);
    await mkdir(orphan, { mode: 0o700 });
    await fixture.arrange(orphan);
    const before = await readTreeBytes(orphan);
    try {
      const cleanupWithLimits = cleanupOrphanChatContextStaging as unknown as (
        parentFd: number,
        taskId: string,
        slug: string,
        limits: { maxDepth: number; maxEntries: number },
      ) => boolean;
      expect(() => cleanupWithLimits(parent.parentFd, TASK_ID, "launch", fixture.limits)).toThrow(fixture.error);
    } finally {
      closeSync(parent.parentFd);
      closeSync(parent.storeFd);
      await parent.artifactsHandle.close();
    }
    expect(await readTreeBytes(orphan)).toEqual(before);
  });

  test("orphan recovery leaves an unknown task staging directory untouched and fails closed", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-unknown-orphan-");
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const unknownTaskId = "00000000-0000-4000-8000-000000000099";
    const unknownOrphan = join(dirname(contextRoot), `.chat-context-init-${unknownTaskId}-orphan`);
    const parent = await openSafeExternalContextParent(cwd, PROJECT_ID);
    closeSync(parent.parentFd);
    closeSync(parent.storeFd);
    await parent.artifactsHandle.close();
    await mkdir(unknownOrphan, { mode: 0o700 });
    await writeFile(join(unknownOrphan, "attacker.txt"), "keep");

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch"), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow(/unknown entry/);

    expect(await readFile(join(unknownOrphan, "attacker.txt"), "utf8")).toBe("keep");
  });

  test("fails closed when more than one exact orphan staging candidate exists", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-ambiguous-orphan-");
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const first = join(dirname(contextRoot), `.chat-context-init-${TASK_ID}-first`);
    const second = join(dirname(contextRoot), `.chat-context-init-${TASK_ID}-second`);
    const parent = await openSafeExternalContextParent(cwd, PROJECT_ID);
    closeSync(parent.parentFd);
    closeSync(parent.storeFd);
    await parent.artifactsHandle.close();
    await mkdir(first, { mode: 0o700 });
    await mkdir(second, { mode: 0o700 });
    await writeFile(join(first, "one.txt"), "one");
    await writeFile(join(second, "two.txt"), "two");

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch"), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow(/orphan staging recovery is ambiguous/);

    expect(await readFile(join(first, "one.txt"), "utf8")).toBe("one");
    expect(await readFile(join(second, "two.txt"), "utf8")).toBe("two");
  });

  test("stores the publication receipt outside the agent-writable root with restrictive permissions", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-receipt-location-");
    const contextRoot = await ensureTaskChatContextInitialized(initializationPool("launch"), {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      slug: "launch",
      cwdPath: cwd,
    });
    const receipt = join(dirname(contextRoot), ".somic-context-launch.json");

    expect(await Bun.file(receipt).exists()).toBe(true);
    expect((await stat(receipt)).mode & 0o777).toBe(0o600);
    expect(await readdir(contextRoot)).not.toContain(".somic-context-launch.json");
  });

  test("rejects a published receipt when the final root inode is replaced", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-receipt-inode-");
    const contextRoot = await ensureTaskChatContextInitialized(initializationPool("launch"), {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
      slug: "launch",
      cwdPath: cwd,
    });
    const movedRoot = `${contextRoot}-original`;
    await rename(contextRoot, movedRoot);
    await mkdir(contextRoot, { mode: 0o700 });
    await writeFile(join(contextRoot, "attacker.txt"), "keep");

    await expect(
      ensureTaskChatContextInitialized(initializationPool("launch", new Date()), {
        taskId: TASK_ID,
        projectId: PROJECT_ID,
        slug: "launch",
        cwdPath: cwd,
      }),
    ).rejects.toThrow(/receipt does not match|provenance/);

    expect(await readFile(join(contextRoot, "attacker.txt"), "utf8")).toBe("keep");
  });

  test("deleting a chat leaves a project .context folder that shares its name", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "chat-context-delete-project-data-"));
    const cwd = join(testRoot, "projects", PROJECT_ID);
    const cleanupRoot = join(testRoot, "delete-queue");
    await mkdir(join(cwd, ".context", "launch"), { recursive: true });
    await mkdir(join(cwd, ".context", "draft"), { recursive: true });
    await writeFile(join(cwd, ".context", "launch", "notes.md"), "keep");
    await writeFile(join(cwd, ".context", "draft", "notes.md"), "keep");
    await publishInitializedTestContext(cwd, "launch", TASK_ID);

    const staged = await stagePersistedChatContextDeletion(cwd, "launch", TASK_ID, new Date(), cleanupRoot);
    await staged?.complete();
    const draftTaskId = "00000000-0000-4000-8000-000000000012";
    expect(await stagePersistedChatContextDeletion(cwd, "draft", draftTaskId, null, cleanupRoot)).toBeNull();

    expect(await Bun.file(join(resolveChatContextRoot(cwd, "launch"), "notes.md")).exists()).toBe(false);
    await expect(lstat(resolveChatContextRoot(cwd, "launch"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(cwd, ".context", "launch", "notes.md"), "utf8")).toBe("keep");
    expect(await readFile(join(cwd, ".context", "draft", "notes.md"), "utf8")).toBe("keep");
  });

  test("restores a live initialized context stranded by a crash before task delete commit", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "chat-context-delete-crash-"));
    const cwd = join(testRoot, "projects", PROJECT_ID);
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const siblingRoot = resolveChatContextRoot(cwd, "sibling");
    const cleanupRoot = join(testRoot, "delete-queue");
    const taskId = "00000000-0000-4000-8000-000000000010";
    const siblingTaskId = "00000000-0000-4000-8000-000000000011";
    const projectId = "10000000-0000-4000-8000-000000000001";
    await mkdir(cwd, { recursive: true });
    await publishInitializedTestContext(cwd, "launch", taskId);
    await publishInitializedTestContext(cwd, "sibling", siblingTaskId);
    await writeFile(join(contextRoot, "trusted.txt"), "trusted");
    await writeFile(join(siblingRoot, "sibling.txt"), "sibling");
    const staged = await stagePersistedChatContextDeletion(cwd, "launch", taskId, new Date(), cleanupRoot);
    await staged?.defer?.();
    const initializedAt = new Date();
    const pool = initializationPool("launch", initializedAt, {
      projectRows: [
        { taskId, slug: "launch", initializedAt },
        { taskId: siblingTaskId, slug: "sibling", initializedAt },
      ],
    });

    expect(
      await ensureTaskChatContextInitialized(
        pool,
        { taskId, projectId, slug: "launch", cwdPath: cwd },
        { chatContextDeleteQueueRoot: cleanupRoot },
      ),
    ).toBe(contextRoot);

    expect(await readFile(join(contextRoot, "trusted.txt"), "utf8")).toBe("trusted");
    expect(await readFile(join(siblingRoot, "sibling.txt"), "utf8")).toBe("sibling");
    await expect(lstat(join(cleanupRoot, taskId))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(cleanupRoot, `${taskId}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(pool.events).toEqual(["BEGIN", "TASK_LOCK", "CONTEXT_LOCK", "COMMIT"]);
  });

  test("task deletion reconciles a published relocation marker before staging the external root", async () => {
    const { cwd } = await createCanonicalProjectWorkspace("chat-context-delete-relocation-");
    const legacyRoot = join(cwd, ".context", "launch");
    const cleanupRoot = join(cwd, "delete-queue");
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(legacyRoot, "state.txt"), "legacy state");
    await expect(
      ensureTaskChatContextInitialized(
        initializationPool("launch", new Date()),
        { taskId: TASK_ID, projectId: PROJECT_ID, slug: "launch", cwdPath: cwd },
        {
          afterLegacyPublish: async () => {
            throw new Error("simulated crash after publish");
          },
        },
      ),
    ).rejects.toThrow("simulated crash after publish");

    const staged = await stagePersistedChatContextDeletion(cwd, "launch", TASK_ID, new Date(), cleanupRoot);
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(cleanupRoot, TASK_ID, "state.txt"), "utf8")).toBe("legacy state");
    await staged?.restore();
    expect(await readFile(join(resolveChatContextRoot(cwd, "launch"), "state.txt"), "utf8")).toBe("legacy state");
  });

  test("finishes marker cleanup idempotently after a second crash immediately after restore rename", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "chat-context-delete-restore-crash-"));
    const cwd = join(testRoot, "projects", PROJECT_ID);
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const cleanupRoot = join(testRoot, "delete-queue");
    const taskId = "00000000-0000-4000-8000-000000000010";
    const projectId = "10000000-0000-4000-8000-000000000001";
    await mkdir(cwd, { recursive: true });
    await publishInitializedTestContext(cwd, "launch", taskId);
    await writeFile(join(contextRoot, "trusted.txt"), "trusted");
    const staged = await stagePersistedChatContextDeletion(cwd, "launch", taskId, new Date(), cleanupRoot);
    await staged?.defer?.();

    await expect(
      ensureTaskChatContextInitialized(
        initializationPool("launch", new Date()),
        { taskId, projectId, slug: "launch", cwdPath: cwd },
        {
          chatContextDeleteQueueRoot: cleanupRoot,
          afterChatContextDeleteRestoreRename: async () => {
            throw new Error("simulated process crash after restore rename");
          },
        },
      ),
    ).rejects.toThrow("simulated process crash after restore rename");

    expect(await readFile(join(contextRoot, "trusted.txt"), "utf8")).toBe("trusted");
    expect((await lstat(join(cleanupRoot, `${taskId}.json`))).isFile()).toBe(true);

    expect(
      await ensureTaskChatContextInitialized(
        initializationPool("launch", new Date()),
        { taskId, projectId, slug: "launch", cwdPath: cwd },
        { chatContextDeleteQueueRoot: cleanupRoot },
      ),
    ).toBe(contextRoot);
    await expect(lstat(join(cleanupRoot, `${taskId}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(contextRoot, "trusted.txt"), "utf8")).toBe("trusted");
  });

  test("fails closed when both target and deletion tombstone exist for a live context", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "chat-context-delete-ambiguous-"));
    const cwd = join(testRoot, "projects", PROJECT_ID);
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const siblingRoot = resolveChatContextRoot(cwd, "sibling");
    const cleanupRoot = join(testRoot, "delete-queue");
    const taskId = "00000000-0000-4000-8000-000000000010";
    const projectId = "10000000-0000-4000-8000-000000000001";
    await mkdir(cwd, { recursive: true });
    await publishInitializedTestContext(cwd, "launch", taskId);
    await writeFile(join(contextRoot, "trusted.txt"), "trusted");
    await mkdir(siblingRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(siblingRoot, "sibling.txt"), "sibling");
    const staged = await stagePersistedChatContextDeletion(cwd, "launch", taskId, new Date(), cleanupRoot);
    await staged?.defer?.();
    await mkdir(contextRoot, { mode: 0o700 });
    await writeFile(join(contextRoot, "replacement.txt"), "replacement");

    await expect(
      ensureTaskChatContextInitialized(
        initializationPool("launch", new Date()),
        { taskId, projectId, slug: "launch", cwdPath: cwd },
        { chatContextDeleteQueueRoot: cleanupRoot },
      ),
    ).rejects.toThrow("chat context delete recovery is ambiguous");

    expect(await readFile(join(contextRoot, "replacement.txt"), "utf8")).toBe("replacement");
    expect(await readFile(join(cleanupRoot, taskId, "trusted.txt"), "utf8")).toBe("trusted");
    expect(await readFile(join(siblingRoot, "sibling.txt"), "utf8")).toBe("sibling");
  });

  test("fails closed when the deletion marker no longer identifies the tombstone inode", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "chat-context-delete-marker-mismatch-"));
    const cwd = join(testRoot, "projects", PROJECT_ID);
    const contextRoot = resolveChatContextRoot(cwd, "launch");
    const siblingRoot = resolveChatContextRoot(cwd, "sibling");
    const cleanupRoot = join(testRoot, "delete-queue");
    const movedOriginal = join(testRoot, "moved-original");
    const taskId = "00000000-0000-4000-8000-000000000010";
    const projectId = "10000000-0000-4000-8000-000000000001";
    await mkdir(cwd, { recursive: true });
    await publishInitializedTestContext(cwd, "launch", taskId);
    await writeFile(join(contextRoot, "trusted.txt"), "trusted");
    await mkdir(siblingRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(siblingRoot, "sibling.txt"), "sibling");
    const staged = await stagePersistedChatContextDeletion(cwd, "launch", taskId, new Date(), cleanupRoot);
    await staged?.defer?.();
    await rename(join(cleanupRoot, taskId), movedOriginal);
    await mkdir(join(cleanupRoot, taskId), { mode: 0o700 });
    await writeFile(join(cleanupRoot, taskId, "replacement.txt"), "replacement");

    await expect(
      ensureTaskChatContextInitialized(
        initializationPool("launch", new Date()),
        { taskId, projectId, slug: "launch", cwdPath: cwd },
        { chatContextDeleteQueueRoot: cleanupRoot },
      ),
    ).rejects.toThrow("chat context cleanup identity changed");

    expect(await readFile(join(movedOriginal, "trusted.txt"), "utf8")).toBe("trusted");
    expect(await readFile(join(cleanupRoot, taskId, "replacement.txt"), "utf8")).toBe("replacement");
    expect(await readFile(join(siblingRoot, "sibling.txt"), "utf8")).toBe("sibling");
  });
});

async function runCurrentTestWithoutSecretKey(testName: string, markerEnv: string): Promise<void> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== "SOMIC_SECRET_ENC_KEY" && value !== undefined) env[key] = value;
  }
  env[markerEnv] = "1";
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "test", import.meta.path, "--test-name-pattern", testName],
    {
      cwd: process.cwd(),
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`missing-key subprocess failed:\n${stdout}\n${stderr}`);
}

describe("chat context feature compatibility", () => {
  test("a flag toggled on after a legacy task cwd was claimed cannot initialize project chat state there", async () => {
    let queries = 0;
    const taskId = "00000000-0000-4000-8000-000000000020";
    const pool = {
      async query<T>() {
        queries++;
        return result<T>([
          {
            project_id: "10000000-0000-4000-8000-000000000001",
            title: "Legacy chat",
            workspace_model_enabled: true,
          } as T,
        ]);
      },
    } as unknown as PgPool;
    const cwd = join(tmpdir(), taskId);

    expect(await resolveChatContextForTaskWorkspace(pool, taskId, cwd)).toBeNull();
    expect(queries).toBe(1);
    expect(await Bun.file(join(cwd, ".context")).exists()).toBe(false);
  });

  test("projectless tasks do not allocate even when the joined flag value is truthy", async () => {
    let queries = 0;
    const taskId = "00000000-0000-4000-8000-000000000021";
    const pool = {
      async query<T>() {
        queries++;
        return result<T>([
          {
            project_id: null,
            title: "Standalone chat",
            workspace_model_enabled: true,
          } as T,
        ]);
      },
    } as unknown as PgPool;

    expect(await resolveChatContextForTaskWorkspace(pool, taskId, join(tmpdir(), taskId))).toBeNull();
    expect(queries).toBe(1);
  });

  test("a flag toggled off after a project cwd was claimed still initializes chat-private state", async () => {
    const taskId = "00000000-0000-4000-8000-000000000010";
    const projectId = "10000000-0000-4000-8000-000000000001";
    const cwd = join(await mkdtemp(join(tmpdir(), "chat-context-flag-race-")), "projects", projectId);
    await mkdir(cwd, { recursive: true });
    const initPool = initializationPool("launch");
    const pool = {
      ...initPool,
      async query<T>(sql: string, params: unknown[] = []) {
        if (sql.includes("INSERT INTO task_chat_contexts")) {
          return result<T>([
            {
              task_id: taskId,
              project_id: projectId,
              slug: params[2] as string,
              initialized_at: null,
            } as T,
          ]);
        }
        if (sql.includes("FROM tasks t")) {
          return result<T>([
            {
              project_id: projectId,
              title: "Launch",
              workspace_model_enabled: false,
            } as T,
          ]);
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    } as unknown as PgPool;

    expect(
      await resolveChatContextForTaskWorkspace(pool, taskId, cwd, {
        installCapabilities: async (stagingRoot) => {
          await writeFile(join(stagingRoot, "trusted.txt"), "trusted");
        },
      }),
    ).toBe(resolveChatContextRoot(cwd, "launch"));
    expect(await readFile(join(resolveChatContextRoot(cwd, "launch"), "trusted.txt"), "utf-8")).toBe("trusted");
  });
});

interface AllocatedRow {
  task_id: string;
  project_id: string;
  slug: string;
  initialized_at: Date | null;
}

function atomicAllocationPool(): PgPool {
  const byTask = new Map<string, AllocatedRow>();
  const byProjectSlug = new Map<string, AllocatedRow>();
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      await Promise.resolve();
      if (sql.includes("INSERT INTO task_chat_contexts")) {
        expect(sql).toContain("ON CONFLICT DO NOTHING");
        expect(sql).toContain("SELECT $1::uuid, t.project_id, $3::text");
        expect(sql).toContain("WHERE t.id = $1 AND t.project_id = $2");
        expect(sql).toContain("RETURNING task_id, project_id, slug, initialized_at");
        const [taskId, projectId, slug] = params as [string, string, string];
        const key = `${projectId}:${slug}`;
        if (byTask.has(taskId) || byProjectSlug.has(key)) return result<T>([]);
        const row: AllocatedRow = { task_id: taskId, project_id: projectId, slug, initialized_at: null };
        byTask.set(taskId, row);
        byProjectSlug.set(key, row);
        return result<T>([row as T]);
      }
      if (sql.includes("FROM task_chat_contexts") && sql.includes("task_id = $1")) {
        const row = byTask.get(params[0] as string);
        return result<T>(row ? [row as T] : []);
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  } as unknown as PgPool;
}

function initializationPool(
  slug: string,
  initialInitializedAt: Date | null = null,
  options: {
    failCommitOnce?: boolean;
    projectRows?: ReadonlyArray<{ taskId: string; slug: string; initializedAt: Date | null }>;
  } = {},
): PgPool & { events: string[] } {
  const events: string[] = [];
  const configuredRows = options.projectRows ?? [{ taskId: TASK_ID, slug, initializedAt: initialInitializedAt }];
  let initializedByTask = new Map(configuredRows.map((row) => [row.taskId, row.initializedAt] as const));
  let pendingInitializedByTask = new Map(initializedByTask);
  let failCommit = options.failCommitOnce ?? false;
  const client = {
    async query<T>(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized === "BEGIN") {
        pendingInitializedByTask = new Map(initializedByTask);
        events.push("BEGIN");
      } else if (normalized === "COMMIT") {
        events.push("COMMIT");
        if (failCommit) {
          failCommit = false;
          throw new Error("simulated commit failure");
        }
        initializedByTask = new Map(pendingInitializedByTask);
      } else if (normalized === "ROLLBACK") {
        pendingInitializedByTask = new Map(initializedByTask);
        events.push("ROLLBACK");
      } else if (normalized.includes("FROM tasks") && normalized.includes("FOR UPDATE")) {
        events.push("TASK_LOCK");
        return result<T>([{ id: "00000000-0000-4000-8000-000000000010" } as T]);
      } else if (normalized.includes("FROM task_chat_contexts") && normalized.includes("FOR UPDATE")) {
        events.push("CONTEXT_LOCK");
        return result<T>(
          configuredRows.map(
            (row) =>
              ({
                task_id: row.taskId,
                project_id: PROJECT_ID,
                slug: row.slug,
                initialized_at: pendingInitializedByTask.get(row.taskId) ?? null,
              }) as T,
          ),
        );
      } else if (normalized.startsWith("SELECT slug, initialized_at") && normalized.includes("WHERE project_id = $1")) {
        return result<T>(
          configuredRows.map(
            (row) =>
              ({
                task_id: row.taskId,
                slug: row.slug,
                initialized_at: pendingInitializedByTask.get(row.taskId) ?? null,
              }) as T,
          ),
        );
      } else if (normalized.startsWith("UPDATE task_chat_contexts")) {
        const taskId = params[0] as string;
        if (!pendingInitializedByTask.has(taskId)) {
          throw new Error(`unexpected initialized task: ${taskId}`);
        }
        pendingInitializedByTask.set(taskId, new Date());
        events.push("INITIALIZED");
      } else {
        throw new Error(`unexpected SQL: ${sql}`);
      }
      return result<T>([]);
    },
    release() {},
  };
  const pool = {
    events,
    async connect() {
      return client;
    },
  } as unknown as PgPool & { events: string[] };
  return pool;
}

async function createCanonicalProjectWorkspace(
  prefix: string,
  projectId: string = PROJECT_ID,
): Promise<{ artifactsRoot: string; cwd: string }> {
  const artifactsRoot = await mkdtemp(join(tmpdir(), prefix));
  const cwd = join(artifactsRoot, "projects", projectId);
  await mkdir(cwd, { recursive: true });
  return { artifactsRoot, cwd };
}

async function publishInitializedTestContext(cwdPath: string, slug: string, taskId: string): Promise<void> {
  const contextRoot = resolveChatContextRoot(cwdPath, slug);
  const parent = await openSafeExternalContextParent(cwdPath, PROJECT_ID);
  const stagingRoot = await mkdtemp(join(dirname(contextRoot), `.chat-context-init-${taskId}-`));
  const stagingHandle = await open(stagingRoot, DIRECTORY_OPEN_FLAGS);
  try {
    prepareChatContextPublication({
      parentFd: parent.parentFd,
      taskId,
      projectId: PROJECT_ID,
      slug,
      stagingName: basename(stagingRoot),
      stagingFd: stagingHandle.fd,
    });
    await publishPreparedChatContext({ parentFd: parent.parentFd, taskId, projectId: PROJECT_ID, slug });
  } finally {
    await stagingHandle.close();
    closeSync(parent.parentFd);
    closeSync(parent.storeFd);
    await parent.artifactsHandle.close();
  }
}

async function readTreeBytes(root: string): Promise<Record<string, Buffer>> {
  const output: Record<string, Buffer> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    output[relative(root, path).split(sep).join("/")] = await readFile(path);
  }
  return output;
}

function result<T>(rows: T[]): { rows: T[]; rowCount: number } {
  return { rows, rowCount: rows.length };
}
