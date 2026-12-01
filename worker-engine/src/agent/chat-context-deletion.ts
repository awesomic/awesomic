import { closeSync, fchmodSync, fstatSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { resolve } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import {
  assertChatContextAuthenticationKeyConfigured,
  CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO,
  signChatContextPayload,
  verifyChatContextPayloadAuthentication,
} from "./chat-context-auth.ts";
import { clearChatContextDirectoryContentsBounded } from "./chat-context-cleanup.ts";
import {
  assertChatContextSlug,
  assertExternalChatContextRoot,
  CHAT_CONTEXT_LOGICAL_DIRECTORY,
  resolveExternalChatContextRootFromWorkspace,
} from "./chat-context-paths.ts";
import { finalizePublishedLegacyRelocationIfPresent } from "./chat-context-relocation.ts";
import {
  assertExternalContextParentIdentity,
  assertPublishedChatContextReceipt,
  hasChatContextPublicationReceipt,
  openExistingDirectoryChild,
  openExistingExternalContextParent,
  openExistingLegacyContextParent,
  publishPreparedChatContext,
  recoverChatContextPublication,
  removePublishedChatContextReceipt,
} from "./chat-context-store.ts";
import {
  assertDirectoryChildBinding,
  DIRECTORY_OPEN_FLAGS,
  directoryHasAnyEntryAt,
  isDirectoryChildBound,
  readFileAtBoundedResult,
  renameDirectoryEntryExclusive,
  unlinkFileAt,
  writeFileAt,
} from "./directory-fd.ts";

export const CHAT_CONTEXT_DELETE_QUEUE_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, "_chat-context-delete");

const CHAT_CONTEXT_DELETION_TASK_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHAT_CONTEXT_DELETION_MARKER_VERSION = 3;
const CHAT_CONTEXT_DELETION_MARKER_MAX_BYTES = 4_096;

export interface ChatContextDeletionDeps {
  /** Deterministic source-swap seam used only by task-delete hardening tests. */
  beforeMove?: () => Promise<void>;
  /** Deterministic retained-descriptor seam used only by task-delete hardening tests. */
  beforeComplete?: () => Promise<void>;
  /** Deterministic crash seam after byte cleanup and before receipt removal. */
  afterByteCleanup?: () => Promise<void>;
}

export interface StagedChatContextDeletion {
  /** Clears only the retained inode after the task deletion commits. */
  complete(): Promise<void>;
  /** Restores the untouched inode when the database deletion does not commit. */
  restore(): Promise<void>;
  /** Releases descriptors while leaving the durable tombstone untouched. */
  defer?(): Promise<void>;
}

interface ChatContextDeletionMarkerPayload {
  version: typeof CHAT_CONTEXT_DELETION_MARKER_VERSION;
  taskId: string;
  projectId: string;
  slug: string;
  cwdPath: string;
  source: "external" | "legacy";
  dev: string;
  ino: string;
}

interface ChatContextDeletionMarker extends ChatContextDeletionMarkerPayload {
  hmacSha256: string;
}

/**
 * Atomically moves one persisted context into a deterministic, identity-bound
 * cleanup tombstone without clearing bytes. The caller completes only after
 * the task delete commits, or restores the untouched inode before rollback.
 */
