/**
 * Feature 3 — migrate a single already-public(ish) gallery item into a
 * frozen copy. The migration freezes what the source resolves to NOW; it
 * never auto-activates (plan: "no automatic thumbnail matching, no batch
 * activation" — a human compares the candidate against the stored
 * thumbnail and activates separately via `activateGalleryPublish`).
 *
 * Every item ends in one of three states: `ready` (frozen, awaiting human
 * comparison), `failed` (this attempt failed, may be retried), or
 * `unrecoverable` (no resolvable source, or the source is missing
 * originals it references — this item can never be frozen as-is).
 *
 * Orchestration only: source resolution (which sessionId/runId an item's
 * `submitted_url`/`run_id` means) is the caller's job, so this module never
 * needs to import gallery.ts (which imports this module) — avoids a
 * circular dependency.
 */

import type { PgPool } from "../db/pool.ts";
import type { FilesystemProofActor } from "../sites-publish-bundle/filesystem-proof.ts";
import { galleryBundleContentTypeForPath, validatePublishBundleManifest } from "../sites-publish-bundle/manifest.ts";
import type { GalleryFreezeRejection } from "./freeze.ts";
import { type LegacyGalleryRepair, repairLegacyGallerySource } from "./legacy-repair.ts";
import { materializeGalleryBundle, removeGalleryMaterializeStagingRoot } from "./materialize.ts";
import { type GalleryPreflightSource, runGalleryPreflight } from "./preflight.ts";
import { createRunGalleryPreflightSource, resolveGalleryMigrationPhase } from "./run-source.ts";
import { type AgentCwd, createSessionGalleryPreflightSource } from "./session-source.ts";
import { markGalleryItemUnrecoverable } from "./store.ts";
import { freezeAndRecordGalleryPublish } from "./submit.ts";

export type GalleryMigrationSource =
  | { kind: "session"; sessionId: string; file: string; agentCwd: AgentCwd; repair?: LegacyGalleryRepair }
  | { kind: "run"; runId: string; artifactsDir: string; repair?: LegacyGalleryRepair };

export type GalleryMigrationOutcome =
  | { outcome: "ready"; publishId: string; bundleDigest: string }
  | { outcome: "failed"; publishId: string; failureCode: string }
  | { outcome: "unrecoverable"; reason: string };

export type GalleryMigrationInspectionOutcome =
  | {
      outcome: "ready";
      bundleDigest: string;
      files: readonly { path: string; sizeBytes: number; sha256: string; contentType: string }[];
    }
  | { outcome: "failed"; failureCode: string }
  | { outcome: "unrecoverable"; reason: string };

/**
 * A rejection is unrecoverable when no rerun could ever fix it, because the
 * bytes simply are not on any server we can read:
 *
 * - MISSING_DEPENDENCY — the source references a local file that isn't there.
 * - UNSHAREABLE_TYPE — the source references a type no Trends copy may carry;
 *   the run folder never changes, so no rerun can carry it.
 * - REJECTED_SCHEME with scheme `file` — the originals live on someone's laptop.
 *   This is the plan's "Solutions" case, whose HTML references file:// video and
 *   images. Retrying it forever would be dishonest; it needs a backup, not a
 *   retry.
 *
 * Everything else (a protocol-relative ref, a traversal, a root-absolute path)
 * is an authoring mistake someone can still correct, so it stays `failed` and
 * retryable.
 */
function isUnrecoverableRejection(rejection: GalleryFreezeRejection | undefined): boolean {
  if (!rejection) return false;
  if (rejection.code === "GALLERY_PREFLIGHT_MISSING_DEPENDENCY") return true;
  if (rejection.code === "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE") return true;
  return rejection.code === "GALLERY_PREFLIGHT_REJECTED_SCHEME" && rejection.scheme === "file";
}

/**
 * Read-only equivalent of the freeze pipeline used by the migration script's
 * dry run. It walks the real dependency closure, materializes the exact bytes
 * into a disposable temp root, and runs the shared manifest validator to
 * compute the candidate digest. It never calls filesystem-proof and has no DB
 * dependency, so it cannot publish, activate, or persist migration state.
 */
