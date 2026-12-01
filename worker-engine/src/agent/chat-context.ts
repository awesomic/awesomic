import { closeSync, fchmodSync, fstatSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { assertChatContextAuthenticationKeyConfigured } from "./chat-context-auth.ts";
import { clearChatContextDirectoryContentsBounded } from "./chat-context-cleanup.ts";
import { reconcileLivePersistedChatContextDeletion } from "./chat-context-deletion.ts";

export type { ChatContextDeletionDeps, StagedChatContextDeletion } from "./chat-context-deletion.ts";
export {
  CHAT_CONTEXT_DELETE_QUEUE_ROOT,
  reconcileLivePersistedChatContextDeletion,
  retryPersistedChatContextDeletion,
  stagePersistedChatContextDeletion,
} from "./chat-context-deletion.ts";

import {
  assertChatContextSlug,
  assertExternalChatContextRoot,
  CHAT_CONTEXT_LOGICAL_DIRECTORY,
  CHAT_CONTEXT_SLUG_MAX_LENGTH,
  resolveExternalChatContextPaths,
  resolveExternalChatContextRootFromWorkspace,
} from "./chat-context-paths.ts";
import {
  finalizePublishedLegacyRelocationIfPresent,
  type LegacyRelocationLimits,
  populateLegacyRelocationStaging,
} from "./chat-context-relocation.ts";
import {
  assertExternalContextParentIdentity,
  assertPublishedChatContextReceipt,
  cleanupOrphanChatContextStaging,
  openExistingDirectoryChild,
  openExistingExternalContextParent,
  openExistingLegacyContextParent,
  openLegacyContextEntry,
  openSafeExternalContextParent,
  prepareChatContextPublication,
  publishPreparedChatContext,
  recoverChatContextPublication,
  validateExternalProjectStore,
} from "./chat-context-store.ts";
import {
  assertDirectoryChildBinding,
  ensureDirectoryPathAt,
  isDirectoryChildBound,
  openDirectoryChildFd,
  removeEmptyDirectoryEntryIfPresent,
} from "./directory-fd.ts";
import { installWorkspaceCapabilitiesAtFd } from "./subagents/bootstrap.ts";

export const CHAT_CONTEXT_DIRECTORY = CHAT_CONTEXT_LOGICAL_DIRECTORY;
export const CHAT_CONTEXT_FALLBACK_SLUG = "chat";

const MAX_ALLOCATION_ATTEMPTS = 1_000;
const CHAT_CONTEXT_TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface TaskChatContext {
  taskId: string;
  projectId: string;
  slug: string;
  initializedAt: Date | null;
}

export interface AllocateTaskChatContextInput {
  taskId: string;
  projectId: string;
  title: string;
}

export interface InitializeTaskChatContextInput {
  taskId: string;
  projectId: string;
  slug: string;
  cwdPath: string;
}

export interface ChatContextInitializationDeps {
  workerRoot?: string;
  installCapabilities?: (contextRoot: string, workerRoot: string) => Promise<unknown>;
  /** Test/runtime override for the canonical durable delete queue root. */
  chatContextDeleteQueueRoot?: string;
  /** Deterministic post-rename crash seam used only by recovery tests. */
  afterChatContextDeleteRestoreRename?: () => Promise<void>;
  /** Deterministic race seam used only by filesystem-hardening tests. */
  beforeContextParentChmod?: () => Promise<void>;
  /** Deterministic race seam used only by filesystem-hardening tests. */
  beforePublish?: () => Promise<void>;
  /** Deterministic race seam used only by filesystem-hardening tests. */
  beforeCapabilityPopulate?: (stagingRoot: string) => Promise<void>;
  /** Deterministic post-publication failure seam used only by relocation tests. */
  afterLegacyPublish?: (contextRoot: string) => Promise<void>;
  /** Deterministic post-commit cleanup crash seam used only by relocation tests. */
  afterLegacySourceStage?: () => Promise<void>;
  /** Deterministic race seam after opening the legacy parent during relocation recovery. */
  afterLegacyParentOpen?: () => Promise<void>;
  /** Deterministic crash seam after durable parent-owned publication prepare. */
  afterPublicationPrepared?: () => Promise<void>;
  /** Deterministic crash seam after rename and before published receipt update. */
  afterPublicationRename?: () => Promise<void>;
  /** Optional small bounds used only by relocation limit tests. */
  legacyRelocationLimits?: LegacyRelocationLimits;
  /** Deterministic source-mutation seam used only by streaming relocation tests. */
  afterLegacyFileChunk?: (relativePath: string, totalBytesRead: number) => void;
}

interface TaskChatContextRow {
  task_id: string;
  project_id: string;
  slug: string;
  initialized_at: Date | null;
}

interface ProjectChatContextRow {
  task_id: string;
  slug: string;
  initialized_at: Date | null;
}

/**
 * Matches slugifySiteName's ASCII-only normalization without its domain-only
 * minimum-length and reserved-subdomain checks. Context directories are local
 * path segments, not public hostnames, and always need a non-empty fallback.
 */
export function normalizeChatContextSlug(title: string): string {
  return (
    title
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, CHAT_CONTEXT_SLUG_MAX_LENGTH)
      .replace(/-+$/g, "") || CHAT_CONTEXT_FALLBACK_SLUG
  );
}