export async function stagePersistedChatContextDeletion(
  cwdPath: string,
  slug: string,
  taskId: string,
  initializedAt: Date | null,
  cleanupRootPath: string,
  deps: ChatContextDeletionDeps = {},
): Promise<StagedChatContextDeletion | null> {
  assertChatContextDeletionTaskId(taskId);
  const contextRoot = resolveChatContextRoot(cwdPath, slug);
  const { projectId } = assertExternalChatContextRoot(cwdPath, contextRoot);
  if (initializedAt !== null && (!(initializedAt instanceof Date) || Number.isNaN(initializedAt.getTime()))) {
    throw new Error("chat context deletion requires a durable initialized_at value");
  }
  if (initializedAt !== null) {
    assertChatContextAuthenticationKeyConfigured();
    await reconcileLivePersistedChatContextDeletion(cwdPath, slug, taskId, cleanupRootPath);
  }

  let contextParent = await openExistingExternalContextParent(cwdPath, projectId);
  if (initializedAt === null) {
    // An uninitialized chat never had a legacy root: a `.context` slug folder in the
    // project tree is project data and stays where it is.
    let plantedExternalFd: number | null = null;
    try {
      if (contextParent) {
        if (hasChatContextPublicationReceipt(contextParent.parentFd, slug)) {
          throw new Error("uninitialized chat context has a pre-planted external receipt");
        }
        plantedExternalFd = openExistingDirectoryChild(contextParent.parentFd, slug);
        if (plantedExternalFd !== null) {
          throw new Error("uninitialized chat context has a pre-planted external root");
        }
      }
      return null;
    } finally {
      if (plantedExternalFd !== null) closeSync(plantedExternalFd);
      if (contextParent) {
        closeSync(contextParent.parentFd);
        closeSync(contextParent.storeFd);
        await contextParent.artifactsHandle.close();
      }
    }
  }

  if (contextParent) {
    try {
      let publicationState = recoverChatContextPublication({
        parentFd: contextParent.parentFd,
        taskId,
        projectId,
        slug,
      });
      if (publicationState === "prepared") {
        await publishPreparedChatContext({ parentFd: contextParent.parentFd, taskId, projectId, slug });
        publicationState = "published";
      }
      if (publicationState === "published") {
        await finalizePublishedLegacyRelocationIfPresent({
          cwdPath,
          taskId,
          projectId,
          slug,
          contextRoot,
        });
      }
    } catch (error) {
      closeSync(contextParent.parentFd);
      closeSync(contextParent.storeFd);
      await contextParent.artifactsHandle.close();
      throw error;
    }
  }

  let legacyParent: Awaited<ReturnType<typeof openExistingLegacyContextParent>> = null;
  let sourceKind: ChatContextDeletionMarker["source"] | null = null;
  let sourceParentFd: number | null = null;
  let contextRootFd: number | null = null;
  let cleanupRootHandle: Awaited<ReturnType<typeof open>> | null = null;
  let markerWritten = false;
  let moved = false;
  const closeAuthority = async (): Promise<void> => {
    if (legacyParent) {
      closeSync(legacyParent.parentFd);
      await legacyParent.cwdHandle.close();
      legacyParent = null;
    }
    if (contextParent) {
      closeSync(contextParent.parentFd);
      closeSync(contextParent.storeFd);
      await contextParent.artifactsHandle.close();
      contextParent = null;
    }
  };
  try {
    if (contextParent) {
      const publicationState = recoverChatContextPublication({
        parentFd: contextParent.parentFd,
        taskId,
        projectId,
        slug,
      });
      contextRootFd = openExistingDirectoryChild(contextParent.parentFd, slug);
      if (contextRootFd !== null) {
        if (publicationState !== "published") {
          throw new Error("initialized external chat context is missing trusted provenance");
        }
        assertPublishedChatContextReceipt({
          parentFd: contextParent.parentFd,
          taskId,
          projectId,
          slug,
          contextFd: contextRootFd,
        });
        sourceKind = "external";
        sourceParentFd = contextParent.parentFd;
      } else if (publicationState !== "absent") {
        throw new Error("initialized chat context publication state does not match disk");
      }
    }
    // Only a chat that never reached the external store can own a legacy root;
    // otherwise a same-named `.context` slug folder in the project tree is project data.
    if (contextRootFd === null) {
      legacyParent = await openExistingLegacyContextParent(cwdPath);
      const legacyRootFd = legacyParent ? openExistingDirectoryChild(legacyParent.parentFd, slug) : null;
      if (legacyRootFd !== null) {
        contextRootFd = legacyRootFd;
        sourceKind = "legacy";
        sourceParentFd = legacyParent?.parentFd ?? null;
      }
    }
    if (contextRootFd === null || sourceKind === null || sourceParentFd === null) {
      await closeAuthority();
      return null;
    }
    const identity = fstatSync(contextRootFd);
    await deps.beforeMove?.();
    if (sourceKind === "external" && contextParent) {
      assertExternalContextParentIdentity(
        contextParent.artifactsHandle.fd,
        contextParent.storeFd,
        contextParent.storeIdentity,
        projectId,
        contextParent.parentIdentity,
      );
    } else if (sourceKind === "legacy" && legacyParent) {
      assertDirectoryChildBinding(
        legacyParent.cwdHandle.fd,
        CHAT_CONTEXT_LOGICAL_DIRECTORY,
        legacyParent.parentIdentity,
      );
    }
    if (!isDirectoryChildBound(sourceParentFd, slug, identity)) {
      throw new Error("chat context root changed before staging");
    }

    await mkdir(cleanupRootPath, { recursive: true, mode: 0o700 });
    cleanupRootHandle = await open(resolve(cleanupRootPath), DIRECTORY_OPEN_FLAGS);
    fchmodSync(cleanupRootHandle.fd, 0o700);
    const existingCleanupFd = openExistingDirectoryChild(cleanupRootHandle.fd, taskId);
    if (existingCleanupFd !== null) {
      closeSync(existingCleanupFd);
      throw new Error("chat context cleanup tombstone already exists");
    }

    const marker = signChatContextDeletionMarker({
      version: CHAT_CONTEXT_DELETION_MARKER_VERSION,
      taskId,
      projectId,
      slug,
      cwdPath: resolve(cwdPath),
      source: sourceKind,
      dev: String(identity.dev),
      ino: String(identity.ino),
    });
    writeFileAt(cleanupRootHandle.fd, chatContextDeletionMarkerName(taskId), JSON.stringify(marker));
    markerWritten = true;
    renameDirectoryEntryExclusive(sourceParentFd, slug, cleanupRootHandle.fd, taskId);
    moved = true;
    if (!isDirectoryChildBound(cleanupRootHandle.fd, taskId, identity)) {
      throw new Error("chat context cleanup identity changed during staging");
    }

    const retainedContextFd = contextRootFd;
    const retainedCleanupRoot = cleanupRootHandle;
    const retainedSourceParentFd = sourceParentFd;
    const retainedSourceKind = sourceKind;
    contextRootFd = null;
    cleanupRootHandle = null;
    let settled = false;

    return {
      complete: async () => {
        if (settled) return;
        settled = true;
        try {
          await deps.beforeComplete?.();
          clearChatContextDirectoryContentsBounded(retainedContextFd);
          await deps.afterByteCleanup?.();
          if (retainedSourceKind === "external" && contextParent) {
            assertExternalContextParentIdentity(
              contextParent.artifactsHandle.fd,
              contextParent.storeFd,
              contextParent.storeIdentity,
              projectId,
              contextParent.parentIdentity,
            );
            removePublishedChatContextReceipt({
              parentFd: contextParent.parentFd,
              taskId,
              projectId,
              slug,
              contextFd: retainedContextFd,
            });
          }
        } finally {
          closeSync(retainedContextFd);
          await retainedCleanupRoot.close();
          await closeAuthority();
        }
      },
      restore: async () => {
        if (settled) return;
        settled = true;
        try {
          if (!isDirectoryChildBound(retainedCleanupRoot.fd, taskId, identity)) {
            throw new Error("chat context cleanup identity changed before restore");
          }
          renameDirectoryEntryExclusive(retainedCleanupRoot.fd, taskId, retainedSourceParentFd, slug);
          if (!isDirectoryChildBound(retainedSourceParentFd, slug, identity)) {
            throw new Error("chat context root changed during restore");
          }
          if (retainedSourceKind === "external" && contextParent) {
            assertPublishedChatContextReceipt({
              parentFd: contextParent.parentFd,
              taskId,
              projectId,
              slug,
              contextFd: retainedContextFd,
            });
          }
          unlinkFileAt(retainedCleanupRoot.fd, chatContextDeletionMarkerName(taskId));
        } finally {
          closeSync(retainedContextFd);
          await retainedCleanupRoot.close();
          await closeAuthority();
        }
      },
      defer: async () => {
        if (settled) return;
        settled = true;
        closeSync(retainedContextFd);
        await retainedCleanupRoot.close();
        await closeAuthority();
      },
    };
  } catch (error) {
    const recoveryErrors: unknown[] = [];
    if (moved && cleanupRootHandle && sourceParentFd !== null) {
      try {
        renameDirectoryEntryExclusive(cleanupRootHandle.fd, taskId, sourceParentFd, slug);
        moved = false;
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (markerWritten && cleanupRootHandle) {
      try {
        unlinkFileAt(cleanupRootHandle.fd, chatContextDeletionMarkerName(taskId));
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (contextRootFd !== null) closeSync(contextRootFd);
    await cleanupRootHandle?.close();
    await closeAuthority();
    if (recoveryErrors.length > 0) {
      throw new AggregateError([error, ...recoveryErrors], "chat context staging and recovery failed");
    }
    throw error;
  }
}

/**
 * Retries only an identity-bound tombstone. Empty directories and markers stay
 * as durable completion receipts; no pathname-based rmdir can delete a swap.
 */
export async function retryPersistedChatContextDeletion(cleanupRootPath: string, taskId: string): Promise<boolean> {
  assertChatContextDeletionTaskId(taskId);
  let cleanupRootHandle: Awaited<ReturnType<typeof open>>;
  try {
    cleanupRootHandle = await open(resolve(cleanupRootPath), DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  let contextFd: number | null = null;
  let contextParent: Awaited<ReturnType<typeof openExistingExternalContextParent>> = null;
  let legacyParent: Awaited<ReturnType<typeof openExistingLegacyContextParent>> = null;
  let visibleContextFd: number | null = null;
  try {
    const markerResult = readFileAtBoundedResult(
      cleanupRootHandle.fd,
      chatContextDeletionMarkerName(taskId),
      CHAT_CONTEXT_DELETION_MARKER_MAX_BYTES,
    );
    if (markerResult.kind === "absent") return false;
    if (markerResult.kind !== "data") throw new Error("chat context cleanup marker is untrusted");
    const marker = parseChatContextDeletionMarker(markerResult.data);
    if (marker.taskId !== taskId) throw new Error("chat context cleanup marker identity changed");
    contextFd = openExistingDirectoryChild(cleanupRootHandle.fd, taskId);
    if (contextFd === null) return false;
    assertChatContextDeletionMarkerIdentity(contextFd, marker);

    if (marker.source === "external") {
      contextParent = await openExistingExternalContextParent(marker.cwdPath, marker.projectId);
      if (!contextParent) throw new Error("chat context cleanup receipt parent is missing");
      visibleContextFd = openExistingDirectoryChild(contextParent.parentFd, marker.slug);
      if (visibleContextFd !== null) throw new Error("chat context cleanup retry found a visible external root");
      const receiptPresent = hasChatContextPublicationReceipt(contextParent.parentFd, marker.slug);
      if (receiptPresent) {
        assertPublishedChatContextReceipt({
          parentFd: contextParent.parentFd,
          taskId,
          projectId: marker.projectId,
          slug: marker.slug,
          contextFd,
        });
      } else if (directoryHasAnyEntryAt(contextFd)) {
        throw new Error("chat context cleanup receipt disappeared before byte cleanup");
      }
      clearChatContextDirectoryContentsBounded(contextFd);
      if (receiptPresent) {
        removePublishedChatContextReceipt({
          parentFd: contextParent.parentFd,
          taskId,
          projectId: marker.projectId,
          slug: marker.slug,
          contextFd,
        });
      }
      return true;
    }

    legacyParent = await openExistingLegacyContextParent(marker.cwdPath);
    if (legacyParent) {
      visibleContextFd = openExistingDirectoryChild(legacyParent.parentFd, marker.slug);
      if (visibleContextFd !== null) throw new Error("chat context cleanup retry found a visible legacy root");
    }
    clearChatContextDirectoryContentsBounded(contextFd);
    return true;
  } finally {
    if (visibleContextFd !== null) closeSync(visibleContextFd);
    if (legacyParent) {
      closeSync(legacyParent.parentFd);
      await legacyParent.cwdHandle.close();
    }
    if (contextParent) {
      closeSync(contextParent.parentFd);
      closeSync(contextParent.storeFd);
      await contextParent.artifactsHandle.close();
    }
    if (contextFd !== null) closeSync(contextFd);
    await cleanupRootHandle.close();
  }
}

/**
 * Restores a deletion tombstone only while its exact durable context row is
 * locked and live. A marker left after the restore rename is an idempotent
 * completion receipt; identity ambiguity always fails closed.
 */
export async function reconcileLivePersistedChatContextDeletion(
  cwdPath: string,
  slug: string,
  taskId: string,
  cleanupRootPath: string = CHAT_CONTEXT_DELETE_QUEUE_ROOT,
  afterRestoreRename?: () => Promise<void>,
): Promise<boolean> {
  assertChatContextDeletionTaskId(taskId);
  const contextRoot = resolveChatContextRoot(cwdPath, slug);
  const { projectId } = assertExternalChatContextRoot(cwdPath, contextRoot);
  let cleanupRootHandle: Awaited<ReturnType<typeof open>>;
  try {
    cleanupRootHandle = await open(resolve(cleanupRootPath), DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }

  let contextRootFd: number | null = null;
  let tombstoneFd: number | null = null;
  let contextParent: Awaited<ReturnType<typeof openExistingExternalContextParent>> = null;
  let legacyParent: Awaited<ReturnType<typeof openExistingLegacyContextParent>> = null;
  try {
    const markerResult = readFileAtBoundedResult(
      cleanupRootHandle.fd,
      chatContextDeletionMarkerName(taskId),
      CHAT_CONTEXT_DELETION_MARKER_MAX_BYTES,
    );
    if (markerResult.kind === "absent") return false;
    if (markerResult.kind !== "data") throw new Error("chat context cleanup marker is untrusted");
    const marker = parseChatContextDeletionMarker(markerResult.data);
    if (
      marker.taskId !== taskId ||
      marker.projectId !== projectId ||
      marker.slug !== slug ||
      marker.cwdPath !== resolve(cwdPath)
    ) {
      throw new Error("chat context cleanup marker identity changed");
    }

    tombstoneFd = openExistingDirectoryChild(cleanupRootHandle.fd, taskId);
    if (marker.source === "external") {
      contextParent = await openExistingExternalContextParent(cwdPath, projectId);
      if (!contextParent) throw new Error("live chat context delete recovery parent is missing");
      contextRootFd = openExistingDirectoryChild(contextParent.parentFd, slug);
    } else {
      legacyParent = await openExistingLegacyContextParent(cwdPath);
      if (!legacyParent) throw new Error("live legacy chat context delete recovery parent is missing");
      contextRootFd = openExistingDirectoryChild(legacyParent.parentFd, slug);
    }
    if (contextRootFd !== null && tombstoneFd !== null) {
      throw new Error("chat context delete recovery is ambiguous");
    }
    if (contextRootFd === null && tombstoneFd === null) {
      throw new Error("chat context delete recovery identity is missing");
    }

    if (tombstoneFd !== null) {
      assertChatContextDeletionMarkerIdentity(tombstoneFd, marker);
      const sourceParentFd =
        marker.source === "external" ? (contextParent?.parentFd ?? null) : (legacyParent?.parentFd ?? null);
      if (sourceParentFd === null) throw new Error("live chat context delete recovery parent is missing");
      if (marker.source === "external" && contextParent) {
        assertExternalContextParentIdentity(
          contextParent.artifactsHandle.fd,
          contextParent.storeFd,
          contextParent.storeIdentity,
          projectId,
          contextParent.parentIdentity,
        );
        assertPublishedChatContextReceipt({
          parentFd: contextParent.parentFd,
          taskId,
          projectId,
          slug,
          contextFd: tombstoneFd,
        });
      } else if (legacyParent) {
        assertDirectoryChildBinding(
          legacyParent.cwdHandle.fd,
          CHAT_CONTEXT_LOGICAL_DIRECTORY,
          legacyParent.parentIdentity,
        );
      }
      renameDirectoryEntryExclusive(cleanupRootHandle.fd, taskId, sourceParentFd, slug);
      await afterRestoreRename?.();
      if (marker.source === "external" && contextParent) {
        assertExternalContextParentIdentity(
          contextParent.artifactsHandle.fd,
          contextParent.storeFd,
          contextParent.storeIdentity,
          projectId,
          contextParent.parentIdentity,
        );
      } else if (legacyParent) {
        assertDirectoryChildBinding(
          legacyParent.cwdHandle.fd,
          CHAT_CONTEXT_LOGICAL_DIRECTORY,
          legacyParent.parentIdentity,
        );
      }
      if (!isDirectoryChildBound(sourceParentFd, slug, fstatSync(tombstoneFd))) {
        throw new Error("chat context delete recovery identity changed after restore");
      }
    } else if (contextRootFd !== null) {
      assertChatContextDeletionMarkerIdentity(contextRootFd, marker);
      const sourceParentFd =
        marker.source === "external" ? (contextParent?.parentFd ?? null) : (legacyParent?.parentFd ?? null);
      if (sourceParentFd === null) throw new Error("live chat context delete recovery parent is missing");
      if (marker.source === "external" && contextParent) {
        assertExternalContextParentIdentity(
          contextParent.artifactsHandle.fd,
          contextParent.storeFd,
          contextParent.storeIdentity,
          projectId,
          contextParent.parentIdentity,
        );
        assertPublishedChatContextReceipt({
          parentFd: contextParent.parentFd,
          taskId,
          projectId,
          slug,
          contextFd: contextRootFd,
        });
      } else if (legacyParent) {
        assertDirectoryChildBinding(
          legacyParent.cwdHandle.fd,
          CHAT_CONTEXT_LOGICAL_DIRECTORY,
          legacyParent.parentIdentity,
        );
      }
      if (!isDirectoryChildBound(sourceParentFd, slug, fstatSync(contextRootFd))) {
        throw new Error("chat context delete recovery target identity changed");
      }
    }

    unlinkFileAt(cleanupRootHandle.fd, chatContextDeletionMarkerName(taskId));
    return true;
  } finally {
    if (contextRootFd !== null) closeSync(contextRootFd);
    if (tombstoneFd !== null) closeSync(tombstoneFd);
    if (legacyParent) {
      closeSync(legacyParent.parentFd);
      await legacyParent.cwdHandle.close();
    }
    if (contextParent) {
      closeSync(contextParent.parentFd);
      closeSync(contextParent.storeFd);
      await contextParent.artifactsHandle.close();
    }
    await cleanupRootHandle.close();
  }
}

function resolveChatContextRoot(cwdPath: string, slug: string): string {
  assertChatContextSlug(slug);
  return resolveExternalChatContextRootFromWorkspace(cwdPath, slug);
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function chatContextDeletionMarkerName(taskId: string): string {
  return `${taskId}.json`;
}

function assertChatContextDeletionTaskId(taskId: string): void {
  if (!CHAT_CONTEXT_DELETION_TASK_ID_PATTERN.test(taskId)) {
    throw new Error("chat context deletion requires a UUID task id");
  }
}

function parseChatContextDeletionMarker(raw: Buffer): ChatContextDeletionMarker {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("chat context cleanup marker is invalid");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !hasExactlyKeys(parsed, [
      "version",
      "taskId",
      "projectId",
      "slug",
      "cwdPath",
      "source",
      "dev",
      "ino",
      "hmacSha256",
    ]) ||
    !("version" in parsed) ||
    parsed.version !== CHAT_CONTEXT_DELETION_MARKER_VERSION ||
    !("taskId" in parsed) ||
    typeof parsed.taskId !== "string" ||
    !CHAT_CONTEXT_DELETION_TASK_ID_PATTERN.test(parsed.taskId) ||
    !("projectId" in parsed) ||
    typeof parsed.projectId !== "string" ||
    !CHAT_CONTEXT_DELETION_TASK_ID_PATTERN.test(parsed.projectId) ||
    !("slug" in parsed) ||
    typeof parsed.slug !== "string" ||
    !("cwdPath" in parsed) ||
    typeof parsed.cwdPath !== "string" ||
    parsed.cwdPath.length === 0 ||
    parsed.cwdPath.length > 2_048 ||
    !("source" in parsed) ||
    (parsed.source !== "external" && parsed.source !== "legacy") ||
    !("dev" in parsed) ||
    typeof parsed.dev !== "string" ||
    !/^\d+$/.test(parsed.dev) ||
    !("ino" in parsed) ||
    typeof parsed.ino !== "string" ||
    !/^\d+$/.test(parsed.ino) ||
    !("hmacSha256" in parsed) ||
    typeof parsed.hmacSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed.hmacSha256)
  ) {
    throw new Error("chat context cleanup marker is invalid");
  }
  assertChatContextSlug(parsed.slug);
  const canonicalRoot = resolveChatContextRoot(parsed.cwdPath, parsed.slug);
  const identity = assertExternalChatContextRoot(parsed.cwdPath, canonicalRoot);
  if (identity.projectId !== parsed.projectId) {
    throw new Error("chat context cleanup marker is invalid");
  }
  const marker: ChatContextDeletionMarker = {
    version: CHAT_CONTEXT_DELETION_MARKER_VERSION,
    taskId: parsed.taskId,
    projectId: parsed.projectId,
    slug: parsed.slug,
    cwdPath: resolve(parsed.cwdPath),
    source: parsed.source,
    dev: parsed.dev,
    ino: parsed.ino,
    hmacSha256: parsed.hmacSha256,
  };
  if (
    !verifyChatContextPayloadAuthentication(
      CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO,
      canonicalChatContextDeletionMarkerPayload(marker),
      marker.hmacSha256,
    )
  ) {
    throw new Error("chat context cleanup marker authentication failed");
  }
  return marker;
}

function assertChatContextDeletionMarkerIdentity(contextFd: number, marker: ChatContextDeletionMarker): void {
  const identity = fstatSync(contextFd);
  if (String(identity.dev) !== marker.dev || String(identity.ino) !== marker.ino) {
    throw new Error("chat context cleanup identity changed");
  }
}

function signChatContextDeletionMarker(payload: ChatContextDeletionMarkerPayload): ChatContextDeletionMarker {
  return {
    ...payload,
    hmacSha256: signChatContextPayload(
      CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO,
      canonicalChatContextDeletionMarkerPayload(payload),
    ),
  };
}

function canonicalChatContextDeletionMarkerPayload(payload: ChatContextDeletionMarkerPayload): string {
  return JSON.stringify({
    version: payload.version,
    taskId: payload.taskId,
    projectId: payload.projectId,
    slug: payload.slug,
    cwdPath: payload.cwdPath,
    source: payload.source,
    dev: payload.dev,
    ino: payload.ino,
  });
}

function hasExactlyKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}