export async function inspectGalleryMigrationCandidate(
  source: GalleryPreflightSource,
  entryPath: string,
): Promise<GalleryMigrationInspectionOutcome> {
  const preflight = await runGalleryPreflight(source, entryPath);
  if (!preflight.ok) {
    const rejection = preflight.rejections[0];
    const failureCode = rejection?.code ?? "GALLERY_PREFLIGHT_UNKNOWN";
    return isUnrecoverableRejection(rejection)
      ? { outcome: "unrecoverable", reason: failureCode }
      : { outcome: "failed", failureCode };
  }

  const materialized = await materializeGalleryBundle(source, preflight.files);
  if (!materialized.ok) {
    return {
      outcome: "failed",
      failureCode: materialized.rejections[0]?.code ?? "GALLERY_MATERIALIZE_UNKNOWN",
    };
  }

  try {
    const validation = await validatePublishBundleManifest({
      bundleRoot: materialized.sourceRoot,
      manifest: materialized.manifest,
      contentTypeForPath: galleryBundleContentTypeForPath,
    });
    if (!validation.ok) {
      return {
        outcome: "failed",
        failureCode: validation.errors[0]?.code ?? "GALLERY_MANIFEST_VALIDATION_UNKNOWN",
      };
    }
    return {
      outcome: "ready",
      bundleDigest: validation.bundleDigest,
      files: validation.manifest.files,
    };
  } finally {
    await removeGalleryMaterializeStagingRoot(materialized.sourceRoot);
  }
}

export async function migrateGalleryItem(
  pool: PgPool,
  publishRoot: string,
  galleryItemId: string,
  source: GalleryMigrationSource,
  actor: FilesystemProofActor,
): Promise<GalleryMigrationOutcome> {
  if (source.kind === "run") {
    const phase = await resolveGalleryMigrationPhase(source.artifactsDir, source.runId);
    if (!phase) {
      await markGalleryItemUnrecoverable(pool, {
        galleryItemId,
        reason: "GALLERY_MIGRATION_NO_RESOLVABLE_PHASE",
      });
      return { outcome: "unrecoverable", reason: "GALLERY_MIGRATION_NO_RESOLVABLE_PHASE" };
    }

    const baseSource = createRunGalleryPreflightSource(source.artifactsDir, source.runId, phase);
    const preflightSource = source.repair ? repairLegacyGallerySource(baseSource, source.repair) : baseSource;
    const result = await freezeAndRecordGalleryPublish({
      pool,
      source: preflightSource,
      publishRoot,
      galleryItemId,
      entryPath: "index.html",
      provenance: "migration",
      sourceRunId: source.runId,
      actor,
    });
    return recordMigrationResult(pool, galleryItemId, result);
  }

  const baseSource = createSessionGalleryPreflightSource(source.agentCwd, source.sessionId);
  const preflightSource = source.repair ? repairLegacyGallerySource(baseSource, source.repair) : baseSource;
  const result = await freezeAndRecordGalleryPublish({
    pool,
    source: preflightSource,
    publishRoot,
    galleryItemId,
    entryPath: source.file,
    provenance: "migration",
    actor,
  });
  return recordMigrationResult(pool, galleryItemId, result);
}

async function recordMigrationResult(
  pool: PgPool,
  galleryItemId: string,
  result: Awaited<ReturnType<typeof freezeAndRecordGalleryPublish>>,
): Promise<GalleryMigrationOutcome> {
  if (result.freeze.ok) {
    return { outcome: "ready", publishId: result.publishId, bundleDigest: result.freeze.bundleDigest };
  }
  const rejection = result.freeze.rejections[0];
  const failureCode = rejection?.code ?? "GALLERY_FREEZE_UNKNOWN";
  if (isUnrecoverableRejection(rejection)) {
    await markGalleryItemUnrecoverable(pool, { galleryItemId, reason: failureCode });
    return { outcome: "unrecoverable", reason: failureCode };
  }
  return { outcome: "failed", publishId: result.publishId, failureCode };
}

/** No run_id and no session-shaped submittedUrl — nothing to even attempt. */
export async function markGalleryItemNoSource(pool: PgPool, galleryItemId: string): Promise<GalleryMigrationOutcome> {
  await markGalleryItemUnrecoverable(pool, { galleryItemId, reason: "GALLERY_MIGRATION_NO_SOURCE" });
  return { outcome: "unrecoverable", reason: "GALLERY_MIGRATION_NO_SOURCE" };
}