export function chatContextSlugCandidate(base: string, attempt: number): string {
  if (attempt === 0) return base;
  const suffix = `-${attempt + 1}`;
  return `${base.slice(0, CHAT_CONTEXT_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

export function resolveChatContextRoot(cwdPath: string, slug: string): string {
  assertChatContextSlug(slug);
  return resolveExternalChatContextRootFromWorkspace(cwdPath, slug);
}

/**
 * Reopens an initialized chat context through retained parent descriptors.
 * The caller owns the returned descriptor and must close it.
 */
export async function openInitializedChatContextFd(cwdPath: string, chatContextRoot: string): Promise<number> {
  const contextRoot = resolve(chatContextRoot);
  const { projectId, slug } = assertExternalChatContextRoot(cwdPath, contextRoot);
  const contextParent = await openExistingExternalContextParent(cwdPath, projectId);
  if (!contextParent) throw new Error("initialized chat context root is missing or unsafe");
  const { artifactsHandle, storeFd, parentFd } = contextParent;
  try {
    const contextFd = openDirectoryChildFd(parentFd, slug);
    try {
      if ((fstatSync(contextFd).mode & 0o777) !== 0o700) {
        throw new Error("chat context root permissions are unsafe");
      }
      assertPublishedChatContextReceipt({
        parentFd,
        projectId,
        slug,
        contextFd,
      });
      return contextFd;
    } catch (error) {
      closeSync(contextFd);
      throw error;
    }
  } finally {
    closeSync(parentFd);
    closeSync(storeFd);
    await artifactsHandle.close();
  }
}

/**
 * The database constraints are the allocator. Every candidate is attempted
 * with one atomic insert; a task-id conflict converges by reading its durable
 * row, while a project/slug conflict advances to the next deterministic suffix.
 */
export async function allocateTaskChatContext(
  pool: PgPool,
  input: AllocateTaskChatContextInput,
): Promise<TaskChatContext> {
  const base = normalizeChatContextSlug(input.title);
  for (let attempt = 0; attempt < MAX_ALLOCATION_ATTEMPTS; attempt++) {
    const slug = chatContextSlugCandidate(base, attempt);
    const inserted = await pool.query<TaskChatContextRow>(
      `INSERT INTO task_chat_contexts (task_id, project_id, slug)
       SELECT $1::uuid, t.project_id, $3::text
         FROM tasks t
        WHERE t.id = $1 AND t.project_id = $2
       ON CONFLICT DO NOTHING
       RETURNING task_id, project_id, slug, initialized_at`,
      [input.taskId, input.projectId, slug],
    );
    if (inserted.rows[0]) return mapTaskChatContext(inserted.rows[0]);

    const existing = await pool.query<TaskChatContextRow>(
      `SELECT task_id, project_id, slug, initialized_at
         FROM task_chat_contexts
        WHERE task_id = $1`,
      [input.taskId],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].project_id !== input.projectId) {
        throw new Error(`Task ${input.taskId} chat context belongs to a different project`);
      }
      return mapTaskChatContext(existing.rows[0]);
    }
  }
  throw new Error(`Unable to allocate a chat context slug for task ${input.taskId}`);
}

/**
 * Serializes first initialization on the durable task row. Filesystem work is
 * intentionally inside the transaction: initialized_at cannot become visible
 * until the exact external slug has been published and validated. Legacy bytes
 * are removed only after commit through the relocation marker's retryable cleanup.
 */
export async function ensureTaskChatContextInitialized(
  pool: PgPool,
  input: InitializeTaskChatContextInput,
  deps: ChatContextInitializationDeps = {},
): Promise<string> {
  assertChatContextAuthenticationKeyConfigured();
  const paths = resolveExternalChatContextPaths(input.cwdPath, input.projectId, input.slug);
  const contextRoot = paths.contextRoot;
  const client = await pool.connect();
  let transactionCommitted = false;
  try {
    await client.query("BEGIN");
    const liveTask = await client.query<{ id: string }>(
      `SELECT id
         FROM tasks
        WHERE id = $1
        FOR UPDATE`,
      [input.taskId],
    );
    if (!liveTask.rows[0]) {
      throw new Error(`Task ${input.taskId} changed during chat context initialization`);
    }
    const projectContexts = await client.query<ProjectChatContextRow>(
      `SELECT task_id, slug, initialized_at
         FROM task_chat_contexts
        WHERE project_id = $1
        ORDER BY slug, task_id
        FOR UPDATE`,
      [input.projectId],
    );
    const row = projectContexts.rows.find((context) => context.task_id === input.taskId);
    if (!row || row.slug !== input.slug) {
      throw new Error(`Task ${input.taskId} chat context changed during initialization`);
    }
    const knownProjectContexts = new Map(
      projectContexts.rows.map((context) => [context.slug, context.initialized_at] as const),
    );

    const projectMigration = await migrateInitializedProjectLegacyContexts(
      input,
      projectContexts.rows,
      knownProjectContexts,
      deps,
    );
    for (const recoveredTaskId of projectMigration.recoveredTaskIds) {
      await client.query(
        `UPDATE task_chat_contexts
            SET initialized_at = NOW()
          WHERE task_id = $1`,
        [recoveredTaskId],
      );
    }
    const rowIsInitialized = row.initialized_at !== null || projectMigration.recoveredTaskIds.includes(input.taskId);

    const openedParent = await openSafeExternalContextParent(
      input.cwdPath,
      input.projectId,
      deps.beforeContextParentChmod,
    );
    const { artifactsHandle, storeFd, storeIdentity, parentFd, parentIdentity } = openedParent;
    try {
      assertExternalContextParentIdentity(artifactsHandle.fd, storeFd, storeIdentity, input.projectId, parentIdentity);
      let publicationState = recoverChatContextPublication({
        parentFd,
        taskId: input.taskId,
        projectId: input.projectId,
        slug: input.slug,
      });
      if (publicationState === "prepared") {
        await publishPreparedChatContext({
          parentFd,
          taskId: input.taskId,
          projectId: input.projectId,
          slug: input.slug,
          afterRename: deps.afterPublicationRename,
        });
        publicationState = "published";
      }
      const plantedTargetFd = openExistingDirectoryChild(parentFd, input.slug);
      if (plantedTargetFd !== null) {
        closeSync(plantedTargetFd);
        if (publicationState === "published") {
          await assertInitializedChatContext(input.cwdPath, contextRoot);
          if (!rowIsInitialized) {
            await client.query(
              `UPDATE task_chat_contexts
                  SET initialized_at = NOW()
                WHERE task_id = $1`,
              [input.taskId],
            );
          }
          await client.query("COMMIT");
          transactionCommitted = true;
          await completeProjectLegacyMigration(input, projectMigration.migratedLegacy, deps);
          return contextRoot;
        }
        throw new Error("external chat context publish target already exists");
      }
      validateExternalProjectStore(parentFd, knownProjectContexts);
      if (rowIsInitialized) {
        throw new Error("initialized project chat context migration did not publish its external root");
      }

      let stagingRoot: string | null = null;
      let stagingRootFd: number | null = null;
      let stagingIdentity: { dev: number | bigint; ino: number | bigint } | null = null;
      let published = false;
      let publicationPrepared = false;
      try {
        stagingRoot = await createChatContextStagingRoot(paths.storeProjectRoot, input.taskId);
        stagingRootFd = openDirectoryChildFd(parentFd, basename(stagingRoot));
        stagingIdentity = fstatSync(stagingRootFd);
        fchmodSync(stagingRootFd, 0o700);
        const workerRoot = deps.workerRoot ?? process.cwd();
        await deps.beforeCapabilityPopulate?.(stagingRoot);
        if (deps.installCapabilities) {
          await deps.installCapabilities(stagingRoot, workerRoot);
        } else {
          await installWorkspaceCapabilitiesAtFd(stagingRootFd, workerRoot);
        }
        ensureDirectoryPathAt(stagingRootFd, ".cursor");
        fchmodSync(stagingRootFd, 0o700);
        assertStagingRootIdentity(parentFd, stagingRoot, stagingIdentity);
        assertExternalContextParentIdentity(
          artifactsHandle.fd,
          storeFd,
          storeIdentity,
          input.projectId,
          parentIdentity,
        );
        await deps.beforePublish?.();
        assertStagingRootIdentity(parentFd, stagingRoot, stagingIdentity);
        prepareChatContextPublication({
          parentFd,
          taskId: input.taskId,
          projectId: input.projectId,
          slug: input.slug,
          stagingName: basename(stagingRoot),
          stagingFd: stagingRootFd,
        });
        publicationPrepared = true;
        await publishPreparedChatContext({
          parentFd,
          taskId: input.taskId,
          projectId: input.projectId,
          slug: input.slug,
          afterPrepare: deps.afterPublicationPrepared,
          afterRename: deps.afterPublicationRename,
        });
        published = true;
        assertExternalContextParentIdentity(
          artifactsHandle.fd,
          storeFd,
          storeIdentity,
          input.projectId,
          parentIdentity,
        );
        assertDirectoryChildBinding(parentFd, basename(contextRoot), stagingIdentity);
        await assertInitializedChatContext(input.cwdPath, contextRoot);
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        try {
          if (stagingRootFd !== null && !publicationPrepared) {
            clearChatContextDirectoryContentsBounded(stagingRootFd);
          }
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
        try {
          if (published && stagingIdentity && isDirectoryChildBound(parentFd, basename(contextRoot), stagingIdentity)) {
            removeEmptyDirectoryEntryIfPresent(parentFd, basename(contextRoot));
          } else if (
            stagingRoot &&
            !publicationPrepared &&
            stagingIdentity &&
            isDirectoryChildBound(parentFd, basename(stagingRoot), stagingIdentity)
          ) {
            removeEmptyDirectoryEntryIfPresent(parentFd, basename(stagingRoot));
          }
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            "chat context initialization and trusted-tree cleanup failed",
          );
        }
        throw error;
      } finally {
        if (stagingRootFd !== null) closeSync(stagingRootFd);
      }
    } finally {
      closeSync(parentFd);
      closeSync(storeFd);
      await artifactsHandle.close();
    }

    if (!rowIsInitialized) {
      await client.query(
        `UPDATE task_chat_contexts
            SET initialized_at = NOW()
          WHERE task_id = $1`,
        [input.taskId],
      );
    }
    await client.query("COMMIT");
    transactionCommitted = true;
    await completeProjectLegacyMigration(input, projectMigration.migratedLegacy, deps);
    return contextRoot;
  } catch (error) {
    if (!transactionCommitted) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function migrateInitializedProjectLegacyContexts(
  input: InitializeTaskChatContextInput,
  projectContexts: readonly ProjectChatContextRow[],
  knownProjectContexts: ReadonlyMap<string, Date | null>,
  deps: ChatContextInitializationDeps,
): Promise<{ migratedLegacy: ProjectChatContextRow[]; recoveredTaskIds: string[] }> {
  const initializedContexts = projectContexts.filter((context) => context.initialized_at !== null);
  for (const context of initializedContexts) {
    await reconcileLivePersistedChatContextDeletion(
      input.cwdPath,
      context.slug,
      context.task_id,
      deps.chatContextDeleteQueueRoot,
      deps.afterChatContextDeleteRestoreRename,
    );
    await finalizePublishedLegacyRelocationIfPresent({
      cwdPath: input.cwdPath,
      taskId: context.task_id,
      projectId: input.projectId,
      slug: context.slug,
      contextRoot: resolveChatContextRoot(input.cwdPath, context.slug),
      afterLegacyParentOpen: deps.afterLegacyParentOpen,
      afterLegacySourceStage: deps.afterLegacySourceStage,
    });
  }

  const openedParent = await openSafeExternalContextParent(
    input.cwdPath,
    input.projectId,
    deps.beforeContextParentChmod,
  );
  const { artifactsHandle, storeFd, storeIdentity, parentFd, parentIdentity } = openedParent;
  const migrated: ProjectChatContextRow[] = [];
  const recoveredTaskIds: string[] = [];
  let legacyParent: Awaited<ReturnType<typeof openExistingLegacyContextParent>> = null;
  try {
    const publicationStates = new Map<string, ReturnType<typeof recoverChatContextPublication>>();
    const effectiveKnownContexts = new Map(knownProjectContexts);
    for (const context of projectContexts) {
      let state = recoverChatContextPublication({
        parentFd,
        taskId: context.task_id,
        projectId: input.projectId,
        slug: context.slug,
      });
      if (state === "prepared") {
        await publishPreparedChatContext({
          parentFd,
          taskId: context.task_id,
          projectId: input.projectId,
          slug: context.slug,
          afterRename: deps.afterPublicationRename,
        });
        state = "published";
      }
      publicationStates.set(context.slug, state);
      if (state === "published" && context.initialized_at === null) {
        effectiveKnownContexts.set(context.slug, new Date(0));
        recoveredTaskIds.push(context.task_id);
      }
      if (state === "absent") {
        assertExternalContextParentIdentity(
          artifactsHandle.fd,
          storeFd,
          storeIdentity,
          input.projectId,
          parentIdentity,
        );
        cleanupOrphanChatContextStaging(parentFd, context.task_id, context.slug);
        assertExternalContextParentIdentity(
          artifactsHandle.fd,
          storeFd,
          storeIdentity,
          input.projectId,
          parentIdentity,
        );
      }
    }
    validateExternalProjectStore(parentFd, effectiveKnownContexts);

    // Since chat contexts moved out of the project tree, a `.context` folder there is
    // ordinary project data that editors, syncs and imports may write. Studio
    // opens it only to relocate an initialized chat that has no external root
    // yet, and then reads only that chat's own entry.
    for (const context of initializedContexts) {
      const state = publicationStates.get(context.slug);
      const contextFd = openExistingDirectoryChild(parentFd, context.slug);
      let legacyFd: number | null = null;
      if (contextFd === null) {
        try {
          legacyParent ??= await openExistingLegacyContextParent(input.cwdPath);
          legacyFd = legacyParent ? openLegacyContextEntry(legacyParent.parentFd, context.slug) : null;
        } catch (error) {
          // A `.context` the user made unreadable fails only the chat that needs its old data.
          if (context.task_id === input.taskId || !isAccessDeniedError(error)) throw error;
        }
      }
      try {
        if (contextFd !== null) {
          if (state !== "published") {
            throw new Error("initialized external chat context is missing trusted provenance");
          }
          assertPublishedChatContextReceipt({
            parentFd,
            taskId: context.task_id,
            projectId: input.projectId,
            slug: context.slug,
            contextFd,
          });
          continue;
        }
        if (state !== "absent") {
          throw new Error("initialized chat context publication state does not match disk");
        }
        if (legacyFd === null) {
          // That chat's old data is gone: it fails on its own turn, never another chat's.
          if (context.task_id !== input.taskId) continue;
          throw new Error("initialized chat context has neither an external root nor a trusted legacy root");
        }
        await publishLegacyProjectChatContext({
          input,
          context,
          legacyFd,
          artifactsFd: artifactsHandle.fd,
          storeFd,
          storeIdentity,
          parentFd,
          parentIdentity,
          deps,
        });
        migrated.push(context);
      } finally {
        if (legacyFd !== null) closeSync(legacyFd);
        if (contextFd !== null) closeSync(contextFd);
      }
    }
  } finally {
    if (legacyParent) {
      closeSync(legacyParent.parentFd);
      await legacyParent.cwdHandle.close();
    }
    closeSync(parentFd);
    closeSync(storeFd);
    await artifactsHandle.close();
  }

  return { migratedLegacy: migrated, recoveredTaskIds };
}

async function completeProjectLegacyMigration(
  input: InitializeTaskChatContextInput,
  migrated: readonly ProjectChatContextRow[],
  deps: ChatContextInitializationDeps,
): Promise<void> {
  for (const context of migrated) {
    await finalizePublishedLegacyRelocationIfPresent({
      cwdPath: input.cwdPath,
      taskId: context.task_id,
      projectId: input.projectId,
      slug: context.slug,
      contextRoot: resolveChatContextRoot(input.cwdPath, context.slug),
      afterLegacyParentOpen: deps.afterLegacyParentOpen,
      afterLegacySourceStage: deps.afterLegacySourceStage,
    });
  }
}

async function publishLegacyProjectChatContext(input: {
  input: InitializeTaskChatContextInput;
  context: ProjectChatContextRow;
  legacyFd: number;
  artifactsFd: number;
  storeFd: number;
  storeIdentity: { dev: number | bigint; ino: number | bigint };
  parentFd: number;
  parentIdentity: { dev: number | bigint; ino: number | bigint };
  deps: ChatContextInitializationDeps;
}): Promise<void> {
  const contextRoot = resolveChatContextRoot(input.input.cwdPath, input.context.slug);
  const paths = resolveExternalChatContextPaths(input.input.cwdPath, input.input.projectId, input.context.slug);
  let stagingRoot: string | null = null;
  let stagingFd: number | null = null;
  let stagingIdentity: { dev: number | bigint; ino: number | bigint } | null = null;
  let publicationPrepared = false;
  try {
    stagingRoot = await createChatContextStagingRoot(paths.storeProjectRoot, input.context.task_id);
    stagingFd = openDirectoryChildFd(input.parentFd, basename(stagingRoot));
    stagingIdentity = fstatSync(stagingFd);
    fchmodSync(stagingFd, 0o700);
    populateLegacyRelocationStaging({
      sourceFd: input.legacyFd,
      targetFd: stagingFd,
      taskId: input.context.task_id,
      projectId: input.input.projectId,
      slug: input.context.slug,
      limits: input.deps.legacyRelocationLimits,
      afterFileChunk: input.deps.afterLegacyFileChunk,
    });
    fchmodSync(stagingFd, 0o700);
    assertStagingRootIdentity(input.parentFd, stagingRoot, stagingIdentity);
    assertExternalContextParentIdentity(
      input.artifactsFd,
      input.storeFd,
      input.storeIdentity,
      input.input.projectId,
      input.parentIdentity,
    );
    await input.deps.beforePublish?.();
    assertStagingRootIdentity(input.parentFd, stagingRoot, stagingIdentity);
    prepareChatContextPublication({
      parentFd: input.parentFd,
      taskId: input.context.task_id,
      projectId: input.input.projectId,
      slug: input.context.slug,
      stagingName: basename(stagingRoot),
      stagingFd,
    });
    publicationPrepared = true;
    await publishPreparedChatContext({
      parentFd: input.parentFd,
      taskId: input.context.task_id,
      projectId: input.input.projectId,
      slug: input.context.slug,
      afterPrepare: input.deps.afterPublicationPrepared,
      afterRename: input.deps.afterPublicationRename,
    });
    assertExternalContextParentIdentity(
      input.artifactsFd,
      input.storeFd,
      input.storeIdentity,
      input.input.projectId,
      input.parentIdentity,
    );
    assertDirectoryChildBinding(input.parentFd, input.context.slug, stagingIdentity);
    await assertInitializedChatContext(input.input.cwdPath, contextRoot);
    await input.deps.afterLegacyPublish?.(contextRoot);
  } catch (error) {
    if (stagingFd !== null && !publicationPrepared) clearChatContextDirectoryContentsBounded(stagingFd);
    if (
      stagingRoot !== null &&
      stagingIdentity !== null &&
      !publicationPrepared &&
      isDirectoryChildBound(input.parentFd, basename(stagingRoot), stagingIdentity)
    ) {
      removeEmptyDirectoryEntryIfPresent(input.parentFd, basename(stagingRoot));
    }
    throw error;
  } finally {
    if (stagingFd !== null) closeSync(stagingFd);
  }
}

async function createChatContextStagingRoot(storeRoot: string, taskId: string): Promise<string> {
  if (!CHAT_CONTEXT_TASK_ID_PATTERN.test(taskId)) {
    throw new Error("chat context initialization requires a UUID task id");
  }
  return mkdtemp(join(storeRoot, `.chat-context-init-${taskId}-`));
}

function assertStagingRootIdentity(
  stagingParentFd: number,
  stagingRoot: string,
  expected: { dev: number | bigint; ino: number | bigint },
): void {
  try {
    assertDirectoryChildBinding(stagingParentFd, basename(stagingRoot), expected);
  } catch (error) {
    throw new Error("chat context staging root changed during initialization", { cause: error });
  }
}

async function assertInitializedChatContext(cwdPath: string, contextRoot: string): Promise<void> {
  let contextRootFd: number | null = null;
  try {
    contextRootFd = await openInitializedChatContextFd(cwdPath, contextRoot);
  } catch (error) {
    throw new Error("initialized chat context root is missing or unsafe", { cause: error });
  } finally {
    if (contextRootFd !== null) closeSync(contextRootFd);
  }
}

function mapTaskChatContext(row: TaskChatContextRow): TaskChatContext {
  return {
    taskId: row.task_id,
    projectId: row.project_id,
    slug: row.slug,
    initializedAt: row.initialized_at,
  };
}

function isAccessDeniedError(error: unknown): boolean {
  const { code, errno } = (error ?? {}) as NodeJS.ErrnoException;
  return code === "EACCES" || code === "EPERM" || (errno !== undefined && [1, 13].includes(Math.abs(errno)));
}
